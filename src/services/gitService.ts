import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AsyncLocalStorage } from 'async_hooks';
import {
    runGit,
    splitNul,
    GitRunOptions,
    GitCommandCancelledError,
    isCancellableGitQuery,
    isGitCommandCancelled
} from './gitRunner';
import {
    executeSquashGroups,
    orderHistoryOldestFirst,
    planSquashGroups,
    SquashFiles,
    SquashGroup,
    SquashRun
} from './squash';
import { RefsReader } from './refsReader';
import { RecentBranchReader, RECENT_BRANCH_LIMIT } from './branchMarks';
import { GitAskpass } from './askpass';
import { PersistedBranchCache } from './persistedBranchCache';
import { hasLinkedWorktrees, linkedWorktreeStamp, resolveCommonDir, resolveGitDir } from './gitPaths';
import { readWindowsSystemProxy } from './systemProxy';
import { REFS_SNAPSHOT_ARGS, RefsSnapshot, parseRefsSnapshot } from './refsSnapshot';
import { logger } from './logger';
import type { GitApiBackend } from './gitApiBackend';
import {
    GitCommit,
    assertShellSafe,
    assertRef,
    assertHash,
    LruCache,
    parseLogLine,
    parseGraphLine,
    parseSymbolicRef,
    parseRefPath,
    parseWorkingTreeSummary,
    parseStatusEntries,
    parseStashList,
    stashRef,
    parseWorktreeList,
    applyWorktreeLiveness,
    parsePathFilter,
    parseReflogList,
    findStaleLock,
    operationFromStateFiles,
    remoteUrlToWebBase,
    parseGitConfigRemoteUrl,
    parseGitConfigRemoteNames,
    parseRemoteList,
    assertRemoteName,
    formatGitError,
    classifyGitNetworkFailure,
    isMissingGitBinary,
    parseDiffTreeRawNumstat,
    isBinaryNumstat,
    redactUrlCredentials,
    gitFailureHost,
    pickFetchRemote,
    remoteNameFromUpstream,
    refsTagsFirst,
    parseLsRemoteTags,
    parseContainingBranchRefs,
    RemoteTagRef,
    matchRemoteBranch,
    resolvePushTarget,
    collectRepositoryRoots,
    discoverRepositoryRoots,
    repositoryKey,
    RepositoryOption,
    InProgressOperation,
    StashEntry,
    ReflogEntry,
    WorktreeEntry,
    StatusEntry,
    RemoteInfo,
    WorkingTreeSummary,
    EMPTY_TREE_HASH,
    parseDiffPreview,
    shSingleQuote,
    DiffPreview
} from './gitUtils';
import { t } from '../i18n';

export {
    GitCommit,
    assertShellSafe,
    assertRef,
    assertHash,
    LruCache,
    parseLogLine,
    parseGraphLine,
    tagNameProblem,
    InProgressOperation,
    StashEntry,
    ReflogEntry,
    WorktreeEntry,
    RepositoryOption
} from './gitUtils';

export interface GraphCommit {
    hash: string;
    shortHash: string;
    message: string;
    author: string;
    authorEmail: string;
    date: string;
    committer: string;
    committerEmail: string;
    committerDate: string;
    parents: string[];
    refs: string[];
    /** Subset of `refs` that are tags — authoritative, from the refs directory. */
    tags: string[];
    isMerge: boolean;
}

export interface GraphData {
    commits: GraphCommit[];
    branches: string[];
}

export interface LogFilters {
    text?: string;
    /** Search `text` as a regular expression instead of a literal substring. */
    regex?: boolean;
    /** Leave `text` case-sensitive (the default search ignores case, like IDEA's "Cc"). */
    caseSensitive?: boolean;
    author?: string;
    from?: string;
    to?: string;
    /** Comma-separated pathspecs: only commits touching these paths are listed. */
    path?: string;
}

export interface LogOptions {
    limit?: number;
    skip?: number;
    branch?: string;
    filters?: LogFilters;
    force?: boolean;
    /**
     * Drop every commit reachable from this one, so the walk returns only what
     * came *after* it (up to `branch`). Used to fill the rows above a rooted
     * commit list.
     */
    excludeAncestorsOf?: string;
}

export interface BranchDetails {
    current: string;
    local: Array<{ name: string; upstream?: string; ahead: number; behind: number }>;
    remote: Array<{ name: string }>;
}

export interface PushPreviewCommit {
    hash: string;
    shortHash: string;
    message: string;
    author: string;
    date: string;
}

/** Everything the push dialog needs for one target remote. */
export interface PushPreview {
    branch: string;
    remote: string;
    /** Every configured remote, so the dialog can offer another target. */
    remotes: string[];
    remoteExists: boolean;
    isFirstPush: boolean;
    hasUpstream: boolean;
    aheadCount: number;
    behindCount: number;
    /** Ref the aggregate diff compares against; undefined before the first push. */
    baseRef?: string;
    commits: PushPreviewCommit[];
}

type BranchTrackMap = Map<string, { upstream?: string; ahead: number; behind: number }>;

export interface FileStat {
    status: string;
    path: string;
    /** Source path of a rename/copy, absent otherwise. */
    fromPath?: string;
    added: number;
    deleted: number;
}

export interface CommitDetail {
    hash: string;
    shortHash: string;
    message: string;
    author: string;
    authorEmail: string;
    authorDate: string;
    committer?: string;
    committerEmail?: string;
    committerDate?: string;
    /** Branches and tags pointing at this commit, tags first. */
    refs?: string[];
    /** Subset of `refs` that are tags — what the badge colours are keyed on. */
    tags?: string[];
}

/** Git dir writes arrive in bursts (one command touches several files). */
const WATCH_DEBOUNCE_MS = 250;
/**
 * Our own mutations run `_invalidateAfterMutation()` synchronously. The
 * watcher sees the same files ~250ms later; dropping the caches a second time
 * only bumps the volatile epoch again, which makes a freshly painted screen
 * look stale and starts a duplicate history query. External writes still pass,
 * because a read-side `invalidateVolatile()` never opens this window.
 */
const WATCH_SELF_WRITE_SUPPRESS_MS = 600;

/**
 * Temp files are named by the millisecond; a squash of several groups writes
 * several of them inside one, so the counter keeps the names apart.
 */
let _tempSeq = 0;

/** Top-level git dir files whose contents the caches depend on. */
const WATCHED_STATE_FILES = new Set(['HEAD', 'index', 'packed-refs', 'commondir']);

/**
 * The 「全部分支」 scope. `--all` is not it: `--all` means every ref under refs/,
 * so the list also picks up commits that belong to no branch at all. Measured in
 * this repo: 201 rows with `--all`, 198 with the three `refs/agents/<session>/
 * checkpoints/turn/N` commits an agent host leaves behind taken out; those rows
 * get no badge and no line in the tree on the left, because the decorations and
 * the branch list only read refs/heads, refs/remotes and refs/tags. Stash
 * entries polluted the same list for the same reason. Local + remote is also
 * what IDEA's "All branches" walks.
 */
const ALL_BRANCHES_SCOPE = ['--branches', '--remotes'];

/** Outcome of a tag push: what went out, and which tags the guard held back. */
export interface TagPushResult {
    remote: string;
    pushed: string[];
    /** Tags sitting on commits the remote does not have; pushing them would
     *  land the commit there without any remote branch pointing at it. */
    skipped: string[];
    /** The remote already carries the same tag at the same commit. */
    upToDate: string[];
    /** The remote carries this tag at another commit. Sending it would be
     *  rejected as a non-fast-forward, so it is left alone for the user to
     *  resolve in the remote-diff dialog — a batch must not overwrite it. */
    diverged: string[];
}

export class GitService {
    /** Max cached entries per cache (branch list / commit log / per-commit files). */
    static readonly CACHE_MAX = 20; // Reduced from 30 to save memory
    /**
     * Per-commit payloads are fetched in browsing bursts (a multi-select, then
     * arrow-keying through rows); a shallow cache evicted the very entries the
     * next click needed. Still bounded, just wider than the graph caches.
     */
    static readonly DETAIL_CACHE_MAX = 100;

    /**
     * Lines of a single file's diff the panel is willing to draw. Past this the
     * message payload and the DOM both stop being a preview; the full patch stays
     * one double-click away in the editor.
     */
    static readonly DIFF_PREVIEW_LINES = 1200;
    
    private _repositoryPath: string | undefined;
    private _selectedBranch: string | undefined;
    private _selectedCommitHash: string | undefined;
    private _commitSearchKeyword: string | undefined;
    private _authorFilter: string | undefined;
    private _dateFromFilter: string | undefined;
    private _dateToFilter: string | undefined;

    // Volatile caches: invalidated whenever history/refs change
    private _graphCache = new LruCache<GraphData>(GitService.CACHE_MAX);
    /**
     * Bumped on every volatile-cache drop. Pure bookkeeping: nothing about the
     * caches themselves changes. The view puts this in its paint signature so a
     * screen cached before an external ref change is never replayed as current.
     */
    private _volatileEpoch = 0;
    private _branchCache = new LruCache<BranchDetails>(GitService.CACHE_MAX);
    // Immutable caches: keyed by commit hash, safe until evicted
    private _filesCache = new LruCache<FileStat[]>(GitService.DETAIL_CACHE_MAX);
    private _detailCache = new LruCache<CommitDetail>(GitService.DETAIL_CACHE_MAX);
    /** commit -> diff base. A commit's parent never moves, so this one needs no invalidation. */
    private _diffBaseCache = new LruCache<string>(100);
    /**
     * Inline diff previews keyed by (repo, base, target, path). Only full-hash
     * endpoints are stored: those name immutable objects, while `stash@{N}` and
     * branch names move under the same string.
     */
    private _previewCache = new LruCache<DiffPreview>(30);
    /** `git worktree list` output, tagged with the filesystem stamp it was read under. */
    private _worktreeCache: { signature: string; entries: WorktreeEntry[] } | null = null;

    // Commit index cache: bounded LRU to avoid unbounded growth
    private _commitIndex = new LruCache<GraphCommit>(200); // Reduced from 500 to save memory
    
    // Refs reader: branch/tag mappings straight from .git filesystem (TTL-cached)
    private _refsReader = new RefsReader(() => this._repositoryPath);
    // HEAD's checkout log, also read from disk: it records checkouts made outside
    // this extension, which is the only way "recent branches" can mean anything.
    private _recentBranches = new RecentBranchReader(() => this._repositoryPath);
    /**
     * The single refs snapshot behind both branch divergence info and tag→commit
     * mapping: one `for-each-ref refs/heads refs/tags` answers both, and the two
     * queries used to run separately on every first paint. 3s TTL + in-flight
     * dedupe, invalidated by ref-mutating operations. Tag names still need the
     * peel only git can do — an annotated tag whose object is packed has no loose
     * file to inflate, so a refs-directory read would report the tag-object hash
     * and the badge would silently vanish.
     */
    private _refsSnapshotCache: { at: number; snap: RefsSnapshot } | undefined;
    private _refsSnapshotPromise: Promise<RefsSnapshot | undefined> | undefined;
    // Persistent branch cache (workspaceState Memento, versioned payload)
    private _persistedCache: PersistedBranchCache;
    
    // Cherry-pick resume state: persisted to workspaceState for crash recovery
    private static readonly CHERRY_PICK_RESUME_KEY = 'git-charm.cherryPickResume';

    // Git-root discovery is a filesystem walk; memoize per start dir
    private _rootMemo = new Map<string, string | undefined>();
    private _rootKey: string | undefined;
    private _rootValue: string | undefined;
    // Repositories found by listing below the workspace folders; the one part of
    // discovery that reads directories, so it is kept until the layout changes.
    private _discoveredRoots: string[] | undefined;
    // Repository the user pinned in the panel's switcher (multi-root workspaces).
    // Wins over discovery while it is still a repository; persisted per workspace.
    private _pinnedRoot: string | undefined;
    private readonly _memento: vscode.Memento;
    private static readonly PINNED_REPOSITORY_KEY = 'idea-git.selectedRepository';
    // A positive `git --version` probe from an earlier session. Stored per
    // workspace; only the positive result is remembered (see the constructor).
    private static readonly GIT_AVAILABLE_KEY = 'idea-git.gitAvailable';
    // Cached result of the `git --version` probe (undefined = not probed yet)
    private _gitAvailable: boolean | undefined;

    // Git directory watcher: external changes (CLI, other tools) invalidate caches
    private _repoWatchers: fs.FSWatcher[] = [];
    private _workspaceFoldersListener: vscode.Disposable | undefined;
    private _watchDebounce: NodeJS.Timeout | undefined;
    private _watchRequested = false;
    /** Until this timestamp, watcher events belong to a mutation we just ran. */
    private _selfWriteUntil = 0;
    private readonly _watchTokens = new Set<symbol>();

    // Credential prompts for remotes; absent when the host provides no askpass
    private readonly _askpass: GitAskpass | undefined;
    private readonly _queryCancellation = new AsyncLocalStorage<AbortSignal>();

    /**
     * OPTIONAL read-only backend backed by the built-in Git extension's public
     * API v1. Undefined (the default) means every capability uses the local
     * implementation below. Each method only *offers* a result; `undefined`
     * falls through to the unchanged local code. See `gitApiBackend.ts`.
     */
    private _apiBackend: GitApiBackend | undefined;

    constructor(memento: vscode.Memento, askpass?: GitAskpass, apiBackend?: GitApiBackend) {
        this._askpass = askpass;
        this._apiBackend = apiBackend;
        this._memento = memento;
        this._persistedCache = new PersistedBranchCache(memento, () => this._repositoryPath);
        // A pin from an earlier session is only honoured while that folder is
        // still a repository; otherwise discovery takes over unchanged.
        this._pinnedRoot = this._isRepository(memento.get<string>(GitService.PINNED_REPOSITORY_KEY));
        // A machine that had git last session almost always still has it, so the
        // remembered positive skips the `git --version` spawn that otherwise sits
        // in front of the first data load. It is only a shortcut, not a belief:
        // the first real command doubles as the re-probe, and a spawn that never
        // reaches the binary (_noteMissingGit) flips this off. A remembered
        // negative is never restored — git may have been installed since.
        if (memento.get<boolean>(GitService.GIT_AVAILABLE_KEY) === true) {
            this._gitAvailable = true;
        }
        this._repositoryPath = this._resolveRoot();

        // Load persisted branch cache on startup
        const cachedBranches = this._persistedCache.load();
        if (cachedBranches && this._repositoryPath) {
            // Note: current branch is not persisted, filled by getBranchesWithDetails
            this._branchCache.set(`${this._repositoryPath}|details`, cachedBranches as BranchDetails);
        }

        this._workspaceFoldersListener = vscode.workspace.onDidChangeWorkspaceFolders(() => {
            // Only clear root memo when workspace folders change; keep caches alive
            this._resetRootDiscovery();
            // Re-resolve root for new workspace
            this._repositoryPath = this._resolveRoot();
            this._startRepositoryWatch();
        });
    }

    /**
     * Hot-swap the optional public-API backend (e.g. when the built-in Git
     * extension becomes enabled, disabled, or the selected repository changes).
     * Passing `undefined` is a full, immediate fallback to the local code.
     */
    setApiBackend(backend: GitApiBackend | undefined): void {
        this._apiBackend = backend;
    }

    /** The optional backend, but only while it still belongs to this repository. */
    private get _api(): GitApiBackend | undefined {
        return this._apiBackend && this._apiBackend.matchesRoot(this._repositoryPath)
            ? this._apiBackend : undefined;
    }

    /**
     * Watch the git directory so changes made outside this extension (CLI
     * commits, fetches, branch switches by other tools) drop the caches that
     * would otherwise go stale. Replaces the state events we used to borrow
     * from vscode.git; debounced because git writes many files per command.
     */
    watchRepositoryChanges(): vscode.Disposable {
        this._watchRequested = true;
        this._startRepositoryWatch();

        const token = Symbol('gitWatch');
        this._watchTokens.add(token);

        return new vscode.Disposable(() => {
            this._watchTokens.delete(token);
            if (this._watchTokens.size === 0) {
                this._watchRequested = false;
                this._stopRepositoryWatch();
            }
        });
    }

    private _startRepositoryWatch(): void {
        this._stopRepositoryWatch();
        if (!this._watchRequested) {return;}

        const repoPath = this._resolveRoot();
        const gitDir = repoPath ? resolveGitDir(repoPath) : undefined;
        if (!gitDir) {return;}

        // HEAD/index/packed-refs live in the worktree's own git dir; refs may be
        // shared through commondir, so both places get a watcher.
        const targets: Array<{ dir: string; recursive: boolean }> = [
            { dir: gitDir, recursive: false },
            { dir: path.join(resolveCommonDir(gitDir), 'refs'), recursive: true }
        ];
        for (const target of targets) {
            if (!fs.existsSync(target.dir)) {continue;}
            try {
                const watcher = fs.watch(target.dir, { recursive: target.recursive }, (_event, filename) => {
                    if (target.recursive || !filename || WATCHED_STATE_FILES.has(filename.toString())) {
                        this._scheduleWatchInvalidation();
                    }
                });
                // Watching is a nicety: on failure the explicit invalidation after
                // every mutation plus the webview's HEAD poll still keeps UI correct.
                watcher.on('error', () => watcher.close());
                this._repoWatchers.push(watcher);
            } catch { /* platform without watch support */ }
        }
    }

