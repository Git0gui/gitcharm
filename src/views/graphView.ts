import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { GitService, GraphCommit, FileStat, LogFilters, ReflogEntry, PushPreview, BranchDetails } from '../services/gitService';
import { ExtToWebviewMessage, OperationKind, PersistedViewState, RepoUiState, RevealOptions, SubjectHighlight, TagSyncDecision, TagSyncRow, WebviewToExtMessage } from './messages';
import { logger } from '../services/logger';
import { getFileIconPack, iconThemeResourceRoot, invalidateFileIconCache } from '../services/fileIcons';
import { resolveGitDir } from '../services/gitPaths';
import { EMPTY_TREE_HASH, isOperationStateFile, mergeCommitFileStats, repositoryKey, formatGitError } from '../services/gitUtils';
import { openEditorDiff } from '../commands/helpers';
import { GitBlobFileSystemProvider } from '../services/blobFs';
import { FavoriteStore, favoritesOf, normalizeFavoriteStore, withFavoriteRenamed, withFavoriteToggled } from '../services/branchMarks';
import { parseFirstPage, serializeFirstPage } from '../services/firstPageStore';
import { isGitCommandCancelled } from '../services/gitRunner';
import { paintSignature, samePaint } from '../services/paintCache';
import { RefreshScheduler, filterSignature } from '../services/refreshScheduler';
import { getLocale, t, webviewStrings } from '../i18n';

interface GraphPayload {
    commits: GraphCommit[];
    local: string[];
    remote: string[];
    currentBranch: string;
    selectedBranch: string;
    repoName: string;
    hasMore: boolean;
    /** Rows above a revealed commit that a further upward scroll can bring in. */
    hasMoreAbove: boolean;
    headHash: string;
    inProgress?: OperationKind;
    favorites: string[];
    recent: string[];
    /** Set when the rows are rooted at a revealed commit rather than a branch tip. */
    rooted?: { hash: string; filtersPaused: boolean };
    /** The text filter these rows answered to, so the panel can mark its hits. */
    highlight?: SubjectHighlight;
}

/** Synthetic row hash for the aggregate "全部提交/全部差异" entry in dialogs. */
const ALL_COMMITS_ROW = '__all__';
/**
 * The preview rows are numbered from 1 and a selection dragged upwards arrives
 * reversed, so straighten and validate the pair here — the panel must never
 * have to guess which end came first. Numbers that are missing or out of range
 * mean "there is no line to land on", which is a plain commit jump.
 */
function revealLines(opts?: RevealOptions): { start: number; end: number } | undefined {
    const first = opts?.startLine;
    if (typeof first !== 'number' || !Number.isFinite(first) || Math.floor(first) < 1) {return undefined;}
    const start = Math.floor(first);
    const last = opts?.endLine;
    return { start, end: typeof last === 'number' && Number.isFinite(last) ? Math.max(start, Math.floor(last)) : start };
}
/** How often to re-read HEAD while the panel is visible (watcher backstop). */
const BRANCH_POLL_MS = 2000;
/**
 * A burst of automatic refreshes answers one screen, not one query per
 * trigger. Only the arrows and branch-tree channels use it: a user-initiated
 * refresh or search must never be answered by a paint from a moment ago.
 */
const REFRESH_REUSE_MS = 250;

/** What a queued rows refresh has to replay once the channel is free. */
type RowsRefreshArgs =
    | { kind: 'full'; force: boolean; preserveSelection: boolean; forceDivergence: boolean }
    | { kind: 'rows'; force: boolean };
/**
 * Messages that paint the panel itself, as opposed to answering one request.
 * The webview discards anything posted before its script reports 'ready', and a
 * warm start (persisted branch cache, cached history) can win that race — the
 * rows would then stay skeleton bars until the panel was hidden and shown again.
 * These carry the whole current value, so keeping only the newest per command
 * and replaying it on the handshake is enough.
 */
const SCREEN_COMMANDS: ReadonlySet<ExtToWebviewMessage['command']> = new Set([
    'setData', 'setBranches', 'setStashes', 'setWorktrees', 'setRepoState', 'setFavorites',
    'setCommits', 'setHeadHash', 'setInProgress', 'setDivergence', 'setCurrentBranch',
    'setDetail', 'setFileIconTheme', 'syncFilters'
]);

export class GraphViewProvider implements vscode.WebviewViewProvider {
    private static readonly PAGE_FIRST = 20;
    private static readonly PAGE_MORE = 10;
    /**
     * One spawn serves this many rows; the panel still reveals PAGE_MORE per
     * scroll, so the four follow-up pages come from memory. `git log --skip`
     * re-walks history from the tip, which is why a shallow page-per-request
     * walk costs more the deeper the user scrolls.
     */
    private static readonly LOAD_WINDOW = 50;
    /**
     * Rows painted on each side of a revealed commit before the user scrolls.
     * Ten matches what IDEA puts around a commit it jumps to; both sides page
     * further in PAGE_MORE steps, so this is only the opening window.
     */
    private static readonly REVEAL_SIDE = 10;
    /** Session-restore window: reopen within this period restores the last view; later opens start fresh. */
    private static readonly SESSION_RESTORE_TTL_MS = 2 * 60 * 60 * 1000;
    /** Short pause after the panel opens before the first background fetch. */
    private static readonly AUTO_FETCH_FIRST_DELAY_MS = 5000;
    /** A visibility event this soon after resolve is the same show, not a new one. */
    private static readonly SHOW_RELOAD_GRACE_MS = 1000;
    /** How long the startup prefetch waits when the panel was last left closed. */
    private static readonly HIDDEN_PREFETCH_DELAY_MS = 1500;

    private _view: vscode.WebviewView | undefined;
    private _gitService: GitService;
    private _extensionUri: vscode.Uri;
    private _branch: string | undefined;
    /**
     * Rev the commit list is rooted at, together with the branch it was rooted
     * under: the list then reads "its descendants / this commit / what led to it"
     * instead of starting at the branch tip, and any other branch scope drops the
     * rooting by itself (see `_listRev`). `above` counts the descendants already
     * painted above the commit, `after` how many exist in total, so upward
     * paging knows which slice to ask for next.
     *
     * `up` is which ref those descendants are walked from — see `_rootUpScope`.
     * It is a promise created with the root so that every load racing with this
     * reveal awaits the same answer instead of one of them seeing an unresolved
     * scope and painting the commit with nothing above it.
     */
    private _revRoot: {
        rev: string;
        branch: string | undefined;
        up: Promise<string | undefined>;
        above: number;
        after: number;
    } | undefined;
    private _pendingReveal: { hash: string; file?: string; opts?: RevealOptions } | undefined;
    /**
     * Bumped by every query that repaints the whole commit list. Focusing the
     * view can start a branch-tip load in the same tick as a reveal, so the two
     * histories can be in flight together; whoever started last must be the one
     * that paints, or the tip page lands after the reveal and wipes it.
     */
    private _dataTicket = 0;
    /**
     * One channel per answer type. The action reload, the .git watcher, the
     * poll and the visibility event all ask for the same screen; only one run
     * per channel may spawn, and only the newest generation may paint.
     */
    private _rowsRefresh = new RefreshScheduler<RowsRefreshArgs>(0);
    private _divergenceRefresh = new RefreshScheduler<{ force: boolean }>(
        REFRESH_REUSE_MS,
        // Arrows are one answer with two strengths: a later cached request must
        // not downgrade the forced refresh that is still waiting its turn.
        (prev, next) => ({ force: prev.force || next.force }),
        // ...and a fresh-data request cannot be answered by the cached query
        // already in flight for the same scope. It gets its own follow-up run.
        (running, next) => next.force && !running.force
    );
    private _branchesRefresh = new RefreshScheduler<boolean>(REFRESH_REUSE_MS);
    /** The window above a rooted commit has unloaded rows left. */
    private _hasMoreAbove = false;
    private _loadingMoreAbove = false;
    /** Startup prefetch still running; a first load waits for it instead of re-spawning. */
    private _prefetchTask: Promise<void> | undefined;
    private _pendingReflog: { scope: string; entries: ReflogEntry[] | null } | undefined;
    private _filters: LogFilters = {};
    private _loaded = 0;
    private _hasMore = false;
    private _loadingMore = false;
    /** Rows fetched but not yet handed to the webview; served oldest first. */
    private _pendingCommits: GraphCommit[] = [];
    /** The last window came back short, so the stream end is in the buffer. */
    private _streamExhausted = false;
    private _loadedHashes = new Set<string>();
    private _branchCheckTimer: NodeJS.Timeout | undefined;
    private _autoFetchTimer: NodeJS.Timeout | undefined;
    private _autoFetchDelay: NodeJS.Timeout | undefined;
    private _autoFetching = false;
    private _headWatcher: fs.FSWatcher | undefined;
    private _headDebounce: NodeJS.Timeout | undefined;
    private _operationDebounce: NodeJS.Timeout | undefined;
    private _lastKnownBranch: string | undefined;
    // Tip of the rev the middle list is showing; a change means history moved
    // outside this extension and the commit rows have to follow.
    private _lastKnownTip: string | undefined;
    /**
     * The last full `setData` payload and the scope it answered. Hiding a
     * WebviewView destroys its DOM, so a re-show must paint again — but when
     * the scope is unchanged the rows can be replayed from here instead of
     * running `_collect` (git log + refs + a loading spinner) a second time.
     */
    private _lastPaint: { payload: GraphPayload; signature: string } | undefined;
    // Contents of refs/stash ('' when the repo has none); a change means a stash
    // was created, applied or dropped outside this extension.
    private _lastStashSignature: string | undefined;
    private _lastWorktreeSignature: string | undefined;
    private _skipBranchCheckUntil: number = 0; // Timestamp until which to skip branch checks
    private _webviewReady = false;
    /** When the current webview was (re)resolved; its own load covers that show. */
    private _resolvedAt = 0;
    /** Initial history load is also the payload for a visibility event during startup. */
    private _initialCommitLoadInProgress = false;
    /** Screen messages held until the webview script reports 'ready'. */
    private _pendingScreen = new Map<ExtToWebviewMessage['command'], ExtToWebviewMessage>();
    // Last known in-progress operation; also the value replayed on the 'ready'
    // handshake, and the baseline the auto re-check compares against.
    private _lastInProgress: OperationKind | null = null;
    // Last computed panel state; buffered until the webview reports 'ready'
    private _repoState: RepoUiState | undefined;
    private _repoPendingFiles: number | undefined;
    private _memento: vscode.Memento;
    private _pendingViewState: PersistedViewState | undefined;
    private _viewStateTimer: NodeJS.Timeout | undefined;
    /** Keyed list of starred branches, one entry per repository of the workspace. */
    private static readonly FAVORITES_KEY = 'idea-git.favoriteBranches';
    private _favorites: FavoriteStore;
    /**
     * The first page the panel last painted (see firstPageStore). One entry per
     * workspace, the same way the branch cache keeps one: the payload carries the
     * repoPath and the tip it belongs to, and is ignored when either disagrees.
     */
    private static readonly FIRST_PAGE_KEY = 'idea-git.firstPageCache';
    /**
     * Whether the panel was visible when this workspace last closed. Running the
     * whole first-page query while the workbench is still starting competes with
     * the editor for the same cores, and a panel nobody opened is not slow for
     * anyone — so an unseen panel defers the query to just after startup.
     */
    private static readonly PANEL_VISIBLE_KEY = 'idea-git.panelVisible';
    private _prefetchDelay: NodeJS.Timeout | undefined;
    /** The rows on screen are the remembered page; see _takeSnapshotPaint(). */
    private _rowsPaintedFromSnapshot = false;
    // Theme folder currently granted to the webview (undefined = none)
    private _grantedThemeRoot: string | undefined;

    constructor(gitService: GitService, extensionUri: vscode.Uri, memento: vscode.Memento) {
        this._gitService = gitService;
        this._extensionUri = extensionUri;
        this._memento = memento;
        this._favorites = normalizeFavoriteStore(memento.get(GraphViewProvider.FAVORITES_KEY));
    }

    /** Type-checked postMessage; screen messages wait for the 'ready' handshake. */
    private _post(msg: ExtToWebviewMessage): void {
        if (!this._webviewReady) {
            if (SCREEN_COMMANDS.has(msg.command)) {
                // Re-insert so the newest value is the last one replayed.
                this._pendingScreen.delete(msg.command);
                this._pendingScreen.set(msg.command, msg);
            }
            return;
        }
        void this._view?.webview.postMessage(msg);
    }

    /** Replay everything that was painted while the webview could not receive it. */
    private _flushScreen(): void {
        if (this._pendingScreen.size === 0) {return;}
        const queued = [...this._pendingScreen.values()];
        this._pendingScreen.clear();
        for (const msg of queued) {void this._view?.webview.postMessage(msg);}
    }

    /** Media plus the active file-icon theme folder, so the webview may load their assets. */
    private _webviewOptions(themeRoot: vscode.Uri | undefined): vscode.WebviewOptions {
        const roots = [vscode.Uri.joinPath(this._extensionUri, 'media')];
        if (themeRoot) {roots.push(themeRoot);}
        return { enableScripts: true, localResourceRoots: roots };
    }

    /**
     * Rewriting webview options rebuilds its resource loader, so this only happens on
     * first resolve or when the theme folder actually moved.
     */
    private _applyWebviewOptions(webview: vscode.Webview, force: boolean): void {
        const themeRoot = iconThemeResourceRoot();
        const rootPath = themeRoot?.fsPath;
        if (!force && rootPath === this._grantedThemeRoot) {return;}
        webview.options = this._webviewOptions(themeRoot);
        this._grantedThemeRoot = rootPath;
    }

    private _postFileIconTheme(): void {
        const webview = this._view?.webview;
        if (!webview) {return;}
        try {
            this._applyWebviewOptions(webview, false);
            const pack = getFileIconPack(absolute => webview.asWebviewUri(vscode.Uri.file(absolute)).toString());
            this._post({ command: 'setFileIconTheme', pack });
        } catch (error) {
            // Icons are decoration: an unreadable theme must never take the panel down.
            logger.warn('[GitCharm] file icon theme unavailable:', error);
            this._post({ command: 'setFileIconTheme' });
        }
    }

    /** Re-resolve the file-icon theme after workbench.iconTheme or the colour theme changed. */
    refreshFileIconTheme(): void {
        invalidateFileIconCache();
        if (this._webviewReady) {this._postFileIconTheme();}
    }

    /**
     * Focus the GitCharm panel and select a specific commit in the middle of the
     * list — what the blame hover's "view this commit" link asks for. The list is
     * rooted at that commit, so it lands with its newer commits above and its
     * history below, and both directions scroll. `file` is the path the blame
     * came from; the panel selects that row in the changed-files list once the
     * commit's detail arrives, and `opts` carries what the blaming surface knows
     * and the panel cannot guess: the repository the commit belongs to, and the
     * lines the annotation covered.
     */
    revealCommit(hash: string, file?: string, opts?: RevealOptions): void {
        vscode.commands.executeCommand('idea-git.mainView.focus');
        const repoPath = this._revealRepository(opts?.repoPath);
        const current = this._gitService.repositoryPath;
        if (repoPath && current && repositoryKey(current) !== repositoryKey(repoPath)) {
            // A linked worktree or a second folder of the workspace owns this
            // commit. Showing the panel's own repository and then reporting the
            // hash as missing would read as a broken jump, so move first.
            void this._switchAndReveal(hash, file, repoPath, opts);
            return;
        }
        // Rooted before the first await: focusing the view can start its own
        // first load in this very tick, and a page fetched against the branch
        // tip would paint over the reveal and leave the commit off-screen.
        this._setRoot(hash);
        if (!this._view || !this._webviewReady) {
            // A hidden view has destroyed its DOM; the reveal is replayed after
            // the next 'ready' handshake instead of into a dead frame.
            this._pendingReveal = { hash, file, opts };
            return;
        }

        void this._revealFrom(hash, file, opts);
    }

    /**
     * Switch to the repository a reveal came from, then perform the reveal there.
     * `switchRepository` clears any pending reveal by design (it belongs to the
     * previous root), so the request is re-claimed only once it has returned.
     */
    private async _switchAndReveal(hash: string, file: string | undefined, repoPath: string, opts?: RevealOptions): Promise<void> {
        try {
            await this.switchRepository(repoPath);
        } catch (error) {
            logger.warn('[GitCharm] Switching repository for a reveal failed:', error);
        }
        this._setRoot(hash);
        if (!this._view || !this._webviewReady) {
            this._pendingReveal = { hash, file, opts };
            return;
        }
        void this._revealFrom(hash, file, opts);
    }

    /**
     * A reveal may only move the panel to a repository the panel already knows
     * about: `idea-git.revealCommit` is a public command, so the path arriving
     * with it is not ours. `listRepositories()` is the switcher's own inventory.
     */
    private _revealRepository(repoPath: string | undefined): string | undefined {
        if (!repoPath) {return undefined;}
        return this._gitService.listRepositories()
            .some(repo => repositoryKey(repo.path) === repositoryKey(repoPath))
            ? repoPath
            : undefined;
    }

    /** Root the list at `rev`, under the scope currently shown. */
    private _setRoot(rev: string): void {
        // The rows about to be shown are an answer about one commit, not the
        // re-verified page the snapshot painted, so the paint credit is spent.
        this._rowsPaintedFromSnapshot = false;
        this._revRoot = { rev, branch: this._branch, up: this._rootUpScope(rev), above: 0, after: 0 };
    }

