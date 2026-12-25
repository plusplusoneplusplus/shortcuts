/**
 * useGitOperationActions — every mutating git action the tab can run.
 *
 * Keeping them in one hook means the in-flight flags, the single `actionError` banner and the poller lifecycle are
 * owned in one place: a poll can no longer outlive a workspace switch, and no handler can leave a spinner stuck on.
 *
 * All calls route through the clone-aware client for `workspaceId`. The hook never refreshes data itself — it calls
 * the injected `refreshAll`, so data loading stays the data hook's responsibility.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { getSpaCocClientErrorMessage } from '../../../api/cocClient';
import { useCocClient } from '../../../repos/cloneRouting';
import { getCocClientForWorkspace } from '../../../repos/cloneRegistry';
import type { GitCommitItem } from '../commits/CommitList';
import { useGitOperationPoller, type UseGitOperationPollerReturn } from '../hooks/useGitOperationPoller';
import type { GitRepoStateInfo, RefreshSelectionOptions } from './types';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { ResetMode } from '@plusplusoneplusplus/coc-api';
import { gitService } from '../gitService';
import { tr } from '../../../../i18n';

/** A failed pull recovered on mount is only worth surfacing this recently. */
export const PULL_FAILURE_TTL_MS = 5 * 60 * 1000;

/** Best-effort rebind of commit-chat binding when a hash changes. */
export async function rebindCommitChat(
    workspaceId: string,
    oldHash: string,
    newHash: string
): Promise<void> {
    if (oldHash === newHash) return;
    try {
        await gitService(getCocClientForWorkspace(workspaceId)).run({ repoId: workspaceId, op: { case: 'rebindChat', value: { oldSha: oldHash, newSha: newHash } } });
    } catch {
        // Best-effort — binding may not exist; ignore errors
    }
}

export interface UseGitOperationActionsOptions {
    workspaceId: string;
    /** Re-read all git data after a mutation lands. */
    refreshAll: (options?: RefreshSelectionOptions) => void;
    /** Bottom-right toast for non-blocking success/failure reports. */
    showToast: (message: string, durationMs?: number) => void;
    /** In-progress operation, needed by the conflict continue/abort actions. */
    repoState: GitRepoStateInfo | null;
    /** Newest-first commit list — the index space reorder works in. */
    commits: GitCommitItem[];
    unpushedCount: number;
    /** Reorder preview state, owned by the data hook so the list can render it. */
    pendingReorder: GitCommitItem[] | null;
    setPendingReorder: (order: GitCommitItem[] | null) => void;
    /** Restart the auto-pull countdown, so a manual pull doesn't double-pull. */
    onManualPull: () => void;
}

export interface UseGitOperationActionsReturn {
    actionError: string | null;
    setActionError: (message: string | null) => void;
    fetching: boolean;
    pulling: boolean;
    setPulling: (value: boolean) => void;
    pushing: boolean;
    rebasing: boolean;
    /** Shared with the auto-pull controller so both pull paths use one poller. */
    pullPoller: UseGitOperationPollerReturn;
    startPullPolling: (jobId: string) => void;
    stopPullPolling: () => void;
    // Remote sync
    fetch: () => Promise<void>;
    pull: () => Promise<void>;
    push: () => Promise<void>;
    pushToCommit: (commit: GitCommitItem) => Promise<void>;
    rebaseAutosquash: () => Promise<void>;
    // History rewriting
    hardReset: (commit: GitCommitItem) => Promise<void>;
    amend: (commit: GitCommitItem, title: string, body: string) => Promise<void>;
    reword: (commit: GitCommitItem, title: string) => Promise<void>;
    dropCommit: (commit: GitCommitItem) => Promise<void>;
    cherryPickToBranch: (commits: GitCommitItem[], targetBranch: string) => Promise<void>;
    applyReorder: () => Promise<void>;
    cancelReorder: () => void;
    // Conflict resolution
    conflictContinue: () => Promise<void>;
    conflictAbort: () => Promise<void>;
    /** Sort a selection oldest-first using the loaded list's ordering. */
    orderOldestFirst: (selected: GitCommitItem[]) => GitCommitItem[];
}