    private _scheduleWatchInvalidation(): void {
        if (this._watchDebounce) {clearTimeout(this._watchDebounce);}
        this._watchDebounce = setTimeout(() => {
            this._watchDebounce = undefined;
            if (Date.now() < this._selfWriteUntil) {
                logger.debug('[GitCharm] Watcher event follows our own mutation; caches were already dropped');
                return;
            }
            logger.debug('[GitCharm] Git directory changed, volatile caches dropped');
            this.invalidateVolatile();
        }, WATCH_DEBOUNCE_MS);
    }

    private _stopRepositoryWatch(): void {
        for (const watcher of this._repoWatchers) {
            try { watcher.close(); } catch { /* already closed */ }
        }
        this._repoWatchers = [];
        if (this._watchDebounce) {
            clearTimeout(this._watchDebounce);
            this._watchDebounce = undefined;
        }
    }

    get repositoryPath(): string | undefined {
        return this._resolveRoot();
    }

    /**
     * Whether a `git` binary can be spawned at all. Separates "git is not
     * installed / not on PATH" from "this folder is not a repository" so the
     * panel can give the right guidance. The result is cached because the probe
     * runs on a hot path; pass `force` after the user asks to re-check.
     */
    async isGitAvailable(force: boolean = false): Promise<boolean> {
        if (!force && this._gitAvailable !== undefined) {return this._gitAvailable;}
        const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
        try {
            await runGit(['--version'], { cwd, timeoutMs: 8000 });
            this._gitAvailable = true;
            // Fire and forget: failing to remember is harmless, the probe repeats.
            void this._memento.update(GitService.GIT_AVAILABLE_KEY, true);
        } catch (error) {
            // Only a failed spawn (git missing / not executable) means "no git";
            // a non-zero exit comes from a binary that is installed and working.
            this._gitAvailable = !isMissingGitBinary(error);
            logger.debug('[GitCharm] git binary probe:', this._gitAvailable, error);
        }
        return this._gitAvailable;
    }

    /**
     * A spawn failed before git ran. Remember it so the next `isGitAvailable()`
     * answers without another probe and the panel can fall back to the "no git"
     * guidance instead of repeating a toast nobody can act on.
     */
    private _noteMissingGit(error: unknown): void {
        if (!isMissingGitBinary(error) || this._gitAvailable === false) {return;}
        logger.info('[GitCharm] git binary disappeared; dropping the remembered availability');
        this._gitAvailable = false;
        void this._memento.update(GitService.GIT_AVAILABLE_KEY, undefined);
    }

    /**
     * Drop the memoised git-root discovery and re-read the filesystem. Call this
     * after `git init` or when an external tool creates/removes `.git`, so the
     * panel reacts without a restart.
     */
    refreshRepositoryPath(): string | undefined {
        this._resetRootDiscovery();
        this.clearAllCaches();
        const root = this._resolveRoot();
        // The watcher follows a specific directory, so a new repo (git init, clone)
        // or a removed one needs the watch re-pointed.
        this._startRepositoryWatch();
        return root;
    }

    /**
     * Repositories the panel can offer, in workspace order and deduplicated: the
     * repository behind each workspace folder plus every sibling project below a
     * plain parent directory, so several folders of one repository still give a
     * single entry. Purely filesystem — no subprocess per folder, one bounded
     * directory listing per level the scan descends.
     */
    listRepositories(): RepositoryOption[] {
        const roots = this._discoverRoots();
        const current = this._resolveRoot();
        if (current && !roots.some(r => repositoryKey(r) === repositoryKey(current))) {
            // Pinned root outside every workspace folder (e.g. a linked worktree)
            roots.unshift(current);
        }
        return roots.map(root => ({ path: root, name: path.basename(root) }));
    }

    /**
     * Workspace folders resolved to repositories, in workspace order. A folder
     * opened inside a repository resolves upward; a folder opened above a dozen
     * sibling projects has to be listed downward instead, which is the layout the
     * implicit lookup cannot see at all.
     */
    private _discoverRoots(): string[] {
        if (this._discoveredRoots) {return [...this._discoveredRoots];}
        const folders = (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath);
        const upward = collectRepositoryRoots(folders, dir => this._probeRoot(dir));
        const downward = discoverRepositoryRoots(
            folders,
            (dir, child) => path.join(dir, child),
            dir => this._hasGitDir(path.join(dir, '.git')),
            dir => this._listChildDirs(dir)
        );
        const roots = collectRepositoryRoots([...upward, ...downward], dir => dir);
        this._discoveredRoots = roots;
        return [...roots];
    }

    /**
     * Immediate subdirectories of `dir`. A directory that cannot be read (no
     * permission, deleted between listing and stat) simply contributes nothing.
     */
    private _listChildDirs(dir: string): string[] {
        try {
            return fs.readdirSync(dir, { withFileTypes: true })
                .filter(entry => entry.isDirectory())
                .map(entry => entry.name);
        } catch (error) {
            logger.debug('[GitCharm] repository scan skipped:', dir, error);
            return [];
        }
    }

    /**
     * Show one repository in the panel. Everything learned about the previous
     * root is dropped — caches, refs, selected branch/commit and the filesystem
     * watch — because an entry from another repository reads as real data (branch
     * names and short hashes collide harmlessly between projects). `undefined`
     * hands the choice back to automatic discovery. Persisted per workspace.
     */
    selectRepository(root: string | undefined): void {
        this._pinnedRoot = this._isRepository(root);
        void this._memento.update(GitService.PINNED_REPOSITORY_KEY, this._pinnedRoot);
        this._resetRootDiscovery();
        this.clearAllCaches();
        this._selectedBranch = undefined;
        this._selectedCommitHash = undefined;
        this._repositoryPath = this._resolveRoot();
        this._startRepositoryWatch();
    }

    /**
     * Keep a candidate repository path only if it really is one. Anything else —
     * including a pin left over from a session whose folder has since moved —
     * resolves to undefined so discovery takes over instead of failing every
     * command against a dead path.
     */
    private _isRepository(candidate: string | undefined): string | undefined {
        if (typeof candidate !== 'string' || !candidate) {return undefined;}
        return this._hasGitDir(path.join(candidate, '.git')) ? candidate : undefined;
    }

    /**
     * True once at least one commit exists anywhere in the repository. A freshly
     * initialised repo has none, and every history command would fail there.
     */
    async hasAnyCommit(): Promise<boolean> {
        // Any branch or tag ref points at a commit, so the refs read from disk
        // answer the common case without a subprocess; only ref-less states
        // (fresh init, detached-only history) fall through to rev-list.
        if (this._refsReader.readBranchRefs().size > 0) {return true;}
        const output = await this.executeGitArgs(['rev-list', '--all', '--max-count=1'], { timeoutMs: 8000 });
        return output.trim() !== '';
    }

    /** Working-tree change counts for the empty-repository guidance page. */
    async getWorkingTreeSummary(): Promise<WorkingTreeSummary> {
        const raw = await this.executeGitArgs(['status', '--porcelain', '-z'], { timeoutMs: 10000 });
        return parseWorkingTreeSummary(raw);
    }

    /**
     * Per-file index/worktree status. Untracked directories are expanded to their
     * files so callers can offer stage/discard on each entry.
     */
    async getStatusEntries(): Promise<StatusEntry[]> {
        const raw = await this.executeGitArgs(['status', '--porcelain', '-z', '--untracked-files=all'], { timeoutMs: 10000 });
        return parseStatusEntries(raw);
    }

    /**
     * Create a repository in `cwd` (which must not be inside one already).
     * Not repo-scoped, so it runs straight through the runner with an explicit cwd.
     */
    async initRepository(cwd: string): Promise<void> {
        await runGit(['init'], { cwd, timeoutMs: 20000 });
    }

    /**
     * Save cherry-pick resume state to workspaceState for crash recovery.
     */
    saveCherryPickResume(remainingHashes: string[], conflictHash: string, memento: vscode.Memento): void {
        const key = GitService.CHERRY_PICK_RESUME_KEY;
        const value = { remainingHashes, conflictHash, timestamp: Date.now() };
        memento.update(key, value);
    }

    /**
     * Load cherry-pick resume state from workspaceState.
     * Returns null if no saved state or state is stale (> 24 hours).
     */
    loadCherryPickResume(memento: vscode.Memento): { remainingHashes: string[]; conflictHash: string } | null {
        const key = GitService.CHERRY_PICK_RESUME_KEY;
        const value = memento.get<{ remainingHashes: string[]; conflictHash: string; timestamp: number }>(key);
        
        if (!value) {return null;}
        
        // Clear state if older than 24 hours (prevent stale data)
        const age = Date.now() - value.timestamp;
        if (age > 24 * 60 * 60 * 1000) {
            memento.update(key, undefined);
            return null;
        }
        
        return { remainingHashes: value.remainingHashes, conflictHash: value.conflictHash };
    }

    /**
     * Clear cherry-pick resume state after successful completion.
     */
    clearCherryPickResume(memento: vscode.Memento): void {
        memento.update(GitService.CHERRY_PICK_RESUME_KEY, undefined);
    }

    /**
     * Forget everything root discovery remembers: the per-directory walk-up memo,
     * the resolved root and the directory listing behind the repository list.
     * Called wherever the workspace layout may have changed (folders added or
     * removed, `git init`, a clone appearing or disappearing).
     */
    private _resetRootDiscovery(): void {
        this._rootMemo.clear();
        this._rootKey = undefined;
        this._rootValue = undefined;
        this._discoveredRoots = undefined;
    }

    /**
     * Resolve the git root for the current workspace/active editor, re-probing
     * only when the set of candidate start directories changes.
     */
    private _resolveRoot(): string | undefined {
        const folders = vscode.workspace.workspaceFolders ?? [];
        const editorUri = vscode.window.activeTextEditor?.document?.uri;
        const editorDir = editorUri ? require('path').dirname(editorUri.fsPath) : '';
        const key = folders.map(f => f.uri.fsPath).join('\u0000') + '\u0001' + editorDir;
        if (key !== this._rootKey) {
            this._rootKey = key;
            this._rootValue = this._findGitRoot();
        }
        this._repositoryPath = this._rootValue;
        return this._rootValue;
    }

    get selectedBranch(): string | undefined {
        return this._selectedBranch;
    }

    set selectedBranch(branch: string | undefined) {
        this._selectedBranch = branch;
    }

    get selectedCommitHash(): string | undefined {
        return this._selectedCommitHash;
    }

    set selectedCommitHash(hash: string | undefined) {
        this._selectedCommitHash = hash;
    }

    get commitSearchKeyword(): string | undefined {
        return this._commitSearchKeyword;
    }

    set commitSearchKeyword(keyword: string | undefined) {
        this._commitSearchKeyword = keyword;
    }

    get authorFilter(): string | undefined {
        return this._authorFilter;
    }

    set authorFilter(value: string | undefined) {
        this._authorFilter = value;
    }

    get dateFromFilter(): string | undefined {
        return this._dateFromFilter;
    }

    set dateFromFilter(value: string | undefined) {
        this._dateFromFilter = value;
    }

    get dateToFilter(): string | undefined {
        return this._dateToFilter;
    }

    set dateToFilter(value: string | undefined) {
        this._dateToFilter = value;
    }

    /**
     * Check if any search filter is active
     */
    hasActiveFilters(): boolean {
        return !!(this._commitSearchKeyword || this._authorFilter || this._dateFromFilter || this._dateToFilter);
    }

    /**
     * Clear all search filters
     */
    clearAllFilters(): void {
        this._commitSearchKeyword = undefined;
        this._authorFilter = undefined;
        this._dateFromFilter = undefined;
        this._dateToFilter = undefined;
    }

    /**
     * Get full metadata for a single commit
     */
    async getCommitDetail(hash: string, force: boolean = false): Promise<CommitDetail> {
        assertHash(hash);
        const key = `${this._repositoryPath ?? ''}|${hash}`;
        const hit = force ? undefined : this._detailCache.get(key);
        if (hit) {return hit;}

        // The graph log already carries every field this card shows, so a row
        // the user clicked needs no second process. Only commits reached from
        // outside the list (blame, file history, reflog) fall back to `show`.
        const indexed = force ? undefined : this._commitIndex.get(hash);
        if (indexed) {
            const detail: CommitDetail = {
                hash: indexed.hash,
                shortHash: indexed.shortHash,
                message: indexed.message,
                author: indexed.author,
                authorEmail: indexed.authorEmail,
                authorDate: indexed.date,
                committer: indexed.committer,
                committerEmail: indexed.committerEmail,
                committerDate: indexed.committerDate,
                refs: indexed.refs,
                tags: indexed.tags
            };
            this._detailCache.set(key, detail);
            return detail;
        }

        // Format includes both author and committer info. NUL-separated for the
        // same reason as the graph log: a subject may contain any other char.
        // %an=author name, %ae=author email, %ai=author date
        // %cn=committer name, %ce=committer email, %ci=committer date
        const [output, refs] = await Promise.all([
            this.executeGitArgs([
                'show', '-s', '--format=%H%x00%h%x00%s%x00%an%x00%ae%x00%ai%x00%cn%x00%ce%x00%ci', hash
            ]),
            this._refsAtCommit(hash)
        ]);
        const parts = output.trimEnd().split('\0');

        const detail: CommitDetail = {
            hash: parts[0] || hash,
            shortHash: parts[1] || hash.substring(0, 7),
            message: parts[2] || '',
            author: parts[3] || '',
            authorEmail: parts[4] || '',
            authorDate: parts[5] || '',
            committer: parts[6] || '',
            committerEmail: parts[7] || '',
            committerDate: parts[8] || '',
            refs: refs.refs,
            tags: refs.tags
        };
        
        this._detailCache.set(key, detail);
        return detail;
    }

    /**
     * Branches and tags that point at `hash`, in the same shape the log rows
     * carry (tags first). One `for-each-ref` over all refs: annotated tags point
     * at a tag object, so both the raw and the peeled hash have to be compared.
     */
    private async _refsAtCommit(hash: string): Promise<{ refs: string[]; tags: string[] }> {
        const output = await this.executeGitArgs([
            'for-each-ref', 'refs/heads/', 'refs/remotes/', 'refs/tags/',
            '--format=%(refname)%09%(refname:short)%09%(objectname)%09%(*objectname)'
        ]);
        const tags: string[] = [];
        const branches: string[] = [];
        for (const line of output.split('\n')) {
            if (!line.trim()) {continue;}
            const [full, short, object, peeled] = line.split('\t');
            if (object !== hash && peeled !== hash) {continue;}
            if (full.startsWith('refs/tags/')) {tags.push(short);}
            else {branches.push(short);}
        }
        return { refs: refsTagsFirst([...tags, ...branches], tags), tags };
    }

    /**
     * Order commits newest → oldest by **history**, not by author date.
     *
     * Author dates lie: a cherry-pick or rebase keeps the original author date
     * while landing on top of the branch. Measured in bouncePy — `cfccce3` is
     * authored 13:39 but is the child of `5f8c82d` (authored 14:48, committed
     * 14:48 vs 16:09). Sorting a multi-commit group by author time therefore
     * picked the child as "oldest" and its own parent as "newest", so the file
     * comparison opened a commit against itself and looked silently broken.
     *
     * This used to ask `rev-list --no-walk --topo-order`, which cannot answer the
     * question: `--no-walk` removes the walk there is no ordering of, and git hands
     * the commits back in the order it was given (measured on a linear history —
     * `b z a y` in, `b z a y` out). That is click order, so every caller that read
     * the two ends of this list was reading whichever commit happened to be clicked
     * first. The walk-based ordering lives in squash.ts and is shared from there.
     */
    async orderCommitsByHistory(hashes: readonly string[]): Promise<string[]> {
        const run: SquashRun = args => this.executeGitArgs(args, { timeoutMs: 20000 });
        const oldestFirst = await orderHistoryOldestFirst(run, hashes);
        return [...oldestFirst].reverse();
    }

