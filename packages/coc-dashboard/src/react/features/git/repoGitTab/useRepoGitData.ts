/**
 * useRepoGitData — commit list, branch range, and repo state for the Git tab.
 *
 * Owns every read of git data the tab renders: paginated/searchable commits,
 * the branch range (with its base-mode toggle), in-progress merge/rebase state,
 * the client-side caches for the first commit page and the branch range, and
 * the `lastRefreshedAt` stamp.
 *
 * All requests go through the clone-routed client for `workspaceId` (AC-07), so
 * a multi-repo view never reads one clone's history against another's server.
 *
 * Selection is NOT owned here. `refreshAll` decides which commit should stay
 * selected via the pure `reconcileSelectionAfterRefresh` model and hands the
 * result to the caller-supplied `selection` bridge, so data loading and right-
 * panel routing stay independently testable.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GitRangeBaseMode } from '@plusplusoneplusplus/coc-shared/coc';
import { useCocClient } from '../../../repos/cloneRouting';
import type { GitCommitItem } from '../commits/CommitList';
import { COMMIT_PAGE_SIZE } from '../commits/outgoingCommits';
import type { BranchRangeInfo } from '../branches/BranchChanges';
import { clearCacheForHash } from '../hooks/useCommitDiffCache';
import { getBranchRangeCache, setBranchRangeCache, clearBranchRangeCache } from '../hooks/useBranchRangeCache';
import { getCommitsCache, setCommitsCache, clearCommitsCache } from '../hooks/useCommitsCache';
import { loadBranchRangeBaseMode, useBranchRangeBaseMode } from '../hooks/useBranchRangeBaseMode';
import type { CachedBranchRange } from '../hooks/useBranchRangeCache';
import { branchRangeCacheEntry, commitsCacheEntry } from './gitDataCacheEntries';
import { reconcileSelectionAfterRefresh, selectedCommitHashOf } from './selectionModel';
import type { GitRepoStateInfo, RefreshSelectionOptions, RightPanelView } from './types';
import { commitItemOf, compareBaseOf } from '../gitModels';
import { gitService } from '../gitService';

/** Commits requested per page; also the "there may be more" threshold. */
export { COMMIT_PAGE_SIZE } from '../commits/outgoingCommits';

/** How `refreshAll` reads and writes the right-panel selection it must reconcile. */
export interface RepoGitDataSelectionBridge {
    /** The view as of *now* — read at call time, not captured at hook creation. */
    getView: () => RightPanelView | null;
    /** Apply a reconciled view. Only called when the model says it changed. */
    setView: (view: RightPanelView | null) => void;
}

export interface UseRepoGitDataOptions {
    workspaceId: string;
    selection: RepoGitDataSelectionBridge;
    /**
     * Called once per successful initial load (and per retry / workspace switch)
     * with the first commit page. The selection hook uses it to hydrate a deep
     * link, which is why data loading does not choose the initial view itself.
     */
    onInitialLoad?: (loaded: GitCommitItem[]) => void;
}

