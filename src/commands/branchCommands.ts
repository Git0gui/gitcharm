import * as vscode from 'vscode';
import * as fs from 'fs';
import { GitService } from '../services/gitService';
import type { PushPreview } from '../services/gitService';
import { classifyGitNetworkFailure, formatGitError, matchesBranchPattern, matchRemoteBranch, redactUrlCredentials, remoteUrlToWebBase, repositoryKey } from '../services/gitUtils';
import { credentialHelperCommand, resolveAuthProvider } from '../services/authPrompt';
import { isVSCodeSessionEnabled, signIn } from '../services/vscodeAuth';
import { logger } from '../services/logger';
import { GraphViewProvider } from '../views/graphView';
import {
    getBranchName,
    combineErrorText,
    tryHandleConflict,
    tryHandleEmptyCommitStop,
    handleConflictLoop,
    openConflictFiles,
    extractWorktreePath
} from './helpers';
import { t } from '../i18n';

/** Branch lifecycle + remote sync commands (create/checkout/rename/delete/merge/rebase/push/pull/fetch/...). */
export function registerBranchCommands(
    ctx: vscode.ExtensionContext,
    gitService: GitService,
    graphView: GraphViewProvider
): void {
    /**
     * Network failures hide long stderr behind a capped, friendly message; the
     * output channel carries the full text. Offer it right where the failure is
     * reported instead of making the user find the command on their own.
     */
    function showNetworkError(message: string): void {
        void vscode.window.showErrorMessage(message, t('log.showEntry')).then(choice => {
            if (choice) {void vscode.commands.executeCommand('idea-git.showLog');}
        });
    }

    /**
     * Authentication failures used to offer only "Show Log". Following the
     * sign-in flows of GitHub Desktop / VS Code / SourceTree, this gives a
     * platform-independent path forward: a built-in VS Code sign-in when the
     * host has one (GitHub), otherwise a link to the remote web page plus a
     * copyable credential-helper command, and in every case a one-click retry
     * of the exact same push. Every branch degrades to the original toast, so
     * hosts with no provider (GitLab, Gitee, self-hosted, GHE) are never asked
     * to sign in to the wrong account.
     */
    async function showAuthFailure(
        message: string,
        context: { host: string; webUrl: string | undefined; hasHelper: boolean },
        retry: () => Promise<void>
    ): Promise<void> {
        const provider = resolveAuthProvider(context.host);
        const providerLabel = provider ? provider.label : '';
        const signInLabel = provider ? t('auth.signInWithVSCode', { provider: providerLabel }) : '';
        const openLabel = t('auth.openRemotePage');
        const retryLabel = t('auth.retryOperation');
        const copyLabel = t('auth.copyHelperCommand');
        const logLabel = t('log.showEntry');

        // A notification truncates its tail, so the actionable line goes first.
        // Without a built-in provider the generic PAT guidance works for every
        // host, and we also report whether a credential helper is configured.
        const detail = provider
            ? message
            : `${t('auth.patHint')}\n${context.hasHelper
                ? t('auth.staleHelperHint') : t('auth.noHelperHint')}`;

        const actions: string[] = [];
        if (provider && isVSCodeSessionEnabled()) {
            actions.push(signInLabel);
        } else if (context.webUrl) {
            actions.push(openLabel);
        }
        actions.push(retryLabel, copyLabel, logLabel);

        const choice = await vscode.window.showErrorMessage(detail, ...actions);
        if (!choice) {return;}
        if (choice === logLabel) {
            void vscode.commands.executeCommand('idea-git.showLog');
            return;
        }
        if (choice === copyLabel) {
            try {
                await vscode.env.clipboard.writeText(credentialHelperCommand());
                void vscode.window.showInformationMessage(t('auth.commandCopied'));
            } catch {
                void vscode.window.showWarningMessage(t('auth.actionFailed'));
            }
            return;
        }
        if (choice === openLabel) {
            const url = context.webUrl;
            if (!url) {return;}
            try {
                const opened = await vscode.env.openExternal(vscode.Uri.parse(url));
                if (!opened) {await vscode.env.clipboard.writeText(url);}
            } catch {
                void vscode.window.showWarningMessage(t('auth.actionFailed'));
            }
            return;
        }
        if (signInLabel && choice === signInLabel) {
            const ok = await signIn(context.host);
            if (!ok) {
                void vscode.window.showWarningMessage(t('auth.signInCancelled'));
                return;
            }
            void vscode.window.showInformationMessage(t('auth.signInSuccess', { provider: providerLabel }));
        }
        // Retry the original operation with the same target and force flags.
        // The askpass now silently reuses the fresh VS Code session.
        try {
            await retry();
            void vscode.window.showInformationMessage(t('auth.retrySuccess'));
        } catch (error) {
            const raw = combineErrorText(error);
            logger.error(`[GitCharm] retry failed: ${redactUrlCredentials(raw)}`);
            void vscode.window.showErrorMessage(t('auth.retryFailed', { error: formatGitError(error) }), logLabel)
                .then(pick => { if (pick) {void vscode.commands.executeCommand('idea-git.showLog');} });
        }
    }

    /**
     * Patterns from `idea-git.protectedBranches`. They only add a confirmation
     * step, never block the operation — a user who really means it can proceed.
     */
    const protectedPatterns = (): string[] => {
        const configured = vscode.workspace.getConfiguration('idea-git').get<string[]>('protectedBranches', []);
        return Array.isArray(configured) ? configured : [];
    };

    /**
     * A branch checked out in a linked worktree cannot be checked out here too;
     * git refuses. Offer the useful way out — jump to that worktree — instead
     * of only reporting the refusal. Shared by the pre-check and the error
     * fallback, so both paths word and behave the same.
     */
    const promptWorktreeOccupied = async (name: string, worktreePath: string): Promise<void> => {
        const openLabel = t('branch.openWorktree');
        const choice = await graphView.showDialog(
            t('checkout.worktreeOccupied', { name, path: worktreePath }),
            [openLabel, t('common.cancel')],
            'warn'
        );
        if (choice === openLabel) {
            await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(worktreePath), true);
        }
    };

    /**
     * A branch with no upstream is the one update failure updateBranch cannot
     * self-recover from. If the repository has remotes, let the user pick a
     * remote branch to bind (a same-name twin goes first so Enter picks the
     * expected one) and retry the update; if there is no remote at all, point
     * at push — uploading the local branch is what creates a twin to bind.
     * Returns true when handled (bound+retried, or pointed at push), false
     * when the branch already had an upstream so the caller reports as-is.
     */
    const promptUpstreamBinding = async (branchName: string, asCurrent: boolean): Promise<boolean> => {
        const upstream = await gitService.getUpstream(branchName).catch(() => undefined);
        if (upstream) {return false;}
        const remotes = gitService.getRemoteNames();
        // No remote, or remotes configured but nothing fetched yet: either way
        // there is no remote branch to bind — push is the remedy.
        const remoteBranches = remotes.length > 0 ? await gitService.getRemoteBranches().catch(() => []) : [];
        if (remotes.length === 0 || remoteBranches.length === 0) {
            const pushLabel = t('branch.upstreamMissingPush');
            const choice = await graphView.showDialog(
                t('branch.upstreamMissingNoRemote', { name: branchName }),
                [pushLabel, t('common.cancel')],
                'warn'
            );
            if (choice === pushLabel) {
                await vscode.commands.executeCommand('idea-git.pushBranch', { name: branchName });
            }
            return true;
        }
        const counterpart = matchRemoteBranch(remoteBranches, branchName);
        const ordered = counterpart
            ? [counterpart.ref, ...remoteBranches.filter(ref => ref !== counterpart.ref)]
            : remoteBranches;
        const picked = await vscode.window.showQuickPick(ordered, {
            placeHolder: t('branch.upstreamPickPlaceholder', { name: branchName })
        });
        if (!picked) {return true;}
        try {
            await gitService.setUpstreamBranch(branchName, picked);
        } catch (bindError) {
            vscode.window.showErrorMessage(t('branch.upstreamBindFailed', { error: formatGitError(bindError) }));
            return true;
        }
        // Retry with the upstream now in place. A second failure is reported
        // plainly — the binding problem is solved, so this is a real error.
        try {
            const result = await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: t('branch.updating', { name: branchName }),
                cancellable: false
            }, () => gitService.updateBranch(branchName, asCurrent));
            const first = (result || '').split('\n')[0];
            vscode.window.showInformationMessage(t('branch.updated', { name: branchName, detail: first ? `: ${first}` : '' }));
            graphView.refresh();
        } catch (retryError) {
            showNetworkError(t('branch.updateFailed', { error: formatGitError(retryError) }));
        }
        return true;
    };

    ctx.subscriptions.push(
        vscode.commands.registerCommand('idea-git.createBranch', async () => {
            const branchName = await vscode.window.showInputBox({
                prompt: t('branch.promptNewName'),
                placeHolder: 'feature/my-branch'
            });
            if (branchName) {
                // Optimistic update: add to UI first
                graphView.addBranchOptimistically(branchName, true);

                await vscode.window.withProgress({
                    location: vscode.ProgressLocation.Notification,
                    title: t('branch.creating', { name: branchName }),
                    cancellable: false
                }, async () => {
                    try {
                        await gitService.checkout(branchName, true);
                        vscode.window.showInformationMessage(t('branch.created', { name: branchName }));
                        // Refresh to get accurate state from git
                        graphView.refresh();
                    } catch (error) {
                        // Rollback on failure
                        graphView.removeBranchOptimistically(branchName);
                        vscode.window.showErrorMessage(t('branch.createFailed', { error: formatGitError(error) }));
                    }
                });
            }
        }),

        // Returns `true` only when HEAD actually switched. "Check out and
        // update" uses it as a gate: on any failure/diverted checkout the
        // combined action must not touch another branch's refs.
        vscode.commands.registerCommand('idea-git.checkoutBranch', async (branchNode: any): Promise<boolean> => {
            const branchName = getBranchName(branchNode);
            if (!branchName) {
                vscode.window.showErrorMessage(t('common.noBranchSelected'));
                return false;
            }

            // Occupancy pre-check: a linked worktree holds its branch
            // exclusively, so asking first turns git's refusal into a jump
            // offer. With no linked worktrees (the common case) the pure file
            // check below skips the query entirely — zero added spawns.
            const localName = branchName.startsWith('origin/') ? branchName.substring('origin/'.length) : branchName;
            if (gitService.hasLinkedWorktrees()) {
                const occupiedPath = await gitService.getBranchWorktreePath(localName).catch(() => undefined);
                const ownRoot = gitService.repositoryPath;
                if (occupiedPath && (!ownRoot || repositoryKey(occupiedPath) !== repositoryKey(ownRoot))) {
                    if (fs.existsSync(occupiedPath)) {
                        await promptWorktreeOccupied(localName, occupiedPath);
                    } else {
                        // The registration outlived its folder; pruning it is
                        // the precondition for checking the branch out here.
                        const pruneLabel = t('worktree.pruneBtn');
                        const choice = await graphView.showDialog(
                            t('checkout.worktreeOccupiedMissing', { name: localName, path: occupiedPath }),
                            [pruneLabel, t('common.cancel')],
                            'warn'
                        );
                        if (choice === pruneLabel) {
                            await vscode.commands.executeCommand('idea-git.pruneWorktree');
                        }
                    }
                    return false;
                }
            }

            return await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: t('branch.switching', { name: branchName }),
                cancellable: false
            }, async (): Promise<boolean> => {
                try {
                    // Check for in-progress rebase/merge before switching branches
                    const inProgress = await gitService.getInProgressOperation();
                    if (inProgress) {
                        const opLabel = t(inProgress === 'rebase' ? 'op.rebase' : 'op.merge');
                        const conflictCount = (await gitService.getConflictFiles()).length;
                        const choice = await graphView.showDialog(
                            t('checkout.opInProgress', { op: opLabel, count: conflictCount }),
                            [t('checkout.resolveBtn'), t('common.cancel')],
                            'warn'
                        );
                        if (choice !== t('checkout.resolveBtn')) {return false;}

                        // Open the conflicted files: resolution happens in the editor,
                        // continue/abort stays in the panel's operation bar.
                        await handleConflictLoop(gitService, graphView, opLabel);
                        // After resolving, try checkout again
                        return false;
                    }

                    // Uncommitted edits must not strand the user on the old
                    // branch. Git's `--merge` checkout carries them over; a
                    // failure to inspect the worktree just means we use the
                    // ordinary checkout and let git make the call.
                    let carryLocalChanges = false;
                    try {
                        carryLocalChanges = !(await gitService.isClean());
                    } catch { /* fall back to plain checkout */ }

                    let actualBranch = branchName;
                    if (branchName.startsWith('origin/')) {
                        const localName = branchName.replace(/^origin\//, '');
                        const localBranches = await gitService.getLocalBranches();
                        if (localBranches.includes(localName)) {
                            // Local branch already exists: switch to it.
                            await gitService.checkout(localName, false, carryLocalChanges);
                        } else {
                            // Create a local tracking branch from the remote ref.
                            await gitService.checkoutTracking(branchName, carryLocalChanges);
                        }
                        actualBranch = localName;
                    } else {
                        await gitService.checkout(branchName, false, carryLocalChanges);
                    }
                    gitService.selectedBranch = actualBranch;

                    // Instant visual feedback: update current branch highlight immediately
                    graphView.updateCurrentBranch(actualBranch);

                    vscode.window.showInformationMessage(t('branch.switched', { name: actualBranch }));

                    // Async full refresh in background (fetches new commits, ahead/behind, etc.)
                    graphView.refresh();
                    return true;
                } catch (error: any) {
                    const errMsg = formatGitError(error);
                    // The pre-check above can lose a race (another window took
                    // the branch a second ago). Read the original stderr — the
                    // friendly message is capped and could clip the path.
                    const usedPath = extractWorktreePath(combineErrorText(error));
                    if (usedPath) {
                        await promptWorktreeOccupied(branchName, usedPath);
                        return false;
                    }
                    vscode.window.showErrorMessage(t('branch.switchFailed', { error: errMsg }));
                    return false;
                }
            });
        }),

        vscode.commands.registerCommand('idea-git.deleteBranch', async (branchNode: any) => {
            const branchName = getBranchName(branchNode);
            if (!branchName) {
                vscode.window.showErrorMessage(t('common.noBranchSelected'));
                return;
            }

            const confirm = await graphView.showDialog(
                t(matchesBranchPattern(branchName, protectedPatterns())
                    ? 'branch.deleteProtectedConfirm'
                    : 'branch.deleteConfirm', { name: branchName }),
                [t('branch.deleteBtn'), t('common.cancel')],
                'warn'
            );

            if (confirm === t('branch.deleteBtn')) {
                // Optimistic update: remove from UI first
                graphView.removeBranchOptimistically(branchName);

                await vscode.window.withProgress({
                    location: vscode.ProgressLocation.Notification,
                    title: t('branch.deleting', { name: branchName }),
                    cancellable: false
                }, async () => {
                    try {
                        await gitService.deleteLocalBranch(branchName, true);

                        // Invalidate caches after successful delete
                        gitService.invalidateVolatile();

                        // Pause branch check to prevent periodic detection from interfering
                        graphView.pauseBranchCheck(5000);

                        vscode.window.showInformationMessage(t('branch.deleted', { name: branchName }));
                        // Don't refresh - the optimistic update already matches git's state
                    } catch (error: any) {
                        // Rollback on failure
                        graphView.addBranchOptimistically(branchName, false);
                        const errMsg = formatGitError(error);
                        const worktreePath = extractWorktreePath(errMsg);
                        if (worktreePath) {
                            const choice = await graphView.showDialog(
                                t('branch.worktreeInUse', { name: branchName, path: worktreePath }),
                                [t('branch.openWorktree'), t('common.cancel')],
                                'warn'
                            );
                            if (choice === t('branch.openWorktree')) {
                                await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(worktreePath), true);
                            }
                        } else {
                            vscode.window.showErrorMessage(t('branch.deleteFailed', { error: errMsg }));
                        }
                    }
                });
            }
        }),

        vscode.commands.registerCommand('idea-git.renameBranch', async (branchNode: any) => {
            const oldName = getBranchName(branchNode);
            if (!oldName) {
                vscode.window.showErrorMessage(t('common.noBranchSelected'));
                return;
            }

            const newName = await vscode.window.showInputBox({
                prompt: t('branch.promptNewName'),
                placeHolder: oldName,
                value: oldName
            });

            if (newName && newName !== oldName) {
                // Optimistic update: rename in UI immediately
                graphView.renameBranchOptimistically(oldName, newName);

                await vscode.window.withProgress({
                    location: vscode.ProgressLocation.Notification,
                    title: t('branch.renaming', { old: oldName, new: newName }),
                    cancellable: false
                }, async () => {
                    try {
                        await gitService.renameBranch(oldName, newName);

                        // Invalidate caches after successful rename
                        gitService.invalidateVolatile();

                        // Cool down branch detection so our own git-dir watch does not
                        // race the optimistic update already applied to the tree
                        // This prevents the periodic check from overwriting the optimistic update with stale data
                        graphView.pauseBranchCheck(5000);

                        vscode.window.showInformationMessage(t('branch.renamed', { old: oldName, new: newName }));
                        // Reconcile the tree from authoritative git refs (filesystem/for-each-ref),
                        // so the new name persists even if a stale in-flight branch list arrives.
                        graphView.refreshBranchesOnly();
                    } catch (error) {
                        // Rollback on failure
                        graphView.renameBranchOptimistically(newName, oldName);
                        vscode.window.showErrorMessage(t('branch.renameFailed', { error: formatGitError(error) }));
                    }
                });
            }
        }),

        vscode.commands.registerCommand('idea-git.mergeBranch', async (branchNode: any) => {
            const branchName = getBranchName(branchNode);
            if (!branchName) {
                vscode.window.showErrorMessage(t('common.noBranchSelected'));
                return;
            }

            const confirm = await graphView.showDialog(
                t('merge.confirm', { name: branchName }),
                [t('merge.confirmBtn'), t('common.cancel')],
                'warn'
            );

            if (confirm === t('merge.confirmBtn')) {
                // Progress auto-stops when the git call settles: success, or
                // conflict (git exits non-zero and the op stays suspended).
                const outcome = await vscode.window.withProgress({
                    location: vscode.ProgressLocation.Notification,
                    title: t('merge.merging', { name: branchName }),
                    cancellable: false
                }, async () => {
                    try {
                        await gitService.mergeBranch(branchName);
                        return { ok: true as const };
                    } catch (error) {
                        return { ok: false as const, error };
                    }
                });
                if (outcome.ok) {
                    vscode.window.showInformationMessage(t('merge.success', { name: branchName }));
                    graphView.refresh();
                } else {
                    const error: any = outcome.error;
                    const currentBranch = await gitService.getCurrentBranch().catch(() => undefined);
                    const handled = await tryHandleConflict(
                        error,
                        gitService,
                        graphView,
                        t('merge.conflictTitle', { name: branchName })
                    );
                    if (!handled) {
                        vscode.window.showErrorMessage(t('merge.failed', { error: formatGitError(error) }));
                    }
                }
            }
        }),

        vscode.commands.registerCommand('idea-git.rebaseOnto', async (branchNode: any) => {
            const branchName = getBranchName(branchNode);
            if (!branchName) {
                vscode.window.showErrorMessage(t('common.noBranchSelected'));
                return;
            }

            // Check for unstaged changes before rebase
            try {
                const hasUnstagedChanges = !(await gitService.isClean());
                if (hasUnstagedChanges) {
                    vscode.window.showErrorMessage(t('common.worktreeDirty'));
                    return;
                }
            } catch (error) {
                logger.debug('[GitCharm] Failed to check working tree status:', error);
            }

            const confirm = await graphView.showDialog(
                t('rebase.confirm', { name: branchName }),
                [t('rebase.confirmBtn'), t('common.cancel')],
                'warn'
            );

            if (confirm === t('rebase.confirmBtn')) {
                // Progress auto-stops when the git call settles: success, or
                // conflict (rebase pauses at the conflicting commit).
                const outcome = await vscode.window.withProgress({
                    location: vscode.ProgressLocation.Notification,
                    title: t('rebase.rebasing', { name: branchName }),
                    cancellable: false
                }, async () => {
                    try {
                        await gitService.rebaseOnto(branchName);
                        return { ok: true as const };
                    } catch (error) {
                        return { ok: false as const, error };
                    }
                });
                if (outcome.ok) {
                    vscode.window.showInformationMessage(t('rebase.success', { name: branchName }));
                    graphView.refresh();
                } else {
                    const error: any = outcome.error;
                    // An empty step also reads like a conflict, so ask first.
                    if (await tryHandleEmptyCommitStop(error, gitService, graphView)) {return;}
                    const currentBranch = await gitService.getCurrentBranch().catch(() => undefined);
                    const handled = await tryHandleConflict(
                        error,
                        gitService,
                        graphView,
                        t('rebase.conflictTitle', { name: branchName })
                    );
                    if (!handled) {
                        vscode.window.showErrorMessage(t('rebase.failed', { error: formatGitError(error) }));
                    }
                }
            }
        }),

        vscode.commands.registerCommand('idea-git.pushBranch', async (branchNode: any) => {
            const branchName = getBranchName(branchNode);
            if (!branchName) {
                vscode.window.showErrorMessage(t('common.noBranchSelected'));
                return;
            }

            /** The network leg only: safe to replay after an interactive sign-in. */
            const runPush = async (target: PushPreview, isForce: boolean): Promise<void> => {
                // Progress, not a silent wait: a push over our own askpass can stop for
                // a credential box, and `_execNetwork` sets no timeout so a large
                // branch is not cut off — without an indicator that just looks frozen.
                await vscode.window.withProgress({
                    location: vscode.ProgressLocation.Notification,
                    title: t('push.pushing', { name: branchName }),
                    cancellable: false
                }, () => gitService.push(target.remote, branchName, isForce, !target.hasUpstream));
                // Invalidate cache after push to ensure fresh divergence data
                gitService.invalidateVolatile();
                // Get current branch to decide refresh strategy
                const currentBranch = await gitService.getCurrentBranch();
                if (branchName === currentBranch) {
                    graphView.refresh(true);
                } else {
                    graphView.refreshBranchesOnly();
                }
            };

            let target: PushPreview | undefined;
            let force = false;
            try {
                // Everything the dialog shows for a target remote, including the
                // remote choice itself. The dialog can switch targets; the preview
                // it resolved with comes back so the push uses the same one.
                const preview = await gitService.getPushPreview(branchName);
                logger.debug(`[GitCharm] Push check: branch ${branchName} -> ${preview.remote}, exists: ${preview.remoteExists}`);

                // Nothing ahead is not a reason to skip the dialog: it is where the
                // user reviews what would be sent (and can force-push). The dialog
                // itself labels this state "已是最新".
                const result = await graphView.showPushDialog(preview);

                if (!result || result.action === 'cancel') {return;}
                target = result.preview;
                force = result.force === true;

                // Force-push rewrites history others may already have, so it always
                // gets a second confirmation. Protected branches keep their extra
                // warning; the buttons answer with stable keys, not localized text.
                if (force) {
                    const isProtected = matchesBranchPattern(branchName, protectedPatterns());
                    const message = isProtected
                        ? t('push.protectedConfirm', { name: branchName })
                        : t('push.forceConfirm', { name: branchName });
                    const proceed = await graphView.showDialog(
                        message,
                        [t('push.forceAnyway'), t('common.cancel')],
                        'warn',
                        ['force', 'cancel']
                    );
                    // A hidden panel falls back to a native modal, which can only
                    // return the label; accept both forms and nothing else.
                    if (proceed !== 'force' && proceed !== t('push.forceAnyway')) {return;}
                }

                await runPush(target, force);
                // git exits 0 with "Everything up-to-date" on stderr, so without this
                // the user would be told a push happened when nothing was sent.
                const pushedNothing = !force && target.hasUpstream
                    && target.aheadCount === 0 && target.behindCount === 0;
                if (pushedNothing) {
                    vscode.window.showInformationMessage(t('push.upToDate', { name: branchName }));
                } else {
                    vscode.window.showInformationMessage(t(force ? 'push.forceSuccess' : 'push.success', { name: branchName }));
                }
            } catch (error) {
                // Detect on git's raw output (a long dump can push the keyword past
                // the display cap), show the formatted one.
                const rawText = combineErrorText(error);
                logger.error(`[GitCharm] push failed: ${redactUrlCredentials(rawText)}`);
                const cancelled = gitService.consumeCredentialCancellation();
                // Parse common git push errors into user-friendly messages
                let friendlyMsg: string;
                let isAuth = false;
                if (rawText.includes('non-fast-forward') || rawText.includes('[rejected]')) {
                    friendlyMsg = t('push.rejectedNonFastForward', { name: branchName });
                } else if (rawText.includes('remote contains work that you do not have locally')) {
                    friendlyMsg = t('push.remoteAhead', { name: branchName });
                } else if (rawText.includes('permission denied') || rawText.includes('403')) {
                    // An SSH key / repository permission problem: signing in
                    // would not fix it, so keep the original wording.
                    friendlyMsg = t('push.permissionDenied');
                } else if (cancelled) {
                    friendlyMsg = t('auth.cancelledHint');
                    isAuth = true;
                } else if (rawText.includes('authentication failed') || rawText.includes('401')
                    || classifyGitNetworkFailure(rawText) === 'auth') {
                    // classifyGitNetworkFailure also recognises the typical
                    // "terminal prompts disabled" / "could not read Username"
                    // text produced by GIT_TERMINAL_PROMPT=0, which the old
                    // keyword list missed entirely.
                    friendlyMsg = t('push.authFailed');
                    isAuth = true;
                } else {
                    friendlyMsg = t('push.failed', { error: formatGitError(error) });
                }

                if (isAuth && target) {
                    const retryTarget: PushPreview = target;
                    // Derive the web entry point from THIS repository's remote
                    // URL — never a hardcoded host — so GitHub, GitLab, Gitee
                    // and self-hosted servers all get a usable sign-in page.
                    let webUrl: string | undefined;
                    let host = '';
                    try {
                        const remotes = await gitService.getRemotes();
                        const url = remotes.find(r => r.name === retryTarget.remote)?.url;
                        webUrl = url ? remoteUrlToWebBase(url) : undefined;
                        if (webUrl) {
                            host = vscode.Uri.parse(webUrl).authority.replace(/:\d+$/, '').toLowerCase();
                        }
                    } catch {
                        // No remote info: fall back to generic guidance only.
                        webUrl = undefined;
                    }
                    const hasHelper = await gitService.hasCredentialHelper();
                    await showAuthFailure(friendlyMsg, { host, webUrl, hasHelper },
                        () => runPush(retryTarget, force));
                } else {
                    showNetworkError(friendlyMsg);
                }
            }
        }),

        vscode.commands.registerCommand('idea-git.pullBranch', async (branchNode: any) => {
            const branchName = getBranchName(branchNode);
            if (!branchName) {
                vscode.window.showErrorMessage(t('common.noBranchSelected'));
                return;
            }

            try {
                // Get current branch before pulling
                const currentBranch = await gitService.getCurrentBranch();

                // Read pull strategy from configuration
                const config = vscode.workspace.getConfiguration('idea-git');
                const pullStrategy = config.get<string>('pullStrategy', 'merge');

                logger.debug('[GitCharm] Pull strategy from config:', pullStrategy);

                // Execute pull based on strategy
                const useRebase = pullStrategy === 'rebase';
                logger.debug('[GitCharm] Executing pull with useRebase:', useRebase, 'branch:', branchName);
                await vscode.window.withProgress({
                    location: vscode.ProgressLocation.Notification,
                    title: t('pull.pulling', { name: branchName }),
                    cancellable: false
                }, () => gitService.pull('origin', branchName, useRebase));

                const strategyLabel = t(pullStrategy === 'rebase' ? 'pull.strategyRebase' : 'pull.strategyMerge');
                vscode.window.showInformationMessage(t('pull.success', { strategy: strategyLabel, name: branchName }));

                // Invalidate cache after pull to ensure fresh divergence data
                gitService.invalidateVolatile();

                // Smart refresh: if pulled branch is current branch, full refresh; otherwise just refresh branches
                if (branchName === currentBranch) {
                    // Full refresh including commits for current branch
                    graphView.refresh(true);
                } else {
                    // Just refresh branches tree and divergence arrows
                    graphView.refreshBranchesOnly();
                }
            } catch (error: any) {
                // git's "this step came out empty" advice contains "could not
                // apply", so it has to be asked about before the conflict
                // handling below — otherwise the user is sent to resolve files
                // that no longer have anything to resolve.
                if (await tryHandleEmptyCommitStop(error, gitService, graphView)) {return;}
                // Check for pull-specific conflict errors first
                const errorText = combineErrorText(error);
                logger.error(`[GitCharm] pull failed: ${redactUrlCredentials(errorText)}`);
                const lowerError = errorText.toLowerCase();
                const isPullConflict = lowerError.includes('pulling is not possible') ||
                                       lowerError.includes('unmerged files') ||
                                       lowerError.includes('you have unmerged files') ||
                                       lowerError.includes('could not apply') ||
                                       lowerError.includes('automatic merge failed');

                if (isPullConflict) {
                    // Simple conflict notification without technical details
                    vscode.window.showWarningMessage(t('pull.conflict', { name: branchName }));

                    // Refresh webview to show operation status bar immediately
                    graphView.refresh();

                    // Conflict resolution happens in the conflicted files themselves
                    await openConflictFiles(gitService);
                    return;
                }

                // Try to handle other types of conflicts using unified handler
                const currentBranch = await gitService.getCurrentBranch().catch(() => undefined);
                const handled = await tryHandleConflict(
                    error,
                    gitService,
                    graphView,
                    t('pull.conflictTitle', { name: branchName })
                );

                if (!handled) {
                    showNetworkError(t('pull.failed', { error: formatGitError(error) }));
                }
            }
        }),

        vscode.commands.registerCommand('idea-git.fetch', async () => {
            try {
                await vscode.window.withProgress({
                    location: vscode.ProgressLocation.Notification,
                    title: t('fetch.fetching'),
                    cancellable: false
                }, () => gitService.fetch());
                vscode.window.showInformationMessage(t('fetch.success'));
                graphView.refresh();
            } catch (error) {
                const fetchErrorText = combineErrorText(error);
                logger.error(`[GitCharm] fetch failed: ${redactUrlCredentials(fetchErrorText)}`);
                showNetworkError(t('fetch.failed', { error: formatGitError(error) }));
            }
        }),

        vscode.commands.registerCommand('idea-git.compareBranch', async (branchNode: any) => {
            const branchName = getBranchName(branchNode);
            if (!branchName) {
                vscode.window.showErrorMessage(t('common.noBranchSelected'));
                return;
            }

            try {
                const currentBranch = await gitService.getCurrentBranch();
                if (branchName === currentBranch) {
                    vscode.window.showInformationMessage(t('branch.isCurrent', { name: branchName }));
                    return;
                }
                const [commits, mergeBase] = await Promise.all([
                    gitService.compareBranches(branchName),
                    gitService.getMergeBase(currentBranch, branchName)
                ]);
                // The file side must start where the two branches forked. A
                // tip-to-tip diff would also list whatever the current branch
                // did on its own (its own new file reported as deleted), which
                // the commit list right beside it never claims. Unrelated
                // histories have no merge base; they differ tip to tip anyway.
                const baseRef = mergeBase ?? currentBranch;
                const diffFiles = await gitService.getDiffFilesBetweenRefs(baseRef, branchName);
                if (commits.length === 0 && diffFiles.length === 0) {
                    vscode.window.showInformationMessage(t('branch.noDiffWithCurrent', { name: branchName }));
                    return;
                }
                graphView.showCompareDialog(
                    branchName,
                    currentBranch,
                    commits.map(c => ({ hash: c.hash, shortHash: c.shortHash, message: c.message, author: c.author, date: c.date })),
                    undefined,
                    baseRef
                );
            } catch (error) {
                vscode.window.showErrorMessage(t('branch.compareFailed', { error: formatGitError(error) }));
            }
        }),

        vscode.commands.registerCommand('idea-git.updateBranch', async (branchNode: any) => {
            const branchName = getBranchName(branchNode);
            if (!branchName) {
                vscode.window.showErrorMessage(t('common.noBranchSelected'));
                return;
            }

            // `asCurrent` is set only by "check out and update", which just
            // switched HEAD itself; asking the pull path explicitly avoids a
            // stale cached HEAD from the optional Git API. Declared before the
            // try so the failure path can hand it to the upstream guidance
            // retry.
            const asCurrent = branchNode?.asCurrent === true;
            try {
                // The panel's 更新 entry lands here, and updateBranch fetches/pulls over
                // the network — same rule as push/pull/fetch: never wait silently.
                const result = await vscode.window.withProgress({
                    location: vscode.ProgressLocation.Notification,
                    title: t('branch.updating', { name: branchName }),
                    cancellable: false
                }, () => gitService.updateBranch(branchName, asCurrent));
                const first = (result || '').split('\n')[0];
                vscode.window.showInformationMessage(t('branch.updated', { name: branchName, detail: first ? `: ${first}` : '' }));
                graphView.refresh();
            } catch (error: any) {
                // git's "this step came out empty" advice contains "could not
                // apply", so it has to be asked about before the conflict
                // handling below — otherwise the user is sent to resolve files
                // that no longer have anything to resolve.
                if (await tryHandleEmptyCommitStop(error, gitService, graphView)) {return;}
                // Check for pull-specific conflict errors first
                const errorText = combineErrorText(error);
                logger.error(`[GitCharm] update failed: ${redactUrlCredentials(errorText)}`);
                const lowerError = errorText.toLowerCase();
                const isPullConflict = lowerError.includes('pulling is not possible') ||
                                       lowerError.includes('unmerged files') ||
                                       lowerError.includes('you have unmerged files') ||
                                       lowerError.includes('could not apply') ||
                                       lowerError.includes('automatic merge failed');

                if (isPullConflict) {
                    // Simple conflict notification without technical details
                    vscode.window.showWarningMessage(t('pull.conflict', { name: branchName }));

                    // Refresh webview to show operation status bar immediately
                    graphView.refresh();

                    // Conflict resolution happens in the conflicted files themselves
                    await openConflictFiles(gitService);
                    return;
                }

                // Try to handle other types of conflicts using unified handler
                const currentBranch = await gitService.getCurrentBranch().catch(() => undefined);
                const handled = await tryHandleConflict(
                    error,
                    gitService,
                    graphView,
                    t('branch.updateConflictTitle', { name: branchName })
                );

                if (!handled) {
                    // A branch with no upstream and no same-name remote twin
                    // is the one failure updateBranch cannot self-recover
                    // from; offer to bind a remote branch and retry before
                    // falling back to the plain error.
                    const guided = await promptUpstreamBinding(branchName, asCurrent);
                    if (!guided) {
                        showNetworkError(t('branch.updateFailed', { error: formatGitError(error) }));
                    }
                }
            }
        }),

        vscode.commands.registerCommand('idea-git.commitBranch', async (branchNode: any) => {
            const branchName = getBranchName(branchNode);
            if (!branchName) {
                vscode.window.showErrorMessage(t('common.noBranchSelected'));
                return;
            }
            const message = await vscode.window.showInputBox({
                prompt: branchName ? t('commit.promptToBranch', { name: branchName }) : t('commit.promptMessage'),
                placeHolder: t('commit.messagePlaceHolder')
            });
            if (!message) {return;}

            const confirm = await vscode.window.showWarningMessage(
                t('commit.confirmMessage', { message }),
                { modal: true },
                t('commit.confirmBtn')
            );
            if (confirm !== t('commit.confirmBtn')) {return;}

            try {
                const out = await gitService.commit(message);
                const first = (out || '').split('\n')[0];
                vscode.window.showInformationMessage(t('commit.success', { detail: first ? `: ${first}` : '' }));
                graphView.refresh();
            } catch (error) {
                vscode.window.showErrorMessage(t('commit.failed', { error: formatGitError(error) }));
            }
        }),

        vscode.commands.registerCommand('idea-git.newBranchFrom', async (node: any) => {
            const startPoint = node?.name ?? node?.label ?? node?.hash;
            if (!startPoint) {return;}

            const defaultName = startPoint.replace(/^origin\//, '');

            const branchName = await vscode.window.showInputBox({
                prompt: t('branch.promptFrom', { start: startPoint }),
                placeHolder: 'feature/new-branch',
                value: defaultName
            });
            if (!branchName) {return;}

            try {
                const [localBranches, remoteBranches] = await Promise.all([
                    gitService.getLocalBranches(),
                    gitService.getRemoteBranches()
                ]);
                if (localBranches.includes(branchName) || remoteBranches.includes(`origin/${branchName}`)) {
                    vscode.window.showErrorMessage(t('branch.alreadyExists', { name: branchName }));
                    return;
                }

                await vscode.window.withProgress({
                    location: vscode.ProgressLocation.Notification,
                    title: t('branch.creatingFrom', { start: startPoint, name: branchName }),
                    cancellable: false
                }, async () => {
                    await gitService.createBranch(branchName, startPoint);
                    await gitService.checkout(branchName);

                    // Invalidate all caches after branch switch
                    gitService.invalidateVolatile();

                    vscode.window.showInformationMessage(t('branch.created', { name: branchName }));

                    // Refresh with force reload to ensure current branch is updated
                    graphView.refresh(true);
                });
            } catch (error) {
                vscode.window.showErrorMessage(t('branch.createFailed', { error: formatGitError(error) }));
            }
        })
    );
}