    /**
     * Which ref the rows *above* a revealed commit are walked from. They have to
     * be that commit's own descendants, so the ref must contain it — and the
     * scope the panel happens to be on is a perfectly ordinary way of not
     * containing it: blame reports commits for the checked-out branch while the
     * list may be pointed at another one, or at 「全部分支」. Walking such a scope
     * makes `rev-list <scope> --not <commit>` answer with the whole of it, so
     * every row above the commit belongs to a different line of history
     * (measured: revealing the tip of v0.1.7/conflict-orientation-hint while the
     * panel sat on HEAD answered 33, and those 33 were HEAD's own commits).
     *
     * So: the branch the panel is showing, else the checked-out branch, else the
     * first branch that does contain it. Nothing only when no branch contains it
     * — a tag-only or dangling commit — and then the list has nothing above it,
     * which is the truth. The panel's own scope is kept for the older-git path
     * where the containing scan is unavailable, so a failed probe never takes
     * away rows the user scrolled up to see.
     */
    private async _rootUpScope(rev: string): Promise<string | undefined> {
        try {
            const candidates: string[] = [];
            if (this._branch) {candidates.push(this._branch);}
            const current = await this._gitService.getCurrentBranch();
            if (current && current !== this._branch) {candidates.push(current);}
            for (const candidate of candidates) {
                if (await this._gitService.isAncestorOf(rev, candidate)) {return candidate;}
            }
            const containing = await this._gitService.getBranchesContaining(rev);
            return containing ? containing[0] : this._branch;
        } catch (error) {
            logger.debug(`[GitCharm] up-scope probe failed for ${rev.substring(0, 12)}: ${formatGitError(error)}`);
            return this._branch;
        }
    }

    /**
     * Re-root the history query at the commit and select it, so the list reads
     * "what came after it / it / what led to it". Showing the single commit on its
     * own left a one-row panel with no context, and a commit outside the loaded
     * page could not be scrolled to in the first place.
     */
    private async _revealFrom(targetHash: string, file?: string, opts?: RevealOptions): Promise<void> {
        // Claim the paint before the query: a reload already in flight would
        // otherwise be allowed to land on top of the rooted list.
        const ticket = ++this._dataTicket;
        try {
            // Existence is probed on its own because the panel's filters would
            // otherwise hide a commit the user is plainly looking at.
            const probe = await this._gitService.getCommitGraphData({
                limit: 1,
                filters: { text: targetHash.substring(0, 12) },
                force: true
            });
            if (probe.commits.length === 0 || probe.commits[0].hash !== targetHash) {
                this._dropReveal(targetHash);
                vscode.window.showInformationMessage(t('view.commitNotFound', { hash: targetHash.substring(0, 12) }));
                return;
            }

            // Re-root only when the scope moved since revealCommit claimed it:
            // `_collect` below re-seeds `above`/`after` either way, and building a
            // second root would run the up-scope probe twice.
            if (!this._revRoot || this._revRoot.rev !== targetHash || this._revRoot.branch !== this._branch) {
                this._setRoot(targetHash);
            }
            // Before the query, so the rows, the tree highlight and the poll
            // baseline are all computed against the scope actually being shown.
            await this._adoptRevealScope();
            const payload = await this._collect(true, ticket);
            if (!payload) {return;}
            const lines = revealLines(opts);
            this._post({ command: 'setData', ...payload });
            this._post({
                command: 'revealCommit',
                hash: targetHash,
                file,
                startLine: lines?.start,
                endLine: lines?.end
            });
        } catch (error) {
            this._dropReveal(targetHash);
            vscode.window.showErrorMessage(t('view.findCommitFailed', { error: formatGitError(error) }));
        }
    }

    /**
     * Put the branch tree on the history the revealed rows belong to.
     *
     * The panel keeps its own scope across a reveal, which is exactly what reads
     * as "jumped somewhere and the left tree says something else": blame reports
     * the checked-out branch while the list was pointed at another one or at
     * 「全部分支」, and `_rootUpScope` has already worked out which ref those rows
     * came from. Adopting it makes the highlight, the upward paging and the next
     * tip poll all agree with what is on screen.
     *
     * Nothing is adopted when the resolved ref is the current scope (the usual
     * case), a ref that no longer resolves, or nothing at all — a tag-only commit
     * has no branch to name, and inventing one would be a lie.
     */
    private async _adoptRevealScope(): Promise<void> {
        const root = this._revRoot;
        if (!root) {return;}
        const up = await root.up;
        if (!up || up === this._branch || !this._branchExists(up)) {return;}
        logger.debug(`[GitCharm] Reveal moves the list scope from ${this._branch || 'all branches'} to ${up}`);
        this._branch = up;
        // The root carries the scope it was built for; `_isRootedList()` compares
        // them, so a root left naming the previous branch would silently degrade
        // to a branch-tip list the moment the scope moved.
        this._revRoot = { ...root, branch: up };
    }

    /**
     * A reveal that turned out to be impossible: the list was already pointed at
     * that commit, so put it back on the branch and repaint.
     */
    private _dropReveal(targetHash: string): void {
        if (this._revRoot && this._revRoot.rev !== targetHash) {return;}
        this._revRoot = undefined;
        this._hasMoreAbove = false;
        void this._reload(true);
    }
    
    /**
     * Show the reflog dialog in the panel. The webview renders the rows and their
     * context menu reuses the commit actions, so this is a data hand-off only.
     * Focus first: the palette command works with the panel hidden, and the view
     * only exists once it has been shown — hence the same pending/flush dance as
     * revealCommit for a webview that has not reported `ready` yet.
     */
    showReflog(scope: string, entries: ReflogEntry[] | null): void {
        void vscode.commands.executeCommand('idea-git.mainView.focus');
        if (!this._view || !this._webviewReady) {
            this._pendingReflog = { scope, entries };
            return;
        }
        this._post({ command: 'showReflog', scope, entries });
    }

    /**
     * Re-query the repository (current branch included) and repaint the webview.
     */
    refresh(force: boolean = true): void {
        void this._reload(force);
    }

    /**
     * Load what the first panel render needs while the panel is still closed.
     * VS Code creates the view lazily, so without this the first open pays for
     * `git log`, the branch list and HEAD after the user is already looking at a
     * skeleton. The page is taken from `_firstPageRows` — the very call the first
     * open makes — because anything else drifts out of agreement with it and the
     * open stops being a cache hit. A static test pins that.
     */
    prefetchFirstPage(): void {
        if (!vscode.workspace.getConfiguration('idea-git').get<boolean>('prefetchOnStartup', true)) {return;}
        if (!this._gitService.repositoryPath || this._prefetchTask || this._prefetchDelay) {return;}

        // The workbench restores the last layout, so a panel that was closed when
        // the window last quit is likely closed again — and then these spawns run
        // next to the editor's own startup work for nobody who is looking. Opening
        // the view cancels the wait and fires immediately.
        const endedHidden = this._memento.get<boolean>(GraphViewProvider.PANEL_VISIBLE_KEY) === false;
        if (endedHidden) {
            this._prefetchDelay = setTimeout(() => {
                this._prefetchDelay = undefined;
                this._runStartupPrefetch();
            }, GraphViewProvider.HIDDEN_PREFETCH_DELAY_MS);
            return;
        }
        this._runStartupPrefetch();
    }

    private _runStartupPrefetch(): void {
        if (!this._gitService.repositoryPath || this._prefetchTask) {return;}

        // The remembered branch is what the view restores, so the warmed graph
        // must be the same one — `_firstPageRows` reads `_branch`, not a parameter.
        // A branch deleted since then leaves the scope at all refs.
        const saved = this._restorableState();
        const remembered = saved?.branch;
        if (remembered && this._gitService.getBranchTipHash(remembered)) {
            this._branch = remembered;
        } else if (!saved) {
            this._branch = this._defaultBranchScope();
        }

        // Kicked off before the guard below exists: `_firstPageRows` waits for
        // `_prefetchTask`, so installing it first would make the task await itself.
        const first = this._firstPageRows(false);
        this._prefetchTask = (async () => {
            try {
                await Promise.all([
                    first,
                    // Warms the refs snapshot the divergence arrows read next.
                    this._gitService.getBranchesWithDetails(false),
                    this._gitService.getHeadHash()
                ]);
            } catch (error) {
                // Best effort: the first open runs the same query and reports failures.
                logger.debug('[GitCharm] Startup prefetch skipped:', error);
            } finally {
                this._prefetchTask = undefined;
            }
        })();
    }

    /**
     * Record whether the panel is on screen, for the next window's startup only:
     * it is what decides whether the prefetch runs straight away or waits. Reading
     * it back as `=== false` means an unrecorded first run behaves as visible.
     */
    private _rememberPanelVisibility(visible: boolean): void {
        void this._memento.update(GraphViewProvider.PANEL_VISIBLE_KEY, visible);
    }

    /**
     * Re-send the stash stack. Stashes never move HEAD, so a full reload would be
     * the wrong tool: the commit list is still accurate, only the tree section is.
     */
    refreshStashes(): void {
        void this._postStashes();
    }

    /**
     * Read the stash stack and hand it to the tree. The signature is recorded with
     * the value that was posted, so the poll below only re-reads when it moves.
     */
    private async _postStashes(): Promise<void> {
        if (!this._view) {return;}
        this._lastStashSignature = this._gitService.getStashRefSignature();
        const stashes = await this._gitService.getStashes();
        this._post({ command: 'setStashes', stashes });
    }

    /**
     * Re-send the worktree list after this extension created or removed one.
     * Worktrees change far less often than refs, so they are re-read whenever
     * the branch tree is refreshed instead of on the 2s poll.
     */
    refreshWorktrees(): void {
        void this._postWorktrees();
    }

    private async _postWorktrees(): Promise<void> {
        if (!this._view) {return;}
        try {
            this._lastWorktreeSignature = this._gitService.getWorktreeSignature();
            this._post({ command: 'setWorktrees', worktrees: await this._gitService.getWorktrees() });
        } catch (error) {
            // The branch list already reports repository failures; repeating the
            // same toast for a section most repositories do not even show is noise.
            logger.debug('[GitCharm] Reading worktrees failed:', error);
        }
    }

    /**
     * The branch tree's two pinned sections. Favorites are the user's own marks;
     * recent branches come from git's HEAD checkout log, so switching a branch in
     * a terminal lands there too. The tree draws only the names it also has a ref
     * for, so a deleted branch leaves the section instead of becoming a row that
     * errors when clicked.
     */
    private _branchMarks(currentBranch: string): { favorites: string[]; recent: string[] } {
        return {
            favorites: favoritesOf(this._favorites, this._gitService.repositoryPath),
            recent: this._gitService.getRecentBranches(currentBranch)
        };
    }

    /**
     * Send the branch lists together with the two pinned sections. Every refresh
     * path must carry all four — a setBranches without them blanks the favorites
     * the user is looking at, and the tree would appear to lose the marks.
     */
    private _postBranchList(details: BranchDetails): void {
        this._post({
            command: 'setBranches',
            local: details.local.map(b => b.name),
            remote: details.remote.map(b => b.name),
            currentBranch: details.current,
            // The first open posts this instead of setData, so the tree learns the
            // scope here — otherwise it would highlight "all branches" over a list
            // that only holds the checked-out branch's commits.
            selectedBranch: this._branch || '',
            ...this._branchMarks(details.current)
        });
    }

    /**
     * Star or un-star a branch. The mark outlives the branch itself: the store
     * keeps the name (so a branch recreated with the same name is favorite again)
     * while the tree hides it until the ref exists.
     */
    private async _toggleFavorite(branch: string): Promise<void> {
        const repoPath = this._gitService.repositoryPath;
        const next = withFavoriteToggled(this._favorites, repoPath, branch);
        this._favorites = next.store;
        await this._memento.update(GraphViewProvider.FAVORITES_KEY, next.store);
        this._post({ command: 'setFavorites', favorites: next.favorites });
    }

    /**
     * Decide what the panel can actually show, then either paint the guidance
     * page or load history. Every git query is skipped while git is missing,
     * the workspace is not a repository, or the repository has no commits —
     * otherwise the user gets a stack of "unknown revision" error toasts
     * instead of an actionable message.
     */
    async refreshRepoState(forceGitProbe: boolean = false): Promise<RepoUiState> {
        const state = await this._computeRepoState(forceGitProbe);
        this._repoState = state;
        this._repoPendingFiles = state === 'emptyRepo'
            ? (await this._gitService.getWorkingTreeSummary().catch(() => undefined))?.files
            : undefined;
        this._postRepoState();

        if (state === 'ready') {
            // The branch remembered in view state may have been deleted since the
            // snapshot; `git log <gone>` would fail with "unknown revision".
            const dropped = this._dropVanishedBranch();
            Promise.all([
                this._loadAndDisplayBranches(dropped),
                this._loadAndDisplayCommits()
            ])
                // Worktrees sit in the same tree as the branches, but reading them
                // is a spawn of its own — it waits its turn behind the two sections
                // the user opened the panel to look at. An add/remove made here is
                // still reported at once, through refreshWorktrees().
                .then(() => this._postWorktrees())
                .catch(error => {
                    vscode.window.showErrorMessage(t('view.loadDataFailed', { error: formatGitError(error) }));
                });
            void this._refreshDivergence();
            return state;
        }

        // No history to show: reset both regions so nothing stale stays on screen
        this._post({ command: 'setBranches', local: [], remote: [], currentBranch: '', favorites: [], recent: [] });
        this._post({ command: 'setStashes', stashes: [] });
        this._post({ command: 'setWorktrees', worktrees: [] });
        this._post({ command: 'setCommits', commits: [], hasMore: false });
        return state;
    }

    /**
     * Show another repository of a multi-folder workspace (the panel switcher,
     * or the palette command).
     *
     * Everything that belonged to the previous root is dropped: branch, selection,
     * in-progress operation and the pending view-state snapshot. Git lets those
     * names repeat across projects, so a borrowed one would read as real data in
     * the wrong repository. The new root opens on its own checked-out branch, the
     * same default a first open uses. The text filters stay put — they are what
     * the user typed, not repository state, and clearing them host-side would
     * leave the input boxes disagreeing with the list they filter.
     */
    async switchRepository(rootPath: string): Promise<void> {
        const current = this._gitService.repositoryPath;
        if (!rootPath || (current && repositoryKey(current) === repositoryKey(rootPath))) {return;}

        this._gitService.selectRepository(rootPath);
        this._branch = this._defaultBranchScope();
        this._lastKnownBranch = undefined;
        this._lastKnownTip = undefined;
        this._lastPaint = undefined;
        this._lastInProgress = null;
        this._skipBranchCheckUntil = 0;
        this._revRoot = undefined;
        this._hasMoreAbove = false;
        this._pendingReveal = undefined;
        this._pendingReflog = undefined;
        this._pendingViewState = undefined;
        // A prefetch that is still waiting out a quiet startup was scheduled for
        // the repository the panel was showing; the reload below loads this one.
        if (this._prefetchDelay) {
            clearTimeout(this._prefetchDelay);
            this._prefetchDelay = undefined;
        }
        // Retract the old repository's state immediately: the watcher below is
        // the only other writer of this row and it now points at a different .git.
        this._post({ command: 'setInProgress', inProgress: null });
        this._stopBranchCheck();
        await this.refreshRepoState(true);
        // Re-arm on the new root: HEAD watch, operation check and auto-fetch all
        // resolve their paths once, so they must not keep the previous repository.
        if (this._repoState === 'ready') {this._startBranchCheck();}
    }

    private async _computeRepoState(forceGitProbe: boolean): Promise<RepoUiState> {
        if (!(await this._gitService.isGitAvailable(forceGitProbe))) {return 'noGit';}
        if (!this._gitService.repositoryPath) {return 'noRepo';}
        try {
            return (await this._gitService.hasAnyCommit()) ? 'ready' : 'emptyRepo';
        } catch (error) {
            logger.debug('[GitCharm] Commit existence probe failed:', error);
            return 'emptyRepo';
        }
    }

    /** Push the buffered state to the webview once it has loaded its script. */
    private _postRepoState(): void {
        if (!this._webviewReady || !this._repoState) {return;}
        const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        this._post({
            command: 'setRepoState',
            state: this._repoState,
            files: this._repoPendingFiles,
            folder: folder ? path.basename(folder) : undefined,
            // The switcher appears on its own as soon as the workspace holds two
            // repositories; with one there is nothing to choose.
            repositories: this._gitService.listRepositories(),
            currentRepository: this._gitService.repositoryPath
        });
    }

    /**
     * Tell the panel which filter produced the rows it is about to show.
     * `_filters` lives here and survives, the input boxes live in a DOM that is
     * destroyed on every hide — so a re-show repaints empty boxes over a list
     * still narrowed by the last search. The user reads that as "refresh ignores
     * my empty search box", which is exactly right: the box stopped describing
     * the list. Buffering this as a screen message means the 'ready' handshake
     * replays it along with the rows it belongs to.
     */
    private _postFilterMirror(): void {
        this._post({ command: 'syncFilters', filters: this._filters });
    }

    /**
     * Optimistically add a branch to the UI before git operation completes.
     * @param branchName The branch name to add
     * @param isCurrent Whether this should be marked as current branch
     */
    addBranchOptimistically(branchName: string, isCurrent: boolean = false): void {
        this._post({ command: 'addBranchOptimistic', branch: branchName, isCurrent });
    }

    /**
     * Optimistically remove a branch from the UI before git operation completes.
     * @param branchName The branch name to remove
     */
    removeBranchOptimistically(branchName: string): void {
        // If we're currently viewing the deleted branch, switch to current branch and reload commits
        if (this._branch === branchName) {
            // Get current branch and switch to it
            this._gitService.getCurrentBranch().then(currentBranch => {
                this._branch = currentBranch || undefined;
                // Reload commits for current branch
                void this._reload(true);
            }).catch(() => {
                // Fallback to all branches if getting current branch fails
                this._branch = undefined;
                void this._reload(true);
            });
        }
        
        this._post({ command: 'removeBranchOptimistic', branch: branchName });
    }

    /**
     * Optimistically rename a branch in the UI before git operation completes.
     * @param oldName Current branch name
     * @param newName New branch name
     */
    renameBranchOptimistically(oldName: string, newName: string): void {
        // Update internal branch reference if we're currently viewing the renamed branch
        if (this._branch === oldName) {
            this._branch = newName;
        }
        // The mark belongs to the branch, not to its old spelling: without this the
        // star silently disappears and the freed name stays in the store, ready to
        // re-mark some future branch that happens to reuse it.
        if (favoritesOf(this._favorites, this._gitService.repositoryPath).includes(oldName)) {
            const renamed = withFavoriteRenamed(this._favorites, this._gitService.repositoryPath, oldName, newName);
            this._favorites = renamed.store;
            void this._memento.update(GraphViewProvider.FAVORITES_KEY, this._favorites);
            this._post({ command: 'setFavorites', favorites: renamed.favorites });
        }

        this._post({ command: 'renameBranchOptimistic', oldName, newName });
    }