export interface UseRepoGitDataReturn {
    // Commits
    commits: GitCommitItem[];
    unpushedCount: number;
    /**
     * Upstream `commits` was compared against, so its first `unpushedCount`
     * entries are local and the rest are on it. Null when the comparison is
     * unknown or `commits` is a filtered (search) list.
     */
    commitsUpstream: string | null;
    hasMore: boolean;
    isLoadingMore: boolean;
    loadMore: () => void;
    // Search
    searchQuery: string;
    setSearchQuery: (query: string) => void;
    // Load / error state
    loading: boolean;
    error: string | null;
    retry: () => void;
    refreshing: boolean;
    refreshError: string | null;
    setRefreshError: (message: string | null) => void;
    // Branch range
    branchRangeData: BranchRangeInfo | null;
    branchRangeFiles: any[];
    resolvedBaseRef: string | null;
    onDefaultBranch: boolean;
    branchName: string;
    setBranchName: (name: string) => void;
    ahead: number;
    behind: number;
    baseMode: GitRangeBaseMode;
    setBaseModeAndRefetch: (mode: GitRangeBaseMode) => void;
    // Repo state / freshness
    repoState: GitRepoStateInfo | null;
    lastRefreshedAt: number | null;
    workingChangesRefreshKey: number;
    // Refresh
    refreshAll: (options?: RefreshSelectionOptions) => void;
    /** Re-fetch commits + branch range from scratch (branch switch). */
    reloadAfterBranchSwitch: () => void;
    /** Raw commit fetch — exposed for the websocket rewrite-rebind path. */
    fetchCommits: (refresh?: boolean, skipOffset?: number, search?: string) => Promise<GitCommitItem[]>;
    /** Raw branch-range fetch — exposed for the websocket refresh path. */
    fetchBranchRange: (refresh?: boolean, modeOverride?: GitRangeBaseMode) => Promise<BranchRangeInfo | null>;
    /** Stamp a successful out-of-band refresh (websocket) as fresh. */
    markRefreshed: () => void;
    /** Bump the working-tree/worktree refresh key without a full refresh. */
    bumpWorkingChanges: () => void;
    /** Reorder preview: the pending order, or null when not reordering. */
    pendingReorder: GitCommitItem[] | null;
    setPendingReorder: (order: GitCommitItem[] | null) => void;
}