    /**
     * Check whether a file exists at a given ref (branch/commit)
     */
    async blobExists(ref: string, filePath: string): Promise<boolean> {
        assertShellSafe(ref, t('label.ref'));
        assertShellSafe(filePath, t('label.filePath'));
        const viaApi = await this._api?.tryBlobExists(ref, filePath);
        if (viaApi !== undefined) {return viaApi;}
        try {
            await this.executeGitArgs(['cat-file', '-e', this._objectSpec(ref, filePath)]);
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Get files changed in a commit together with added/deleted line counts
     */
    async getCommitFilesWithStats(hash: string, force: boolean = false): Promise<FileStat[]> {
        assertHash(hash);
        const key = this._filesKey(hash);
        const hit = force ? undefined : this._filesCache.get(key);
        if (hit) {return hit;}

        // One process carries both the raw status block and the numstat block.
        // NUL-delimited plumbing output is stable across versions and safe for
        // paths containing spaces, tabs or newlines. It has to be one process:
        // this is the critical path when a commit row is selected, and the two
        // queries used to run in parallel purely to hide each other's spawn.
        // --root is required for the initial commit: diff-tree diffs against the
        // first parent, so a parentless commit would otherwise report no files.
        const output = await this.executeGitArgs([
            'diff-tree', '--root', '--no-commit-id', '-r', '-M', '--raw', '--numstat', '-z', hash
        ]).catch(error => {
            if (isGitCommandCancelled(error)) {throw error;}
            return '';
        });

        const files = parseDiffTreeRawNumstat(output)[0]?.files ?? [];
        this._filesCache.set(key, files);
        return files;
    }

    /**
     * File lists for several commits in one process (`diff-tree --stdin`).
     * Multi-select used to cost three spawns per commit (detail, name-status,
     * numstat); detail now rides along in the log, and this folds the rest.
     * `--stdin` accepts only full hashes, so abbreviated input falls back to
     * the per-commit path (callers pass rev-list output, always full).
     */
    async getCommitFilesWithStatsBatch(hashes: readonly string[]): Promise<Map<string, FileStat[]>> {
        const unique = [...new Set(hashes)];
        unique.forEach(assertHash);
        const result = new Map<string, FileStat[]>();
        const missing: string[] = [];
        for (const hash of unique) {
            const cached = this._filesCache.get(this._filesKey(hash));
            if (cached) {result.set(hash, cached);} else {missing.push(hash);}
        }
        if (missing.length === 0) {return result;}

        if (!missing.every(hash => /^[0-9a-f]{40}$/i.test(hash))) {
            const lists = await Promise.all(missing.map(hash => this.getCommitFilesWithStats(hash)));
            missing.forEach((hash, i) => result.set(hash, lists[i]));
            return result;
        }

        const output = await this.executeGitArgs(
            ['diff-tree', '--stdin', '--root', '-r', '-M', '--raw', '--numstat', '-z'],
            { input: missing.join('\n') + '\n' }
        ).catch(error => {
            if (isGitCommandCancelled(error)) {throw error;}
            return '';
        });
        for (const group of parseDiffTreeRawNumstat(output)) {
            if (!group.hash) {continue;}
            this._filesCache.set(this._filesKey(group.hash), group.files);
            result.set(group.hash, group.files);
        }
        // An empty commit yields a hash with no files; a failed batch yields
        // nothing. Callers still merge a list per selected commit.
        for (const hash of missing) {
            if (!result.has(hash)) {result.set(hash, []);}
        }
        return result;
    }

    private _filesKey(hash: string): string {
        return `${this._repositoryPath ?? ''}|${hash}`;
    }

    /**
     * Find the git root directory.
     * Prioritizes workspace folders over the active editor's file location, and
     * requires a real `.git` layout (HEAD / gitdir redirect) so stale or
     * corrupted `.git` entries do not produce false positives.
     */
    private _findGitRoot(): string | undefined {
        const path = require('path');

        // An explicit panel choice wins while that folder is still a repository;
        // once it is gone, discovery resumes from the workspace folders unchanged.
        if (this._pinnedRoot && this._hasGitDir(path.join(this._pinnedRoot, '.git'))) {
            return this._pinnedRoot;
        }

        // Collect candidate start directories: workspace folders first, then active editor
        const candidates: string[] = [];

        if (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0) {
            for (const folder of vscode.workspace.workspaceFolders) {
                candidates.push(folder.uri.fsPath);
            }
        }

        const editor = vscode.window.activeTextEditor;
        if (editor?.document?.uri) {
            candidates.push(path.dirname(editor.document.uri.fsPath));
        }

        if (candidates.length === 0) {
            return undefined;
        }

        for (const startDir of candidates) {
            if (this._rootMemo.has(startDir)) {
                const memoized = this._rootMemo.get(startDir);
                if (memoized) {return memoized;}
                continue;
            }
            const root = this._probeRoot(startDir);
            this._rootMemo.set(startDir, root);
            if (root) {return root;}
        }

        return undefined;
    }

    /**
     * Walk up from `startDir` until a directory holding a real `.git` is found.
     * Detection is filesystem-only: spawning git here would make a missing git
     * binary indistinguishable from a folder that simply is not a repository.
     */
    private _probeRoot(startDir: string): string | undefined {
        let currentDir = startDir;
        while (currentDir !== path.dirname(currentDir)) {
            if (this._hasGitDir(path.join(currentDir, '.git'))) {
                return currentDir;
            }
            currentDir = path.dirname(currentDir);
        }
        return undefined;
    }

    /**
     * A `.git` directory is a repository when it carries HEAD; a `.git` file is
     * one when it redirects to a gitdir (worktree / submodule).
     */
    private _hasGitDir(gitPath: string): boolean {
        try {
            const stat = fs.lstatSync(gitPath);
            if (stat.isDirectory()) {
                return fs.existsSync(path.join(gitPath, 'HEAD'));
            }
            if (stat.isFile()) {
                return fs.readFileSync(gitPath, 'utf8').startsWith('gitdir:');
            }
        } catch {
            // Unreadable or absent .git — keep walking up
        }
        return false;
    }

    /**
     * Execute git with an argv array (no shell, no tokenizing). Returns raw
     * stdout untrimmed so NUL-terminated and exact-format output survives.
     */
    async executeGitArgs(args: string[], opts: Omit<GitRunOptions, 'cwd'> = {}): Promise<string> {
        const repo = this._resolveRoot();
        if (!repo) {
            throw new Error('No git repository found');
        }
        try {
            const signal = isCancellableGitQuery(args)
                ? (opts.signal ?? this._queryCancellation.getStore())
                : undefined;
            return await runGit(args, { cwd: repo, ...opts, signal });
        } catch (error) {
            this._noteMissingGit(error);
            throw error;
        }
    }

    /** Run a user-initiated read workflow with a signal inherited by Git queries. */
    withQueryCancellation<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
        return this._queryCancellation.run(signal, async () => {
            const result = await task();
            if (signal.aborted) {throw new GitCommandCancelledError([]);}
            return result;
        });
    }

    /**
     * Run a git command that mutates history/refs, then drop volatile caches
     * so subsequent reads reflect the new state.
     */
    private async _execMutate(args: string[], opts: Omit<GitRunOptions, 'cwd' | 'env'> = {}): Promise<string> {
        const out = await this._execWithLockRecovery(args, opts);
        this._invalidateAfterMutation();
        return out.trim();
    }

    /**
     * Mutating exec with extra environment variables. Needed for GIT_SEQUENCE_EDITOR:
     * the shell `VAR=x git ...` prefix does not work under Windows cmd.exe.
     * No timeout: interactive rebase/merge sequences can be slow on large repos.
     */
    private async _execMutateWithEnv(args: string[], extraEnv: Record<string, string>): Promise<string> {
        const out = await this._execWithLockRecovery(args, { env: extraEnv, timeoutMs: 0 });
        this._invalidateAfterMutation();
        return out.trim();
    }

    /**
     * A failed write may be a leftover lock file rather than a real failure —
     * the classic case is closing the editor in the middle of a checkout, which
     * leaves `index.lock` behind and makes every later write fail the same way.
     * Deleting it is the fix, but only the user can tell a dead lock from a git
     * process that is genuinely still running, so this asks first, deletes
     * exactly one file inside the git directory, and replays the command once.
     */
    private async _execWithLockRecovery(args: string[], opts: Omit<GitRunOptions, 'cwd'>): Promise<string> {
        try {
            return await this.executeGitArgs(args, opts);
        } catch (error) {
            const lock = this._lockFileFromError(error);
            if (!lock) {throw error;}
            const remove = t('lock.remove');
            const answer = await vscode.window.showWarningMessage(
                t('lock.stalePrompt', { path: lock.display }),
                { modal: true, detail: t('lock.staleDetail') },
                remove
            );
            if (answer !== remove) {throw error;}
            try {
                fs.unlinkSync(lock.path);
            } catch (unlinkError) {
                logger.warn(`[GitCharm] Could not remove stale lock ${lock.path}: ${String(unlinkError)}`);
                throw error;
            }
            logger.info(`[GitCharm] Removed stale git lock ${lock.path}`);
            return await this.executeGitArgs(args, opts);
        }
    }

    /**
     * The stale lock the failure names — only once it is proven to be a `.lock`
     * file inside this repository's git directory. Nothing git prints is
     * trusted with a delete: a path from elsewhere (or a ref name where a path
     * was expected) is simply not offered.
     */
    private _lockFileFromError(error: unknown): { path: string; display: string } | undefined {
        const fields = error as { message?: unknown; stderr?: unknown } | null | undefined;
        const text = [fields?.message, fields?.stderr].filter((v): v is string => typeof v === 'string').join('\n');
        const named = findStaleLock(text);
        const repo = this._resolveRoot();
        if (!named || !repo) {return undefined;}

        const gitDir = resolveGitDir(repo);
        const commonDir = gitDir ? resolveCommonDir(gitDir) : undefined;
        const target = path.resolve(repo, named);
        if (!target.toLowerCase().endsWith('.lock')) {return undefined;}
        const flat = (value: string) => path.resolve(value).replace(/\\/g, '/').toLowerCase();
        const inside = [gitDir, commonDir]
            .filter((dir): dir is string => !!dir)
            .some(dir => flat(target) === flat(dir) || flat(target).startsWith(`${flat(dir)}/`));
        if (!inside) {return undefined;}
        try {
            if (!fs.statSync(target).isFile()) {return undefined;}
        } catch {
            return undefined;
        }
        return { path: target, display: path.relative(repo, target).replace(/\\/g, '/') };
    }

    /**
     * Run a command that talks to a remote: never timed out (authentication plus
     * transfer), and with our own GIT_ASKPASS attached so HTTPS credentials and
     * SSH passphrases can be entered in the editor.
     */
    private async _execNetwork(args: string[]): Promise<string> {
        const env = this._askpass ? await this._askpass.prepare() : {};
        try {
            // A fetch that updates remote-tracking refs takes the same ref locks
            // a checkout does, so it deserves the same recovery.
            const out = await this._execWithLockRecovery(args, { env, timeoutMs: 0 });
            this._invalidateAfterMutation();
            return out.trim();
        } catch (error) {
            throw await this._explainNetworkFailure(error);
        }
    }

    /**
     * True when the user dismissed the credential box during the last network
     * command (askpass answered 204). Consumed once by the command layer so a
     * cancellation is not misreported as a bad password; the flag is not read
     * anywhere in the network path itself, so the error classification above
     * stays untouched.
     */
    consumeCredentialCancellation(): boolean {
        return this._askpass?.consumeCancellation() ?? false;
    }

    /**
     * Whether git has a credential helper configured (any scope). Platform
     * independent: GitHub, GitLab, Gitee and self-hosted remotes all rely on
     * it. Used only to word the post-failure guidance, never to change a
     * command. A missing key exits non-zero, which simply means "not set".
     */
    async hasCredentialHelper(): Promise<boolean> {
        try {
            const value = (await this.executeGitArgs(
                ['config', '--get', 'credential.helper'],
                { timeoutMs: 5000 }
            )).trim();
            return value.length > 0;
        } catch {
            return false;
        }
    }

    /**
     * A remote failure is only useful if it says what to do next: an
     * `GIT_TERMINAL_PROMPT=0` rejection otherwise reads as an opaque one-liner,
     * and "Failed to connect to github.com port 443" says nothing about the fix
     * on a machine that reaches github.com only through a proxy. So the hint is
     * picked by kind, and for connectivity it reports whether git itself has a
     * proxy configured — that is the switch the user has to flip.
     */
    private async _explainNetworkFailure(error: unknown): Promise<Error> {
        const summary = formatGitError(error);
        if (!summary) {
            return error instanceof Error ? error : new Error(String(error));
        }
        const kind = classifyGitNetworkFailure(summary);
        if (kind === 'unknown') {
            return new Error(summary);
        }
        // The hint goes first: a notification truncates its tail, and the tail is
        // the part nobody can act on.
        const hint = kind === 'auth'
            ? t('auth.failedHint')
            : kind === 'tls'
                ? t('err.tlsHint')
                : await this._unreachableHint(summary);
        return new Error(`${hint}\n${summary}`);
    }

    /**
     * Connectivity failures split in three: git already has a proxy and that
     * proxy is the suspect; git has none but the operating system does — the
     * common shape of "my browser opens the site fine while git times out",
     * because git is blind to the Windows registry value — and git has none and
     * neither does anything else, which leaves the generic advice. Naming the
     * address the machine is actually using is what makes the suggested command
     * runnable instead of a guess-the-port exercise.
     */
    private async _unreachableHint(summary: string): Promise<string> {
        const host = gitFailureHost(summary) ?? t('label.remote');
        const proxy = await this._getHttpProxyConfig();
        if (proxy) {
            return t('err.unreachableWithProxy', { host, proxy: redactUrlCredentials(proxy) });
        }
        const systemProxy = await readWindowsSystemProxy();
        return systemProxy
            ? t('err.unreachableSystemProxy', { host, proxy: systemProxy })
            : t('err.unreachableNoProxy', { host });
    }

    /** The proxy git would use for this repository (local config wins over global). */
    private async _getHttpProxyConfig(): Promise<string | undefined> {
        try {
            const value = (await this.executeGitArgs(
                ['config', '--get', 'http.proxy'],
                { timeoutMs: 5000 }
            )).trim();
            return value.length > 0 ? value : undefined;
        } catch {
            // `git config --get` exits non-zero when the key is simply not set.
            return undefined;
        }
    }

    /**
     * Run a commit/amend taking the message from a temp file so the message
     * content is preserved verbatim (no shell escaping, no character stripping).
     */
    private async _commitWithMessage(args: string[], message: string): Promise<string> {
        const tempFile = this._writeTempMessage('idea-git-msg', message);
        try {
            return await this._execMutate([...args, '-F', tempFile]);
        } finally {
            this._disposeTempMessage(tempFile);
        }
    }

    /**
     * Run `rebase -i` non-interactively by handing git a prepared todo file via
     * GIT_SEQUENCE_EDITOR. Git invokes the editor through its bundled shell,
     * where `cp <prepared> <todo>` replaces the todo; GIT_EDITOR=true keeps the
     * squashed-commit message template from opening an interactive editor.
     */
    private async _runRebaseWithTodo(upstream: string, todo: string): Promise<string> {
        const tempFile = this._writeTempMessage('idea-git-todo', todo);
        try {
            const out = await this._execMutateWithEnv(
                ['rebase', '-i', assertShellSafe(upstream, t('label.rebaseBase'))],
                { GIT_SEQUENCE_EDITOR: `cp ${shSingleQuote(tempFile)}`, GIT_EDITOR: 'true' }
            );
            return out || t('op.rebaseCompleted');
        } finally {
            this._disposeTempMessage(tempFile);
        }
    }

    /**
     * Temp file for git to read (commit messages, prepared rebase todos). Paths
     * land inside a shell command line once git launches an editor, so they go
     * through shSingleQuote, not through string concatenation of the content.
     */
    private _writeTempMessage(prefix: string, text: string): string {
        const file = path.join(os.tmpdir(), `${prefix}-${Date.now()}-${(++_tempSeq).toString(36)}.txt`);
        fs.writeFileSync(file, text, 'utf8');
        return file;
    }

    private _disposeTempMessage(file: string): void {
        try { fs.unlinkSync(file); } catch { /* already gone */ }
    }

    /**
     * Drop caches whose contents depend on refs/history (commit log).
     * The persisted branch list stays: it is the startup fast path and is
     * replaced wholesale by the next forced detail load.
     */
    invalidateVolatile(): void {
        this._volatileEpoch++;
        this._graphCache.clear();
        this._branchCache.clear();
        this._refsSnapshotCache = undefined;
        // Head hashes must be re-read: divergence checks compare them against
        // remote-tracking refs, and a stale cache hides the arrows.
        this._refsReader.invalidate();
        // The in-memory detail map holds ahead/behind; the persisted snapshot
        // (workspaceState) is untouched and still seeds the next startup.
    }

    /**
     * A write we ran ourselves: drop the caches, then ignore the watcher's echo
     * of that same write for a short window.
     *
     * The window is opened ONLY here, never inside `invalidateVolatile()`.
     * That method is also called from read-side paths — a ref that failed to
     * resolve (`_branchExists`), a stash stack that changed in a terminal — and
     * those mean the repository moved *elsewhere*. Opening the window there
     * would suppress the watcher's report of the next external change, which is
     * exactly the event the panel needs.
     */
    private _invalidateAfterMutation(): void {
        this._selfWriteUntil = Date.now() + WATCH_SELF_WRITE_SUPPRESS_MS;
        this.invalidateVolatile();
    }

    /** Read-only generation counter for replay-safe screen caching. */
    get volatileEpoch(): number {
        return this._volatileEpoch;
    }

    /**
     * Release heavy per-commit payloads (file stats, commit details) while
     * keeping the lightweight commit index — Git Graph-style hide cleanup.
     */
    releaseHeavyCaches(): void {
        this._filesCache.clear();
        this._detailCache.clear();
        this._previewCache.clear();
    }

    /**
     * Drop every cache entry.
     */
    clearAllCaches(): void {
        this.invalidateVolatile();
        this._filesCache.clear();
        this._detailCache.clear();
        this._commitIndex.clear();
        this._previewCache.clear();
        this._worktreeCache = null;
    }

    /**
     * Clear graph cache for a specific branch to force refresh on next load.
     * Branch cache is persistent and not affected by this method.
     */
    clearBranchGraphCache(branchName: string): void {
        // Only invalidate graph cache, keep branch cache persistent
        this._graphCache.clear();
    }

    /**
     * Switch to (or create) a branch; invalidates volatile caches.
     */
    async checkout(ref: string, create: boolean = false, carryLocalChanges = false): Promise<void> {
        assertRef(ref);
        // `-m` is git's "smart checkout": uncommitted changes travel with HEAD
        // instead of blocking the switch. Conflicts, if any, are left in the
        // worktree for the usual conflict UI; we never silently discard edits.
        const args = ['checkout', ...(carryLocalChanges ? ['-m'] : []), ...(create ? ['-b'] : []), ref];
        await this._execMutate(args);
    }

    /**
     * Create and switch to a local branch that tracks a remote ref.
     * Example: checkoutTracking('origin/feature-x') creates local 'feature-x'.
     */
    async checkoutTracking(remoteRef: string, carryLocalChanges = false): Promise<void> {
        assertRef(remoteRef);
        await this._execMutate([
            'checkout', ...(carryLocalChanges ? ['-m'] : []), '--track', remoteRef
        ]);
    }

    /**
     * Get git log with customizable format
     */
    async getLog(limit: number = 100, filePath?: string, branch?: string): Promise<GitCommit[]> {
        // Format: hash|shortHash|author|email|authorDate|relativeAuthorDate|message|parentHashes
        const format = `%H|%h|%an|%ae|%ai|%ar|%s|%P`;
        // Options must precede the `--` pathspec separator
        const args = ['log', '-n', String(limit), branch || 'HEAD', `--format=${format}`];
        if (filePath) {args.push('--', filePath);}
        const output = (await this.executeGitArgs(args)).trim();

        if (!output) {
            return [];
        }

        const commits: GitCommit[] = [];
        for (const line of output.split('\n')) {
            if (!line.trim()) {continue;}
            const commit = parseLogLine(line);
            if (commit) {commits.push(commit);}
        }

        // Fetch branch refs for each commit
        await this._populateBranchRefs(commits);

        return commits;
    }

    /**
     * Populate branch references for commits using for-each-ref (much faster than branch --contains)
     */
    private async _populateBranchRefs(commits: GitCommit[]): Promise<void> {
        try {
            const commitSet = new Set(commits.map(c => c.hash));
            const branchOutput = await this.executeGitArgs([
                'for-each-ref', 'refs/heads/', 'refs/remotes/', '--format=%(objectname) %(refname:short)'
            ]);

            if (!branchOutput) {return;}

            const branchMap = new Map<string, string[]>();
            for (const line of branchOutput.split('\n')) {
                if (!line.trim()) {continue;}
                const spaceIdx = line.indexOf(' ');
                if (spaceIdx === -1) {continue;}
                const hash = line.substring(0, spaceIdx);
                const refName = line.substring(spaceIdx + 1);
                if (commitSet.has(hash)) {
                    if (!branchMap.has(hash)) {branchMap.set(hash, []);}
                    branchMap.get(hash)!.push(refName);
                }
            }

            for (const commit of commits) {
                commit.branchRefs = branchMap.get(commit.hash) || [];
            }
        } catch {
            // Ignore errors in branch resolution
        }
    }

    /** Checkout a single file from a specific commit into working tree */
    async checkoutFileFromCommit(commitHash: string, filePath: string): Promise<void> {
        assertHash(commitHash);
        await this.executeGitArgs(['checkout', commitHash, '--', filePath]);
    }

    /** Get full history of a file across all branches (single spawn, newest first). */
    async getFileHistory(filePath: string): Promise<Array<{ hash: string; shortHash: string; author: string; date: string; message: string }>> {
        const repo = this._resolveRoot();
        if (!repo) {return [];}
        const output = (await this.executeGitArgs([
            'log', '--all', '--max-count=1000', '--format=%H|%h|%an|%ai|%s', '--', filePath
        ])).trim();
        if (!output) {return [];}

        const entries: Array<{ hash: string; shortHash: string; author: string; date: string; message: string }> = [];
        for (const line of output.split('\n')) {
            if (!line.trim()) {continue;}
            const parts = line.split('|');
            if (parts.length < 5) {continue;}
            entries.push({
                hash: parts[0],
                shortHash: parts[1],
                author: parts[2],
                date: parts[3],
                message: parts.slice(4).join('|')
            });
        }
        return entries;
    }

    /**
     * Current branch name, read straight from the git directory. `.git/HEAD` is
     * authoritative and updated synchronously by checkout / `branch -m` (even from
     * another terminal), so no subprocess and no cached view is involved. Detached
     * HEAD has no branch name and returns an empty string.
     *
     * Synchronous because the panel's default scope must be settled before the
     * first history query starts — an await there would let the prefetch and the
     * first open warm two different scopes. `getCurrentBranch` adds the plumbing
     * fallback for a git layout this cannot read.
     */
    readCurrentBranch(): string {
        const viaApi = this._api?.tryCurrentBranch();
        if (viaApi !== undefined) {return viaApi;}
        const repo = this._resolveRoot();
        const gitDir = repo ? resolveGitDir(repo) : undefined;
        if (!gitDir) {return '';}

        // During an interactive rebase HEAD is detached; the branch we started
        // from is parked in rebase-merge/head-name as a full ref path.
        const headName = this._readGitFile(path.join(gitDir, 'rebase-merge', 'head-name'));
        const rebasing = headName ? parseRefPath(headName) : undefined;
        if (rebasing) {return rebasing;}

        return parseSymbolicRef(this._readGitFile(path.join(gitDir, 'HEAD')) ?? '') ?? '';
    }

    /** `readCurrentBranch`, with one plumbing call when the layout is unreadable. */
    async getCurrentBranch(): Promise<string> {
        const viaApi = this._api?.tryCurrentBranch();
        if (viaApi !== undefined) {return viaApi;}
        const repo = this._resolveRoot();
        if (!repo) {return '';}
        if (resolveGitDir(repo)) {return this.readCurrentBranch();}

        // Layout we cannot read (worktree pointer that no longer resolves): one
        // plumbing call, still without activating any other extension.
        const output = (await this.executeGitArgs(['symbolic-ref', '--short', '-q', 'HEAD'])).trim();
        return output === 'HEAD' ? '' : output;
    }

    /** Read a small git bookkeeping file; undefined when it is missing or locked. */
    private _readGitFile(filePath: string): string | undefined {
        try {
            return fs.readFileSync(filePath, 'utf8');
        } catch {
            return undefined;
        }
    }

    /** The current worktree's git directory, with `gitdir:` pointers resolved. */
    private _gitDir(): string | undefined {
        const repo = this._resolveRoot();
        return repo ? resolveGitDir(repo) : undefined;
    }

    /**
     * True while a cherry-pick is paused on unresolved conflicts. The state file
     * lives in the worktree's own git dir, so linked worktrees read correctly.
     */
    hasCherryPickHead(): boolean {
        const gitDir = this._gitDir();
        return gitDir !== undefined && fs.existsSync(path.join(gitDir, 'CHERRY_PICK_HEAD'));
    }

    /** Working tree has neither staged nor unstaged changes (single status call). */
    async isClean(): Promise<boolean> {
        const summary = await this.getWorkingTreeSummary();
        return summary.files === 0;
    }

    /** Local branch names, from refs on disk (no subprocess unless the layout is odd). */
    async getLocalBranches(): Promise<string[]> {
        const viaApi = await this._api?.tryLocalBranches();
        if (viaApi !== undefined) {return viaApi;}
        const names = this._refsReader.readBranchNames();
        if (names.local.length > 0) {return names.local;}
        return this._readRefNames('refs/heads/');
    }

    /** Remote-tracking branch names (`origin/main` style), from refs on disk. */
    async getRemoteBranches(): Promise<string[]> {
        const viaApi = await this._api?.tryRemoteBranches();
        if (viaApi !== undefined) {return viaApi;}
        const names = this._refsReader.readBranchNames();
        if (names.remote.length > 0) {return names.remote;}
        return this._readRefNames('refs/remotes/');
    }

    /**
     * Branches HEAD recently moved through, newest first — read from git's own
     * checkout log, so a branch switched in a terminal or another tool counts the
     * same as one switched from the panel. Filesystem only, no subprocess.
     */
    getRecentBranches(currentBranch: string, limit = RECENT_BRANCH_LIMIT): string[] {
        return this._recentBranches.read(currentBranch, limit);
    }

    private async _readRefNames(namespace: string): Promise<string[]> {
        const output = await this.executeGitArgs([
            'for-each-ref', namespace, '--format=%(refname:short)'
        ]);
        return output.split('\n')
            .map(line => line.replace(/^"|"$/g, '').trim())
            .filter(Boolean);
    }

    /**
     * The stash stack, newest first.
     *
     * The stash ref is checked on disk first: a repository with no stashes is the
     * common case and answers with zero subprocesses. The list itself comes from
     * the stash reflog because `git stash list` cannot carry a date, and fields
     * are NUL-separated because a stash subject may contain a pipe.
     */
    async getStashes(): Promise<StashEntry[]> {
        if (!this.getStashRefSignature()) {return [];}
        try {
            const output = await this.executeGitArgs([
                'log', '-g', 'stash', '--format=%gd%x00%gs%x00%aI'
            ]);
            return parseStashList(output);
        } catch (error) {
            // Ref disappeared between the check and the read: an empty stack is
            // the honest answer, not an error toast over a tree row.
            logger.debug('[GitCharm] Stash reflog unavailable:', error);
            return [];
        }
    }

    /**
     * Reflog of a rev (HEAD by default) — the rescue list for commits lost to a
     * `checkout`, `reset` or a botched rebase. Read with `log -g`, which is the
     * plumbing form of `reflog show` and lets us pick the fields: selector,
     * target hash, subject and date, NUL-separated because a subject carries
     * colons and free-form message text. The default window is 500 entries:
     * `log -g` walks the same on-disk file either way, so a deeper window costs
     * the same one subprocess while covering the rescue cases (multi-round
     * rebases, a reset many steps back) that 100 used to cut off.
     *
     * An empty reflog (a brand-new repository, or a scope that never moved) is
     * an honest `[]`. A failed *read* — corrupt logs, permissions, a vanished
     * rev — returns `null` so the callers can say "failed" instead of
     * misreporting it as "nothing happened".
     */
    async getReflog(rev?: string, limit = 500): Promise<ReflogEntry[] | null> {
        const target = rev ? assertRef(rev, t('label.reflog')) : 'HEAD';
        try {
            const output = await this.executeGitArgs([
                'log', '-g', target, '--format=%gd%x00%H%x00%gs%x00%aI', '-n', String(limit)
            ]);
            return parseReflogList(output);
        } catch (error) {
            logger.debug('[GitCharm] Reflog unavailable:', error);
            return null;
        }
    }

    /**
     * The commits one reflog step touched: `oldHash..newHash`, where the webview
     * takes both ends from the parsed entries (a step's "before" is the next
     * entry's hash). For a `reset` row this is exactly the set the reset dropped;
     * for a rebase it is what the rewrite moved. Same shape as
     * {@link compareBranches} — same log format, same parser — so the rows drop
     * straight into the compare dialog.
     */
    async getReflogImpact(oldHash: string, newHash: string): Promise<GitCommit[]> {
        assertHash(oldHash);
        assertHash(newHash);
        const output = (await this.executeGitArgs([
            'log', `${oldHash}..${newHash}`, '--format=%H|%h|%an|%ae|%ai|%ar|%s|%P'
        ])).trim();
        if (!output) {return [];}
        const commits: GitCommit[] = [];
        for (const line of output.split('\n')) {
            if (!line.trim()) {continue;}
            const commit = parseLogLine(line);
            if (commit) {commits.push(commit);}
        }
        return commits;
    }

    /**
     * Identity of the stash ref — its hash, or '' when the repository has no
     * stashes. One small file read, cheap enough to compare on every poll tick so
     * a `git stash` run in a terminal shows up without a manual refresh.     *
     * Read from the *common* dir: `refs/stash` is shared by all worktrees (a
     * linked worktree's own git dir has no refs/stash), and git never packs it.
     */
    getStashRefSignature(): string {
        const repoPath = this._repositoryPath;
        if (!repoPath) {return '';}
        const gitDir = resolveGitDir(repoPath);
        if (!gitDir) {return '';}
        try {
            const stashRef = path.join(resolveCommonDir(gitDir), 'refs', 'stash');
            return fs.readFileSync(stashRef, 'utf-8').trim();
        } catch {
            return '';
        }
    }

    /**
     * Create a new branch from a specific commit (default HEAD)
     */
    async createBranch(branchName: string, startPoint: string = 'HEAD'): Promise<void> {
        assertRef(branchName);
        await this._execMutate(['branch', branchName, startPoint]);
        // Invalidate refs cache after branch creation
        this._refsReader.invalidate();
        this._refsSnapshotCache = undefined;
    }

    /**
     * Delete a local branch
     */
    async deleteLocalBranch(branchName: string, force: boolean = false): Promise<void> {
        assertRef(branchName);
        const flag = force ? '-D' : '-d';
        await this._execMutate(['branch', flag, branchName]);
        // Invalidate all caches after branch deletion
        this._refsReader.invalidate();
        this._refsSnapshotCache = undefined;
        this._branchCache.clear();
        // Also clear persisted cache
        this._persistedCache.clear();
    }

    /**
     * Exact file content at a given ref (backs the diff content provider).
     * Trimming would shift lines and turn the final newline into a phantom
     * added line when diffed against the worktree copy.
     */
    async readBlob(ref: string, filePath: string): Promise<string> {
        assertShellSafe(ref, t('label.ref'));
        assertShellSafe(filePath, t('label.filePath'));
        return await this.executeGitArgs(['show', this._objectSpec(ref, filePath)]);
    }

    /**
     * Build the object expression for `show`/`cat-file`. The pseudo-ref `index`
     * (or `index:<stage>` for a merge stage) addresses staged content, which git
     * spells `:path` / `:<stage>:path` with no rev part in front.
     */
    private _objectSpec(ref: string, filePath: string): string {
        if (ref === 'index') {return `:${filePath}`;}
        if (ref.startsWith('index:')) {
            const stage = Number.parseInt(ref.substring('index:'.length), 10);
            return `:${Number.isNaN(stage) ? 0 : stage}:${filePath}`;
        }
        return `${ref}:${filePath}`;
    }

    /**
     * Left side of a commit's diff: its first parent, or the empty tree for the
     * initial commit. Resolved as a hash rather than spelled `hash^` because git
     * rejects `<root>^` outright, and a preview that fails on the first commit of
     * a repository is not a preview. Merge commits resolve to parent #1, which is
     * exactly what the editor diff (`hash^ ↔ hash`) shows, so the two agree.
     */
    async getDiffBase(hash: string): Promise<string> {
        assertHash(hash);
        const key = `${this._repositoryPath ?? ''}|${hash}`;
        const hit = this._diffBaseCache.get(key);
        if (hit) {return hit;}
        // --quiet: an unresolvable revision exits 1 with no output, which is this
        // method's answer for a parentless commit, not an error to report.
        const output = await this.executeGitArgs(
            ['rev-parse', '--verify', '--quiet', `${hash}^`]
        ).catch(() => '');
        const parent = output.trim().replace(/^"|"$/g, '');
        const base = parent || EMPTY_TREE_HASH;
        this._diffBaseCache.set(key, base);
        return base;
    }

    /**
     * The common ancestor of two refs — the base a "what did that branch bring
     * in" comparison must start from.
     *
     * A tip-to-tip (`a..b`) diff also reports everything the *current* side did
     * on its own, with the status flipped: a file the current branch added shows
     * up as deleted in the other branch. That contradicts the commit list beside
     * it (`log a..b`, which only ever lists the other branch's commits), so the
     * compare dialog diffs from here instead.
     *
     * Unrelated histories have no merge base; git exits non-zero and this
     * returns undefined, which the caller answers by keeping the tip-to-tip
     * diff — two branches with no common ancestor really do differ tip to tip.
     */
    async getMergeBase(refA: string, refB: string): Promise<string | undefined> {
        assertRef(refA, t('label.baseRef'));
        assertRef(refB, t('label.targetRef'));
        const output = await this.executeGitArgs(['merge-base', refA, refB]).catch(() => '');
        const base = output.trim().split('\n')[0].trim();
        return /^[0-9a-f]{40}$/.test(base) ? base : undefined;
    }

    /**
     * One file's unified diff between two revisions, already split and counted —
     * what the panel draws under the file list. Capped by `maxLines` because it is
     * a preview: the whole patch stays one double-click away in the editor.
     */
    async getFileDiffPreview(
        baseRef: string,
        targetRef: string,
        filePath: string,
        maxLines: number = GitService.DIFF_PREVIEW_LINES
    ): Promise<DiffPreview> {
        assertShellSafe(baseRef, t('label.ref'));
        assertShellSafe(targetRef, t('label.ref'));
        const immutable = /^[0-9a-f]{40}$/.test(baseRef) && /^[0-9a-f]{40}$/.test(targetRef);
        const key = immutable
            ? `${this._repositoryPath ?? ''}|${baseRef}|${targetRef}|${filePath}|${maxLines}`
            : undefined;
        if (key) {
            const hit = this._previewCache.get(key);
            if (hit) {return hit;}
        }
        const patch = await this.executeGitArgs([
            'diff', '--no-color', '--no-ext-diff', `--unified=3`, `${baseRef}..${targetRef}`, '--', filePath
        ]);
        const preview = parseDiffPreview(patch, maxLines);
        if (key) {this._previewCache.set(key, preview);}
        return preview;
    }

    /**
     * Whether the change to one file between two refs has to be treated as
     * binary. The editor diff is a *text* document: fed raw bytes, a 500KB image
     * becomes a couple of thousand lines of several hundred thousand characters
     * each — undecodable text the workbench will not finish comparing, so the tab
     * keeps spinning with nothing readable in it. The panel's inline preview
     * already refuses these files with a one-line note; the editor has to give
     * the same answer instead of a hung pane.
     */
    async isBinaryChange(baseRef: string, targetRef: string, filePath: string): Promise<boolean> {
        assertShellSafe(baseRef, t('label.ref'));
        assertShellSafe(targetRef, t('label.ref'));
        assertShellSafe(filePath, t('label.filePath'));
        const numstat = await this.executeGitArgs([
            'diff', '--numstat', `${baseRef}..${targetRef}`, '--', filePath
        ]);
        return isBinaryNumstat(numstat);
    }

    /**
     * Rename a local branch
     */
    async renameBranch(oldName: string, newName: string): Promise<void> {
        assertRef(oldName);
        assertRef(newName);
        await this._execMutate(['branch', '-m', oldName, newName]);
        // Invalidate all caches after branch rename
        this._refsReader.invalidate();
        this._refsSnapshotCache = undefined;
        this._branchCache.clear();
        // Also clear persisted cache
        this._persistedCache.clear();
    }

    /**
     * Commit staged changes with the given message.
     * When all=true, stage tracked modifications first (git commit -a).
     */
    async commit(message: string, all: boolean = false): Promise<string> {
        const output = await this._commitWithMessage(['commit', ...(all ? ['-a'] : [])], message);
        return output || t('commit.success', { detail: '' });
    }

    /**
     * Get the configured upstream (tracking) ref for a local branch, or undefined.
     */
    async getUpstream(branchName: string): Promise<string | undefined> {
        assertRef(branchName);
        const out = await this.executeGitArgs([
            'for-each-ref', `refs/heads/${branchName}`, '--format=%(upstream:short)'
        ]);
        return out.trim() || undefined;
    }

    /**
     * Update a local branch from its upstream.
     * For the checked-out branch, run pull. For a non-current branch, fetch the
     * upstream and fast-forward the local ref (fails if not fast-forwardable).
     *
     * `asCurrent` is set by the combined "check out and update" action: we just
     * moved HEAD through our own exec, and the optional built-in Git API can
     * still report the previous HEAD, so take the pull path explicitly instead
     * of trusting that cache.
     */
    async updateBranch(branchName: string, asCurrent = false): Promise<string> {
        assertRef(branchName);
        const current = await this.getCurrentBranch();
        let upstream = await this.getUpstream(branchName);
        
        // If no upstream configured, infer it from a remote branch of the same
        // name. Any remote counts, not just origin — a fork-only checkout has no
        // `origin` at all, and a branch name may contain slashes.
        if (!upstream) {
            const branchDetails = await this.getBranchesWithDetails(false);
            const match = matchRemoteBranch(branchDetails.remote.map(b => b.name), branchName);
            if (match) {
                // Set upstream tracking relationship
                upstream = match.ref;
                await this._execMutate(['branch', `--set-upstream-to=${match.ref}`, branchName]);
            } else {
                throw new Error(t('err.noUpstreamNoRemote', { name: branchName }));
            }
        }
        
        if (asCurrent || branchName === current) {
            // Read pull strategy from configuration
            const config = vscode.workspace.getConfiguration('idea-git');
            const pullStrategy = config.get<string>('pullStrategy', 'merge');
            const useRebase = pullStrategy === 'rebase';
            logger.debug('[GitCharm] updateBranch() pulling current branch with useRebase:', useRebase);
            // Pull from the remote the branch tracks; "origin" is only a fallback.
            return this.pull(remoteNameFromUpstream(upstream) ?? 'origin', undefined, useRebase);
        }
        // upstream is like "origin/main"; split into remote and remote branch
        const slash = upstream.indexOf('/');
        const remote = slash > 0 ? upstream.slice(0, slash) : 'origin';
        assertRef(remote, t('label.remote'));
        await this.fetch(remote);
        
        // Try to fast-forward update the local branch reference
        // Use git update-ref for a safer approach that respects branch protection
        try {
            // First try: use merge-base to check if fast-forward is possible
            const baseOutput = await this.executeGitArgs(['merge-base', branchName, upstream]);
            const headOutput = await this.executeGitArgs(['rev-parse', branchName]);

            if (baseOutput.trim() === headOutput.trim()) {
                // Fast-forward is possible, use update-ref
                const remoteHead = await this.executeGitArgs(['rev-parse', upstream]);
                await this._execMutate(['update-ref', `refs/heads/${branchName}`, remoteHead.trim()]);
                return t('branch.updatedToUpstream', { name: branchName, upstream });
            } else {
                // Not fast-forward, provide informative message
                throw new Error(t('err.behindRemote', { name: branchName }));
            }
        } catch (error: any) {
            const errMsg = String(error);
            if (errMsg.includes('non-fast-forward') || errMsg.includes('rejected')) {
                throw new Error(t('err.nonFastForward', { name: branchName }));
            }
            throw error;
        }
    }

    /**
     * Bind a local branch to an existing remote-tracking ref. Used by the
     * update flow when a branch has no upstream and no same-name remote twin:
     * the user picks which remote branch to track, and the retry then has an
     * upstream to pull from. `--set-upstream-to` accepts a short ref
     * (`origin/main`) and refuses anything that is not a known remote ref, so
     * a hostile or mistyped value cannot point a branch at an arbitrary place.
     */
    async setUpstreamBranch(branchName: string, remoteRef: string): Promise<void> {
        assertRef(branchName);
        assertRef(remoteRef, t('label.remote'));
        await this._execMutate(['branch', `--set-upstream-to=${remoteRef}`, branchName]);
    }

    /**
     * Merge a branch into the current branch
     */
    async mergeBranch(branchName: string): Promise<string> {
        assertRef(branchName);
        // No timeout: merging a large branch can be slow; the progress UI
        // stays up until the command settles (success or conflict exit).
        const output = await this._execMutate(['merge', branchName], { timeoutMs: 0 });
        return output || t('merge.mergedInto', { name: branchName });
    }

    /**
     * Rebase current branch onto another branch/commit
     */
    async rebaseOnto(target: string): Promise<string> {
        assertShellSafe(target, t('label.rebaseTarget'));
        const output = await this._execMutate(['rebase', target], { timeoutMs: 0 });
        return output || t('rebase.rebasedTo', { target });
    }

    /**
     * Stage files so that resolved conflicts can be committed/continued.
     */
    async add(paths: string[]): Promise<void> {
        if (paths.length === 0) {return;}
        const safe = paths.map(p => assertShellSafe(p, t('label.filePath')));
        await this._execMutate(['add', '--', ...safe]);
    }

    /** Stage changes into the index (same command as resolving a conflict). */
    async stage(paths: string[]): Promise<void> {
        await this.add(paths);
    }

    /**
     * Drop paths from the index, leaving the files on disk untouched.
     * `reset HEAD` also covers files that exist only in the index (they become
     * untracked again) and works on an unborn branch, where HEAD resolves to the
     * empty tree.
     */
    async unstage(paths: string[]): Promise<void> {
        if (paths.length === 0) {return;}
        const safe = paths.map(p => assertShellSafe(p, t('label.filePath')));
        await this._execMutate(['reset', '--quiet', 'HEAD', '--', ...safe]);
    }

    /**
     * Throw away worktree changes. Tracked files are restored from the index;
     * untracked files have no stored content to return to, so (like `git clean`)
     * they are removed from disk. Unmerged paths are left to conflict resolution.
     */
    async discard(entries: StatusEntry[]): Promise<void> {
        const tracked = entries.filter(e => !e.untracked && !e.conflicted).map(e => e.path);
        const untracked = entries.filter(e => e.untracked).map(e => e.path);

        if (tracked.length > 0) {
            const safe = tracked.map(p => assertShellSafe(p, t('label.filePath')));
            await this._execMutate(['checkout', '--', ...safe]);
        }
        if (untracked.length === 0) {return;}

        const root = this._resolveRoot();
        if (!root) {throw new Error(t('repo.noRepoTitle'));}
        for (const rel of untracked) {
            assertShellSafe(rel, t('label.filePath'));
            const abs = path.resolve(root, rel);
            // Git reports paths relative to the repo root; anything resolving
            // outside it (or the root itself) must never be deleted.
            const relative = path.relative(root, abs);
            // empty relative === the repo root itself
            if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
                throw new Error(t('err.pathOutsideRepo', { path: rel }));
            }
            fs.rmSync(abs, { force: true });
        }
    }