    /**
     * Immediately update the current branch highlight without reloading data.
     * This provides instant visual feedback when switching branches.
     */
    updateCurrentBranch(branchName: string): void {
        this._post({ command: 'setCurrentBranch', branch: branchName });
    }

    /**
     * Get the currently selected/displayed branch in the webview.
     * Returns empty string if showing all branches.
     */
    getSelectedBranch(): string {
        return this._branch || '';
    }

    /**
     * Refresh only the branch tree without reloading commits.
     * Used for operations like rename that don't affect commit history.
     */
    refreshBranchesOnly(): void {
        void this._reloadBranchesOnly();
    }

    /**
     * Send cherry-pick resume state to webview after conflict occurs.
     */
    showCherryPickResume(remainingHashes: string[], conflictHash: string): void {
        if (this._view) {
            this._post({ command: 'showCherryPickResume', remainingHashes, conflictHash });
        }
    }

    /**
     * Show a custom theme-aware dialog inside the webview.
     * Returns the selected action or undefined if dismissed.
     */
    showDialog(message: string, actions: string[], type: 'warn' | 'info' | 'error' = 'warn', actionKeys?: string[]): Promise<string | undefined> {
        const view = this._view;
        if (!view) {return Promise.resolve(undefined);}
        // Command palette can run a command whose dialog would land in a hidden
        // view, where the frame (and the dialog with it) does not exist. Ask in a
        // native modal instead: buffering it would wait for a panel the user has
        // no reason to open. Native buttons only return their label, so callers
        // using actionKeys must accept that label as a fallback.
        if (!view.visible) {
            const options: vscode.MessageOptions = { modal: true };
            const ask = (msg: string): Thenable<string | undefined> =>
                type === 'error' ? vscode.window.showErrorMessage(msg, options, ...actions)
                : type === 'info' ? vscode.window.showInformationMessage(msg, options, ...actions)
                : vscode.window.showWarningMessage(msg, options, ...actions);
            return Promise.resolve(ask(message));
        }
        return new Promise((resolve) => {
            const subscriptions: vscode.Disposable[] = [];
            let settled = false;
            const settle = (action?: string) => {
                if (settled) {return;}
                settled = true;
                while (subscriptions.length > 0) {subscriptions.pop()?.dispose();}
                resolve(action);
            };
            subscriptions.push(view.webview.onDidReceiveMessage((msg: WebviewToExtMessage) => {
                if (msg.command === 'dialogAction') {settle(msg.action);}
            }));
            // Hiding the panel destroys the dialog's DOM, so an answer can never
            // arrive — settle then instead of on a clock, which used to leave a
            // dialog on screen whose buttons were already dead.
            subscriptions.push(view.onDidChangeVisibility(() => {
                if (!view.visible) {settle(undefined);}
            }));
            subscriptions.push(view.onDidDispose(() => settle(undefined)));
            this._post({ command: 'showDialog', message, actions, type, actionKeys });
        });
    }

    /**
     * Show a squash message editor dialog with editable multi-line text.
     * Returns the edited message or undefined if cancelled.
     *
     * Squashing a selection with a gap opens this once per group, so a dialog left
     * on screen cannot expire on a clock — the earlier 60s fallback silently threw
     * away what the user was typing and stopped the operation half way through the
     * questions. It settles when the answer arrives or when the frame holding the
     * dialog dies (hiding the panel destroys its DOM, and the squash command must
     * then get its undefined rather than await a promise nobody can resolve).
     */
    showSquashMessageDialog(prompt: string, initialValue: string, placeholder: string): Promise<string | undefined> {
        return new Promise((resolve) => {
            const view = this._view;
            if (!view) {
                resolve(undefined);
                return;
            }
            const subscriptions: vscode.Disposable[] = [];
            let settled = false;
            const settle = (message?: string) => {
                if (settled) {return;}
                settled = true;
                while (subscriptions.length > 0) {subscriptions.pop()?.dispose();}
                resolve(message);
            };
            subscriptions.push(view.webview.onDidReceiveMessage((msg: WebviewToExtMessage) => {
                if (msg.command === 'squashMessageResponse') {
                    settle(msg.message);
                }
            }));
            subscriptions.push(view.onDidChangeVisibility(() => {
                if (!view.visible) {settle(undefined);}
            }));
            subscriptions.push(view.onDidDispose(() => settle(undefined)));
            this._post({ command: 'showSquashMessageDialog', prompt, initialValue, placeholder });
        });
    }

    /**
     * Show the push confirmation dialog for a computed preview. The dialog can
     * switch the target remote; each switch recomputes the preview on the host.
     * Resolves with the action and the preview that was on screen when the user
     * confirmed, or undefined when dismissed.
     */
    showPushDialog(preview: PushPreview): Promise<{ action: string; force?: boolean; preview: PushPreview } | undefined> {
        return new Promise((resolve) => {
            const view = this._view;
            if (!view) {
                resolve(undefined);
                return;
            }
            const subscriptions: vscode.Disposable[] = [];
            let current = preview;
            let previewSeq = 0;
            let settled = false;
            const settle = (result?: { action: string; force?: boolean; preview: PushPreview }) => {
                if (settled) {return;}
                settled = true;
                while (subscriptions.length > 0) {subscriptions.pop()?.dispose();}
                resolve(result);
            };
            const postDialog = (p: PushPreview) => {
                this._post({
                    command: 'showPushDialog',
                    branchName: p.branch,
                    commits: p.commits,
                    remoteExists: p.remoteExists,
                    isFirstPush: p.isFirstPush,
                    remote: p.remote,
                    remotes: p.remotes
                });
            };
            subscriptions.push(view.webview.onDidReceiveMessage((msg: WebviewToExtMessage) => {
                if (msg.command === 'pushDialogAction') {
                    settle({ action: msg.action, force: msg.force, preview: current });
                } else if (msg.command === 'pushDialogRemote') {
                    const seq = ++previewSeq;
                    void (async () => {
                        try {
                            const next = await this._gitService.getPushPreview(current.branch, msg.remote);
                            if (settled || seq !== previewSeq) {return;}
                            current = next;
                            postDialog(next);
                        } catch (error) {
                            if (settled || seq !== previewSeq) {return;}
                            // Re-render the unchanged target: its select was disabled
                            // while this request was in flight.
                            postDialog(current);
                            vscode.window.showErrorMessage(t('push.previewFailed', { error: formatGitError(error) }));
                        }
                    })();
                } else if (msg.command === 'manageRemotes') {
                    const seq = ++previewSeq;
                    void (async () => {
                        await vscode.commands.executeCommand('idea-git.manageRemotes');
                        if (settled || seq !== previewSeq) {return;}
                        try {
                            // The target may have just been removed or renamed; fall
                            // back to the normal resolution instead of previewing a
                            // remote that no longer exists.
                            const stillThere = (await this._gitService.getRemotes())
                                .some(remote => remote.name === current.remote);
                            const next = await this._gitService.getPushPreview(
                                current.branch,
                                stillThere ? current.remote : undefined
                            );
                            if (settled || seq !== previewSeq) {return;}
                            current = next;
                            postDialog(next);
                        } catch (error) {
                            if (settled || seq !== previewSeq) {return;}
                            postDialog(current);
                            vscode.window.showErrorMessage(t('push.previewFailed', { error: formatGitError(error) }));
                        }
                    })();
                } else if (msg.command === 'pushDialogFileDiff') {
                    const base = current.baseRef ?? EMPTY_TREE_HASH;
                    if (msg.hash === ALL_COMMITS_ROW) {
                        void this._openRefFileDiff(base, current.branch, msg.path);
                    } else {
                        void this._openFileDiff(msg.hash, msg.path);
                    }
                } else if (msg.command === 'getPushAllFiles') {
                    const p = current;
                    void (async () => {
                        try {
                            const files = await this._gitService.getDiffFilesBetweenRefs(p.baseRef ?? EMPTY_TREE_HASH, p.branch);
                            this._post({ command: 'pushFilesResponse', hash: ALL_COMMITS_ROW, files });
                        } catch {
                            this._post({ command: 'pushFilesResponse', hash: ALL_COMMITS_ROW, files: [] });
                        }
                    })();
                }
            }));
            // Hiding the view destroys its DOM, taking an open dialog with it.
            // Settle then, or the push command would await a promise nobody can
            // resolve any more. No timeout: a dialog left open is still usable.
            subscriptions.push(view.onDidChangeVisibility(() => {
                if (!view.visible) {settle(undefined);}
            }));
            subscriptions.push(view.onDidDispose(() => settle(undefined)));
            postDialog(preview);
        });
    }

    /**
     * Show the local-vs-remote tag table and resolve with the rows the user
     * chose to act on. An empty array means "nothing selected"; undefined means
     * the dialog was dismissed or the view disappeared under it. Like the push
     * dialog, the listener lives until it settles — a dialog left open stays
     * usable, and losing the view settles it so the command never hangs.
     */
    showTagSyncDialog(remote: string, rows: TagSyncRow[], readOnly = false): Promise<TagSyncDecision[] | undefined> {
        return new Promise((resolve) => {
            const view = this._view;
            if (!view) {
                resolve(undefined);
                return;
            }
            const subscriptions: vscode.Disposable[] = [];
            let settled = false;
            const settle = (items?: TagSyncDecision[]) => {
                if (settled) {return;}
                settled = true;
                while (subscriptions.length > 0) {subscriptions.pop()?.dispose();}
                resolve(items);
            };
            subscriptions.push(view.webview.onDidReceiveMessage((msg: WebviewToExtMessage) => {
                if (msg.command === 'tagSyncConfirm') {settle(msg.items ?? []);}
            }));
            subscriptions.push(view.onDidChangeVisibility(() => {
                if (!view.visible) {settle(undefined);}
            }));
            subscriptions.push(view.onDidDispose(() => settle(undefined)));
            this._post({ command: 'showTagSyncDialog', remote, rows, readOnly });
        });
    }

    /** Show file history dialog */
    async showFileHistory(filePath: string, history: Array<{ hash: string; shortHash: string; author: string; date: string; message: string }>): Promise<void> {
        if (!this._view) {return;}
        this._post({ command: 'showFileHistory', filePath, history });
    }

    /**
     * Show a read-only branch compare dialog: commits the selected branch has
     * that the current branch lacks, per-commit files, and an aggregate
     * "全部差异" row. The reflog's "affected commits" view reuses the whole
     * dialog with `title` set: then `branchName`/`currentBranch` carry the
     * step's two hashes (new/old), which the diff and the per-commit file rows
     * use exactly like branch tips.
     *
     * `baseRef` is the left side of that aggregate diff. A branch comparison
     * passes the two branches' merge base, so only what the compared branch
     * brought in is listed; the reflog view leaves it out and gets the plain
     * old→new diff between its two hashes.
     */
    showCompareDialog(
        branchName: string,
        currentBranch: string,
        commits: Array<{ hash: string; shortHash: string; message: string; author: string; date: string }>,
        title?: string,
        baseRef?: string
    ): void {
        const view = this._view;
        if (!view) {return;}
        const diffBase = baseRef ?? currentBranch;
        const subscriptions: vscode.Disposable[] = [];
        let closed = false;
        const close = () => {
            if (closed) {return;}
            closed = true;
            while (subscriptions.length > 0) {subscriptions.pop()?.dispose();}
        };
        subscriptions.push(view.webview.onDidReceiveMessage((msg: WebviewToExtMessage) => {
            if (msg.command === 'compareDialogClosed') {
                close();
            } else if (msg.command === 'getCompareFiles') {
                void (async () => {
                    try {
                        const files = await this._gitService.getCommitFilesWithStats(msg.hash, false);
                        this._post({
                            command: 'compareFilesResponse',
                            hash: msg.hash,
                            files: files.map(f => ({ path: f.path, status: f.status || '' }))
                        });
                    } catch {
                        this._post({ command: 'compareFilesResponse', hash: msg.hash, files: [] });
                    }
                })();
            } else if (msg.command === 'getCompareAllFiles') {
                void (async () => {
                    try {
                        const files = await this._gitService.getDiffFilesBetweenRefs(diffBase, branchName);
                        this._post({ command: 'compareFilesResponse', hash: ALL_COMMITS_ROW, files });
                    } catch {
                        this._post({ command: 'compareFilesResponse', hash: ALL_COMMITS_ROW, files: [] });
                    }
                })();
            } else if (msg.command === 'compareFileDiff') {
                if (msg.hash === ALL_COMMITS_ROW) {
                    // The base is a merge-base hash; naming the current branch
                    // reads as "what this branch would gain", which is what the
                    // row means.
                    void this._openRefFileDiff(diffBase, branchName, msg.path, baseRef ? currentBranch : undefined);
                } else {
                    void this._openFileDiff(msg.hash, msg.path);
                }
            }
        }));
        // Same lifetime as the dialog itself: closing it, hiding the panel, or
        // disposing the webview ends the listener — never a wall-clock timeout.
        subscriptions.push(view.onDidChangeVisibility(() => {
            if (!view.visible) {close();}
        }));
        subscriptions.push(view.onDidDispose(close));
        this._post({ command: 'showCompareDialog', branchName, currentBranch, commits, title });
    }

    /**
     * Create a git blob URI for diff viewing (matches extension.ts gitBlobUri)
     */
    private _gitBlobUri(ref: string, filePath: string): vscode.Uri {
        return vscode.Uri.from({
            scheme: 'idea-git-diff',
            path: '/' + filePath,
            query: 'ref=' + encodeURIComponent(ref)
        });
    }

