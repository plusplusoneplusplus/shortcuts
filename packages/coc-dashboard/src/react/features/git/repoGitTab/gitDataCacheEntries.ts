/**
 * The Git tab's first-screen data as cache entries, and a prefetch that fills
 * them without mounting the tab.
 *
 * `useRepoGitData` and `prefetchRepoGitData` both turn the server's first
 * commit page and branch range into the same cache entries, so a repo that was
 * prefetched (a repo group warms its members, a chip hover warms one) opens
 * with its list already drawn instead of a spinner.
 */

import type { CocClient } from '../../../api/coc-client';
import type { CompareResponse, ListCommitsResponse } from '@plusplusoneplusplus/coc-api';
import { COMMIT_PAGE_SIZE } from '../commits/outgoingCommits';
import type { BranchRangeInfo } from '../branches/BranchChanges';
import { getBranchRangeCache, setBranchRangeCache, type CachedBranchRange } from '../hooks/useBranchRangeCache';
import { getCommitsCache, setCommitsCache, type CachedCommits } from '../hooks/useCommitsCache';
import { loadBranchRangeBaseMode } from '../hooks/useBranchRangeBaseMode';
import { gitService } from '../gitService';
import { baseModeOf, commitItemOf, compareBaseOf, fileChangeOf } from '../gitModels';

/** The unfiltered first commit page as the commits cache stores it. */
export function commitsCacheEntry(data: Pick<ListCommitsResponse, 'commits' | 'unpushedCount' | 'upstream'>): CachedCommits {
    const commits = data.commits.map(commitItemOf);
    return {
        commits,
        unpushedCount: data.unpushedCount || 0,
        upstream: data.upstream ? data.upstream : null,
        hasMore: commits.length === COMMIT_PAGE_SIZE,
    };
}

/** A Compare answer as the branch-range cache stores it. */
export function branchRangeCacheEntry(data: CompareResponse): CachedBranchRange {
    const mode = { baseMode: baseModeOf(data.base), ...(data.baseFallback ? { baseModeFallback: true as const } : {}) };
    if (data.onBase) {
        return {
            data: null, files: [], ahead: 0, behind: 0,
            branchName: data.branch,
            onDefaultBranch: true,
            ...(data.baseRef ? { baseRef: data.baseRef } : {}),
            baseModeFallback: mode.baseModeFallback,
        };
    }
    const files = data.files.map(fileChangeOf);
    const info: BranchRangeInfo = {
        commits: data.commits.map(commitItemOf),
        ...(data.baseSha ? { baseSha: data.baseSha } : {}),
        ...(data.headSha ? { headSha: data.headSha } : {}),
        baseRef: data.baseRef,
        headRef: data.headRef,
        commitCount: data.commitCount,
        additions: data.additions,
        deletions: data.deletions,
        mergeBase: data.mergeBase,
        ...(data.branch ? { branchName: data.branch } : {}),
        fileCount: files.length,
        ...mode,
    };
    return {
        data: info, files, ahead: data.commitCount || 0,
        behind: 0,
        branchName: data.branch || data.headRef || '',
        onDefaultBranch: false,
        baseRef: data.baseRef,
        baseModeFallback: mode.baseModeFallback,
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
        reads.push(gitService(client).listCommits({ repoId: workspaceId, pageSize: COMMIT_PAGE_SIZE }).then(data => {
            if (!getCommitsCache(workspaceId)) setCommitsCache(workspaceId, commitsCacheEntry(data));
        }));
    }
    if (!getBranchRangeCache(workspaceId, mode)) {
        reads.push(gitService(client).compare({ repoId: workspaceId, base: compareBaseOf(mode) }).then(data => {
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