    /**
     * Continue a rebase that paused because of conflicts.
     * GIT_EDITOR=true prevents git from trying to open an interactive editor
     * inside the extension host.
     */
    async rebaseContinue(): Promise<string> {
        const output = await this._execMutateWithEnv(['rebase', '--continue'], { GIT_EDITOR: 'true' });
        return output || t('op.rebaseContinued');
    }

    /**
     * Abort the current rebase and restore the original branch.
     */
    async rebaseAbort(): Promise<string> {
        const output = await this._execMutate(['rebase', '--abort']);
        return output || t('op.rebaseAborted');
    }

    /**
     * Continue a merge after conflicts are resolved.
     * GIT_EDITOR=true prevents git from opening an editor for the merge message.
     */
    async mergeContinue(): Promise<string> {
        const output = await this._execMutateWithEnv(['merge', '--continue'], { GIT_EDITOR: 'true' });
        return output || t('op.mergeCompleted');
    }

    /**
     * Abort the current merge and restore the pre-merge state.
     */
    async mergeAbort(): Promise<string> {
        const output = await this._execMutate(['merge', '--abort']);
        return output || t('op.mergeAborted');
    }

    /**
     * Continue a revert that stopped on conflicts. `git revert` keeps its own
     * REVERT_HEAD (not MERGE_HEAD), so `merge --continue` cannot finish it.
     */
    async revertContinue(): Promise<string> {
        const output = await this._execMutateWithEnv(['revert', '--continue'], { GIT_EDITOR: 'true' });
        return output || t('op.revertCompleted');
    }