export function useRepoGitData({ workspaceId, selection, onInitialLoad }: UseRepoGitDataOptions): UseRepoGitDataReturn {
    // AC-07: ALL Git tab data targets the selected clone's server.
    const cloneClient = useCocClient(workspaceId);

    // A repo whose first page and branch range are already cached (visited
    // before, or prefetched) draws them on the first render: no spinner flash.
    const [initialCache] = useState(() => {
        const cachedCommits = getCommitsCache(workspaceId);
        const cachedRange = getBranchRangeCache(workspaceId, loadBranchRangeBaseMode(workspaceId));
        return cachedCommits && cachedRange ? { commits: cachedCommits, range: cachedRange } : null;
    });
    const [commits, setCommits] = useState<GitCommitItem[]>(() => initialCache?.commits.commits ?? []);
    const [skip, setSkip] = useState(0);
    const [hasMore, setHasMore] = useState(() => initialCache?.commits.hasMore ?? true);
    const [isLoadingMore, setIsLoadingMore] = useState(false);
    const [unpushedCount, setUnpushedCount] = useState(() => initialCache?.commits.unpushedCount ?? 0);
    const [commitsUpstream, setCommitsUpstream] = useState<string | null>(() => initialCache?.commits.upstream ?? null);
    const [loading, setLoading] = useState(() => initialCache === null);
    const [refreshing, setRefreshing] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [retryKey, setRetryKey] = useState(0);
    const [refreshError, setRefreshError] = useState<string | null>(null);
    const [searchQuery, setSearchQuery] = useState('');
    const [workingChangesRefreshKey, setWorkingChangesRefreshKey] = useState(0);
    const [lastRefreshedAt, setLastRefreshedAt] = useState<number | null>(null);
    const [repoState, setRepoState] = useState<GitRepoStateInfo | null>(null);
    const [pendingReorder, setPendingReorder] = useState<GitCommitItem[] | null>(null);

    // Branch-range state (lifted from BranchChanges)
    const [baseMode, setBaseMode] = useBranchRangeBaseMode(workspaceId);
    const [branchRangeData, setBranchRangeData] = useState<BranchRangeInfo | null>(() => initialCache?.range.data ?? null);
    const [branchRangeFiles, setBranchRangeFiles] = useState<any[]>(() => initialCache?.range.files ?? []);
    /** Base ref the server resolved, kept even when there is no range to show. */
    const [resolvedBaseRef, setResolvedBaseRef] = useState<string | null>(() => initialCache?.range.baseRef ?? null);
    const [onDefaultBranch, setOnDefaultBranch] = useState(() => initialCache?.range.onDefaultBranch ?? false);
    const [branchName, setBranchName] = useState<string>(() => initialCache?.range.branchName ?? '');
    const [ahead, setAhead] = useState(() => initialCache?.range.ahead ?? 0);
    const [behind, setBehind] = useState(() => initialCache?.range.behind ?? 0);

    const commitRequestRef = useRef(0);
    const branchRequestRef = useRef(0);
    const repoStateRequestRef = useRef(0);
    const ownerGenerationRef = useRef(0);
    useEffect(() => () => {
        ownerGenerationRef.current += 1;
        commitRequestRef.current += 1;
        branchRequestRef.current += 1;
        repoStateRequestRef.current += 1;
    }, [workspaceId, cloneClient]);

    const searchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const markRefreshed = useCallback(() => setLastRefreshedAt(Date.now()), []);
    const bumpWorkingChanges = useCallback(() => setWorkingChangesRefreshKey(k => k + 1), []);
    const retry = useCallback(() => setRetryKey(k => k + 1), []);

    const fetchRepoState = useCallback(() => {
        const request = ++repoStateRequestRef.current;
        gitService(cloneClient).getStatus({ repoId: workspaceId, skipBranch: true, skipChanges: true })
            .then(r => {
                if (request === repoStateRequestRef.current) setRepoState({ operation: r.operation || 'none', conflictFiles: r.conflictPaths });
            })
            .catch(() => { if (request === repoStateRequestRef.current) setRepoState(null); });
    }, [workspaceId, cloneClient]);

    const fetchCommits = useCallback((refresh = false, skipOffset = 0, search = '', revalidate = false) => {
        const request = ++commitRequestRef.current;
        // For the initial page with no search, check/update the client-side cache.
        if (skipOffset === 0 && !search) {
            if (refresh) {
                clearCommitsCache(workspaceId);
            } else if (!revalidate) {
                const cached = getCommitsCache(workspaceId);
                if (cached) {
                    setCommits(cached.commits);
                    setUnpushedCount(cached.unpushedCount);
                    setCommitsUpstream(cached.upstream);
                    setHasMore(cached.hasMore);
                    return Promise.resolve(cached.commits);
                }
            }
        }
        return gitService(cloneClient).listCommits({
            repoId: workspaceId,
            pageSize: COMMIT_PAGE_SIZE,
            pageToken: skipOffset > 0 ? String(skipOffset) : '',
            refresh,
            query: search,
        })
            .then(data => {
                const loaded = data.commits.map(commitItemOf);
                if (request !== commitRequestRef.current) return loaded;
                if (skipOffset > 0) {
                    setCommits(prev => [...prev, ...loaded]);
                } else {
                    setCommits(loaded);
                    setUnpushedCount(data.unpushedCount || 0);
                    // A search result is not a HEAD prefix, so its rows cannot be split at unpushedCount.
                    const upstream = !search && data.upstream ? data.upstream : null;
                    setCommitsUpstream(upstream);
                    if (!search) {
                        setCommitsCache(workspaceId, commitsCacheEntry(data));
                    }
                }
                setHasMore(loaded.length === COMMIT_PAGE_SIZE);
                return loaded;
            });
    }, [workspaceId, cloneClient]);

    // Read through a ref so switching the base mode doesn't change this callback's
    // identity (which would re-run the whole initial-load effect and reset the
    // right panel). The toggle passes the new mode explicitly instead.
    const baseModeRef = useRef(baseMode);
    baseModeRef.current = baseMode;

    const applyBranchRange = useCallback((entry: CachedBranchRange) => {
        setBranchRangeData(entry.data);
        setBranchRangeFiles(entry.files);
        setBranchName(entry.branchName);
        setOnDefaultBranch(entry.onDefaultBranch);
        setAhead(entry.ahead);
        setBehind(entry.behind);
        setResolvedBaseRef(entry.baseRef ?? null);
    }, []);

    const fetchBranchRange = useCallback((refresh = false, modeOverride?: GitRangeBaseMode, revalidate = false) => {
        const request = ++branchRequestRef.current;
        const mode = modeOverride ?? baseModeRef.current;
        if (refresh) {
            clearBranchRangeCache(workspaceId);
        } else if (!revalidate) {
            const cached = getBranchRangeCache(workspaceId, mode);
            if (cached) {
                applyBranchRange(cached);
                return Promise.resolve(cached.data);
            }
        }
        return gitService(cloneClient).compare({ repoId: workspaceId, refresh, base: compareBaseOf(mode) })
            .then(data => {
                if (request !== branchRequestRef.current) return null;
                const entry = branchRangeCacheEntry(data);
                setBranchRangeCache(workspaceId, entry, mode);
                applyBranchRange(entry);
                return entry.data;
            })
            .catch(() => {
                if (request !== branchRequestRef.current) return null;
                setOnDefaultBranch(true);
                setBranchRangeData(null);
                return null as BranchRangeInfo | null;
            });
    }, [workspaceId, cloneClient, applyBranchRange]);

    /** Switch the comparison base (vs default branch ⇄ unpushed) and refetch. */
    const setBaseModeAndRefetch = useCallback((mode: GitRangeBaseMode) => {
        if (mode === baseModeRef.current) return;
        setBaseMode(mode);
        baseModeRef.current = mode;
        void fetchBranchRange(false, mode);
    }, [setBaseMode, fetchBranchRange]);

    const previousSearchRef = useRef('');
    // Debounced commit search. Each keystroke resets pagination and refetches the
    // first page; the query is also re-applied when the workspace changes.
    useEffect(() => {
        // Initial history is loaded below; a duplicate empty search could supersede
        // a slow initial read before it hydrates the selected commit.
        const previousSearch = previousSearchRef.current;
        previousSearchRef.current = searchQuery;
        if (!searchQuery && !previousSearch) return;
        if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
        searchDebounceRef.current = setTimeout(() => {
            searchDebounceRef.current = null;
            setSkip(0);
            setCommits([]);
            setCommitsUpstream(null);
            fetchCommits(false, 0, searchQuery).catch(() => {});
        }, 300);
        return () => {
            if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
        };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [searchQuery, workspaceId]);

    // Refresh all data (non-blocking, keeps current content visible)
    const refreshingRef = useRef(refreshing);
    refreshingRef.current = refreshing;
    const searchQueryRef = useRef(searchQuery);
    searchQueryRef.current = searchQuery;

    const refreshAll = useCallback((options?: RefreshSelectionOptions) => {
        // Working-tree and repo-state reads drop superseded replies, so every
        // refresh re-reads them, even while a history refresh is in flight.
        bumpWorkingChanges();
        fetchRepoState();
        if (refreshingRef.current) return;
        refreshingRef.current = true;
        const ownerGeneration = ownerGenerationRef.current;
        setRefreshing(true);
        setRefreshError(null);
        if (searchDebounceRef.current) {
            clearTimeout(searchDebounceRef.current);
            searchDebounceRef.current = null;
        }
        setSkip(0);
        const viewBeforeRefresh = selection.getView();
        const prevSelectedHash = selectedCommitHashOf(viewBeforeRefresh);
        if (prevSelectedHash) {
            clearCacheForHash(prevSelectedHash);
        }
        const commitsPromise = fetchCommits(true, 0, searchQueryRef.current);
        const request = commitRequestRef.current;
        const isCurrent = () => ownerGeneration === ownerGenerationRef.current && request === commitRequestRef.current;
        Promise.all([commitsPromise, fetchBranchRange(true)])
            .then(([loaded]) => {
                if (!isCurrent()) return;
                setError(null);
                markRefreshed();
                // A user navigation during refresh takes precedence.
                if (selection.getView() !== viewBeforeRefresh) return;
                const { changed, next } = reconcileSelectionAfterRefresh(viewBeforeRefresh, loaded, options);
                if (changed) selection.setView(next);
            })
            .catch(err => { if (isCurrent()) setRefreshError(err.message || 'Refresh failed'); })
            .finally(() => {
                if (ownerGeneration !== ownerGenerationRef.current) return;
                refreshingRef.current = false;
                setRefreshing(false);
            });
    }, [selection, fetchCommits, fetchBranchRange, fetchRepoState, bumpWorkingChanges, markRefreshed]);

    // Load more commits (append next page)
    const loadMore = useCallback(() => {
        if (isLoadingMore || !hasMore) return;
        setIsLoadingMore(true);
        const nextSkip = skip + COMMIT_PAGE_SIZE;
        const promise = fetchCommits(false, nextSkip, searchQuery);
        const request = commitRequestRef.current;
        const ownerGeneration = ownerGenerationRef.current;
        promise
            .then(() => { if (request === commitRequestRef.current) setSkip(nextSkip); })
            .catch(() => {})
            .finally(() => { if (ownerGeneration === ownerGenerationRef.current) setIsLoadingMore(false); });
    }, [isLoadingMore, hasMore, skip, fetchCommits, searchQuery]);

    const reloadAfterBranchSwitch = useCallback(() => {
        setSkip(0);
        void fetchBranchRange(true);
        void fetchCommits(true);
    }, [fetchBranchRange, fetchCommits]);

    // Initial load — also re-runs on workspace switch and on `retry()`. The
    // deep-link hydration that follows a successful load is the caller's job
    // (`onInitialLoad`), so this effect stays purely about fetching.
    const onInitialLoadRef = useRef(onInitialLoad);
    onInitialLoadRef.current = onInitialLoad;

    useEffect(() => {
        let cancelled = false;
        setRefreshing(false);
        refreshingRef.current = false;
        setRefreshError(null);
        // Served from cache: show it at once and re-read in the background, so
        // a prefetched or long-unvisited repo never stays stale.
        const fromCache = !!getCommitsCache(workspaceId) && !!getBranchRangeCache(workspaceId, baseModeRef.current);
        setLoading(!fromCache);
        setIsLoadingMore(false);
        setError(null);
        setSkip(0);
        fetchRepoState();
        const commitsPromise = fetchCommits();
        const request = commitRequestRef.current;
        Promise.all([commitsPromise, fetchBranchRange()])
            .then(([loaded]) => {
                if (cancelled || request !== commitRequestRef.current) return;
                markRefreshed();
                onInitialLoadRef.current?.(loaded);
                if (fromCache) {
                    fetchCommits(false, 0, '', true).catch(() => {});
                    void fetchBranchRange(false, undefined, true);
                }
            })
            .catch(err => { if (!cancelled && request === commitRequestRef.current) setError(err.message || 'Failed to load commits'); })
            .finally(() => { if (!cancelled) setLoading(false); });
        return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [workspaceId, fetchCommits, fetchBranchRange, fetchRepoState, retryKey]);

    return {
        commits, unpushedCount, commitsUpstream, hasMore, isLoadingMore, loadMore,
        searchQuery, setSearchQuery,
        loading, error, retry, refreshing, refreshError, setRefreshError,
        branchRangeData, branchRangeFiles, resolvedBaseRef, onDefaultBranch,
        branchName, setBranchName, ahead, behind, baseMode, setBaseModeAndRefetch,
        repoState, lastRefreshedAt, workingChangesRefreshKey,
        refreshAll, reloadAfterBranchSwitch,
        fetchCommits, fetchBranchRange, markRefreshed, bumpWorkingChanges,
        pendingReorder, setPendingReorder,
    };
}