    /**
     * IDEA's "Jump to Source": open the file in the working tree, i.e. the
     * checked-out branch's version. It never restores a deleted file and never
     * falls back to the historical blob — for a deleted file the menu entry is
     * disabled instead (see the webview's file context menu).
     */
    private async _openWorkingTreeFile(relativePath: string): Promise<void> {
        const repoPath = this._gitService.repositoryPath;
        if (!repoPath) {return;}
        try {
            const filePath = path.join(repoPath, relativePath);
            await fs.promises.access(filePath);
            await vscode.window.showTextDocument(vscode.Uri.file(filePath), { preview: true });
        } catch (error) {
            // The file disappeared between the menu opening and the click.
            if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
                vscode.window.showWarningMessage(t('file.notOnDisk', { file: relativePath }));
                return;
            }
            vscode.window.showErrorMessage(t('file.jumpToSourceFailed', { error: formatGitError(error) }));
        }
    }

    /**
     * Open the file as it stood at this commit in a read-only editor tab, landed on
     * the first line the commit touched — the "read the old code" path that Jump to
     * Source cannot serve once the file is gone from the working tree.
     *
     * A file *deleted by* this commit has no blob at `hash`; its last content lives
     * in the parent, so open that revision instead and anchor on the old-side line.
     * Binary files get the same one-line refusal as the editor diff rather than a
     * tab of undecodable bytes.
     */
    private async _openRevisionAtChange(hash: string, relativePath: string): Promise<void> {
        try {
            const base = await this._gitService.getDiffBase(hash);
            const preview = await this._gitService.getFileDiffPreview(base, hash, relativePath);
            if (preview.binary) {
                vscode.window.showInformationMessage(t('file.binaryDiff', { path: relativePath }));
                return;
            }
            const existsAtCommit = await this._gitService.blobExists(hash, relativePath);
            const ref = existsAtCommit ? hash : base;
            const line = existsAtCommit ? preview.firstChangedLine : preview.firstChangedOldLine;
            const uri = GitBlobFileSystemProvider.uri(ref, relativePath);
            const pos = new vscode.Position(Math.max(0, line - 1), 0);
            await vscode.window.showTextDocument(uri, {
                preview: false,
                selection: new vscode.Range(pos, pos)
            });
        } catch (error) {
            vscode.window.showErrorMessage(t('file.openRevisionFailed', { error: formatGitError(error) }));
        }
    }

    /**
     * Which of these changed paths still exist on disk. The file menu greys out
     * "jump to source" for the rest: there is no working-tree file to open, and
     * silently doing nothing (or resurrecting a history version) is not an answer.
     */
    private async _existingWorkingPaths(files: FileStat[]): Promise<string[]> {
        const repoPath = this._gitService.repositoryPath;
        if (!repoPath || files.length === 0) {return [];}
        const checks = await Promise.all(files.map(async f => {
            try {
                await fs.promises.access(path.join(repoPath, f.path));
                return f.path;
            } catch {
                return undefined;
            }
        }));
        return checks.filter((p): p is string => p !== undefined);
    }

    /**
     * Diff a file across a group of selected commits: the right side is the newest
     * commit's version, the left side the state before the oldest one, so every
     * commit in the group shows up as a change instead of only the last-clicked one.
     *
     * "Newest" and "oldest" come from history order, not from author dates — see
     * `GitService.orderCommitsByHistory` for the measured case where the two
     * disagree. A two-pane diff can only hold two versions of a file, so whatever
     * the commits in between changed is inside the comparison as well.
     */
    private async _openCommitGroupFileDiff(hashes: string[], relativePath: string): Promise<void> {
        try {
            const ordered = await this._gitService.orderCommitsByHistory(hashes);
            const newest = ordered[0];
            const oldest = ordered[ordered.length - 1];
            const oldestDetail = await this._gitService.getCommitDetail(oldest);
            const title = `${relativePath} (${oldestDetail.shortHash}^ ↔ ${newest.substring(0, 7)})`;
            const baseRef = await this._gitService.getDiffBase(oldest);
            await openEditorDiff(this._gitService, baseRef, newest, relativePath, title);
        } catch (error) {
            vscode.window.showErrorMessage(t('view.openDiffFailed', { error: formatGitError(error) }));
        }
    }

    /**
     * One file's diff for the panel's inline preview. For a commit the endpoints
     * are the pair the editor diff uses on double-click — first parent against
     * the commit, the empty tree for the initial commit — and a stash is bracketed
     * by its own first parent, so both surfaces describe the same change.
     */
    private async _postFilePreview(message: {
        hash?: string;
        hashes?: string[];
        stash?: number;
        path: string;
    }): Promise<void> {
        const { hash, hashes, stash, path } = message;
        if (!path) {return;}
        try {
            let baseRef: string;
            let targetRef: string;
            if (typeof stash === 'number') {
                ({ baseRef, targetRef } = await this._gitService.getStashDiffRefs(stash, path));
            } else {
                if (!hash) {return;}
                baseRef = await this._gitService.getDiffBase(hash);
                targetRef = hash;
                if (hashes && hashes.length > 1) {
                    // A group is compared oldest-to-newest, so the endpoints come from
                    // history order rather than the order the rows were clicked in.
                    const ordered = await this._gitService.orderCommitsByHistory(hashes);
                    targetRef = ordered[0];
                    baseRef = await this._gitService.getDiffBase(ordered[ordered.length - 1]);
                }
            }
            const diff = await this._gitService.getFileDiffPreview(baseRef, targetRef, path);
            this._post({
                command: 'filePreviewResponse',
                hash, stash, path,
                lines: diff.lines,
                truncated: diff.truncated,
                binary: diff.binary,
                empty: diff.empty
            });
        } catch (error) {
            if (isGitCommandCancelled(error)) {
                this._post({ command: 'queryCancelled', kind: 'preview', hash, stash, path });
                return;
            }
            logger.error('[GitCharm] Inline diff preview failed:', error);
            this._post({
                command: 'filePreviewResponse',
                hash, stash, path,
                lines: [],
                truncated: false,
                binary: false,
                empty: false,
                error: formatGitError(error)
            });
        }
    }

    private async _openFileDiff(hash: string, path: string): Promise<void> {
        try {
            const title = `${path} (${hash.substring(0, 7)})`;
            // The same pair of endpoints the panel's inline preview uses: the first
            // parent, or the empty tree for the initial commit. Spelling it `hash^`
            // instead is a fatal error on a root commit, and the content provider
            // answers an error with an empty side — so the diff silently lost its
            // left half exactly where a first commit has all of its content added.
            const baseRef = await this._gitService.getDiffBase(hash);
            await openEditorDiff(this._gitService, baseRef, hash, path, title);
        } catch (err) {
            vscode.window.showErrorMessage(t('view.openDiffFailed', { error: formatGitError(err) }));
        }
    }

    /** The editor twin of a stash's inline preview: same endpoints, own title. */
    private async _openStashFileDiff(index: number, path: string): Promise<void> {
        try {
            const { baseRef, targetRef } = await this._gitService.getStashDiffRefs(index, path);
            await openEditorDiff(this._gitService, baseRef, targetRef, path, `${path} (stash@{${index}})`);
        } catch (err) {
            vscode.window.showErrorMessage(t('view.openDiffFailed', { error: formatGitError(err) }));
        }
    }

    /** Diff a file between two refs (branch tips / remote ref), e.g. push preview or branch compare. */
    private async _openRefFileDiff(baseRef: string, targetRef: string, path: string, baseLabel?: string): Promise<void> {
        try {
            const left = baseLabel ?? (baseRef === EMPTY_TREE_HASH ? t('view.emptyRef') : baseRef);
            const title = `${path} (${left} ↔ ${targetRef})`;
            await openEditorDiff(this._gitService, baseRef, targetRef, path, title);
        } catch (err) {
            vscode.window.showErrorMessage(t('view.openDiffFailed', { error: formatGitError(err) }));
        }
    }

    private _guessLanguage(path: string): string {
        const ext = path.split('.').pop()?.toLowerCase() || '';
        const langMap: Record<string, string> = {
            ts: 'typescript', tsx: 'typescriptreact', js: 'javascript', jsx: 'javascriptreact',
            py: 'python', java: 'java', go: 'go', rs: 'rust', c: 'c', cpp: 'cpp', h: 'c',
            css: 'css', scss: 'scss', less: 'less', html: 'html', xml: 'xml', json: 'json',
            md: 'markdown', yaml: 'yaml', yml: 'yaml', sh: 'shellscript', bash: 'shellscript',
            sql: 'sql', txt: 'plaintext'
        };
        return langMap[ext] || 'plaintext';
    }

    async resolveWebviewView(webviewView: vscode.WebviewView) {
        this._view = webviewView;
        this._webviewReady = false;
        this._resolvedAt = Date.now();
        this._pendingScreen.clear();
        this._grantedThemeRoot = undefined;
        this._applyWebviewOptions(webviewView.webview, true);

        webviewView.webview.onDidReceiveMessage(async (message: WebviewToExtMessage) => {
            switch (message.command) {
                case 'selectBranch': {
                    const branch = message.branch || undefined;
                    // Rows can outlive their refs (persisted branch list, external
                    // delete); loading history for one would only produce an
                    // "unknown revision" toast.
                    if (branch && !this._branchExists(branch)) {
                        logger.info(`[GitCharm] Ignoring vanished branch "${branch}"`);
                        this._branch = undefined;
                        vscode.window.setStatusBarMessage(t('view.branchGone', { name: branch }), 5000);
                        await this._withCancellableGitQuery(() => this._reload(true));
                        break;
                    }

                    this._branch = branch;
                    // Clear cherry-pick resume state when switching branches
                    await this._gitService.clearCherryPickResume(this._memento);
                    // Double-clicking the branch already on screen cannot change
                    // the rows: the tip is the same, so `git log` would answer
                    // with the page we already have. Keep the 0.2.5 contract
                    // (refresh ahead/behind) but skip _collect and the full
                    // setData that would clear the selection and detail.
                    const tip = await this._tipOfDisplayedRev();
                    if (this._lastPaint && tip === this._lastKnownTip
                        && this._lastPaint.signature === this._paintSignature(tip)) {
                        // The double-click explicitly asks for fresh arrows;
                        // `_refreshDivergence(true)` drops the reuse window
                        // itself, so a run that just finished cannot answer it.
                        void this._refreshDivergence(true);
                        break;
                    }
                    // A double-click is a scope change: the log must show that
                    // branch, and the ahead/behind arrows must be recomputed even
                    // when the shared refs snapshot is still inside its TTL. The
                    // refresh runs in the background — it never delays the rows.
                    await this._withCancellableGitQuery(() => this._reload(false, false, true));
                    break;
                }
                case 'refresh':
                    await this._withCancellableGitQuery(() => this._reload(true));
                    break;
                case 'showNotification':
                    // Forward notification request from webview
                    if (message.type === 'info') {
                        vscode.window.showInformationMessage(message.message);
                    } else if (message.type === 'error') {
                        vscode.window.showErrorMessage(message.message);
                    } else if (message.type === 'warning') {
                        vscode.window.showWarningMessage(message.message);
                    }
                    break;
                case 'showStatusBarMessage':
                    // Forward status bar message request from webview
                    vscode.window.setStatusBarMessage(message.message, message.timeout || 3000);
                    break;
                case 'setFilters':
                    this._filters = {
                        text: (message.text || '').trim() || undefined,
                        regex: !!message.regex,
                        caseSensitive: !!message.caseSensitive,
                        author: (message.author || '').trim() || undefined,
                        from: message.from || undefined,
                        to: message.to || undefined,
                        path: (message.path || '').trim() || undefined
                    };
                    // Rows only: a filter changes which commits answer, not what
                    // the repository is, so the tree and its arrows stay as they
                    // are instead of being re-read on every Enter. A repeated
                    // word is already a graph-cache hit (0 spawn); the rows
                    // channel merges calls that arrive while one is running.
                    await this._withCancellableGitQuery(() => this._reloadRows());
                    break;
                case 'loadMore':
                    await this._withCancellableGitQuery(
                        () => this._loadMore(),
                        () => this._post({ command: 'loadMoreFailed' })
                    );
                    break;
                case 'loadMoreUp':
                    await this._withCancellableGitQuery(
                        () => this._loadMoreUp(),
                        () => this._post({ command: 'loadMoreUpFailed' })
                    );
                    break;
                case 'leaveReveal':
                    // The banner's way out. `_reload` drops the rooting itself;
                    // keepSelected means the commit the user was reading stays
                    // selected when it is still on the first page of the branch.
                    await this._withCancellableGitQuery(() => this._reload(false, true));
                    break;
                case 'reflogScope': {
                    // The dialog's toggle. Unlike the initial open, an empty scope
                    // still has to reach the webview: the dialog is already on
                    // screen and must say "nothing here" in place instead of
                    // vanishing, which would look like the toggle closed it. A
                    // failed read passes through as `null` for the same reason —
                    // in place, but saying "failed" rather than "nothing".
                    const scope = message.scope;
                    if (!scope) { break; }
                    await this._withCancellableGitQuery(
                        async () => {
                            const entries = await this._gitService.getReflog(scope);
                            this.showReflog(scope, entries);
                        },
                        () => this._post({ command: 'queryCancelled', kind: 'reflog', scope })
                    );
                    break;
                }
                case 'selectCommit':
                    this._postLoading('detail', true);
                    try {
                        const result = await this._withCancellableGitQuery(() => Promise.all([
                            this._gitService.getCommitDetail(message.hash, !!message.force),
                            this._gitService.getCommitFilesWithStats(message.hash, !!message.force)
                        ]));
                        if (!result) {
                            this._post({ command: 'queryCancelled', kind: 'detail', hashes: [message.hash] });
                            break;
                        }
                        const [commit, files] = result;
                        this._post({
                            command: 'setDetail',
                            commit,
                            files,
                            existingPaths: await this._existingWorkingPaths(files)
                        });
                    } catch (error) {
                        if (!isGitCommandCancelled(error)) {
                            vscode.window.showErrorMessage(t('view.loadDetailFailed', { error: formatGitError(error) }));
                        }
                    } finally {
                        this._postLoading('detail', false);
                    }
                    break;
                case 'tagSyncCommit':
                    // Same detail UI as a selected row, but the log selection
                    // stays where it is: `origin` tells the webview to accept
                    // the payload without a matching selected hash.
                    this._postLoading('detail', true);
                    try {
                        const result = await this._withCancellableGitQuery(() => Promise.all([
                            this._gitService.getCommitDetail(message.hash),
                            this._gitService.getCommitFilesWithStats(message.hash)
                        ]));
                        if (!result) {break;}
                        const [commit, files] = result;
                        this._post({
                            command: 'setDetail',
                            origin: 'tagSync',
                            commit,
                            files,
                            existingPaths: await this._existingWorkingPaths(files)
                        });
                    } catch (error) {
                        if (isGitCommandCancelled(error)) {break;}
                        // A remote-only tag can point at a commit that was never
                        // fetched; "bad object" is the expected answer there, not
                        // a broken repository, so it gets its own next step.
                        const text = error instanceof Error ? error.message : String(error);
                        if (/bad object|unknown revision|not a valid object/i.test(text)) {
                            vscode.window.showWarningMessage(t('tag.commitNotLocal'));
                        } else {
                            vscode.window.showErrorMessage(t('view.loadDetailFailed', { error: formatGitError(error) }));
                        }
                    } finally {
                        this._postLoading('detail', false);
                    }
                    break;
                case 'selectCommits':
                    // Handle multi-select commits
                    this._postLoading('multiCommits', true);
                    try {
                        const hashes = [...new Set(message.hashes || [])];
                        if (hashes.length === 0) {
                            this._post({ command: 'multiCommitsResponse', commits: [], files: [] });
                            break;
                        }
                        
                        // Oldest → newest by history order, never by author date: the
                        // merged file status is the net effect in that order, and the
                        // webview lists the commits the same way. See
                        // GitService.orderCommitsByHistory for the case where the two
                        // disagree. The order the user clicked rows in decides neither.
                        // One process for all file lists; details come from the
                        // log rows already in the commit index, not one `show`
                        // per hash. This used to be three spawns per commit.
                        const result = await this._withCancellableGitQuery(() => Promise.all([
                            this._gitService.orderCommitsByHistory(hashes)
                                .then(newestFirst => newestFirst.reverse()),
                            Promise.all(hashes.map(async hash => [
                                hash,
                                await this._gitService.getCommitDetail(hash)
                            ] as const)),
                            this._gitService.getCommitFilesWithStatsBatch(hashes)
                        ]));
                        if (!result) {
                            this._post({ command: 'queryCancelled', kind: 'detail', hashes });
                            break;
                        }
                        const [ordered, detailEntries, filesByHash] = result;
                        const detailsByHash = new Map(detailEntries);
                        const commits = ordered.map(hash => detailsByHash.get(hash)!);
                        const files = mergeCommitFileStats(ordered.map(hash => filesByHash.get(hash) ?? []));

                        this._post({
                            command: 'multiCommitsResponse',
                            commits,
                            files,
                            existingPaths: await this._existingWorkingPaths(files)
                        });
                    } catch (error) {
                        if (!isGitCommandCancelled(error)) {
                            vscode.window.showErrorMessage(t('view.loadDataFailed', { error: formatGitError(error) }));
                        }
                    } finally {
                        this._postLoading('multiCommits', false);
                    }
                    break;
                case 'selectStash':
                    // Reading a stash is a view action: nothing in the worktree is
                    // touched, so the panel can show the files before applying it.
                    try {
                        const files = await this._gitService.getStashFiles(message.index);
                        this._post({ command: 'setStashDetail', index: message.index, files });
                    } catch (error) {
                        logger.error('[GitCharm] Reading stash files failed:', error);
                        this._post({
                            command: 'setStashDetail',
                            index: message.index,
                            files: [],
                            error: formatGitError(error)
                        });
                    }
                    break;
                case 'filePreview':
                    await this._withCancellableGitQuery(() => this._postFilePreview(message));
                    break;
                case 'refreshBranches':
                    await this._withCancellableGitQuery(() => this._refreshBranchesOnly());
                    break;
                case 'initRepository':
                    await vscode.commands.executeCommand('idea-git.initRepository');
                    break;
                case 'recheckRepository':
                    await this.refreshRepoState(true);
                    break;
                case 'selectRepository':
                    await this.switchRepository(message.path);
                    break;
                case 'openScmView':
                    await vscode.commands.executeCommand('workbench.view.scm');
                    break;
                case 'ready':
                    this._webviewReady = true;
                    // First, whatever the host already painted while the script was
                    // still booting; then the authoritative repository state.
                    this._flushScreen();
                    this._postRepoState();
                    if (this._lastInProgress) {
                        this._post({ command: 'setInProgress', inProgress: this._lastInProgress });
                    }
                    {
                        // Restore persisted view state (selection, scroll, folds) within the session TTL
                        const saved = this._restorableState();
                        if (saved) {
                            this._post({ command: 'restoreViewState', state: saved });
                        }
                    }
                    {
                        // Restore cherry-pick resume state if valid and conflicts are resolved
                        const resumeState = this._gitService.loadCherryPickResume(this._memento);
                        if (resumeState && resumeState.remainingHashes.length > 0) {
                            // Only show resume button when conflicts are resolved (no CHERRY_PICK_HEAD)
                            if (!this._gitService.hasCherryPickHead()) {
                                this._post({
                                    command: 'showCherryPickResume',
                                    remainingHashes: resumeState.remainingHashes,
                                    conflictHash: resumeState.conflictHash
                                });
                            }
                        }
                    }
                    if (this._pendingReveal) {
                        const pending = this._pendingReveal;
                        this._pendingReveal = undefined;
                        void this._revealFrom(pending.hash, pending.file, pending.opts);
                    }
                    if (this._pendingReflog) {
                        const pending = this._pendingReflog;
                        this._pendingReflog = undefined;
                        this._post({ command: 'showReflog', scope: pending.scope, entries: pending.entries });
                    }
                    {
                        // Reading the icon theme JSON is synchronous work on the host, so it
                        // goes after everything the panel needs to show its data.
                        setTimeout(() => this._postFileIconTheme(), 0);
                    }
                    break;
                case 'saveViewState':
                    this._pendingViewState = message.state;
                    if (this._viewStateTimer) {clearTimeout(this._viewStateTimer);}
                    this._viewStateTimer = setTimeout(() => this._flushViewState(), 400);
                    break;
                case 'refreshFiles': {
                    const hash = message.hash;
                    if (!hash) {break;}
                    this._postLoading('detail', true);
                    try {
                        const result = await this._withCancellableGitQuery(() => Promise.all([
                            this._gitService.getCommitDetail(hash, true),
                            this._gitService.getCommitFilesWithStats(hash, true)
                        ]));
                        if (!result) {break;}
                        const [commit, files] = result;
                        this._post({
                            command: 'setDetail',
                            commit,
                            files,
                            existingPaths: await this._existingWorkingPaths(files)
                        });
                    } catch (error) {
                        if (!isGitCommandCancelled(error)) {
                            vscode.window.showErrorMessage(t('view.refreshFilesFailed', { error: formatGitError(error) }));
                        }
                    } finally {
                        this._postLoading('detail', false);
                    }
                    break;
                }
                case 'action':
                    await this._runAction(message);
                    break;
                case 'getCommitFilesForPush': {
                    const hash = message.hash;
                    if (!hash) {break;}
                    try {
                        const files = await this._gitService.getCommitFilesWithStats(hash, false);
                        const simpleFiles = files.map(f => ({ path: f.path, status: f.status || '' }));
                        this._post({ command: 'pushFilesResponse', hash, files: simpleFiles });
                    } catch {
                        this._post({ command: 'pushFilesResponse', hash, files: [] });
                    }
                    break;
                }
            }
        });

        // Step 1: Show skeleton UI immediately (no git commands)
        webviewView.webview.html = this._getSkeletonHtml();
        
        // Step 1.5: Idle-state check only looks at state files (pure filesystem).
        // `getInProgressOperation()` would spawn `ls-files -u` on every open just
        // to confirm there is nothing to see; the poll escalates to it once a
        // state file appears. Delivered to the webview when it reports 'ready'.
        this._lastInProgress = this._gitService.detectOperationFromFiles() ?? null;

        // Step 2: Restore the previously viewed branch first so the initial commit
        // load targets it directly (Git Graph-style state restoration), but only
        // when the snapshot is within the session TTL window.
        const savedView = this._restorableState();
        if (savedView?.branch) {
            this._branch = savedView.branch;
        } else if (!savedView) {
            this._branch = this._defaultBranchScope();
        }

        // Step 2.5: paint the remembered first page before any git command runs.
        // The check is a filesystem read, so rows are on screen while the real
        // query below is still in flight; the load that follows revalidates and
        // replaces them.
        void this._paintPersistedFirstPage();

        // The panel is open now, so a prefetch that is still waiting out a quiet
        // startup has no reason left to wait.
        if (this._prefetchDelay) {
            clearTimeout(this._prefetchDelay);
            this._prefetchDelay = undefined;
            this._runStartupPrefetch();
        }
        this._rememberPanelVisibility(webviewView.visible !== false);

        // Step 3: probe git / repository / commits, then load branches AND commits
        // in parallel only when there is history to load.
        void this.refreshRepoState();

        // Re-query (current branch included) every time the panel is shown again
        webviewView.onDidChangeVisibility(() => {
            this._rememberPanelVisibility(!!webviewView.visible);
            if (webviewView.visible) {
                void this._onPanelShown();
            } else {
                this._stopBranchCheck();
                this._flushViewState();
                // Hiding destroys the DOM, so the next show re-runs the script and
                // handshakes again. Anything posted in between must not be fired into
                // the dead frame — treat the panel as not listening and buffer instead.
                // The reload on show regenerates what this drops.
                this._webviewReady = false;
                this._pendingScreen.clear();
                // Git Graph-style hide cleanup: drop heavy per-commit payloads
                // (file stats, details) but keep the lightweight commit index
                this._gitService.releaseHeavyCaches();
            }
        });
    }

    /** Panel became visible: refresh the repository state, then history. */
    private async _onPanelShown(): Promise<void> {
        if (this._repoState === 'ready') {
            // resolveWebviewView starts its own load when the view is (re)created;
            // a visibility event this soon is the same show, not a second one.
            if (Date.now() - this._resolvedAt > GraphViewProvider.SHOW_RELOAD_GRACE_MS) {
                // The initial resolve already started a history load. Its payload
                // is buffered until the new webview is ready, so starting a second
                // forced query here would only duplicate the same git log.
                if (this._initialCommitLoadInProgress) {
                    this._startBranchCheck();
                    return;
                }
                // Hiding disposes the webview, so the payload must be re-sent.
                // Only a moved tip forces a git log; otherwise the cached graph is
                // replayed as-is. The tip is a filesystem read, so the check itself
                // is free, and it also covers the watcher's debounce window where
                // the cache has not been dropped yet.
                const tip = await this._tipOfDisplayedRev();
                // Hiding destroys the webview DOM, so the screen must be painted
                // again on show. When the scope and tip are unchanged, the rows
                // are already in memory: replay them instead of running _collect
                // (git log + refs snapshot + a loading spinner) a second time.
                if (this._lastPaint && tip === this._lastKnownTip
                    && this._lastPaint.signature === this._paintSignature(tip)) {
                    const hasSearchFilter = !!this._filters?.text || !!this._filters?.path;
                    this._post({
                        command: 'setData',
                        ...this._lastPaint.payload,
                        preserveSelection: true,
                        searchContext: hasSearchFilter ? {
                            query: this._filters.text ?? this._filters.path,
                            resultCount: this._lastPaint.payload.commits.length
                        } : undefined
                    });
                    // Arrows live in the rebuilt DOM too. A non-forced read hits
                    // the shared refs snapshot, so this adds no spawn. The old
                    // frame was destroyed, so a just-finished run must not be
                    // reused: its answer was posted into the dead DOM.
                    this._divergenceRefresh.invalidateReuse();
                    void this._refreshDivergence(false);
                } else {
                    void this._reload(!!tip && tip !== this._lastKnownTip);
                }
            }
            this._startBranchCheck();
            return;
        }
        // Guidance is showing — re-probe; refreshRepoState loads history itself
        // as soon as the repository becomes usable.
        const state = await this.refreshRepoState(true);
        if (state === 'ready') {this._startBranchCheck();}
    }

    private _flushViewState(): void {
        if (this._viewStateTimer) {
            clearTimeout(this._viewStateTimer);
            this._viewStateTimer = undefined;
        }
        if (this._pendingViewState) {
            this._pendingViewState.savedAt = Date.now();
            // Stamped host-side: the webview has no business knowing paths, but the
            // snapshot must be traceable to the repository it was taken in.
            this._pendingViewState.repoPath = this._gitService.repositoryPath;
            void this._memento.update('idea-git.viewState', this._pendingViewState);
            this._pendingViewState = undefined;
        }
    }

    /**
     * Read the persisted view state, but only honour it when it was saved within
     * the session TTL window. Expired snapshots are dropped so a reopen after a long
     * absence starts from a clean state instead of a stale branch/selection.
     */
    private _restorableState(): PersistedViewState | undefined {
        const saved = this._memento.get<PersistedViewState>('idea-git.viewState');
        if (!saved) {return undefined;}
        const current = this._gitService.repositoryPath;
        // A snapshot taken in another repository of the same workspace is not a
        // snapshot of this one: drop it instead of selecting a branch or a commit
        // that happens to exist under the same name.
        if (saved.repoPath && current && repositoryKey(saved.repoPath) !== repositoryKey(current)) {
            void this._memento.update('idea-git.viewState', undefined);
            return undefined;
        }
        if (typeof saved.savedAt !== 'number' || Date.now() - saved.savedAt > GraphViewProvider.SESSION_RESTORE_TTL_MS) {
            void this._memento.update('idea-git.viewState', undefined);
            return undefined;
        }
        return saved;
    }

    /**
     * Background fetch ("idea-git.autoFetchMinutes", 0 = off, off by default).
     *
     * Runs only while the panel is visible, alongside the branch watcher: an
     * extension nobody is looking at should not be making network calls. The
     * first tick lands shortly after the panel opens — otherwise turning the
     * setting on would appear to do nothing for a whole interval — and is bounded
     * by the same in-flight guard, so a slow link cannot stack fetches.
     */
    private _startAutoFetch(): void {
        this._stopAutoFetch();
        const minutes = GraphViewProvider._autoFetchMinutes();
        if (minutes <= 0) {return;}

        const delay = setTimeout(() => {
            this._autoFetchDelay = undefined;
            void this._tickAutoFetch();
        }, GraphViewProvider.AUTO_FETCH_FIRST_DELAY_MS);
        this._autoFetchDelay = delay;
        this._autoFetchTimer = setInterval(() => void this._tickAutoFetch(), minutes * 60000);
    }

    private _stopAutoFetch(): void {
        if (this._autoFetchDelay) {
            clearTimeout(this._autoFetchDelay);
            this._autoFetchDelay = undefined;
        }
        if (this._autoFetchTimer) {
            clearInterval(this._autoFetchTimer);
            this._autoFetchTimer = undefined;
        }
    }

    /** Config changed: re-arm, but only if the panel is currently being watched. */
    resyncAutoFetch(): void {
        if (this._headWatcher || this._branchCheckTimer) {this._startAutoFetch();} else {this._stopAutoFetch();}
    }

    private static _autoFetchMinutes(): number {
        const raw = vscode.workspace.getConfiguration('idea-git').get<number>('autoFetchMinutes', 0);
        return Number.isFinite(raw) && raw > 0 ? raw : 0;
    }

    private async _tickAutoFetch(): Promise<void> {
        if (this._autoFetching || this._repoState !== 'ready') {return;}
        const remote = this._gitService.getFetchRemote();
        if (!remote) {return;}
        this._autoFetching = true;
        try {
            await this._gitService.fetchSilent(remote);
            logger.debug(`[GitCharm] Auto-fetch from ${remote} done`);
            // A fetch moves remote refs only: the branch tree and the behind/ahead
            // arrows are what changed. Local history is untouched, so the middle
            // list is deliberately not reloaded. _refreshBranchesOnly already
            // refreshes the arrows; a second explicit call only duplicated it.
            await this._refreshBranchesOnly();
        } catch (error) {
            // Silent by design — offline, no credentials, or a remote that no
            // longer exists must not interrupt the user every few minutes.
            logger.debug('[GitCharm] Auto-fetch skipped:', error);
        } finally {
            this._autoFetching = false;
        }
    }

    /**
     * Watch for external branch switches (VS Code's own Git UI, CLI, other tools).
     *
     * The watch is on the git *directory* with a HEAD filter rather than on HEAD
     * itself: git rewrites HEAD as HEAD.lock + rename, which orphans a file-level
     * watcher after the first switch. The interval runs alongside the watcher for
     * the same reason — a silently dead watcher would otherwise never be noticed,
     * and reading HEAD is a plain file read, so polling costs no subprocess.
     */
    private _startBranchCheck(): void {
        this._stopBranchCheck(); // Clear any existing watcher/timer

        // Record current branch
        this._gitService.getCurrentBranch().then(branch => {
            this._lastKnownBranch = branch;
        });

        const repoPath = this._gitService.repositoryPath;
        const gitDir = repoPath ? resolveGitDir(repoPath) : undefined;
        if (gitDir) {
            try {
                const watcher = fs.watch(gitDir, (_event, filename) => {
                    const name = filename ? filename.toString() : undefined;
                    // An unknown filename is treated as HEAD: some platforms omit it.
                    if (!name || name === 'HEAD') {
                        if (this._headDebounce) {clearTimeout(this._headDebounce);}
                        this._headDebounce = setTimeout(() => void this._checkBranchNow(), 300);
                    }
                    // git deletes MERGE_HEAD / CHERRY_PICK_HEAD / rebase-* when an
                    // operation settles (commit, --continue, --abort) — including when
                    // the user resolves everything in an external terminal. That is the
                    // signal to retract the 继续/终止 row without waiting for a reload.
                    if (name && isOperationStateFile(name)) {
                        if (this._operationDebounce) {clearTimeout(this._operationDebounce);}
                        this._operationDebounce = setTimeout(() => void this._checkOperationState(), 300);
                    }
                });
                this._headWatcher = watcher;
                watcher.on('error', () => {
                    if (this._headWatcher === watcher) {this._headWatcher = undefined;}
                    try { watcher.close(); } catch { /* already closed */ }
                });
            } catch {
                // No watch support on this platform: polling only
            }
        }
        this._startBranchPolling();
        this._startAutoFetch();
    }

    private _startBranchPolling(): void {
        if (this._branchCheckTimer) {return;} // Already polling
        this._branchCheckTimer = setInterval(() => {
            void this._checkBranchNow();
            void this._checkOperationState();
        }, BRANCH_POLL_MS);
    }

    private async _checkBranchNow(): Promise<void> {
        // Skip checks if within cooldown period (e.g., after rename operation)
        if (Date.now() < this._skipBranchCheckUntil) {
            return;
        }

        try {
            const currentBranch = await this._gitService.getCurrentBranch();
            if (currentBranch && currentBranch !== this._lastKnownBranch) {
                logger.info(`[GitCharm] Branch changed externally: ${this._lastKnownBranch} -> ${currentBranch}`);
                this._lastKnownBranch = currentBranch;

                // Update webview with new current branch
                if (this._view) {
                    this._post({ command: 'setCurrentBranch', branch: currentBranch });

                    // Also refresh branches to update highlight
                    void this._reloadBranchesOnly();
                }
            }

            // A moved tip means history changed outside this extension — a terminal
            // commit, the merge commit that lands once conflicts are resolved, an
            // amend/rebase/reset. Reloading here is what makes the list follow suit
            // instead of waiting for a manual refresh. Both reads are file-based.
            const tip = await this._tipOfDisplayedRev();
            if (tip) {
                if (this._lastKnownTip && tip !== this._lastKnownTip) {
                    logger.info(`[GitCharm] History changed externally: ${this._lastKnownTip.slice(0, 8)} -> ${tip.slice(0, 8)}`);
                    this._lastKnownTip = tip;
                    // The action handler already reloaded after its own mutation;
                    // the watcher merely echoes that ref change. Painting the
                    // same revision twice would spawn the same git log again.
                    if (this._lastPaint && this._lastPaint.signature === this._paintSignature(tip)) {
                        logger.debug('[GitCharm] History change already painted by the preceding reload');
                    } else {
                        // A real external change must never be swallowed by the
                        // short reuse window, even when the epoch did not move.
                        this._rowsRefresh.invalidateReuse();
                        void this._reload(true, true);
                    }
                } else {
                    this._lastKnownTip = tip;
                }
            }

            // Same idea for the stash stack: a `git stash` in a terminal moves
            // refs/stash without touching HEAD, so nothing else would notice. The
            // comparison is one small file read; the respawn happens only once the
            // signature actually differs (and never at all in a repo with no stashes).
            if (this._gitService.getStashRefSignature() !== this._lastStashSignature) {
                logger.info('[GitCharm] Stash stack changed externally');
                void this._postStashes();
            }

            // Worktrees added or removed elsewhere move no ref in this
            // worktree; a folder deleted by hand moves no git file at all.
            // The stamp covers both, and only a difference costs a spawn.
            if (this._gitService.getWorktreeSignature() !== this._lastWorktreeSignature) {
                logger.info('[GitCharm] Worktree set changed externally');
                void this._postWorktrees();
            }
        } catch (err) {
            // Ignore errors during branch check
        }
    }

    /**
     * Whether a branch still resolves on disk. Refs are cached for a few
     * seconds, so a miss is re-read once before believing it — a branch created
     * moments ago must not be mistaken for a deleted one.
     */
    private _branchExists(name: string): boolean {
        if (this._gitService.getBranchTipHash(name)) {return true;}
        this._gitService.invalidateVolatile();
        return !!this._gitService.getBranchTipHash(name);
    }

    /**
     * Drop a selection whose ref vanished while it was remembered (view state
     * from an earlier session, or a delete outside the panel). Without this,
     * `git log <gone>` answers "ambiguous argument ... unknown revision".
     */
    private _dropVanishedBranch(): boolean {
        if (!this._branch || this._branchExists(this._branch)) {return false;}
        logger.info(`[GitCharm] Selected branch "${this._branch}" no longer exists; showing all refs`);
        vscode.window.setStatusBarMessage(t('view.branchGone', { name: this._branch }), 5000);
        this._branch = undefined;
        return true;
    }

    /**
     * Tip of whatever the commit list is showing: the selected branch when one is
     * picked in the tree, otherwise HEAD (the "all refs" view is anchored there too).
     */
    private async _tipOfDisplayedRev(): Promise<string | undefined> {
        if (this._branch) {
            const tip = this._gitService.getBranchTipHash(this._branch);
            if (tip) {return tip;}
        }
        try {
            return (await this._gitService.getHeadHash()) || undefined;
        } catch {
            return undefined;
        }
    }

    /** Identity of the screen currently painted; see paintCache.ts. */
    private _paintSignature(tip: string | undefined): string {
        return paintSignature({
            epoch: this._gitService.volatileEpoch,
            repoPath: this._gitService.repositoryPath ?? '',
            branch: this._branch ?? '',
            tip: tip ?? '',
            rootRev: this._revRoot?.rev ?? '',
            filters: this._filters
        });
    }

    /**
     * Re-check whether a merge/rebase/cherry-pick is still in progress and push
     * `setInProgress` when that changed, so the 继续/终止 row above the branch tree
     * disappears on its own once the operation settles.
     *
     * While nothing is in progress the check is only a handful of `existsSync`
     * calls — the authoritative `getInProgressOperation()` additionally spawns
     * `ls-files -u`, so it runs just when an operation is known or just appeared.
     */
    private async _checkOperationState(): Promise<void> {
        if (!this._lastInProgress && !this._gitService.detectOperationFromFiles()) {
            return;
        }

        let current: OperationKind | null = null;
        try {
            current = (await this._gitService.getInProgressOperation()) ?? null;
        } catch (error) {
            logger.debug('[GitCharm] In-progress operation re-check failed:', error);
            return;
        }

        if (current === this._lastInProgress) {return;}
        this._lastInProgress = current;
        logger.info(current
            ? `[GitCharm] Operation started: ${current}`
            : '[GitCharm] Operation settled, operation status bar hidden');
        if (this._view) {
            this._post({ command: 'setInProgress', inProgress: current });
        }
    }

    /**
     * Pause branch checking for a specified duration (ms).
     * Used after operations like rename, while our own optimistic update is still
     * the freshest view of the branch tree.
     */
    pauseBranchCheck(durationMs: number): void {
        this._skipBranchCheckUntil = Date.now() + durationMs;
    }

    /**
     * Stop branch detection (watcher and/or polling timer).
     */
    private _stopBranchCheck(): void {
        if (this._headWatcher) {
            this._headWatcher.close();
            this._headWatcher = undefined;
        }
        if (this._headDebounce) {
            clearTimeout(this._headDebounce);
            this._headDebounce = undefined;
        }
        if (this._operationDebounce) {
            clearTimeout(this._operationDebounce);
            this._operationDebounce = undefined;
        }
        if (this._branchCheckTimer) {
            clearInterval(this._branchCheckTimer);
            this._branchCheckTimer = undefined;
        }
        this._stopAutoFetch();
    }

    dispose(): void {
        if (this._prefetchDelay) {
            clearTimeout(this._prefetchDelay);
            this._prefetchDelay = undefined;
        }
        this._stopBranchCheck();
        this._flushViewState();
    }

    /**
     * History rewriting moves HEAD's branch, never the branch the log happens
     * to be scoped to. The panel greys these actions when the log is showing
     * another branch; this guard is the host-side equivalent for stale webview
     * state and command-palette entry points that route through the panel.
     */
    private _assertHistoryScope(): void {
        const current = this._gitService.readCurrentBranch();
        if (!current || this._branch !== current) {
            throw new Error(t('err.historyOtherBranch', { branch: current || '' }));
        }
    }

    /**
     * Context-menu actions from the webview reuse the palette commands by
     * passing them a node-shaped argument they already understand.
     */
    private async _runAction(message: Extract<WebviewToExtMessage, { command: 'action' }>) {
        const branchNode = { name: message.branch, label: message.branch };
        const commitNode = { hash: message.hash, label: message.hash?.substring(0, 7) };
        // checkout changes HEAD, so the current branch must be re-queried, not cached
        let forceReload = false;
        try {
            switch (message.action) {
                case 'continueOperation':
                    await vscode.commands.executeCommand('idea-git.continueOperation');
                    break;
                case 'abortOperation':
                    await vscode.commands.executeCommand('idea-git.abortOperation');
                    break;
                case 'checkout':
                    await vscode.commands.executeCommand('idea-git.checkoutBranch', branchNode);
                    // Update branch to current after checkout
                    try {
                        this._branch = await this._gitService.getCurrentBranch();
                    } catch {}
                    forceReload = true;
                    break;
                case 'checkoutAndUpdate': {
                    // Only a non-current local branch offers this: the webview
                    // excludes remote rows and the already checked-out branch.
                    // checkoutBranch shows its own errors and reports whether
                    // HEAD actually moved. If it did not, updating would
                    // fast-forward another branch's ref while the worktree is
                    // still on the old one, so stop instead of risking that.
                    const switched = await vscode.commands.executeCommand<boolean>('idea-git.checkoutBranch', branchNode);
                    if (switched !== true) {return;}
                    // Ask for the current-branch pull path explicitly: a cached
                    // HEAD from the optional Git API may not have caught up with
                    // the checkout we just performed ourselves.
                    await vscode.commands.executeCommand('idea-git.updateBranch', { ...branchNode, asCurrent: true });
                    // A local branch keeps its name on checkout (unlike an
                    // origin/* tracking branch), so point the log at it now.
                    // The two commands fire their own async refreshes before
                    // this assignment, so let the common reload repaint from
                    // the new scope once HEAD and refs have both changed.
                    this._branch = message.branch;
                    forceReload = true;
                    break;
                }
                case 'push':
                    await vscode.commands.executeCommand('idea-git.pushBranch', branchNode);
                    break;
                case 'pull':
                    await vscode.commands.executeCommand('idea-git.pullBranch', branchNode);
                    break;
                case 'fetch':
                    await vscode.commands.executeCommand('idea-git.fetch');
                    break;
                case 'merge':
                    await vscode.commands.executeCommand('idea-git.mergeBranch', branchNode);
                    forceReload = true;
                    break;
                case 'rebase':
                    await vscode.commands.executeCommand('idea-git.rebaseOnto', branchNode);
                    forceReload = true;
                    break;
                case 'update': {
                    await vscode.commands.executeCommand('idea-git.updateBranch', branchNode);
                    // Check if pulled branch matches current display branch
                    const branchName = message.branch || '';
                    if (branchName && this._branch && branchName === this._branch) {
                        // If pulling current branch, refresh commit list
                        forceReload = true;
                    } else if (branchName) {
                        // If pulling other branch, just clear its cache without reloading
                        this._gitService.clearBranchGraphCache(branchName);
                        return; // Don't call _reload() for other branches
                    }
                    break;
                }
                case 'commit':
                    await vscode.commands.executeCommand('idea-git.commitBranch', branchNode);
                    break;
                case 'rename':
                    await vscode.commands.executeCommand('idea-git.renameBranch', branchNode);
                    break;
                case 'deleteBranch':
                    await vscode.commands.executeCommand('idea-git.deleteBranch', branchNode);
                    break;
                case 'newBranchFrom':
                    await vscode.commands.executeCommand('idea-git.newBranchFrom', message.branch ? branchNode : commitNode);
                    forceReload = true;
                    break;
                case 'compareBranch':
                    await vscode.commands.executeCommand('idea-git.compareBranch', branchNode);
                    return;
                case 'showDiff':
                    await vscode.commands.executeCommand('idea-git.showCommitDiff', commitNode);
                    return;
                case 'cherryPick': {
                    // Pass multiple hashes if present
                    const cherryPickNode = message.hashes && message.hashes.length > 1 
                        ? { hashes: message.hashes, label: `${message.hashes.length} commits` }
                        : commitNode;
                    await vscode.commands.executeCommand('idea-git.cherryPick', cherryPickNode);
                    forceReload = true;
                    break;
                }
                case 'revert': {
                    this._assertHistoryScope();
                    const revertNode = message.hashes && message.hashes.length > 1
                        ? { hashes: message.hashes, label: `${message.hashes.length} commits` }
                        : commitNode;
                    await vscode.commands.executeCommand('idea-git.revertCommit', revertNode);
                    forceReload = true;
                    break;
                }
                case 'amend':
                    this._assertHistoryScope();
                    await vscode.commands.executeCommand('idea-git.amendCommit', commitNode);
                    forceReload = true;
                    break;
                case 'openRemoteCommit':
                    await vscode.commands.executeCommand('idea-git.openCommitOnRemote', commitNode);
                    return;
                case 'openRemoteBranch':
                    await vscode.commands.executeCommand('idea-git.openBranchOnRemote', branchNode);
                    return;
                case 'newTag':
                    await vscode.commands.executeCommand('idea-git.createTag', commitNode);
                    return;
                case 'deleteTag':
                    await vscode.commands.executeCommand('idea-git.deleteTag', message.tag ? { ...commitNode, tag: message.tag } : commitNode);
                    return;
                case 'pushTag':
                    await vscode.commands.executeCommand('idea-git.pushTag', message.tag ? { ...commitNode, tag: message.tag } : commitNode);
                    return;
                case 'pushAllTags':
                    await vscode.commands.executeCommand('idea-git.pushAllTags');
                    return;
                case 'deleteTags':
                    // No node: the command opens the tag picker itself.
                    await vscode.commands.executeCommand('idea-git.deleteTags');
                    return;
                case 'pickPushTags':
                    // No node means "every tag in the repository", which opens the
                    // quick pick instead of pushing anything directly.
                    await vscode.commands.executeCommand('idea-git.pushTag', undefined);
                    return;
                case 'remoteTags':
                    await vscode.commands.executeCommand('idea-git.remoteTags');
                    return;
                case 'toggleFavorite': {
                    // A mark on the tree, not on git: nothing to reload, and the
                    // webview repaints from the list this posts back.
                    if (!message.branch) {return;}
                    await this._toggleFavorite(message.branch);
                    return;
                }
                case 'stashSave':
                    await vscode.commands.executeCommand('idea-git.stashSave');
                    return;
                case 'reflog': {
                    // Read-only view. The toolbar opens on the branch the commit
                    // list is scoped to; with no branch selected it falls back
                    // to the checked-out branch. HEAD's checkout history is one
                    // toggle away inside the dialog (`reflogScope`).
                    const scope = message.branch || await this._gitService.getCurrentBranch().catch(() => '');
                    await vscode.commands.executeCommand('idea-git.showReflog', scope ? { name: scope } : undefined);
                    return;
                }
                case 'reflogLost': {
                    // A reflog row's "what did this step change": the webview
                    // sends both ends (hash = after, oldHash = before), taken
                    // from the parsed entries — no rev-parse round trip. The
                    // result reuses the compare dialog, so the same read-only
                    // browse (per-commit files, aggregate diff) serves a
                    // rescue the same way it serves a branch comparison.
                    if (!message.hash || !message.oldHash) {return;}
                    try {
                        const commits = await this._gitService.getReflogImpact(message.oldHash, message.hash);
                        if (commits.length === 0) {
                            // An empty range is an answer (e.g. a reset that
                            // moved nothing): a toast, not a bare dialog.
                            vscode.window.showInformationMessage(t('reflog.impactEmpty'));
                            return;
                        }
                        this.showCompareDialog(
                            message.hash,
                            message.oldHash,
                            commits.map(c => ({ hash: c.hash, shortHash: c.shortHash, message: c.message, author: c.author, date: c.date })),
                            t('reflog.impactTitle', { n: commits.length })
                        );
                    } catch (error) {
                        vscode.window.showErrorMessage(t('reflog.impactFailed', { error: formatGitError(error) }));
                    }
                    return;
                }
                case 'stashApply':
                case 'stashPop':
                case 'stashDrop': {
                    // Stashes touch the worktree, never HEAD, so the commit list stays
                    // accurate; each command re-sends the stack itself.
                    const stashNode = { stash: message.stash };
                    await vscode.commands.executeCommand(
                        message.action === 'stashApply' ? 'idea-git.stashApply'
                            : message.action === 'stashPop' ? 'idea-git.stashPop'
                                : 'idea-git.stashDrop',
                        stashNode
                    );
                    return;
                }
                case 'worktreeAdd':
                    await vscode.commands.executeCommand('idea-git.createWorktree', branchNode);
                    return;
                case 'worktreeOpen':
                    await vscode.commands.executeCommand('idea-git.openWorktree', { path: message.worktreePath });
                    return;
                case 'worktreeRemove':
                    await vscode.commands.executeCommand('idea-git.removeWorktree', { path: message.worktreePath });
                    return;
                case 'worktreePrune':
                    await vscode.commands.executeCommand('idea-git.pruneWorktree');
                    return;
                case 'reset':
                    this._assertHistoryScope();
                    await vscode.commands.executeCommand('idea-git.resetToCommit', commitNode);
                    forceReload = true;
                    break;
                case 'dropCommit': {
                    this._assertHistoryScope();
                    // Pass multiple hashes if present
                    const dropNode = message.hashes && message.hashes.length > 1
                        ? { hashes: message.hashes, label: `${message.hashes.length} commits` }
                        : commitNode;
                    await vscode.commands.executeCommand('idea-git.dropCommit', dropNode);
                    forceReload = true;
                    break;
                }
                case 'squashCommits': {
                    this._assertHistoryScope();
                    // Pass multiple hashes for squash operation
                    const squashNode = message.hashes && message.hashes.length > 0
                        ? { hashes: message.hashes, label: `${message.hashes.length} commits` }
                        : commitNode;
                    await vscode.commands.executeCommand('idea-git.squashCommits', squashNode);
                    forceReload = true;
                    break;
                }
                case 'resumeCherryPick': {
                    // Resume cherry-pick after conflict resolution
                    const remainingHashes = message.remainingHashes || [];
                    if (remainingHashes.length > 0) {
                        try {
                            // Conflicts still exist (CHERRY_PICK_HEAD present) - resolve in SCM first
                            if (this._gitService.hasCherryPickHead()) {
                                vscode.window.showWarningMessage(t('cherryPick.resolveConflictsFirst'));
                                return;
                            }

                            await vscode.commands.executeCommand('idea-git.cherryPick', { hashes: remainingHashes });
                            forceReload = true;
                        } catch (error: any) {
                            vscode.window.showErrorMessage(t('cherryPick.resumeFailed', { error: formatGitError(error) }));
                        }
                    }
                    break;
                }
                case 'interactiveRebase':
                    this._assertHistoryScope();
                    await vscode.commands.executeCommand('idea-git.interactiveRebase');
                    forceReload = true;
                    break;
                case 'editMessage':
                    this._assertHistoryScope();
                    await vscode.commands.executeCommand('idea-git.editCommitMessage', commitNode);
                    forceReload = true;
                    break;
                case 'fileDiff': {
                    const relPath = message.path;
                    if (!relPath) { return; }
                    if (typeof message.stash === 'number') {
                        await this._openStashFileDiff(message.stash, relPath);
                        return;
                    }
                    const hashes = (message.hashes ?? []).filter(Boolean);
                    this._gitService.selectedCommitHash = message.hash;
                    if (hashes.length > 1) {
                        await this._openCommitGroupFileDiff(hashes, relPath);
                        return;
                    }
                    await vscode.commands.executeCommand('idea-git.openFileDiff', { relativePath: relPath });
                    return;
                }
                case 'fileJumpToSource': {
                    const relPath = message.path;
                    if (!relPath) { return; }
                    await this._openWorkingTreeFile(relPath);
                    return;
                }
                case 'fileOpenRevision': {
                    const hash = message.hash;
                    const relPath = message.path;
                    if (!hash || !relPath) { return; }
                    await this._openRevisionAtChange(hash, relPath);
                    return;
                }
                case 'fileCompareLocal': {
                    const hash = message.hash;
                    const relPath = message.path;
                    if (!hash || !relPath) { return; }
                    const repoPath = this._gitService.repositoryPath;
                    if (!repoPath) { return; }
                    try {
                        const localUri = vscode.Uri.file(path.join(repoPath, relPath));
                        const fileName = relPath.split('/').pop() || relPath;
                        const title = `${fileName} (${hash.substring(0, 7)} ↔ ${t('ext.workingTree')})`;
                        await vscode.commands.executeCommand('vscode.diff', this._gitBlobUri(hash, relPath), localUri, title);
                    } catch (err) {
                        vscode.window.showErrorMessage(t('view.openDiffFailed', { error: formatGitError(err) }));
                    }
                    return;
                }
                case 'fileCherryPick': {
                    const hash = message.hash;
                    const relPath = message.path;
                    if (!hash || !relPath) { return; }
                    try {
                        await this._gitService.checkoutFileFromCommit(hash, relPath);
                        const fileName = relPath.split('/').pop() || relPath;
                        vscode.window.showInformationMessage(t('cherryPick.fileSuccess', { file: fileName }));
                    } catch (err) {
                        vscode.window.showErrorMessage(t('cherryPick.fileFailed', { error: formatGitError(err) }));
                    }
                    return;
                }
            }
            await this._reload(forceReload);
        } catch (error) {
            vscode.window.showErrorMessage(t('view.actionFailed', { error: formatGitError(error) }));
        }
    }

    /**
     * The scope a panel with no remembered choice opens on: the checked-out
     * branch, not every ref. "All branches" is a click the user makes, and the
     * view snapshot records it as an empty branch name — so only a missing
     * snapshot lands here. Detached HEAD has no branch to name and keeps all refs.
     */
    private _defaultBranchScope(): string | undefined {
        return this._gitService.readCurrentBranch() || undefined;
    }

    /**
     * Rev the history query runs against: the rooted commit while one is being
     * revealed, the selected branch otherwise. Carrying the branch it was rooted
     * under means any change of scope — picking another branch, the ref turning
     * out to be gone, switching repository — drops the rooting on its own.
     */
    private _listRev(): string | undefined {
        return this._revRoot && this._revRoot.branch === this._branch
            ? this._revRoot.rev
            : this._branch;
    }

    /** Is the list currently rooted at a revealed commit rather than at a branch tip? */
    private _isRootedList(): boolean {
        return !!this._revRoot && this._revRoot.branch === this._branch;
    }

    /**
     * Filters for the rows being listed. A rooted list ignores them: the user
     * jumped to one commit and asked what it and its history are, so applying the
     * term still typed in the search box could drop the very row they landed on —
     * the panel would show a list without the commit they clicked, and the row
     * they came for would be nowhere on screen. The banner says the filters are
     * paused rather than silently disagreeing with the boxes.
     */
    private _pageFilters(): LogFilters {
        return this._isRootedList() ? {} : this._filters;
    }

    /**
     * The term to mark inside each subject, read off the filters the rows were
     * actually listed with: a rooted page pauses them, and an author or path
     * filter narrows by something a subject does not contain. Trimmed the same
     * way `git log --grep` receives it, so the mark and the hit agree.
     */
    private _subjectHighlight(): SubjectHighlight | undefined {
        const f = this._pageFilters();
        const text = f.text?.trim();
        return text ? { text, regex: !!f.regex, caseSensitive: !!f.caseSensitive } : undefined;
    }

    /** Whether anything is narrowing the list — enough to be worth mentioning. */
    private _hasActiveFilters(): boolean {
        const f = this._filters;
        return !!(f.text || f.path || f.author || f.from || f.to);
    }

    /**
     * The rows a rooted list shows *above* the rooted commit: the commits that
     * came after it, taken next to the commit rather than next to the tip so the
     * graph stays connected through the row the user asked for. The panel's text
     * filters are deliberately not applied — these are context around the commit,
     * and a filtered walk would make the tail position meaningless.
     *
     * `git log -n` counts from the tip, so the slice nearest the commit is the
     * *end* of the descendant range: the count comes first, then `--skip` lands
     * on it. The result is newest → oldest, i.e. exactly the order the rows sit
     * above the commit.
     */
    private async _rootedDescendants(force: boolean): Promise<{ commits: GraphCommit[]; above: number; after: number }> {
        const root = this._revRoot;
        if (!root) {return { commits: [], above: 0, after: 0 };}
        const up = await root.up;
        if (!up) {return { commits: [], above: 0, after: 0 };}
        const after = await this._gitService.countCommitsAfter(root.rev, up);
        const want = Math.min(GraphViewProvider.REVEAL_SIDE, after);
        if (want === 0) {return { commits: [], above: 0, after };}
        const data = await this._gitService.getCommitGraphData({
            limit: want,
            skip: after - want,
            branch: up,
            excludeAncestorsOf: root.rev,
            force
        });
        return { commits: data.commits, above: data.commits.length, after };
    }

    /**
     * First page of the commit list for the current scope. `pageRows` counts only
     * what the rooted rev's own walk returned — that is the `--skip` the next page
     * resumes from — while the rows the rooting puts *above* the commit come from
     * a second walk and stay out of that count. The window is REVEAL_SIDE rows per
     * side when rooted, PAGE_FIRST otherwise.
     */
    private async _firstPageRows(force: boolean): Promise<{
        commits: GraphCommit[]; pageRows: number; pageLimit: number; above: number; after: number;
    }> {
        const rooted = this._isRootedList();
        const pageLimit = rooted ? GraphViewProvider.REVEAL_SIDE : GraphViewProvider.PAGE_FIRST;
        // The startup prefetch asks for the same non-rooted page; waiting for it
        // turns the query below into a cache hit instead of a second `git log`.
        if (this._prefetchTask) {await this._prefetchTask;}
        const [page, newer] = await Promise.all([
            this._gitService.getCommitGraphData({
                limit: pageLimit,
                branch: this._listRev(),
                filters: this._pageFilters(),
                force
            }),
            // Two extra spawns, and only while the list is rooted.
            rooted
                ? this._rootedDescendants(force)
                : Promise.resolve({ commits: [] as GraphCommit[], above: 0, after: 0 })
        ]);
        if (!rooted && !this._hasActiveFilters()) {void this._persistFirstPage(page.commits);}
        return {
            commits: newer.commits.length > 0 ? [...newer.commits, ...page.commits] : page.commits,
            pageRows: page.commits.length,
            pageLimit,
            above: newer.above,
            after: newer.after
        };
    }

    /**
     * Remember the page an opening panel asks for, so the next window can paint
     * rows before git answers. Only a plain first page qualifies: a rooted list
     * is an answer to "what happened around this commit", and a filtered one to
     * a question the user typed — neither describes the repository, and neither
     * is what a fresh panel asks for.
     */
    private _persistFirstPage(commits: GraphCommit[]): void {
        const repoPath = this._gitService.repositoryPath;
        if (!repoPath || commits.length === 0) {return;}
        const branch = this._branch;
        const hasMore = commits.length >= GraphViewProvider.PAGE_FIRST;
        // The tip is the promise the snapshot will be held to; a page saved
        // without one cannot be revalidated, so it is not saved at all.
        void this._tipOfDisplayedRev().then(tip => {
            const payload = tip
                ? serializeFirstPage({ repoPath, branch, tip, commits, hasMore })
                : undefined;
            if (payload) {void this._memento.update(GraphViewProvider.FIRST_PAGE_KEY, payload);}
        }).catch(error => {
            logger.debug('[GitCharm] First page not remembered:', error);
        });
    }

    /**
     * Paint the remembered first page while the real query is still running.
     *
     * The tip is what makes this honest: the rows may only go up while the rev
     * they were walked from still points at the same commit, and then they are
     * not a resemblance of the answer but the answer itself. Everything else
     * that could disagree — another repository, another branch, a reveal in
     * flight, rows that already arrived — falls through to the skeleton bars and
     * the normal load.
     */
    private async _paintPersistedFirstPage(): Promise<void> {
        if (this._pendingReveal || this._revRoot || this._hasActiveFilters()) {return;}
        const raw = this._memento.get<string>(GraphViewProvider.FIRST_PAGE_KEY);
        if (!raw) {return;}
        const snap = parseFirstPage(raw);
        if (!snap || snap.repoPath !== this._gitService.repositoryPath
            || snap.branch !== this._branch) {return;}
        const tip = await this._tipOfDisplayedRev();
        if (!tip || tip !== snap.tip) {return;}
        // Anything delivered in the meantime is newer than what was remembered,
        // and a reveal that started while the tip was read outranks this paint.
        if (this._loadedHashes.size > 0 || this._pendingReveal || this._revRoot) {return;}

        this._loaded = snap.commits.length;
        this._hasMore = snap.hasMore;
        this._loadedHashes = new Set(snap.commits.map(c => c.hash));
        logger.debug(`[GitCharm] Painting ${snap.commits.length} remembered rows for tip ${tip.slice(0, 8)}`);
        this._rowsPaintedFromSnapshot = true;
        this._post({ command: 'setCommits', commits: snap.commits, hasMore: snap.hasMore });
    }

    /**
     * One-shot: was the list currently on screen the remembered page? The load
     * that verifies it re-sends the same rows, and session restore has already
     * been applied to them — selection, folds and scroll position included. A
     * plain setData would wipe all three and the snapshot would have cost the
     * user the very state it was painted to protect.
     */
    private _takeSnapshotPaint(): boolean {
        const painted = this._rowsPaintedFromSnapshot;
        this._rowsPaintedFromSnapshot = false;
        return painted;
    }

    /**
     * Fetch the payload for the current scope and commit the bookkeeping that
     * follows it (page counters, selection set, poll baselines). `ticket` makes
     * the commit conditional: a superseded query must not overwrite the counters
     * of the list that actually got painted, or the next page resumes from the
     * wrong `--skip`. Returns undefined when superseded.
     */
    private async _collect(force: boolean = false, ticket?: number): Promise<GraphPayload | undefined> {
        // A selection can outlive its ref (deleted in a terminal or another
        // worktree); re-resolve it before it reaches `git log`.
        const dropped = this._dropVanishedBranch();
        const rev = this._listRev();
        logger.debug(`[GitCharm] _collect called with branch=${rev || 'all'}, force=${force}`);
        logger.debug(`[GitCharm] Filters: from=${this._filters.from}, to=${this._filters.to}, author=${this._filters.author}, text=${this._filters.text}, path=${this._filters.path}, regex=${this._filters.regex ? 1 : 0}, case=${this._filters.caseSensitive ? 1 : 0}`);
        const [first, details] = await Promise.all([
            this._firstPageRows(force),
            // A vanished branch must also disappear from the tree immediately;
            // the cached list would keep the row that produced the error.
            // Names only: this payload carries `b => b.name`, so waiting for the
            // refs snapshot here would delay the tree for data it never shows.
            this._gitService.getBranchesWithDetails(force || dropped, false)
        ]);
        logger.debug(`[GitCharm] _collect got ${first.pageRows} commits for rev=${rev || 'all'} (+${first.commits.length - first.pageRows} above)`);
        const commits = first.commits;
        let headHash = '';
        try {
            headHash = await this._gitService.getHeadHash();
        } catch { /* empty repo */ }
        
        // Check for in-progress rebase/merge/cherry-pick/revert operation.
        // State files are authoritative and cost no subprocess; the extra
        // `ls-files -u` probe is reserved for the watcher path that already
        // knows an operation is running (idle probes would spawn on every load).
        const inProgress = this._gitService.detectOperationFromFiles();
        const tip = await this._tipOfDisplayedRev();
        // A newer reload or reveal started while these queries ran; its payload
        // is the one the panel will show, so this one must not touch any state.
        if (ticket !== undefined && ticket !== this._dataTicket) {return undefined;}
        // setData carries the same field: keep the baseline in sync so the
        // auto re-check does not report a change that was just delivered.
        this._lastInProgress = inProgress ?? null;
        // Same reason for the tip: our own commands reload here, so the poll must
        // not treat the history it just fetched as an external change.
        this._lastKnownTip = tip;
        
        this._loaded = first.pageRows;
        this._hasMore = first.pageRows >= first.pageLimit;
        this._pendingCommits = [];
        this._streamExhausted = false;
        // The window above the commit is loaded as far as it goes; upward paging
        // resumes from what the first walk actually returned.
        this._hasMoreAbove = first.above > 0 && first.above < first.after;
        if (this._revRoot && this._isRootedList()) {
            this._revRoot.above = first.above;
            this._revRoot.after = first.after;
        }
        this._loadedHashes = new Set(commits.map(c => c.hash));
        this._postFilterMirror();
        const repoPath = this._gitService.repositoryPath;
        return {
            commits,
            local: details.local.map(b => b.name),
            remote: details.remote.map(b => b.name),
            currentBranch: details.current,
            selectedBranch: this._branch || '',
            repoName: repoPath ? path.basename(repoPath) : '',
            hasMore: this._hasMore,
            hasMoreAbove: this._hasMoreAbove,
            headHash,
            inProgress,
            ...this._branchMarks(details.current),
            // The banner is part of the data, not a one-off toast: setData is a
            // screen message, so a re-shown panel restores it with the rows.
            rooted: this._isRootedList() && this._revRoot
                ? { hash: this._revRoot.rev, filtersPaused: this._hasActiveFilters() }
                : undefined,
            highlight: this._subjectHighlight()
        };
    }

    /**
     * Serve the next page of commits. A page normally comes out of the window
     * fetched by an earlier call; only an empty buffer spawns `git log`, and
     * that one fetch fills a whole window's worth of pages.
     */
    private async _loadMore(): Promise<void> {
        if (this._loadingMore || !this._hasMore || !this._view) {return;}
        this._loadingMore = true;
        const ticket = this._dataTicket;
        try {
            if (this._dropVanishedBranch()) {
                // The rows so far belong to a branch that is gone; restart from
                // all refs instead of appending a mismatched page.
                void this._reload(true);
                return;
            }
            if (this._pendingCommits.length === 0) {
                const data = await this._gitService.getCommitGraphData({
                    limit: GraphViewProvider.LOAD_WINDOW,
                    skip: this._loaded,
                    branch: this._listRev(),
                    filters: this._pageFilters()
                });
                // The list was replaced (reveal, refresh) while this page was in
                // flight: appending it to the new list would duplicate or skip rows.
                if (ticket !== this._dataTicket) {return;}
                this._pendingCommits = data.commits;
                this._loaded += data.commits.length;
                this._streamExhausted = data.commits.length < GraphViewProvider.LOAD_WINDOW;
            }
            const page = this._pendingCommits.splice(0, GraphViewProvider.PAGE_MORE);
            for (const c of page) {this._loadedHashes.add(c.hash);}
            this._hasMore = !this._streamExhausted || this._pendingCommits.length > 0;
            this._post({ command: 'appendCommits', commits: page, hasMore: this._hasMore });
        } catch (error) {
            if (isGitCommandCancelled(error)) {return;}
            // The spinner is driven by the webview; without this it stays on and
            // its scroll handler never asks again (state.loadingMore stays true).
            // hasMore stays as-is so the next scroll retries.
            this._post({ command: 'loadMoreFailed' });
            vscode.window.showErrorMessage(t('view.loadMoreFailed', { error: formatGitError(error) }));
        } finally {
            this._loadingMore = false;
        }
    }

    /**
     * Serve the next page *above* a revealed commit. This is the mirror image of
     * `_loadMore`: the committed slice stays fixed (the rooted rev's own walk
     * owns the downward `--skip`) and only the descendant window grows upward,
     * one PAGE_MORE chunk at a time, toward the branch tip.
     */
    private async _loadMoreUp(): Promise<void> {
        const root = this._revRoot;
        if (this._loadingMoreAbove || !this._hasMoreAbove || !this._view || !this._isRootedList() || !root) {return;}
        this._loadingMoreAbove = true;
        const ticket = this._dataTicket;
        try {
            if (this._dropVanishedBranch()) {
                void this._reload(true);
                return;
            }
            const remaining = root.after - root.above;
            const limit = Math.min(GraphViewProvider.PAGE_MORE, remaining);
            // The same ref the count came from — `after` and `--skip` are two
            // halves of one walk, so a different scope here would page in rows
            // from another history or leave a hole above the first window.
            const up = await root.up;
            if (!up || limit <= 0) {
                this._hasMoreAbove = false;
                this._post({ command: 'prependCommits', commits: [], hasMoreAbove: false });
                return;
            }
            const data = await this._gitService.getCommitGraphData({
                limit,
                skip: Math.max(0, remaining - limit),
                branch: up,
                excludeAncestorsOf: root.rev
            });
            // The root or the list changed while the chunk was loading.
            if (ticket !== this._dataTicket || !this._isRootedList()) {return;}
            root.above += data.commits.length;
            for (const c of data.commits) {this._loadedHashes.add(c.hash);}
            this._hasMoreAbove = data.commits.length > 0 && root.above < root.after;
            this._post({ command: 'prependCommits', commits: data.commits, hasMoreAbove: this._hasMoreAbove });
        } catch (error) {
            if (isGitCommandCancelled(error)) {
                return;
            }
            // The webview keeps hasMoreAbove, so the next scroll to the top retries.
            this._post({ command: 'loadMoreUpFailed' });
            vscode.window.showErrorMessage(t('view.loadMoreFailed', { error: formatGitError(error) }));
        } finally {
            this._loadingMoreAbove = false;
        }
    }

    /**
     * A load failed with the git binary itself gone (uninstalled between
     * sessions). Switch to the guidance page instead of a toast the user cannot
     * act on. Free once the failed spawn has been recorded as ENOENT; otherwise
     * this is the single probe taken on the failure path.
     */
    private async _recoverMissingGit(): Promise<boolean> {
        if (await this._gitService.isGitAvailable()) {return false;}
        await this.refreshRepoState(true);
        return true;
    }

    /**
     * Identity of the rows a reload would answer. The volatile epoch is part
     * of it: an external ref change drops the caches and is a different answer
     * even when the branch and the filters did not move.
     */
    private _rowsScopeKey(kind: 'full' | 'rows'): string {
        return [
            kind,
            this._gitService.repositoryPath ?? '',
            this._branch ?? '',
            String(this._gitService.volatileEpoch),
            this._revRoot?.rev ?? '',
            filterSignature(this._filters)
        ].join('\u001f');
    }

    /** Release the rows channel and replay the newest queued scope, if any. */
    private _finishRowsRefresh(): void {
        const next = this._rowsRefresh.end();
        if (!next) {return;}
        if (next.kind === 'rows') {
            void this._reloadRows(next.force);
        } else {
            void this._reload(next.force, next.preserveSelection, next.forceDivergence);
        }
    }

    private _finishDivergenceRefresh(): void {
        const next = this._divergenceRefresh.end();
        if (next) {void this._refreshDivergence(next.force);}
    }

    private _finishBranchesRefresh(): void {
        const next = this._branchesRefresh.end();
        if (next !== undefined) {void this._refreshBranchesOnly();}
    }

    private async _reload(force: boolean = false, preserveSelection = false, forceDivergence = false) {
        const claim = this._rowsRefresh.begin(this._rowsScopeKey('full'), {
            kind: 'full', force, preserveSelection, forceDivergence
        });
        if (!claim) {return;}
        if (!this._view) {this._finishRowsRefresh(); return;}
        const ticket = ++this._dataTicket;
        // Every reload other than the reveal itself goes back to the branch tip:
        // a rooted list would keep a new commit from ever showing up. Cleared even
        // on the guidance-page branch, where no history query runs at all.
        this._revRoot = undefined;
        this._hasMoreAbove = false;
        if (this._repoState !== 'ready') {
            // Guidance page is showing; history queries would fail here
            await this.refreshRepoState();
            this._finishRowsRefresh();
            return;
        }
        logger.debug(`[GitCharm] _reload called with branch=${this._branch || 'all'}, force=${force}`);
        this._postLoading('rows', true);
        try {
            const payload = await this._collect(force, ticket);
            if (!payload) {return;}
            if (!this._rowsRefresh.isLatest(claim.generation)) {return;}
            logger.debug(`[GitCharm] _reload sending setData with ${payload.commits.length} commits`);
            
            // Include search context if filters are active
            const hasSearchFilter = !!this._filters?.text || !!this._filters?.path;
            const searchContext = hasSearchFilter ? {
                query: this._filters.text ?? this._filters.path,
                resultCount: payload.commits.length
            } : undefined;
            const signature = this._paintSignature(this._lastKnownTip);
            // A reload whose answer paints exactly the screen already on display
            // has nothing to replace. A rows-only repaint keeps the selected
            // commit and its detail and leaves the branch tree untouched.
            if (this._lastPaint?.signature === signature
                && samePaint(this._lastPaint.payload, payload)) {
                this._post({
                    command: 'setCommits',
                    commits: payload.commits,
                    hasMore: payload.hasMore,
                    hasMoreAbove: payload.hasMoreAbove,
                    rooted: payload.rooted,
                    highlight: payload.highlight,
                    searchContext
                });
            } else {
                this._post({
                    command: 'setData',
                    ...payload,
                    preserveSelection: preserveSelection || this._takeSnapshotPaint(),
                    searchContext
                });
            }
            // Remembered for the next re-show and for the comparison above.
            this._lastPaint = { payload, signature };
            this._refreshDivergence(forceDivergence);
        } catch (error) {
            if (isGitCommandCancelled(error)) {return;}
            if (await this._recoverMissingGit()) {return;}
            vscode.window.showErrorMessage(t('view.loadCommitsFailed', { error: formatGitError(error) }));
        } finally {
            this._postLoading('rows', false);
            this._finishRowsRefresh();
        }
    }

    /**
     * The search path: repaint rows without re-reading the repository. The branch
     * tree, HEAD and operation state on screen are still true while a filter
     * narrows the list, and `_collect`'s extra reads plus the tree rebuild cost
     * more than the search itself on a warm cache. Only the bookkeeping a
     * rows-only paint owns is committed here; what it does not deliver (operation
     * state, branch names) it must not baseline either, or the watcher's change
     * re-check would compare against a state the panel never received.
     */
    private async _reloadRows(force: boolean = false): Promise<void> {
        const claim = this._rowsRefresh.begin(this._rowsScopeKey('rows'), { kind: 'rows', force });
        if (!claim) {return;}
        if (!this._view) {this._finishRowsRefresh(); return;}
        const ticket = ++this._dataTicket;
        // Same rule as _reload: a search answers from the branch tip, never from
        // a rooted window, or new commits could not enter the result set.
        this._revRoot = undefined;
        this._hasMoreAbove = false;
        if (this._repoState !== 'ready') {
            await this.refreshRepoState();
            this._finishRowsRefresh();
            return;
        }
        // A vanished selection is structural, not a filter: it needs the tree.
        if (this._dropVanishedBranch()) {
            await this._reload(force);
            this._finishRowsRefresh();
            return;
        }
        this._postLoading('search', true);
        try {
            const first = await this._firstPageRows(force);
            const tip = await this._tipOfDisplayedRev();
            if (ticket !== this._dataTicket) {return;}
            if (!this._rowsRefresh.isLatest(claim.generation)) {return;}
            this._lastKnownTip = tip;
            this._loaded = first.pageRows;
            this._hasMore = first.pageRows >= first.pageLimit;
            this._pendingCommits = [];
            this._streamExhausted = false;
            this._loadedHashes = new Set(first.commits.map(c => c.hash));
            this._postFilterMirror();
            const hasSearchFilter = !!this._filters?.text || !!this._filters?.path;
            this._post({
                command: 'setCommits',
                commits: first.commits,
                hasMore: this._hasMore,
                hasMoreAbove: false,
                rooted: undefined,
                searchContext: hasSearchFilter ? {
                    query: this._filters.text ?? this._filters.path,
                    resultCount: first.commits.length
                } : undefined,
                highlight: this._subjectHighlight()
            });
        } catch (error) {
            if (isGitCommandCancelled(error)) {return;}
            if (await this._recoverMissingGit()) {return;}
            vscode.window.showErrorMessage(t('view.loadCommitsFailed', { error: formatGitError(error) }));
        } finally {
            this._postLoading('search', false);
            this._finishRowsRefresh();
        }
    }

    /**
     * Reload only branches without affecting commits.
     */
    /**
     * Refresh only the branch tree. There used to be a second copy here that
     * fired a floating `setTimeout(50)` divergence query: it could not be
     * cancelled and raced with the user's own refresh. Both entry points now
     * share the single implementation below.
     */
    private async _reloadBranchesOnly(): Promise<void> {
        await this._refreshBranchesOnly();
    }

    /**
     * Generate skeleton UI HTML immediately (no git commands).
     */
    private _getSkeletonHtml(): string {
        const repoName = this._gitService.repositoryPath 
            ? path.basename(this._gitService.repositoryPath) 
            : 'Git';
        
        return this._getHtmlForWebview({
            commits: [],
            local: [],
            remote: [],
            currentBranch: '',
            selectedBranch: '',
            repoName,
            hasMore: false,
            hasMoreAbove: false,
            headHash: '',
            inProgress: undefined,
            favorites: [],
            recent: []
        });
    }

    /**
     * Load branches in background and update webview when ready.
     */
    private async _loadAndDisplayBranches(force: boolean = false): Promise<void> {
        if (!this._view || this._repoState !== 'ready') {return;}
        
        try {
            // Names only, straight off the refs files. Ahead/behind is not in
            // this message and arrives through setDivergence, so the tree must
            // not queue behind the refs snapshot on the way to the screen.
            const detailsPromise = this._gitService.getBranchesWithDetails(force, false);
            
            // Get head hash in parallel (may require git command, but don't block branches)
            const headHashPromise = this._gitService.getHeadHash().catch(() => '');
            
            // Update branches immediately when ready
            const details = await detailsPromise;
            this._postBranchList(details);
            // Stashes live in the same tree and are read straight off refs/stash,
            // so they load alongside it. Worktrees are a spawn, and refreshRepoState
            // posts them once the two main sections are on screen.
            void this._postStashes();

            // Update head hash separately when ready (don't wait for it)
            const headHash = await headHashPromise;
            if (headHash) {
                this._post({ command: 'setHeadHash', headHash });
            }
        } catch (error) {
            vscode.window.showErrorMessage(t('view.loadBranchesFailed', { error: formatGitError(error) }));
        }
    }

    /**
     * Load commits in background and update webview when ready.
     */
    private async _loadAndDisplayCommits(): Promise<void> {
        if (!this._view || this._repoState !== 'ready') {return;}
        
        this._initialCommitLoadInProgress = true;
        const startTime = Date.now();
        logger.debug('[GitCharm] Starting commit load...');
        
        // Show loading indicator for commits area
        this._postLoading('rows', true);
        
        try {
            const fetchStart = Date.now();
            const first = await this._firstPageRows(false);
            const fetchTime = Date.now() - fetchStart;
            logger.debug(`[GitCharm] Git fetch took ${fetchTime}ms, got ${first.commits.length} commits`);
            
            this._loaded = first.pageRows;
            this._hasMore = first.pageRows >= GraphViewProvider.PAGE_FIRST;
            this._pendingCommits = [];
            this._streamExhausted = false;
            this._loadedHashes = new Set(first.commits.map(c => c.hash));
            
            // Update webview with commits
            const postStart = Date.now();
            this._post({
                command: 'setCommits',
                commits: first.commits,
                hasMore: this._hasMore,
                highlight: this._subjectHighlight()
            });
            this._postFilterMirror();
            const postTime = Date.now() - postStart;
            // Keep the visibility-refresh baseline in sync with this first load.
            // Otherwise it sees `undefined` as a moved tip and immediately forces
            // the same git log a second time after the startup grace period.
            this._lastKnownTip = await this._tipOfDisplayedRev();
            
            const totalTime = Date.now() - startTime;
            logger.debug(`[GitCharm] Total commit load: ${totalTime}ms (fetch: ${fetchTime}ms, postMessage: ${postTime}ms)`);
        } catch (error) {
            if (await this._recoverMissingGit()) {return;}
            vscode.window.showErrorMessage(t('view.loadCommitsFailed', { error: formatGitError(error) }));
        } finally {
            this._initialCommitLoadInProgress = false;
            this._postLoading('rows', false);
        }
    }

    /**
     * Refresh only the branch tree without reloading commits.
     */
    private async _refreshBranchesOnly(): Promise<void> {
        const claim = this._branchesRefresh.begin([
            this._gitService.repositoryPath ?? '',
            String(this._gitService.volatileEpoch)
        ].join('\u001f'), true);
        if (!claim) {return;}
        try {
            if (!this._view) {return;}
            this._postLoading('branches', true);
            try {
                const details = await this._gitService.getBranchesWithDetails(true);
                this._postBranchList(details);
                await Promise.all([this._postStashes(), this._postWorktrees()]);
                // Also refresh divergence info (ahead/behind arrows)
                await this._refreshDivergence();
            } catch (error) {
                if (isGitCommandCancelled(error)) {return;}
                vscode.window.showErrorMessage(t('view.refreshBranchesFailed', { error: formatGitError(error) }));
            } finally {
                this._postLoading('branches', false);
            }
        } finally {
            this._finishBranchesRefresh();
        }
    }

    /**
     * Tell the webview to show/hide a "loading" hint for a region. The webview
     * delays showing it briefly so fast operations never flicker a spinner.
     */
    private _postLoading(area: 'rows' | 'detail' | 'branches' | 'search' | 'multiCommits', on: boolean): void {
        this._post({ command: 'loading', area, on });
    }

    /**
     * Show a cancellable notification only when a user-started read takes long
     * enough to need one. Quick cache hits do not flash a toast; cancellation is
     * wired to the active read-only git subprocesses.
     */
    private async _withCancellableGitQuery<T>(
        task: () => Promise<T>,
        onCancelled?: () => void
    ): Promise<T | undefined> {
        const controller = new AbortController();
        const operation = this._gitService.withQueryCancellation(controller.signal, task).then(
            value => ({ ok: true as const, value }),
            error => ({ ok: false as const, error })
        );
        let timer: NodeJS.Timeout | undefined;
        const quick = await Promise.race([
            operation,
            new Promise<undefined>(resolve => {
                timer = setTimeout(() => resolve(undefined), 400);
            })
        ]);
        if (timer) {clearTimeout(timer);}

        let outcome = quick;
        if (!outcome) {
            outcome = await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: t('ui.gitQueryProgress'),
                cancellable: true
            }, (_progress, token) => {
                const subscription = token.onCancellationRequested(() => controller.abort());
                return operation.finally(() => subscription.dispose());
            });
        }

        if (controller.signal.aborted || (!outcome.ok && isGitCommandCancelled(outcome.error))) {
            onCancelled?.();
            return undefined;
        }
        if (!outcome.ok) {throw outcome.error;}
        return outcome.value;
    }

    /**
     * Background-compute each local branch's ahead/behind versus its upstream so
     * the tree can show push/pull arrows without blocking the main data load.
     */
    private async _refreshDivergence(force = false): Promise<void> {
        // `force` is a strength, not a scope: it is deliberately NOT part of the
        // key. As `force|cached` it bought a second full query right after every
        // forced one, because the two calls could never coalesce.
        if (force) {
            // An explicit "give me fresh arrows" is never answered by the screen
            // painted a moment ago, so the reuse window does not apply to it.
            this._divergenceRefresh.invalidateReuse();
        }
        const claim = this._divergenceRefresh.begin([
            this._gitService.repositoryPath ?? '',
            String(this._gitService.volatileEpoch)
        ].join('\u001f'), { force });
        if (!claim) {return;}
        try {
            if (!this._view || this._repoState !== 'ready') {return;}
            try {
                // Use lightweight method that only queries divergence info (much faster than full branch details)
                const [divergenceMap, branchMenuState] = await Promise.all([
                    this._gitService.getDivergenceInfo(force),
                    this._gitService.getBranchMenuState()
                ]);

                logger.debug('[GitCharm] Divergence info:', JSON.stringify(divergenceMap));

                // Convert to the format expected by webview
                const divergence: Record<string, { ahead: number; behind: number }> = {};
                for (const [branchName, info] of Object.entries(divergenceMap)) {
                    if (info.ahead > 0 || info.behind > 0) {
                        divergence[branchName] = { ahead: info.ahead, behind: info.behind };
                    }
                }

                // Several triggers ask for the same arrows (reload, re-show,
                // auto-fetch, branch poll). Only the newest run may paint, or a
                // late reply rolls the arrows back to an older snapshot.
                if (!this._divergenceRefresh.isLatest(claim.generation)) {return;}
                logger.debug('[GitCharm] Sending divergence to webview:', JSON.stringify(divergence));
                this._post({
                    command: 'setDivergence',
                    divergence,
                    hasRemote: branchMenuState.hasRemote,
                    branchesWithoutUpstream: branchMenuState.branchesWithoutUpstream
                });
            } catch (error) {
                if (isGitCommandCancelled(error)) {return;}
                logger.debug('[GitCharm] Failed to refresh divergence:', error);
            }
        } finally {
            this._finishDivergenceRefresh();
        }
    }

    private _getHtmlForWebview(payload: GraphPayload): string {
        const webview = this._view?.webview;
        const cssUri = webview
            ? webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'webview.css'))
            : 'media/webview.css';
        const jsUri = webview
            ? webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'webview.js'))
            : 'media/webview.js';
        const nonce = this._nonce();
        // No policy is emitted for the headless screenshot harness, which loads
        // media/ through relative file URLs that `default-src 'none'` would block.
        // In the panel every asset — script, stylesheet, theme icon font, icon
        // image — is produced by asWebviewUri and therefore lives under cspSource.
        const csp = webview
            ? `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource}; font-src ${webview.cspSource}; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">`
            : '';
        const payloadJson = JSON.stringify(payload).replace(/</g, '\\u003c');
        const i18nJson = JSON.stringify(webviewStrings()).replace(/</g, '\\u003c');
        const htmlLang = getLocale() === 'zh-cn' ? 'zh-CN' : 'en';

        return `<!DOCTYPE html>
<html lang="${htmlLang}">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    ${csp}
    <title>Git Log</title>
    <link rel="stylesheet" href="${cssUri}">
</head>
<body>
    <div id="main">
        <div id="left">
            <div id="operation-status" style="display: none;">
                <span class="op-status-icon">⚠️</span>
                <span id="operation-status-text"></span>
            </div>
            <div id="repo-row" style="display: none;">
                <button id="repo-switch" type="button" title="${t('ui.switchRepository')}">
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><ellipse cx="8" cy="3.6" rx="5.4" ry="2.1"/><path d="M2.6 3.6v8.8c0 1.16 2.42 2.1 5.4 2.1s5.4-.94 5.4-2.1V3.6"/><path d="M2.6 8c0 1.16 2.42 2.1 5.4 2.1s5.4-.94 5.4-2.1"/></svg>
                    <span id="repo-switch-name"></span>
                    <svg class="repo-caret" width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3.5 6l4.5 4.5L12.5 6"/></svg>
                </button>
                <div id="repo-menu" class="repo-menu" style="display: none;"></div>
            </div>
            <div id="bf-row">
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2 3h12l-4.5 5.5V14l-3-1.5V8.5z"/></svg>
                <input id="f-bfilter" type="text" placeholder="${t('ui.filterBranches')}">
                <button class="clr" style="display:none" id="clr-bfilter" title="${t('ui.clear')}" type="button">&#10005;</button>
                <button class="col-refresh no-spin" id="fav-filter" title="${t('ui.favoritesFilter')}">
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"><path d="M8 1.8l1.9 3.9 4.3.6-3.1 3 .7 4.2L8 11.6l-3.8 1.9.7-4.2-3.1-3 4.3-.6z"/></svg>
                </button>
                <button class="col-refresh no-spin" id="stash-save" title="${t('ui.stashSave')}">
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M2 2.8h12v2.4H2z"/><path d="M3.2 5.2V13h9.6V5.2"/><path d="M6.4 8.1h3.2"/></svg>
                </button>
                <button class="col-refresh no-spin" id="tag-push" title="${t('ui.tags')}">
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"><path d="M2 2h5l7 7-5 5-7-7z"/><circle cx="4.6" cy="4.6" r="1"/></svg>
                </button>
                <button class="col-refresh" id="rf-branch" title="${t('ui.refreshBranches')}">
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9"/><path d="M13.5 1.5v3h-3"/></svg>
                </button>
            </div>
            <div id="btree"></div>
        </div>
        <div class="resizer" id="resizer-left"></div>
        <div id="center">
            <div id="cbar">
                <div class="tb search-tb">
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="6.5" cy="6.5" r="4.5"/><line x1="10" y1="10" x2="14.5" y2="14.5"/></svg>
                    <input id="f-search" type="text" placeholder="${t('ui.searchCommits')}">
                    <button class="clr" style="display:none" id="clr-search" title="${t('ui.clear')}" type="button">&#10005;</button>
                    <button class="mode-btn" id="tg-regex" type="button" data-title="${t('ui.searchRegex')}">.*</button>
                    <button class="mode-btn" id="tg-case" type="button" data-title="${t('ui.searchCase')}">Cc</button>
                </div>
                <button id="btn-more-filters" type="button" data-title="${t('ui.filterMore')}">
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M6 3.5L10.5 8L6 12.5"/></svg>
                </button>
                <div class="tb author-dropdown-wrapper">
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="5" r="3"/><path d="M2.5 14c0-3 2.5-5 5.5-5s5.5 2 5.5 5"/></svg>
                    <input id="f-author" type="text" placeholder="${t('ui.author')}" autocomplete="off">
                    <div id="author-dropdown" class="author-dropdown"></div>
                    <button class="clr" style="display:none" id="clr-author" title="${t('ui.clear')}" type="button">&#10005;</button>
                </div>
                <label class="tb">
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 2.5h6l4 4V13.5H3z"/><path d="M9 2.5v4h4"/></svg>
                    <input id="f-path" type="text" placeholder="${t('ui.filterPath')}">
                    <button class="clr" style="display:none" id="clr-path" title="${t('ui.clear')}" type="button">&#10005;</button>
                </label>
                <div class="tb date" id="date-range">
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="3" width="12" height="11" rx="1"/><line x1="2" y1="6.5" x2="14" y2="6.5"/><line x1="5.5" y1="1.5" x2="5.5" y2="4"/><line x1="10.5" y1="1.5" x2="10.5" y2="4"/></svg>
                    <button class="dr-trigger" id="date-trigger" type="button" data-title="${t('ui.dateRangeHint')}"><span class="dr-text placeholder" id="dr-text">${t('ui.dateRange')}</span></button>
                    <button class="clr" style="display:none" id="clr-date" title="${t('ui.clearDate')}" type="button">&#10005;</button>
                </div>
                <button id="btn-reflog" title="${t('ui.reflog')}">
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M14.2 8a6.2 6.2 0 1 1-1.8-4.4"/><path d="M14.4 1.6v2.8h-2.8"/><path d="M8 4.6V8l2.6 1.6"/></svg>
                </button>
                <button id="btn-refresh" title="${t('ui.refreshCommits')}">
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9"/><path d="M13.5 1.5v3h-3"/></svg>
                </button>
                <button id="tg-graph" type="button" data-title="${t('ui.hideGraph')}">
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="4" cy="3.5" r="1.6"/><circle cx="4" cy="12.5" r="1.6"/><circle cx="11.5" cy="8" r="1.6"/><path d="M4 5.1v5.8M5.4 4.4l4.6 2.8M5.4 11.6l4.6-2.8"/></svg>
                </button>
            </div>
            <div id="rev-bar" style="display: none;">
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="5.6"/><circle cx="8" cy="8" r="1.6"/><path d="M8 .8v2M8 13.2v2M.8 8h2M13.2 8h2"/></svg>
                <span id="rev-text"></span>
                <button id="rev-leave" type="button"></button>
            </div>
            <div id="search-busy" class="search-busy"></div>
            <div id="scroll"><div id="top-loader"><span class="spin"></span>${t('ui.loading')}</div><div id="rows"></div><div id="loader"><span class="spin"></span>${t('ui.loading')}</div><div id="rows-busy" class="busy"><span class="spin"></span>${t('ui.loadingCommits')}</div></div>
        </div>
        <div class="resizer" id="resizer-right"></div>
        <div id="right">
            <div class="repo-row">
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M3.5 1.5h6l3 3v10h-9z"/></svg>
                <span id="repo-name"></span>
                <button class="col-refresh" id="tg-files" title="${t('ui.showCommitFiles')}" style="margin-left:auto">
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/></svg>
                </button>
                <button class="col-refresh" id="rf-files" title="${t('ui.refreshFiles')}">
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9"/><path d="M13.5 1.5v3h-3"/></svg>
                </button>
            </div>
            <div id="d-busy" class="busy"><span class="spin"></span>${t('ui.loadingCommitFiles')}</div>
            <div id="d-files"></div>
            <div class="resizer-v" id="resizer-info"></div>
            <div id="d-preview" style="display: none;">
                <div class="dp-head">
                    <span class="dp-path" id="dp-path"></span>
                    <button class="col-refresh no-spin" id="dp-editor" type="button" title="${t('preview.openInEditor')}">
                        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M9 2.5h4.5V7"/><path d="M13.2 2.8 7.5 8.5"/><path d="M11 9.5v3.2a1.3 1.3 0 0 1-1.3 1.3H3.3A1.3 1.3 0 0 1 2 12.7V6.3A1.3 1.3 0 0 1 3.3 5h3.2"/></svg>
                    </button>
                    <button class="col-refresh no-spin" id="dp-close" type="button" title="${t('preview.close')}">&#10005;</button>
                </div>
                <div id="dp-body"></div>
            </div>
            <div class="resizer-v" id="resizer-preview" style="display: none;"></div>
            <div id="d-info"></div>
        </div>
    </div>
    <div id="repo-state"></div>
    <script nonce="${nonce}">window.__INITIAL__=${payloadJson};window.I18N_STRINGS=${i18nJson};</script>
    <script nonce="${nonce}" src="${jsUri}"></script>
</body>
</html>`;
    }

    /** Re-render the webview with the active locale (language switch). The
     *  ready handshake + persisted view state restore the UI afterwards. */
    public relocalize(): void {
        if (this._view) {
            this._view.webview.html = this._getSkeletonHtml();
        }
    }

    private _nonce(): string {
        return crypto.randomBytes(16).toString('hex');
    }
}