    /**
     * Continue a cherry-pick that stopped on conflicts (or on a step that came
     * out empty). GIT_EDITOR=true for the same reason as the other --continue
     * calls: the extension host has no terminal to hand an interactive editor.
     */
    async cherryPickContinue(): Promise<string> {
        const output = await this._execMutateWithEnv(['cherry-pick', '--continue'], { GIT_EDITOR: 'true' });
        return output || t('op.cherryPickCompleted');
    }

    /**
     * Abort the current revert and restore the pre-revert state.
     */
    async revertAbort(): Promise<string> {
        const output = await this._execMutate(['revert', '--abort']);
        return output || t('op.revertAborted');
    }

    /**
     * Drop the step a rebase stopped on and carry on with the rest of the todo —
     * the way out git itself names for a step whose changes came out empty.
     */
    async rebaseSkip(): Promise<string> {
        return this._execMutate(['rebase', '--skip']);
    }

    /** Skip the stopped cherry-pick and move to the next one. */
    async cherryPickSkip(): Promise<string> {
        return this._execMutate(['cherry-pick', '--skip']);
    }

    /** Skip the stopped revert and move to the next one. */
    async revertSkip(): Promise<string> {
        return this._execMutate(['revert', '--skip']);
    }

    /**
     * Land the stopped step as an empty commit, keeping its original message.
     * `--no-edit` is load-bearing: without it git opens an editor for the
     * prepared message. Measured on a stopped cherry-pick — with `--no-edit` no
     * editor is started even when GIT_EDITOR cannot run, and the commit reuses
     * the picked message and ends the step.
     */
    async commitEmptyStep(): Promise<string> {
        return this._execMutate(['commit', '--allow-empty', '--no-edit']);
    }

    /**
     * Whether the stopped operation was part of a sequence with steps left to
     * run. `git commit` lands the stopped step and clears CHERRY_PICK_HEAD /
     * REVERT_HEAD, but it does not resume the queue — only `--continue` does
     * that, and a single cherry-pick has no queue at all (measured: git 2.45.1
     * leaves no `sequencer` directory in the worktree's git dir for one).
     */
    hasPendingSequencerSteps(): boolean {
        const gitDir = this._gitDir();
        if (!gitDir) {return false;}
        try {
            const todo = fs.readFileSync(path.join(gitDir, 'sequencer', 'todo'), 'utf8');
            return todo.split(/\r?\n/).some(line => line.trim().length > 0 && !line.startsWith('#'));
        } catch {
            return false;
        }
    }

    /**
     * Return the paths of files with unresolved merge conflicts.
     * Uses plumbing (`ls-files -u`) with NUL-delimited output: stable across
     * git versions and locales, and safe for paths containing newlines.
     */
    async getConflictFiles(): Promise<string[]> {
        try {
            const output = await this.executeGitArgs(['ls-files', '-u', '-z']);
            if (!output) {return [];}
            const seen = new Set<string>();
            for (const entry of splitNul(output)) {
                // Entry form: "<mode> <sha> <stage>\t<path>"
                const tab = entry.indexOf('\t');
                const p = tab >= 0 ? entry.slice(tab + 1) : entry;
                if (p) {seen.add(p);}
            }
            return [...seen];
        } catch {
            return [];
        }
    }

    /**
     * Cheap, subprocess-free in-progress check: looks only at git's state files
     * (`rebase-merge`/`rebase-apply`/`CHERRY_PICK_HEAD`/`REVERT_HEAD`/`MERGE_HEAD`).
     * Use it to decide whether the authoritative `getInProgressOperation()` — which
     * also spawns `ls-files -u` for the unmerged-index case — is worth running.
     */
    detectOperationFromFiles(): InProgressOperation | undefined {
        const gitDir = this._gitDir();
        if (!gitDir) {return undefined;}
        return operationFromStateFiles(name => fs.existsSync(path.join(gitDir, name)));
    }

    /**
     * Detect whether a rebase, merge, cherry-pick or revert is in progress.
     */
    async getInProgressOperation(): Promise<InProgressOperation | undefined> {
        const fromFiles = this.detectOperationFromFiles();
        if (fromFiles) {return fromFiles;}

        // Unmerged index entries with no state file left behind (an interrupted
        // pull): only `ls-files -u` can see them, so this is the one spawn path.
        const conflictFiles = await this.getConflictFiles();
        return conflictFiles.length > 0 ? 'merge' : undefined;
    }

    /**
     * The repository's web UI base (`https://host/org/repo`), read straight from
     * the config file in the common git dir — no subprocess, and worktree-safe.
     * Undefined when no remote is configured or its URL is a local path.
     */
    getRemoteWebBase(): string | undefined {
        const repoPath = this._repositoryPath;
        const gitDir = repoPath ? resolveGitDir(repoPath) : undefined;
        if (!gitDir) {return undefined;}
        try {
            const config = fs.readFileSync(path.join(resolveCommonDir(gitDir), 'config'), 'utf8');
            const url = parseGitConfigRemoteUrl(config);
            return url ? remoteUrlToWebBase(url) : undefined;
        } catch {
            return undefined;
        }
    }

    /**
     * Every worktree registered for this repository, main first. `isCurrent`
     * marks the one this panel is looking at; the tree uses it to keep the row
     * from offering to open or remove itself. `missing` marks a registration
     * whose folder is gone, so the tree can offer pruning instead of opening.
     */
    async getWorktrees(): Promise<WorktreeEntry[]> {
        const signature = this._worktreeSignature();
        if (!this._worktreeCache || this._worktreeCache.signature !== signature) {
            const raw = await this.executeGitArgs(['worktree', 'list', '--porcelain', '-z'], { timeoutMs: 5000 });
            this._worktreeCache = { signature, entries: parseWorktreeList(raw) };
        }
        const current = this._repositoryPath;
        const entries = applyWorktreeLiveness(this._worktreeCache.entries, target => fs.existsSync(target));
        return entries.map(entry => ({
            ...entry,
            isCurrent: !!current && repositoryKey(entry.path) === repositoryKey(current)
        }));
    }

    /**
     * The stamp `getWorktrees()` caches under. Public so the panel's poll can
     * notice worktrees added, removed or deleted elsewhere without spawning
     * `git worktree list` on every tick: this is a handful of small file reads.
     */
    getWorktreeSignature(): string {
        return this._worktreeSignature();
    }

    /**
     * Pure file check for the common case. Checkout uses it to skip the
     * occupancy query (and its possible spawn) when no linked worktree exists.
     */
    hasLinkedWorktrees(): boolean {
        const repoPath = this._repositoryPath;
        const gitDir = repoPath ? resolveGitDir(repoPath) : undefined;
        return !!gitDir && hasLinkedWorktrees(resolveCommonDir(gitDir));
    }

    /**
     * Filesystem stamp for the registered-worktree set: the main HEAD plus each
     * registration's HEAD, lock file and folder liveness. `git worktree list`
     * is a spawn, and the panel asks for it on every show and branch context
     * menu; any worktree add/remove or checkout elsewhere moves this stamp, so
     * a match is enough. The liveness flag is what notices a folder deleted by
     * hand — that touches none of git's own files.
     */
    private _worktreeSignature(): string {
        const repoPath = this._repositoryPath;
        const gitDir = repoPath ? resolveGitDir(repoPath) : undefined;
        if (!gitDir) {return '';}
        let mainStamp = '-';
        try {mainStamp = fs.statSync(path.join(gitDir, 'HEAD')).mtimeMs.toFixed(3);} catch { /* unreadable HEAD */ }
        const linked = linkedWorktreeStamp(path.join(resolveCommonDir(gitDir), 'worktrees'));
        return `main:${mainStamp}|${linked}`;
    }

    /**
     * Find the filesystem path of the worktree that currently has `branchName`
     * checked out. Returns undefined if no worktree uses the branch.
     */
    async getBranchWorktreePath(branchName: string): Promise<string | undefined> {
        assertRef(branchName);
        return (await this.getWorktrees()).find(entry => entry.branch === branchName)?.path;
    }

    /**
     * Check out `branchName` in a new worktree. The path is made absolute here:
     * a relative one would otherwise resolve against the extension host's cwd
     * rather than the repository. Checking out a large tree can take a while, so
     * this is not bounded by the default command timeout.
     */
    async addWorktree(targetPath: string, branchName: string): Promise<void> {
        assertRef(branchName);
        await this._execMutate(['worktree', 'add', path.resolve(targetPath), branchName], { timeoutMs: 0 });
        this._worktreeCache = null;
    }