export function useGitOperationActions({
    workspaceId, refreshAll, showToast, repoState, commits, unpushedCount,
    pendingReorder, setPendingReorder, onManualPull,
}: UseGitOperationActionsOptions): UseGitOperationActionsReturn {
    // Every mutation targets the selected clone's server.
    const cloneClient = useCocClient(workspaceId);

    const [actionError, setActionError] = useState<string | null>(null);
    const [fetching, setFetching] = useState(false);
    const [pulling, setPulling] = useState(false);
    const [pushing, setPushing] = useState(false);
    const [rebasing, setRebasing] = useState(false);

    // Lifecycle-aware pollers for async git jobs (pull/rebase/drop/reorder). Each
    // owns its interval and clears it on unmount / repo switch.
    const pullPoller = useGitOperationPoller(workspaceId);
    const rebasePoller = useGitOperationPoller(workspaceId);
    const rewordPoller = useGitOperationPoller(workspaceId);
    const dropPoller = useGitOperationPoller(workspaceId);
    const reorderPoller = useGitOperationPoller(workspaceId);
    const continuePoller = useGitOperationPoller(workspaceId);

    // ── Pull job polling ──────────────────────────────────────────────────────
    // Delegate interval lifecycle to the shared poller, keep the pull-specific
    // `pulling` flag and error handling here.
    const stopPullPolling = useCallback(() => {
        pullPoller.stop();
        setPulling(false);
    }, [pullPoller]);

    const startPullPolling = useCallback((jobId: string) => {
        setPulling(true);
        pullPoller.start(jobId, {
            // A missing job falls back to onSuccess → refreshAll, matching prior behavior.
            onSuccess: (job) => { setPulling(false); if (job?.output) setActionError(job.output); refreshAll(); },
            onFailure: (error) => { setPulling(false); setActionError(error || tr('git.pullFailed')); refreshAll(); },
            onError: () => { setPulling(false); refreshAll(); },
        });
    }, [pullPoller, refreshAll]);

    // Stable refs so mount-recovery effect doesn't re-fire on callback identity changes
    const startPullPollingRef = useRef(startPullPolling);
    startPullPollingRef.current = startPullPolling;
    const stopPullPollingRef = useRef(stopPullPolling);
    stopPullPollingRef.current = stopPullPolling;

    // Recover pull status on mount (page refresh recovery)
    useEffect(() => {
        gitService(cloneClient).getOperation({ repoId: workspaceId, kind: 'pull' })
            .then(({ operation: job }) => {
                if (!job) return;
                if (job.status === 'running') {
                    startPullPollingRef.current(job.id);
                } else if (job.status === 'failed' && job.finishedAt) {
                    const elapsed = Date.now() - timestampDate(job.finishedAt).getTime();
                    if (elapsed < PULL_FAILURE_TTL_MS) {
                        setActionError(job.error || tr('git.pullFailed'));
                    }
                } else if (job.status === 'success' && job.output && job.finishedAt) {
                    const elapsed = Date.now() - timestampDate(job.finishedAt).getTime();
                    if (elapsed < PULL_FAILURE_TTL_MS) {
                        setActionError(job.output);
                    }
                }
            })
            .catch(() => {});
        return () => { stopPullPollingRef.current(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [workspaceId]);

    // ── Remote sync ───────────────────────────────────────────────────────────

    const fetch = useCallback(async () => {
        if (fetching) return;
        setFetching(true);
        setActionError(null);
        try {
            const result = await gitService(cloneClient).run({ repoId: workspaceId, op: { case: 'fetch', value: { currentBranchOnly: true } } });
            if (!result.success) throw new Error(result.message || tr('git.fetchFailed'));
            refreshAll();
        } catch (err: any) {
            setActionError(err.message || tr('git.fetchFailed'));
            refreshAll();
        } finally {
            setFetching(false);
        }
    }, [fetching, workspaceId, refreshAll]);

    const pull = useCallback(async () => {
        if (pulling) return;
        onManualPull(); // a manual pull changes the repo's last-pull picture
        setPulling(true);
        setActionError(null);
        try {
            const result = await gitService(cloneClient).run({ repoId: workspaceId, op: { case: 'pull', value: { rebase: true, currentBranchOnly: true } } });
            if (result.jobId) {
                // Async pull — start polling for job completion
                startPullPolling(result.jobId);
            } else if (!result.success) {
                throw new Error(result.message || tr('git.pullFailed'));
            } else {
                refreshAll();
                setPulling(false);
            }
        } catch (err: any) {
            setActionError(err.message || tr('git.pullFailed'));
            setPulling(false);
            refreshAll();
        }
    }, [pulling, workspaceId, refreshAll, startPullPolling, onManualPull]);

    const push = useCallback(async () => {
        if (pushing) return;
        setPushing(true);
        setActionError(null);
        try {
            const result = await gitService(cloneClient).run({ repoId: workspaceId, op: { case: 'push', value: {} } });
            if (!result.success) throw new Error(result.message || tr('git.pushFailed'));
            refreshAll();
        } catch (err: any) {
            setActionError(err.message || tr('git.pushFailed'));
            refreshAll();
        } finally {
            setPushing(false);
        }
    }, [pushing, workspaceId, refreshAll]);

    const pushToCommit = useCallback(async (commit: GitCommitItem) => {
        setPushing(true);
        setActionError(null);
        try {
            const result = await gitService(cloneClient).run({ repoId: workspaceId, op: { case: 'push', value: { upToSha: commit.hash } } });
            if (!result.success) throw new Error(result.message || tr('git.pushFailed'));
            refreshAll();
        } catch (err: any) {
            setActionError(err.message || tr('git.pushFailed'));
            refreshAll();
        } finally {
            setPushing(false);
        }
    }, [workspaceId, refreshAll]);

    const rebaseAutosquash = useCallback(async () => {
        if (rebasing) return;
        setRebasing(true);
        setActionError(null);
        try {
            const result = await gitService(cloneClient).run({ repoId: workspaceId, op: { case: 'rebaseAutosquash', value: {} } });
            if (result.jobId) {
                // Async rebase — poll for job completion (missing job → onSuccess → refreshAll)
                rebasePoller.start(result.jobId, {
                    onSuccess: () => { setRebasing(false); refreshAll(); },
                    onFailure: (error) => { setRebasing(false); setActionError(error || tr('git.rebaseFailed')); refreshAll(); },
                    onError: () => { setRebasing(false); refreshAll(); },
                });
            } else if (!result.success) {
                throw new Error(result.message || tr('git.rebaseFailed'));
            } else {
                refreshAll();
                setRebasing(false);
            }
        } catch (err: any) {
            setActionError(err.message || tr('git.rebaseFailed'));
            setRebasing(false);
            refreshAll();
        }
    }, [rebasing, workspaceId, refreshAll, rebasePoller]);

    // ── History rewriting ─────────────────────────────────────────────────────

    const hardReset = useCallback(async (commit: GitCommitItem) => {
        const shortHash = commit.hash.slice(0, 7);
        if (!window.confirm(tr('git.resetToShortHashThisWillDiscard', { shortHash }))) return;
        setActionError(null);
        try {
            const result = await gitService(cloneClient).run({ repoId: workspaceId, op: { case: 'reset', value: { sha: commit.hash, mode: ResetMode.HARD } } });
            if (!result.success) throw new Error(result.message || tr('git.resetFailed'));
            refreshAll();
        } catch (err: any) {
            setActionError(err.message || tr('git.resetFailed'));
            refreshAll();
        }
    }, [workspaceId, refreshAll]);

    const amend = useCallback(async (commit: GitCommitItem, title: string, body: string) => {
        setActionError(null);
        try {
            const result = await gitService(cloneClient).run({ repoId: workspaceId, op: { case: 'amend', value: { title, body } } });
            if (!result.success) throw new Error(result.message || tr('git.failedToAmendCommitMessage'));
            // Rebind commit-chat if the amend produced a new hash
            if (result.sha && result.sha !== commit.hash) {
                rebindCommitChat(workspaceId, commit.hash, result.sha);
            }
            refreshAll({ selectHash: result.sha || undefined, selectFallbackToHead: true });
            showToast(tr('git.commitMessageAmended'));
        } catch (err: any) {
            setActionError(err.message || tr('git.amendFailed'));
            refreshAll();
        }
    }, [workspaceId, refreshAll, showToast]);

    const reword = useCallback(async (commit: GitCommitItem, title: string) => {
        setActionError(null);
        try {
            const result = await gitService(cloneClient).run({ repoId: workspaceId, op: { case: 'reword', value: { sha: commit.hash, title } } });
            if (result.jobId) {
                rewordPoller.start(result.jobId, {
                    onSuccess: () => { refreshAll(); showToast(tr('git.commitTitleAmended')); },
                    onFailure: (error) => { setActionError(error || tr('git.rewordFailed')); refreshAll(); },
                    onError: (error) => { setActionError(getSpaCocClientErrorMessage(error, tr('git.rewordFailed'))); refreshAll(); },
                });
            } else {
                if (!result.success) throw new Error(result.message || tr('git.gitOperationFailed'));
                refreshAll();
                showToast(tr('git.commitTitleAmended'));
            }
        } catch (err: any) {
            setActionError(err.message || tr('git.rewordFailed'));
            refreshAll();
        }
    }, [workspaceId, refreshAll, showToast, rewordPoller]);

    const dropCommit = useCallback(async (commit: GitCommitItem) => {
        setActionError(null);
        try {
            const result = await gitService(cloneClient).run({ repoId: workspaceId, op: { case: 'dropCommit', value: commit.hash } });
            if (result.jobId) {
                // Async drop — poll for completion (missing job → onSuccess → refreshAll)
                dropPoller.start(result.jobId, {
                    onSuccess: () => refreshAll({ selectFallbackToHead: true }),
                    onFailure: (error) => { setActionError(error || tr('git.dropCommitFailed')); refreshAll(); },
                    onError: () => refreshAll(),
                });
                return;
            }
            if (!result.success) throw new Error(result.message || tr('git.gitOperationFailed'));
            refreshAll({ selectFallbackToHead: true });
        } catch (err: any) {
            setActionError(err.message || tr('git.dropCommitFailed'));
            refreshAll();
        }
    }, [workspaceId, refreshAll, dropPoller]);

    const cherryPickToBranch = useCallback(async (selected: GitCommitItem[], targetBranch: string) => {
        if (!selected.length) return;
        const hashes = selected.map(commit => commit.hash);
        setActionError(null);
        try {
            const result = await gitService(cloneClient).run({ repoId: workspaceId, op: { case: 'cherryPick', value: { shas: hashes, targetBranch } } });
            if (result.conflicts) {
                throw new Error(result.message || tr('git.cherryPickFailedChangesWereAborted'));
            }
            if (!result.success) {
                throw new Error(result.message || tr('git.cherryPickFailed'));
            }
            refreshAll();
            const toastHash = hashes.length === 1 ? selected[0].shortHash : tr('git.countCommits', { count: hashes.length });
            showToast(tr('git.cherryPickedToastHashOntoTargetBranch', { toastHash, targetBranch }));
        } catch (error) {
            const message = getSpaCocClientErrorMessage(error, tr('git.cherryPickFailed'));
            setActionError(message);
            refreshAll();
            throw new Error(message);
        }
    }, [workspaceId, refreshAll, showToast]);

    // ── Reorder ───────────────────────────────────────────────────────────────

    const orderOldestFirst = useCallback((selected: GitCommitItem[]) => {
        const indexByHash = new Map(commits.map((commit, index) => [commit.hash, index]));
        return [...selected].sort((left, right) => {
            const leftIndex = indexByHash.get(left.hash);
            const rightIndex = indexByHash.get(right.hash);
            if (leftIndex === undefined && rightIndex === undefined) return 0;
            if (leftIndex === undefined) return 1;
            if (rightIndex === undefined) return -1;
            return rightIndex - leftIndex;
        });
    }, [commits]);

    const applyReorder = useCallback(async () => {
        if (!pendingReorder) return;
        // Extract unpushed commits in the new display order, reversed to oldest-first for the API
        const reorderedUnpushed = pendingReorder.slice(0, unpushedCount);
        const commitHashes = [...reorderedUnpushed].reverse().map(c => c.hash);
        try {
            const resp = await gitService(cloneClient).run({ repoId: workspaceId, op: { case: 'rebaseReorder', value: { shas: commitHashes } } });
            if (!resp.jobId && !resp.success) throw new Error(resp.message || tr('git.reorderFailed'));
            showToast(tr('git.reorderStarted'));
            setPendingReorder(null);
            // Poll for completion — reorder is terminal only on explicit success/failed
            // and refreshes on both, so a missing job keeps polling.
            if (resp?.jobId) {
                reorderPoller.start(resp.jobId, {
                    isComplete: (job) => job?.status === 'success' || job?.status === 'failed',
                    onSuccess: () => refreshAll(),
                    onFailure: (error) => { setActionError(error || tr('git.reorderFailed')); refreshAll(); },
                    onError: (error) => {
                        setActionError(tr('git.reorderFailedMessage', { message: getSpaCocClientErrorMessage(error, tr('common.unknownError')) }));
                        refreshAll();
                    },
                });
            } else {
                refreshAll();
            }
        } catch (err: any) {
            setActionError(tr('git.reorderFailedMessage', { message: err.message || tr('common.unknownError') }));
            setPendingReorder(null);
            refreshAll();
        }
    }, [pendingReorder, unpushedCount, workspaceId, refreshAll, reorderPoller, showToast, setPendingReorder]);

    const cancelReorder = useCallback(() => setPendingReorder(null), [setPendingReorder]);

    // ── Conflict resolution ───────────────────────────────────────────────────

    const conflictContinue = useCallback(async () => {
        if (!repoState || repoState.operation === 'none') return;
        setActionError(null);
        try {
            const result = await gitService(cloneClient).run({ repoId: workspaceId, op: { case: 'continueOperation', value: {} } });
            if (!result.jobId && !result.success) throw new Error(result.message || tr('common.unknownError'));
            showToast(tr('git.operationContinueStarted', { operation: repoState.operation }));
            if (result.jobId) {
                continuePoller.start(result.jobId, {
                    onSuccess: () => refreshAll(),
                    onFailure: (error) => {
                        setActionError(tr('git.continueFailedMessage', { message: error || tr('common.unknownError') }));
                        refreshAll();
                    },
                    onError: (error) => {
                        setActionError(tr('git.continueFailedMessage', { message: getSpaCocClientErrorMessage(error, tr('common.unknownError')) }));
                        refreshAll();
                    },
                });
            } else {
                refreshAll();
            }
        } catch (err: any) {
            setActionError(tr('git.continueFailedMessage', { message: err.message || tr('common.unknownError') }));
            refreshAll();
        }
    }, [repoState, workspaceId, refreshAll, showToast, continuePoller]);

    const conflictAbort = useCallback(async () => {
        if (!repoState || repoState.operation === 'none') return;
        if (!confirm(tr('git.abortTheInProgressOperationThis', { operation: repoState.operation }))) return;
        setActionError(null);
        try {
            const result = await gitService(cloneClient).run({ repoId: workspaceId, op: { case: 'abortOperation', value: {} } });
            if (!result.success) throw new Error(result.message || tr('git.abortFailed'));
            refreshAll();
        } catch (err: any) {
            setActionError(tr('git.abortFailedMessage', { message: err.message || tr('common.unknownError') }));
            refreshAll();
        }
    }, [repoState, workspaceId, refreshAll]);

    return {
        actionError, setActionError,
        fetching, pulling, setPulling, pushing, rebasing,
        pullPoller, startPullPolling, stopPullPolling,
        fetch, pull, push, pushToCommit, rebaseAutosquash,
        hardReset, amend, reword, dropCommit, cherryPickToBranch,
        applyReorder, cancelReorder,
        conflictContinue, conflictAbort, orderOldestFirst,
    };
}
