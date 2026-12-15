/**
 * The Git tab's first-screen data as cache entries, and a prefetch that fills
 * them without mounting the tab.
 *
 * `useRepoGitData` and `prefetchRepoGitData` both turn the server's first
 * commit page and branch range into the same cache entries, so a repo that was
 * prefetched (a repo group warms its members, a chip hover warms one) opens
 * with its list already drawn instead of a spinner.
 */

import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { GitBranchRangeResponse, GitCommitListResponse } from '@plusplusoneplusplus/coc-shared/coc';
import type { GitCommitItem } from '../commits/CommitList';
import { COMMIT_PAGE_SIZE } from '../commits/outgoingCommits';
import type { BranchRangeInfo } from '../branches/BranchChanges';
import { getBranchRangeCache, setBranchRangeCache, type CachedBranchRange } from '../hooks/useBranchRangeCache';
import { getCommitsCache, setCommitsCache, type CachedCommits } from '../hooks/useCommitsCache';
import { loadBranchRangeBaseMode } from '../hooks/useBranchRangeBaseMode';
import { gitApi } from '../../../api/git';

/** The unfiltered first commit page as the commits cache stores it. */
export function commitsCacheEntry(data: GitCommitListResponse): CachedCommits {
    const commits = (data.commits || []) as GitCommitItem[];
    return {
        commits,
        unpushedCount: data.unpushedCount || 0,
        upstream: data.upstream ? data.upstream : null,
        hasMore: commits.length === COMMIT_PAGE_SIZE,
    };
}

/** A branch-range response as the branch-range cache stores it. */
export function branchRangeCacheEntry(data: GitBranchRangeResponse): CachedBranchRange {
    if (data.onDefaultBranch) {
        return {
            data: null, files: [], ahead: 0, behind: 0,
            branchName: data.branchName || ('defaultBranch' in data ? data.defaultBranch : '') || '',
            onDefaultBranch: true,
            baseRef: data.baseRef,
            baseModeFallback: data.baseModeFallback,
        };
    }
    const range = data as Extract<GitBranchRangeResponse, { commitCount: number }>;
    const files = Array.isArray(range.files) ? range.files : [];
    const info: BranchRangeInfo = {
        commits: 'commits' in range ? range.commits : undefined,
        baseSha: 'baseSha' in range ? range.baseSha : undefined,
        headSha: 'headSha' in range ? range.headSha : undefined,
        baseRef: range.baseRef,
        headRef: range.headRef,
        commitCount: range.commitCount,
        additions: range.additions,
        deletions: range.deletions,
        mergeBase: range.mergeBase,
        branchName: range.branchName,
        fileCount: files.length,
        baseMode: range.baseMode,
        baseModeFallback: range.baseModeFallback,
    };
    return {
        data: info, files, ahead: range.commitCount || 0,
        behind: range.behindCount || 0,
        branchName: range.branchName || range.headRef || '',
        onDefaultBranch: false,
        baseRef: range.baseRef,
        baseModeFallback: range.baseModeFallback,
    };
}

const inFlight = new Map<string, Promise<void>>();

/**
 * Fill the commits and branch-range caches for `workspaceId` if they are
 * empty. Concurrent calls share one read; failures are dropped (the tab reads
 * again when it mounts), and an entry the tab wrote meanwhile is never replaced.
 */
export function prefetchRepoGitData(client: CocClient, workspaceId: string): Promise<void> {
    const pending = inFlight.get(workspaceId);
    if (pending) return pending;
    const mode = loadBranchRangeBaseMode(workspaceId);
    const reads: Promise<unknown>[] = [];
    if (!getCommitsCache(workspaceId)) {
        reads.push(gitApi(client).listCommits(workspaceId, { limit: COMMIT_PAGE_SIZE }).then(data => {
            if (!getCommitsCache(workspaceId)) setCommitsCache(workspaceId, commitsCacheEntry(data));
        }));
    }
    if (!getBranchRangeCache(workspaceId, mode)) {
        reads.push(gitApi(client).getBranchRange(workspaceId, { base: mode }).then(data => {
            if (!getBranchRangeCache(workspaceId, mode)) setBranchRangeCache(workspaceId, branchRangeCacheEntry(data), mode);
        }));
    }
    if (reads.length === 0) return Promise.resolve();
    const done = Promise.allSettled(reads).then(() => { inFlight.delete(workspaceId); });
    inFlight.set(workspaceId, done);
    return done;
}

/** Test hook: forget in-flight prefetches. */
export function _resetRepoGitPrefetch(): void {
    inFlight.clear();
}