    /**
     * Remove a registered worktree. Only a path git itself lists is accepted, so
     * a stale or hostile message cannot point the command at an arbitrary
     * folder. `force` is the second confirmation after git refused because the
     * worktree still holds modified or untracked files.
     */
    async removeWorktree(targetPath: string, force: boolean = false): Promise<void> {
        const target = path.resolve(targetPath);
        const known = (await this.getWorktrees()).find(entry => repositoryKey(entry.path) === repositoryKey(target));
        if (!known) {throw new Error(t('worktree.notRegistered', { path: target }));}
        if (known.isCurrent) {throw new Error(t('worktree.removeCurrent'));}
        await this._execMutate(['worktree', 'remove', ...(force ? ['--force'] : []), target], { timeoutMs: 0 });
        this._worktreeCache = null;
    }

    /**
     * Drop registrations whose folder is gone. `--expire now` makes a folder
     * deleted a second ago prunable too; branches and commits are untouched.
     */
    async pruneWorktrees(): Promise<void> {
        await this._execMutate(['worktree', 'prune', '--expire', 'now'], { timeoutMs: 30000 });
        this._worktreeCache = null;
    }

    /**
     * Push current branch to remote
     *
     * `setUpstream` is what IDEA does on a first push: `git push -u` leaves the
     * local branch tracking the one it just created. Without it the branch has
     * no upstream afterwards, so ahead/behind stays empty and the next push
     * looks like another first push.
     */
    async push(remote: string = 'origin', branchName?: string, force: boolean = false, setUpstream: boolean = false): Promise<string> {
        assertRef(remote, t('label.remote'));
        if (branchName) {assertRef(branchName);}
        const args = ['push', ...(force ? ['--force-with-lease'] : []), ...(setUpstream ? ['--set-upstream'] : []), remote, ...(branchName ? [branchName] : [])];
        const output = await this._execNetwork(args);
        return output || t('push.pushedTo', { remote, branch: branchName ? ' ' + branchName : '' });
    }

    /**
     * Pull from remote
     */
    async pull(remote: string = 'origin', branchName?: string, useRebase: boolean = false): Promise<string> {
        assertRef(remote, t('label.remote'));
        if (branchName) {assertRef(branchName);}
        const args = ['pull', ...(useRebase ? ['--rebase'] : []), remote, ...(branchName ? [branchName] : [])];
        const output = await this._execNetwork(args);
        return output || t('pull.pulledFrom', { remote });
    }

    /**
     * Fetch from remote
     */
    async fetch(remote: string = 'origin'): Promise<string> {
        assertRef(remote, t('label.remote'));
        const output = await this._execNetwork(['fetch', remote]);
        return output || t('fetch.fetchedFrom', { remote });
    }

    /**
     * Remotes configured for this repository, read straight from the config
     * file. Unlike remote-tracking refs this also lists a remote that was just
     * added and not fetched yet, which is exactly when a push target matters.
     */
    getRemoteNames(): string[] {
        const viaApi = this._api?.tryRemoteNames();
        if (viaApi !== undefined) {return viaApi;}
        const repoPath = this._repositoryPath;
        const gitDir = repoPath ? resolveGitDir(repoPath) : undefined;
        if (!gitDir) {return [];}
        try {
            const config = fs.readFileSync(path.join(resolveCommonDir(gitDir), 'config'), 'utf8');
            return parseGitConfigRemoteNames(config);
        } catch {
            return [];
        }
    }

    /**
     * Remote a background fetch should contact (no subprocess, worktree-safe
     * like `getRemoteWebBase`). Empty when the repository has no remote, so the
     * scheduler can skip instead of failing on a doomed `git fetch origin`
     * every tick.
     */
    getFetchRemote(): string {
        return pickFetchRemote(this.getRemoteNames());
    }

    /** Name + URL of every configured remote, for the management UI. */
    async getRemotes(): Promise<RemoteInfo[]> {
        const viaApi = this._api?.tryRemotes();
        if (viaApi !== undefined) {return viaApi;}
        return parseRemoteList(await this.executeGitArgs(['remote', '-v'], { timeoutMs: 5000 }));
    }

    async addRemote(name: string, url: string): Promise<void> {
        assertRemoteName(name);
        await this._execMutate(['remote', 'add', '--', name, this._assertRemoteUrl(url)]);
        this.invalidateVolatile();
    }

    async renameRemote(oldName: string, newName: string): Promise<void> {
        assertRemoteName(oldName);
        assertRemoteName(newName);
        // Renaming also moves refs/remotes/<old>/*, which the refs cache
        // would otherwise keep serving under the old name.
        await this._execMutate(['remote', 'rename', '--', oldName, newName]);
        this.invalidateVolatile();
    }

    async setRemoteUrl(name: string, url: string): Promise<void> {
        assertRemoteName(name);
        await this._execMutate(['remote', 'set-url', '--', name, this._assertRemoteUrl(url)]);
    }

    async removeRemote(name: string): Promise<void> {
        assertRemoteName(name);
        await this._execMutate(['remote', 'remove', '--', name]);
        this.invalidateVolatile();
    }

    /**
     * URLs never go through a shell, so quotes and percent-escapes are fine.
     * Only control characters are rejected: a newline would corrupt the config
     * entry and split the value in two.
     */
    private _assertRemoteUrl(url: string): string {
        const trimmed = url.trim();
        // eslint-disable-next-line no-control-regex
        if (!trimmed || /[\x00-\x1f]/.test(trimmed)) {
            throw new Error(t('err.invalidRemoteUrl', { value: url }));
        }
        return trimmed;
    }

    /**
     * Unattended fetch for the scheduler.
     *
     * Deliberately NOT `_execNetwork`: that attaches our GIT_ASKPASS, and a
     * credential box appearing on its own every few minutes is exactly what the
     * user did not ask for. With no askpass and `GIT_TERMINAL_PROMPT=0` git gives
     * up immediately when it would have to ask, and the caller drops the error.
     * Bounded timeout because a half-dead network must not hold the timer open.
     */
    async fetchSilent(remote: string): Promise<void> {
        assertRef(remote, t('label.remote'));
        await this.executeGitArgs(['fetch', '--quiet', remote], {
            env: { GIT_TERMINAL_PROMPT: '0' },
            timeoutMs: 60000
        });
        this._invalidateAfterMutation();
    }

    /**
     * Compare a branch with the current branch (returns log of commits in the other branch not in current)
     */
    async compareBranches(branchName: string): Promise<GitCommit[]> {
        assertRef(branchName);
        const currentBranch = await this.getCurrentBranch();
        const output = (await this.executeGitArgs([
            'log', `${currentBranch}..${branchName}`, '--format=%H|%h|%an|%ae|%ai|%ar|%s|%P'
        ])).trim();
        if (!output) {return [];}

        const commits: GitCommit[] = [];
        for (const line of output.split('\n')) {
            if (!line.trim()) {continue;}
            const commit = parseLogLine(line);
            if (commit) {commits.push(commit);}
        }
        return commits;
    }

    /**
     * Files differing between two refs (tip-to-tip, two-dot). Used by the push
     * dialog's "全部提交" row and the branch compare dialog's "全部差异" row.
     */
    async getDiffFilesBetweenRefs(baseRef: string, targetRef: string): Promise<Array<{ path: string; status: string; fromPath?: string }>> {
        assertRef(baseRef, t('label.baseRef'));
        assertRef(targetRef, t('label.targetRef'));
        const output = await this.executeGitArgs(['diff', '--name-status', '-z', '-M', `${baseRef}..${targetRef}`]).catch(() => '');
        // name-status -z tokens: status, path; renames: status, src, dst
        const tokens = splitNul(output);
        const files: Array<{ path: string; status: string; fromPath?: string }> = [];
        for (let i = 0; i < tokens.length; i++) {
            const letter = (tokens[i] || 'M').charAt(0);
            let path = tokens[++i] || '';
            let fromPath: string | undefined;
            if ((letter === 'R' || letter === 'C') && i + 1 < tokens.length) {
                fromPath = path;
                path = tokens[++i];
            }
            if (path) {files.push({ status: letter, path, ...(fromPath ? { fromPath } : {}) });}
        }
        return files;
    }

    /**
     * Get commits that are ahead of upstream (would be pushed).
     */
    async getAheadCommits(localBranch: string, upstream: string): Promise<GitCommit[]> {
        assertRef(localBranch);
        assertRef(upstream);
        const output = (await this.executeGitArgs([
            'log', `${upstream}..${localBranch}`, '--format=%H|%h|%an|%ae|%ai|%ar|%s|%P'
        ])).trim();
        if (!output) {return [];}

        const commits: GitCommit[] = [];
        for (const line of output.split('\n')) {
            if (!line.trim()) {continue;}
            const commit = parseLogLine(line);
            if (commit) {commits.push(commit);}
        }
        return commits;
    }

    /**
     * Get detailed branch info with upstream and ahead/behind counts.
     *
     * `withTrack: false` is the paint path: the branch tree and the badges under
     * it carry names only (`setBranches`/`setData` map every entry down to one),
     * and those names are already on disk, so the tree must not queue behind the
     * refs snapshot. Divergence has its own message (`setDivergence`) and its own
     * cache entry, and arrows arriving one frame later is what already happens.
     * The two variants are cached under separate keys: a names-only entry must
     * never answer a caller that reads `upstream` or `ahead`.
     */
    async getBranchesWithDetails(force: boolean = false, withTrack: boolean = true): Promise<BranchDetails> {
        const key = `${this._repositoryPath ?? ''}|details${withTrack ? '' : '|names'}`;
        let details: BranchDetails;

        if (!force) {
            const hit = this._branchCache.get(key);
            if (hit) {
                // Use cached branch list but always get current branch in real-time
                const currentBranch = await this.getCurrentBranch();
                details = { ...hit, current: currentBranch };
                return details;
            }
        }

        details = await this._loadBranchDetails(withTrack);
        this._branchCache.set(key, details);

        // Persist to file for next startup. Only the full variant: writing the
        // names-only list would store zeros for ahead/behind and the next window
        // would open with the divergence arrows erased.
        if (withTrack) {
            this._persistedCache.save(this._repositoryPath || '', { local: details.local, remote: details.remote });
        }

        return details;
    }

    /**
     * What a push of `branchName` to `preferredRemote` would send: the commit
     * list the dialog shows, the ref its aggregate diff compares against, and
     * ahead/behind counts. Recomputed when the user switches remotes in the
     * dialog; see resolvePushTarget for how a target is chosen.
     */
    async getPushPreview(branchName: string, preferredRemote?: string): Promise<PushPreview> {
        const details = await this.getBranchesWithDetails(false);
        const localBranch = details.local.find(b => b.name === branchName);
        const target = resolvePushTarget(
            details.remote.map(b => b.name),
            branchName,
            localBranch?.upstream,
            preferredRemote
        );
        const preview: PushPreview = {
            branch: branchName,
            remote: target.remote,
            remotes: this.getRemoteNames(),
            remoteExists: target.exists,
            isFirstPush: !target.exists,
            hasUpstream: target.hasUpstream,
            aheadCount: 0,
            behindCount: 0,
            baseRef: target.ref,
            commits: []
        };
        if (!target.exists) {return preview;}

        if (target.hasUpstream && localBranch) {
            preview.aheadCount = localBranch.ahead || 0;
            preview.behindCount = localBranch.behind || 0;
            if (preview.aheadCount > 0) {
                const ahead = await this.getAheadCommits(branchName, localBranch.upstream!);
                preview.commits = ahead.map(c => ({
                    hash: c.hash, shortHash: c.shortHash, message: c.message, author: c.author, date: c.date
                }));
            }
            return preview;
        }

        // No upstream on this remote: compare directly against the remote ref.
        const output = (await this.executeGitArgs([
            'log', `${target.ref}..${branchName}`, '--format=%H|%h|%an|%ae|%ai|%ar|%s|%P'
        ])).trim();
        for (const line of output.split('\n')) {
            if (!line.trim()) {continue;}
            const commit = parseLogLine(line);
            if (commit) {
                preview.commits.push({
                    hash: commit.hash,
                    shortHash: commit.shortHash,
                    message: commit.message,
                    author: commit.author,
                    date: commit.date
                });
            }
        }
        preview.aheadCount = preview.commits.length;
        return preview;
    }

    /**
     * Shared refs snapshot: upstream + ahead/behind per local branch and the
     * commit every tag peels to, from one `for-each-ref`. Concurrent callers
     * share the in-flight spawn; a failure is not cached (the next caller tries
     * again, and the tag path still has the filesystem reader).
     */
    private _getRefsSnapshot(): Promise<RefsSnapshot | undefined> {
        const TTL_MS = 3000;
        if (this._refsSnapshotCache && (Date.now() - this._refsSnapshotCache.at) < TTL_MS) {
            return Promise.resolve(this._refsSnapshotCache.snap);
        }
        if (this._refsSnapshotPromise) {
            return this._refsSnapshotPromise;
        }
        this._refsSnapshotPromise = this.executeGitArgs([...REFS_SNAPSHOT_ARGS]).then(output => {
            const snap = parseRefsSnapshot(output);
            this._refsSnapshotCache = { at: Date.now(), snap };
            return snap;
        }).catch(error => {
            if (isGitCommandCancelled(error)) {throw error;}
            logger.debug('[GitCharm] for-each-ref snapshot failed:', error);
            return undefined;
        }).finally(() => {
            this._refsSnapshotPromise = undefined;
        });
        return this._refsSnapshotPromise;
    }

    /**
     * Upstream + divergence for every local branch.
     */
    private async _getBranchTrackInfo(): Promise<BranchTrackMap> {
        return (await this._getRefsSnapshot())?.branches ?? new Map();
    }

    /**
     * Lightweight method to get only divergence info (ahead/behind) for all branches.
     * Much faster than getBranchesWithDetails as it only queries track info.
     */
    async getDivergenceInfo(force = false): Promise<Record<string, { ahead: number; behind: number; upstream?: string }>> {
        const result: Record<string, { ahead: number; behind: number; upstream?: string }> = {};

        try {
            // A double-click on a branch asks for fresh arrows; the shared
            // snapshot is otherwise served from its short TTL.
            if (force) {this._refsSnapshotCache = undefined;}
            const trackMap = await this._getBranchTrackInfo();
            const untracked: string[] = [];
            for (const [branchName, t] of trackMap) {
                if (t.upstream) {
                    if (t.ahead > 0 || t.behind > 0) {
                        result[branchName] = { ahead: t.ahead, behind: t.behind, upstream: t.upstream };
                    }
                } else {
                    untracked.push(branchName);
                }
            }
            // Branches without a configured upstream (e.g. pushed without -u) still
            // get ahead/behind when a same-named remote-tracking branch exists.
            await this._applyUntrackedDivergence(untracked, result);
            logger.debug('[GitCharm] getDivergenceInfo complete, total branches:', Object.keys(result).length);
        } catch (error) {
            if (isGitCommandCancelled(error)) {throw error;}
            logger.debug('[GitCharm] Failed to get divergence info:', error);
        }

        return result;
    }

    /** State needed to show only meaningful push actions in the branch menu. */
    async getBranchMenuState(): Promise<{ hasRemote: boolean; branchesWithoutUpstream: string[] }> {
        const trackMap = await this._getBranchTrackInfo();
        return {
            hasRemote: this.getRemoteNames().length > 0,
            branchesWithoutUpstream: [...trackMap]
                .filter(([, info]) => !info.upstream)
                .map(([name]) => name)
        };
    }

    /**
     * For local branches with no upstream, compute divergence against a same-named
     * remote-tracking branch so the tree arrows are not limited to tracked branches.
     * Spawns are bounded and run only for branches that actually have a remote twin.
     */
    private async _applyUntrackedDivergence(
        branches: string[],
        result: Record<string, { ahead: number; behind: number; upstream?: string }>
    ): Promise<void> {
        if (branches.length === 0) {return;}
        const { remote } = this._refsReader.readBranchNames();
        if (remote.length === 0) {return;}

        const remoteSet = new Set(remote);
        // Remote names are the first path segment of each remote-tracking ref;
        // prefer "origin" so multi-remote repos resolve the conventional twin.
        const remotes = Array.from(new Set(remote.map(r => r.split('/')[0])))
            .sort((a, b) => (a === 'origin' ? -1 : b === 'origin' ? 1 : a.localeCompare(b)));

        // Cheap, spawn-free pre-filter: identical head hashes mean zero divergence,
        // so only branches that actually differ from their remote twin are counted.
        const branchRefs = this._refsReader.readBranchRefs();

        const MAX_FALLBACK = 50;
        const matched: Array<{ name: string; ref: string }> = [];
        for (const name of branches) {
            if (matched.length >= MAX_FALLBACK) {break;}
            const ref = remotes.map(r => `${r}/${name}`).find(candidate => remoteSet.has(candidate));
            if (!ref) {continue;}
            const localHash = branchRefs.get(name);
            const remoteHash = branchRefs.get(ref);
            if (!localHash || !remoteHash || localHash === remoteHash) {continue;}
            matched.push({ name, ref });
        }

        await Promise.all(matched.map(async ({ name, ref }) => {
            try {
                // Fully-qualified refs avoid ambiguity when branch names contain '/'.
                const out = await this.executeGitArgs([
                    'rev-list', '--left-right', '--count', `refs/remotes/${ref}...refs/heads/${name}`
                ]);
                const [behindStr, aheadStr] = out.trim().split(/\s+/);
                const behind = parseInt(behindStr, 10) || 0;
                const ahead = parseInt(aheadStr, 10) || 0;
                if (ahead > 0 || behind > 0) {
                    result[name] = { ahead, behind };
                }
            } catch (error) {
                if (isGitCommandCancelled(error)) {throw error;}
                logger.debug('[GitCharm] Untracked divergence fallback failed for', name, error);
            }
        }));
    }

    private async _loadBranchDetails(withTrack: boolean): Promise<BranchDetails> {
        // Cold-path design: no subprocess for names. Branch names come straight
        // from the refs files (incl. packed-refs); upstream/track info comes from
        // one shared for-each-ref spawn.
        const currentBranch = await this.getCurrentBranch();
        const names = this._refsReader.readBranchNames();

        if (!withTrack && (names.local.length > 0 || names.remote.length > 0)) {
            return {
                current: currentBranch,
                local: names.local.map(name => ({ name, ahead: 0, behind: 0 })),
                remote: names.remote.map(name => ({ name }))
            };
        }

        const trackMap = await this._getBranchTrackInfo();

        if (names.local.length === 0 && names.remote.length === 0) {
            // Nothing readable on disk (unborn branch, inaccessible refs): ask git
            const local: BranchDetails['local'] = [];
            for (const [name, t] of trackMap) {
                local.push({ name, upstream: t.upstream, ahead: t.ahead, behind: t.behind });
            }
            let remote: BranchDetails['remote'] = [];
            try {
                remote = (await this._readRefNames('refs/remotes/')).map(name => ({ name }));
            } catch { /* no remotes */ }
            return { current: currentBranch, local, remote };
        }

        const local: BranchDetails['local'] = names.local.map(name => {
            const t = trackMap.get(name);
            return { name, upstream: t?.upstream, ahead: t?.ahead ?? 0, behind: t?.behind ?? 0 };
        });
        const remote: BranchDetails['remote'] = names.remote.map(name => ({ name }));

        return { current: currentBranch, local, remote };
    }

    /**
     * Save current changes as a stash with an optional message.
     * `includeUntracked` maps to `-u`: new files are stored too, which is what
     * makes the working tree actually clean afterwards.
     */
    async saveStash(message?: string, includeUntracked = false): Promise<void> {
        const args = ['stash', 'push', ...(includeUntracked ? ['--include-untracked'] : [])];
        if (message) {args.push('-m', assertShellSafe(message, t('label.stashMessage')));}
        await this._execMutate(args);
    }

    async applyStash(index: number = 0): Promise<void> {
        await this._execMutate(['stash', 'apply', stashRef(index)]);
    }

    async popStash(index: number = 0): Promise<void> {
        await this._execMutate(['stash', 'pop', stashRef(index)]);
    }

    async dropStash(index: number = 0): Promise<void> {
        await this._execMutate(['stash', 'drop', stashRef(index)]);
    }

    async clearStashes(): Promise<void> {
        await this._execMutate(['stash', 'clear']);
    }

    /**
     * The files a stash carries, without applying it.
     *
     * A stash commit's first parent is the worktree it was taken from, so that is
     * the left side of every tracked change. Untracked files live in a third
     * parent that exists only for `--include-untracked` stashes: they are all
     * additions and are merged in by path.
     */
    async getStashFiles(index: number): Promise<FileStat[]> {
        const ref = stashRef(index);
        const tracked = await this._diffFilesWithStats(`${ref}^1`, ref);
        if (!(await this._revParse(`${ref}^3`))) {return tracked;}
        const untracked = await this._diffFilesWithStats(EMPTY_TREE_HASH, `${ref}^3`);
        const seen = new Set(tracked.map(f => f.path));
        return [...tracked, ...untracked.filter(f => !seen.has(f.path))];
    }

    /**
     * The two revisions that bracket one stash file, so the inline preview and
     * the editor diff show the same change the stash would apply. Both ends are
     * resolved to hashes: `stash@{N}` shifts when another stash is pushed or
     * dropped, and only a hash-stable pair can be cached as the preview's key.
     */
    async getStashDiffRefs(index: number, filePath: string): Promise<{ baseRef: string; targetRef: string }> {
        const ref = stashRef(index);
        const untrackedCommit = await this._revParse(`${ref}^3`);
        if (untrackedCommit && await this._stashPathInCommit(untrackedCommit, filePath)) {
            return { baseRef: EMPTY_TREE_HASH, targetRef: untrackedCommit };
        }
        const stashCommit = await this._revParse(ref);
        const base = stashCommit ? await this._revParse(`${stashCommit}^1`) : '';
        return { baseRef: base || `${ref}^1`, targetRef: stashCommit || ref };
    }

    /** Is this exact path part of the stash's untracked-files commit? */
    private async _stashPathInCommit(commitHash: string, filePath: string): Promise<boolean> {
        try {
            // cat-file takes a literal object name, so a path containing glob
            // characters cannot match a sibling file the way a pathspec would.
            await this.executeGitArgs(['cat-file', '-e', this._objectSpec(commitHash, filePath)]);
            return true;
        } catch {
            return false;
        }
    }

    private async _revParse(rev: string): Promise<string> {
        const output = await this.executeGitArgs(['rev-parse', '--verify', '--quiet', rev]).catch(() => '');
        return output.trim();
    }

    private async _diffFilesWithStats(baseRef: string, targetRef: string): Promise<FileStat[]> {
        assertShellSafe(baseRef, t('label.baseRef'));
        assertShellSafe(targetRef, t('label.targetRef'));
        // Same single-process shape as getCommitFilesWithStats: raw statuses
        // first, then the numstat block, one NUL-delimited stream.
        const output = await this.executeGitArgs([
            'diff', '-M', '--raw', '--numstat', '-z', `${baseRef}..${targetRef}`
        ]).catch(() => '');
        return parseDiffTreeRawNumstat(output)[0]?.files ?? [];
    }

    /**
     * How many commits come after `fromHash` on `topRev` (every ref when none is
     * given). A rooted commit list needs this to ask for the *tail* of that range,
     * because `git log -n` counts from the tip and `--reverse` only flips the
     * output, never the limit.
     */
    async countCommitsAfter(fromHash: string, topRev?: string): Promise<number> {
        assertHash(fromHash);
        // Must be the same scope the list itself walks (ALL_BRANCHES_SCOPE when no
        // rev is given): the rooting window's `--skip` is derived from this count,
        // so a count over a wider ref set leaves a hole between the commit and the
        // rows loaded above it.
        const scope = topRev ? [assertRef(topRev)] : ALL_BRANCHES_SCOPE;
        const output = await this.executeGitArgs(['rev-list', '--count', ...scope, '--not', fromHash]);
        const count = Number.parseInt(output.trim(), 10);
        return Number.isFinite(count) && count > 0 ? count : 0;
    }

    /**
     * Whether `hash` sits in `rev`'s history. The answer is the exit code, so the
     * output is dropped; a ref that does not resolve answers "no" like any other
     * non-ancestor.
     */
    async isAncestorOf(hash: string, rev: string): Promise<boolean> {
        assertHash(hash);
        assertRef(rev);
        try {
            await this.executeGitArgs(['merge-base', '--is-ancestor', hash, rev]);
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Every local and remote branch whose history contains `hash` — local names
     * first, so a topic wins over its `origin/` counterpart. Returns undefined
     * when the question could not be asked (`--contains` on for-each-ref needs a
     * recent git) which is a different answer from "no branch contains it".
     */
    async getBranchesContaining(hash: string): Promise<string[] | undefined> {
        assertHash(hash);
        const output = await this.executeGitArgs([
            'for-each-ref', '--contains', hash, '--format=%(refname)', 'refs/heads/', 'refs/remotes/'
        ]).catch(() => undefined);
        return output === undefined ? undefined : parseContainingBranchRefs(output);
    }

    /**
     * Get commit graph data for visualization
     * Returns commits with branch/decoration info suitable for rendering a topology graph
     */
    async getCommitGraphData(opts: LogOptions = {}): Promise<GraphData> {
        const limit = opts.limit ?? 20;
        const skip = opts.skip ?? 0;
        const f = opts.filters ?? {};
        const key = `${this._repositoryPath ?? ''}|${opts.branch ?? '__all__'}|${limit}|${skip}|${opts.excludeAncestorsOf ?? ''}|${f.text ?? ''}|${f.regex ? 'R' : '-'}${f.caseSensitive ? 'C' : '-'}|${f.author ?? ''}|${f.from ?? ''}|${f.to ?? ''}|${f.path ?? ''}`;
        if (!opts.force) {
            const hit = this._graphCache.get(key);
            if (hit) {return hit;}
        }
        const data = await this._loadGraphData(limit, skip, opts.branch, f, opts.excludeAncestorsOf);
        this._graphCache.set(key, data);
        return data;
    }

    private async _loadGraphData(limit: number, skip: number, branch: string | undefined, f: LogFilters, excludeAncestorsOf?: string): Promise<GraphData> {
        const startTime = Date.now();
        logger.debug(`[GitCharm] _loadGraphData called: limit=${limit}, skip=${skip}, branch=${branch || 'all'}, not=${excludeAncestorsOf ?? '-'}`);
        
        // A hash-like query resolves to that single commit rather than a text search.
        // Not on a range walk: the fast path drops every other argument, and the
        // rows above a rooted commit are exactly the arguments that matter.
        const searchText = f.text?.trim();
        const isHashLike = (v: string): boolean => /^[0-9a-f]{4,40}$/i.test(v);
        const hashSearch = excludeAncestorsOf ? undefined : (searchText && isHashLike(searchText) ? searchText : undefined);
        if (hashSearch) {
            logger.debug(`[GitCharm] Hash-like search detected (${hashSearch})`);
        }
        logger.debug('[GitCharm] Using git commands');
        
        // Use git log with graph format to get topology info.
        // %ai = author date (matches GitCharm default display). Author/committer
        // fields ride along so selecting a row later needs no `git show`; NUL
        // separators keep a subject containing `|` from shifting the fields.
        const format = '%H%x00%h%x00%s%x00%an%x00%ae%x00%ai%x00%cn%x00%ce%x00%ci%x00%P';

        const pathspecs = parsePathFilter(f.path);
        // A filtered list is a result set, not a topology. --topo-order buffers the
        // whole walk before emitting the first row, which defeats -n's early exit
        // (measured 3-4x on message searches); the default committer-date order is
        // what `git log` prints in a terminal. The lane graph only draws downward
        // parent links, so a date-order inversion loses a line, never draws a wrong
        // one. Unfiltered pages keep --topo-order: there the graph is the point.
        const filtered = !!searchText || !!f.author || !!f.from || !!f.to || pathspecs.length > 0;

        const buildArgs = (forHash: boolean, useBranch: string | undefined): string[] => {
            const a: string[] = ['log'];
            if (forHash) {
                // Hash search: limit to exactly 1 commit to avoid returning all ancestors
                a.push('-n', '1', assertHash(hashSearch!));
            } else {
                // Positional revs are validated, not sanitised: argv spawn means no
                // shell interpolation, and a legal ref can never start with '-'.
                if (useBranch) {
                    a.push(assertRef(useBranch));
                } else {
                    a.push(...ALL_BRANCHES_SCOPE);
                }
                if (excludeAncestorsOf) {
                    // `top --not <hash>` is that hash's descendant set; `..` cannot be
                    // used because assertRef rejects it (a real ref never contains one).
                    a.push('--not', assertHash(excludeAncestorsOf));
                }
            }
            if (!filtered) { a.push('--topo-order'); }
            if (searchText && !forHash) {
                // The search box's two inline toggles (".*" and "Cc"). -F still matches
                // a substring, so literal mode keeps the fuzzy behaviour the panel has
                // always had — it only stops treating ( . * as syntax. These flags are
                // global to the rev walk, so they reach --author too, which was already
                // case-insensitive here.
                a.push(f.regex ? '-E' : '-F');
                if (!f.caseSensitive) {a.push('-i');}
                a.push(`--grep=${searchText}`);
            }
            if (f.author) {a.push(`--author=${f.author}`);}
            if (f.from) {
                // Git prefers 'YYYY-MM-DD' or 'YYYY-MM-DD HH:MM:SS' format
                // Convert ISO 8601 back to space-separated format for better compatibility
                let fromDate = f.from;
                if (fromDate.includes('T')) {
                    fromDate = fromDate.replace('T', ' ');
                } else if (!fromDate.includes(' ')) {
                    fromDate = fromDate + ' 00:00:00';
                }
                logger.debug(`[GitCharm] Date filter --since: "${fromDate}"`);
                a.push(`--since=${fromDate}`);
            }
            if (f.to) {
                // Git prefers 'YYYY-MM-DD HH:MM:SS' format
                let toDate = f.to;
                if (toDate.includes('T')) {
                    toDate = toDate.replace('T', ' ');
                } else if (!toDate.includes(' ')) {
                    toDate = toDate + ' 23:59:59';
                }
                logger.debug(`[GitCharm] Date filter --until: "${toDate}"`);
                a.push(`--until=${toDate}`);
            }
            if (skip > 0 && !forHash) {a.push(`--skip=${skip}`);}
            if (!forHash) {
                a.push('-n', String(limit), `--format=${format}`);
            } else {
                a.push(`--format=${format}`);
            }
            // Path filter last, after a `--` separator so git can never read a
            // pattern as an option. Note this switches git to path-filtered history
            // simplification: merges that did not touch the paths drop out, which is
            // exactly the "commits that changed this file" answer the box promises.
            if (pathspecs.length > 0) {a.push('--', ...pathspecs);}
            return a;
        };

        const logStart = Date.now();
        const output = await (hashSearch
            ? this.executeGitArgs(buildArgs(true, branch)).catch(() =>
                  this.executeGitArgs(buildArgs(false, branch))
              )
            : this.executeGitArgs(buildArgs(false, branch)));
        logger.debug(`[GitCharm] git log took ${Date.now() - logStart}ms`);

        if (!output) {
            logger.debug('[GitCharm] No output from git log');
            return { commits: [], branches: [] };
        }

        const parseStart = Date.now();
        // Parse commits first to collect hashes we care about
        const tempCommits: Array<{ hash: string; parsed: any }> = [];
        for (const line of output.split('\n')) {
            if (!line.trim()) {continue;}
            const parsed = parseGraphLine(line);
            if (parsed) {
                tempCommits.push({ hash: parsed.hash, parsed });
            }
        }

        // Branches come from the refs directory (no subprocess). Tags need
        // git's peeling so annotated tags in pack files land on their commit.
        const branchRefsMap = this._refsReader.readBranchRefs();
        const tagRefsMap = await this.getTagRefs();
        
        // Build reverse map: hash -> [ref names]
        const hashToRefs = new Map<string, string[]>();
        
        // Add branches
        for (const [branchName, hash] of branchRefsMap.entries()) {
            if (!hashToRefs.has(hash)) {
                hashToRefs.set(hash, []);
            }
            hashToRefs.get(hash)!.push(branchName);
        }
        
        // Add tags
        const hashToTags = new Map<string, string[]>();
        for (const [tagName, hash] of tagRefsMap.entries()) {
            if (!hashToRefs.has(hash)) {
                hashToRefs.set(hash, []);
            }
            hashToRefs.get(hash)!.push(tagName);

            if (!hashToTags.has(hash)) {
                hashToTags.set(hash, []);
            }
            hashToTags.get(hash)!.push(tagName);
        }
        
        // Parse commits - always create new objects to avoid stale references
        const commits: GraphCommit[] = [];
        for (const { hash, parsed } of tempCommits) {
            const commit: GraphCommit = {
                ...parsed,
                refs: [],
                tags: [],
                isMerge: parsed.parents.length > 1
            };
            
            // Apply refs to this commit. Tags are ordered in front of branch
            // chips here, once, so every render path sees the same order.
            const refs = hashToRefs.get(parsed.hash);
            const tags = hashToTags.get(parsed.hash);
            if (tags && tags.length > 0) {
                commit.tags = tags;
            }
            if (refs && refs.length > 0) {
                commit.refs = refsTagsFirst(refs, tags ?? []);
            }
            
            this._commitIndex.set(hash, commit);
            commits.push(commit);
        }
        const parseTime = Date.now() - parseStart;
        logger.debug(`[GitCharm] Parsed ${commits.length} commits in ${parseTime}ms`);

        // Get all branch names for display
        const branches = Array.from(branchRefsMap.keys());

        const totalTime = Date.now() - startTime;
        logger.debug(`[GitCharm] _loadGraphData completed in ${totalTime}ms (using git commands + fs refs + tags)`);

        return { commits, branches };
    }

    /**
     * Cherry-pick a commit onto the current branch
     */
    async cherryPick(hash: string): Promise<void> {
        assertHash(hash);
        await this._execMutate(['cherry-pick', hash]);
    }

    /**
     * Revert one commit: apply the reverse patch as a new commit. `--no-edit`
     * keeps git from opening an interactive editor for the default message,
     * which is what makes this safe to run from the extension host.
     */
    async revert(hash: string): Promise<void> {
        assertHash(hash);
        await this._execMutate(['revert', '--no-edit', hash]);
    }

    /**
     * tag name -> commit hash for every local tag.
     *
     * This goes through `git for-each-ref` rather than the refs-directory
     * reader: an annotated tag whose object has been packed has no loose file
     * to inflate, so a filesystem read can only report the tag-object hash.
     * That hash matches no commit — the badge silently disappeared, and a tag
     * sitting on the very same commit as its remote counterpart read as
     * "different". `%(*objectname)` is the peeled commit and empty for
     * lightweight tags, so the fallback keeps those as they are.
     */
    async getTagRefs(): Promise<Map<string, string>> {
        const snap = await this._getRefsSnapshot();
        if (!snap) {
            // No git binary or no repository yet: the filesystem reader is
            // still right for loose tags, and it never throws.
            return this._refsReader.readTagRefs();
        }
        return new Map(snap.tags);
    }

    /** Every tag with the commit it points at, newest names last. */
    async listTags(): Promise<Array<{ name: string; hash: string }>> {
        const tags: Array<{ name: string; hash: string }> = [];
        for (const [name, hash] of await this.getTagRefs()) {
            tags.push({ name, hash });
        }
        return tags.sort((a, b) => a.name.localeCompare(b.name));
    }

    /** Tag names pointing exactly at `hash` — the ones a row can delete or push. */
    async getTagsAt(hash: string): Promise<string[]> {
        const found: string[] = [];
        for (const [name, tagHash] of await this.getTagRefs()) {
            if (tagHash === hash) {found.push(name);}
        }
        return found.sort((a, b) => a.localeCompare(b));
    }

    /**
     * Create a tag on an existing commit. A message turns it into an annotated
     * tag (`-a`), and the message goes through a temp file — never the command
     * line — so it survives verbatim. Without one it stays a lightweight tag.
     */
    async createTag(name: string, hash: string, message?: string): Promise<void> {
        assertRef(name, t('label.tag'));
        assertHash(hash);
        const annotated = message && message.trim().length > 0;
        if (annotated) {
            await this._commitWithMessage(['tag', '-a', name, hash], message!.trim() + '\n');
        } else {
            await this._execMutate(['tag', name, hash]);
        }
    }

    /** Delete a local tag. Remote tags are a separate ref and stay untouched. */
    async deleteTag(name: string): Promise<string> {
        assertRef(name, t('label.tag'));
        return this._execMutate(['tag', '-d', name]);
    }

    /**
     * Tags the remote advertises, read with `ls-remote` (refs only, no objects
     * transferred). A fetched tag becomes an ordinary local tag — git keeps no
     * separate remote-tag namespace — so this listing is the only way to tell
     * which tags the remote has that this clone does not.
     */
    async listRemoteTags(remote?: string): Promise<{ remote: string; tags: RemoteTagRef[] }> {
        const target = remote?.trim() || await this._defaultRemoteForPush();
        assertRef(target, t('label.remote'));
        const output = await this._execNetwork(['ls-remote', '--tags', target]);
        return { remote: target, tags: parseLsRemoteTags(output) };
    }

    /**
     * Fetch one tag into the local ref. A tag that already exists locally with
     * another commit needs `--force`; git refuses the ref update otherwise.
     */
    async fetchTag(name: string, remote?: string, overwrite = false): Promise<void> {
        assertRef(name, t('label.tag'));
        const target = remote?.trim() || await this._defaultRemoteForPush();
        assertRef(target, t('label.remote'));
        // A bare `refs/tags/x` fetch only writes FETCH_HEAD; the destination
        // refspec is what actually creates the local tag.
        await this._execNetwork([
            'fetch', ...(overwrite ? ['--force'] : []), target, `refs/tags/${name}:refs/tags/${name}`
        ]);
    }

    /** Delete a tag on the remote (`push :refs/tags/<name>`); the local ref stays. */
    async deleteRemoteTag(name: string, remote?: string): Promise<void> {
        assertRef(name, t('label.tag'));
        const target = remote?.trim() || await this._defaultRemoteForPush();
        assertRef(target, t('label.remote'));
        await this._execNetwork(['push', target, `:refs/tags/${name}`]);
    }

    /**
     * Push tags, but only those whose commit the target remote's branches
     * already contain.
     *
     * A tag-only push uploads the tag object *and* the commit behind it, so a
     * tag on unpushed work would land a commit on the remote that no remote
     * branch points at — the tag arrives before its branch, and the branch's
     * ahead/behind still says it has work to send. The check reads the
     * remote-tracking refs, which `push` itself updates, so branches pushed
     * from this clone are always visible here.
     */
    async pushTags(names: string[], remote?: string): Promise<TagPushResult> {
        const target = remote?.trim() || await this._defaultRemoteForPush();
        assertRef(target, t('label.remote'));
        // An unknown remote has no tracking refs; let `git push` report it
        // instead of blaming the tags for it.
        const configured = this.getRemoteNames().includes(target);
        const local = new Map((await this.listTags()).map(tag => [tag.name, tag.hash] as const));
        let onRemote: Map<string, string> | undefined;
        if (configured) {
            try {
                onRemote = new Map(
                    (await this.listRemoteTags(target)).tags.map(tag => [tag.name, tag.commit])
                );
            } catch {
                // The listing is an optimisation, not a gate: without it the
                // per-tag commit check still works, and `git push` will report
                // the network error itself.
                onRemote = undefined;
            }
        }
        const pushed: string[] = [];
        const skipped: string[] = [];
        const upToDate: string[] = [];
        const diverged: string[] = [];
        for (const name of names) {
            assertRef(name, t('label.tag'));
            if (!configured) {
                pushed.push(name);
                continue;
            }
            const remoteCommit = onRemote?.get(name);
            if (remoteCommit !== undefined) {
                if (remoteCommit === local.get(name)) {
                    upToDate.push(name);
                } else {
                    diverged.push(name);
                }
                continue;
            }
            if (await this._isTagOnRemote(name, target)) {
                pushed.push(name);
            } else {
                skipped.push(name);
            }
        }
        if (pushed.length > 0) {
            // Explicit refspecs rather than `--tags`: only the tags that passed
            // the check go out, so a batch never sweeps the held-back ones along.
            await this._execNetwork(['push', target, ...pushed.map(name => `refs/tags/${name}`)]);
        }
        return { remote: target, pushed, skipped, upToDate, diverged };
    }

    /**
     * Counts what a tag-only push would import: commits reachable from the tag
     * but from none of the remote's branches. Zero means the commit is already
     * there, so the push is a pure tag transfer.
     */
    private async _isTagOnRemote(name: string, remote: string): Promise<boolean> {
        const count = await this.executeGitArgs([
            'rev-list', '--count', `refs/tags/${name}`, '--not', `--remotes=${remote}`
        ]);
        return count.trim() === '0';
    }

    /** Remote a tag goes to when the caller did not name one. */
    private async _defaultRemoteForPush(): Promise<string> {
        const names = this.getRemoteNames();
        if (names.length === 0) {return 'origin';}
        if (names.length === 1) {return names[0];}
        const upstream = await this.getUpstream(await this.getCurrentBranch()).catch(() => undefined);
        const fromUpstream = remoteNameFromUpstream(upstream);
        if (fromUpstream && names.includes(fromUpstream)) {return fromUpstream;}
        return names.includes('origin') ? 'origin' : names[0];
    }

    /**
     * Abort an ongoing cherry-pick operation
     */
    async abortCherryPick(): Promise<void> {
        await this._execMutate(['cherry-pick', '--abort']);
    }

    /**
     * Get the rebase todo content (commits to be rebased)
     */
    async getRebaseTodo(upstream: string | null): Promise<Array<{ action: string; hash: string; message: string }>> {
        // null means "from the initial commit" — the range is all of HEAD.
        if (upstream) {assertShellSafe(upstream, t('label.rebaseBase'));}
        const range = upstream ? `${upstream}..HEAD` : 'HEAD';
        const output = (await this.executeGitArgs([
            'log', '--reverse', '--format=%H|%s', range
        ])).trim();

        if (!output) {return [];}

        return output.split('\n').filter(l => l.trim()).map(line => {
            const parts = line.split('|');
            return {
                action: 'pick',
                hash: parts[0] || '',
                message: parts[1] || ''
            };
        });
    }

    /**
     * Execute a rebase with custom actions (squash/reword/drop/edit).
     * The todo always lists every commit in the range; commits without an
     * explicit action keep `pick` so they are not silently dropped.
     */
    async executeRebaseWithActions(
        upstream: string,
        actions: Array<{ hash: string; action: string }>
    ): Promise<string> {
        const todos = await this.getRebaseTodo(upstream);
        if (todos.length === 0) {
            throw new Error(t('err.noRebaseCommits'));
        }
        const actionByHash = new Map(actions.map(a => [a.hash, a.action]));
        const lines = todos.map(t => `${actionByHash.get(t.hash) ?? 'pick'} ${t.hash}`);
        return await this._runRebaseWithTodo(upstream, lines.join('\n') + '\n');
    }

    /**
     * Resolve the current HEAD commit hash.
     */
    async getHeadHash(): Promise<string> {
        const viaApi = this._api?.tryHeadHash();
        if (viaApi !== undefined) {return viaApi;}
        // Read HEAD + refs from the filesystem (no subprocess). The git directory
        // comes from resolveGitDir so linked worktrees are read the same way.
        const repoPath = this._repositoryPath;
        const gitDir = repoPath ? resolveGitDir(repoPath) : undefined;
        if (gitDir) {
            try {
                const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
                if (head.startsWith('ref:')) {
                    const short = head.substring(4).trim().replace(/^refs\/(heads|remotes)\//, '');
                    const hash = this._refsReader.readBranchRefs().get(short);
                    if (hash) {return hash;}
                } else if (/^[0-9a-f]{40}$/i.test(head)) {
                    return head; // detached HEAD
                }
            } catch { /* fall through to git command */ }
        }
        return (await this.executeGitArgs(['rev-parse', 'HEAD'])).trim();
    }

    /**
     * Resolve a branch tip straight from the refs on disk (no subprocess).
     * Undefined when the ref is unknown — callers fall back to HEAD.
     */
    getBranchTipHash(branch: string): string | undefined {
        return this._refsReader.readBranchRefs().get(branch);
    }

    /**
     * Full commit message body for a given hash.
     */
    async getCommitMessage(hash: string): Promise<string> {
        assertHash(hash);
        const viaApi = await this._api?.tryCommitMessage(hash);
        if (viaApi !== undefined) {return viaApi;}
        return (await this.executeGitArgs(['log', '-1', '--format=%B', hash])).trim();
    }

    /**
     * Delete the tip commit by moving the branch ref to its parent. Git keeps the
     * old commit as a dangling object until gc; its changes are discarded, so the
     * working tree must be clean first.
     */
    async dropLastCommit(commitHash: string): Promise<string> {
        const head = await this.getHeadHash();
        if (commitHash !== head) {
            throw new Error(t('commit.dropOnlyLast'));
        }
        if (!(await this.isClean())) {
            throw new Error(t('err.dropDirtyWorktree'));
        }
        await this._execMutate(['reset', '--hard', 'HEAD~1']);
        return await this.getHeadHash();
    }

    /**
     * Rewrite only the tip commit's message (amend); the old commit object is
     * left dangling and replaced by the new one.
     */
    async amendMessage(commitHash: string, message: string): Promise<string> {
        const head = await this.getHeadHash();
        if (commitHash !== head) {
            throw new Error(t('commit.editOnlyLast'));
        }
        const out = await this._commitWithMessage(['commit', '--amend'], message);
        return out || t('commit.messageUpdated');
    }

    /**
     * Fold the current changes into the tip commit, keeping its message — IDEA's
     * "Amend". `-a` picks up tracked modifications on top of whatever is staged.
     * Untracked files are deliberately not added: silently putting new files into
     * an existing commit is worse than doing nothing, and this panel has no
     * staging area to opt in from.
     *
     * Returns false when there is nothing to fold in, so the caller can say so
     * instead of rewriting the commit hash for no effect.
     */
    async amendWithChanges(commitHash: string): Promise<boolean> {
        const head = await this.getHeadHash();
        if (commitHash !== head) {
            throw new Error(t('commit.amendOnlyLast'));
        }

        const entries = await this.getStatusEntries();
        if (entries.some(entry => entry.conflicted)) {
            throw new Error(t('commit.amendConflict'));
        }
        const foldable = entries.some(entry =>
            !entry.untracked && !entry.ignored
            && (entry.indexStatus !== ' ' || entry.worktreeStatus !== ' '));
        if (!foldable) {return false;}

        await this._execMutate(['commit', '--amend', '--no-edit', '-a']);
        return true;
    }

    /**
     * Which folds the selection really is: runs of adjacent commits, each folding
     * into one commit in place, plus the ref each pass starts from.
     *
     * A gap in the selection is not an error any more — it means two folds, not
     * one. Throws when no two selected commits are neighbours, because then the
     * operation has nothing it is allowed to do.
     */
    async planSquash(selectedHashes: readonly string[]): Promise<SquashGroup[]> {
        return await planSquashGroups(selectedHashes, this._squashRun());
    }

    /**
     * Fold every planned group, oldest group first in the array, newest executed
     * first (see squash.ts). `messages[i]` belongs to `plan[i]`; leave one out and
     * git's own combined message for that group stands.
     */
    async squashGroups(plan: readonly SquashGroup[], messages: readonly (string | undefined)[]): Promise<void> {
        if (plan.length === 0) {
            throw new Error(t('err.squashNeedTwo'));
        }
        await executeSquashGroups(plan, messages, this._squashRun(), this._squashFiles());
    }

    /**
     * The single door squash.ts talks through: argv in, stdout out, no shell.
     * A command carrying an env overlay is a rebase, so volatile caches drop
     * after it; the reads in between keep them.
     */
    private _squashRun(): SquashRun {
        return (args, env) => (env
            ? this._execMutateWithEnv(args, env)
            : this.executeGitArgs(args));
    }

    private _squashFiles(): SquashFiles {
        return {
            write: (prefix, text) => this._writeTempMessage(prefix, text),
            dispose: (file) => this._disposeTempMessage(file)
        };
    }

    /**
     * Drop multiple commits using interactive rebase in a single operation.
     * All selected commits are removed from the history at once. A null upstream
     * means the selection reaches the initial commit, so the pass starts at
     * `--root` instead of `<parent>..HEAD`.
     */
    async dropCommitsWithRebase(upstream: string | null, commitHashes: string[]): Promise<void> {
        if (commitHashes.length === 0) {
            throw new Error(t('commit.dropNoValid'));
        }
        commitHashes.forEach(assertHash);

        const todos = await this.getRebaseTodo(upstream);
        const selected = new Set(commitHashes);

        // Build rebase todo: skip selected commits entirely
        const remaining: string[] = [];
        for (const t of todos) {
            if (!selected.has(t.hash)) {
                remaining.push(`pick ${t.hash}`);
            }
        }

        // Everything selected: with a parent we can simply move the branch ref.
        // With the root included there is nowhere to move it — git has no ref for
        // an empty branch, so this is git's own limit, not a UI restriction.
        if (remaining.length === 0) {
            if (!upstream) {throw new Error(t('err.dropAllCommits'));}
            await this._execMutate(['reset', '--hard', assertShellSafe(upstream, t('label.rebaseBase'))]);
            return;
        }

        // If nothing was selected from the range (all commits outside range), error
        if (remaining.length === todos.length) {
            throw new Error(t('err.squashNotInRange') + ': ' +
                commitHashes.map(h => h.substring(0, 7)).join(', '));
        }

        await this._runRebaseWithTodo(upstream ?? '--root', remaining.join('\n') + '\n');
    }

    /**
     * Reset current branch to a specific commit (soft/hard/mixed)
     */
    async resetToCommit(hash: string, mode: 'soft' | 'mixed' | 'hard' = 'mixed'): Promise<void> {
        assertHash(hash);
        await this._execMutate(['reset', `--${mode}`, hash]);
    }

    /**
     * Check if a commit is the initial commit (no parents)
     */
    async isInitialCommit(hash: string): Promise<boolean> {
        assertHash(hash);
        const output = await this.executeGitArgs(['rev-list', '--parents', '-n', '1', hash]);
        // Format: "hash parent1 parent2 ..." - initial commit has only one token
        const parts = output.trim().split(/\s+/);
        return parts.length === 1;
    }

    /**
     * Check if a commit has already been pushed to any remote
     */
    async isCommitPushed(hash: string): Promise<boolean> {
        assertHash(hash);
        try {
            // Get all remote branches that contain this commit
            const remotes = await this.executeGitArgs(['branch', '-r', '--contains', hash]);
            return remotes.trim().length > 0;
        } catch {
            return false;
        }
    }

    /**
     * Check if a commit exists in the current branch
     */
    async commitExistsInBranch(hash: string, branch?: string): Promise<boolean> {
        assertHash(hash);
        const targetBranch = branch || await this.getCurrentBranch();
        try {
            await this.executeGitArgs(['merge-base', '--is-ancestor', hash, targetBranch]);
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Check if a commit is a merge commit (has multiple parents)
     */
    async isMergeCommit(hash: string): Promise<boolean> {
        assertHash(hash);
        const output = await this.executeGitArgs(['rev-list', '--parents', '-n', '1', hash]);
        const parts = output.trim().split(/\s+/);
        return parts.length > 2; // hash + at least 2 parents
    }

    /**
     * Get parent hashes of a commit
     */
    async getParents(hash: string): Promise<string[]> {
        assertHash(hash);
        const viaApi = await this._api?.tryCommitParents(hash);
        if (viaApi !== undefined) {return viaApi;}
        const output = await this.executeGitArgs(['rev-list', '--parents', '-n', '1', hash]);
        const parts = output.trim().split(/\s+/);
        return parts.slice(1); // Skip the commit hash itself
    }

    /** Release the repository watcher and every outstanding watch token. */
    dispose(): void {
        this._workspaceFoldersListener?.dispose();
        this._workspaceFoldersListener = undefined;
        this._watchTokens.clear();
        this._stopRepositoryWatch();
    }
}
