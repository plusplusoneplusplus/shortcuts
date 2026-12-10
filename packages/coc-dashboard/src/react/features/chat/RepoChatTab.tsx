/**
 * RepoChatTab — Activity tab: a queue-style left rail plus a right pane.
 *
 * Every task type, chat or not, goes through the one ChatDetailPane.
 */

import { useState, useEffect, useMemo, useCallback, useRef, useContext, cloneElement, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { DockedStatusFooter } from '../../layout/DockedStatusFooter';
import { cn } from '../../ui';
import { useCocClient } from '../../repos/cloneRouting';
import { readWorkspaceQueue, workspaceReadCacheKey, workspaceReadSource } from '../../api/workspaceReads';
import { isContainerMode, isForEachEnabled, isMapReduceEnabled } from '../../utils/config';
import { useQueue } from '../../contexts/QueueContext';
import { useApp } from '../../contexts/AppContext';
import { useRepos } from '../../contexts/ReposContext';
import { useBreakpoint } from '../../hooks/ui/useBreakpoint';
import { useResizablePanel } from '../../hooks/ui/useResizablePanel';
import { useMobileWorkspacePane } from '../repo-detail/mobileWorkspacePane';
import { ChatListPane } from './ChatListPane';
import { ChatDetailPane } from './ChatDetailPane';
import { RefreshSidebarButton } from './RefreshSidebarButton';
import { parseRemoteCloneKey } from '../../repos/cloneIdentity';
import { SentinelRailShortcut } from './SentinelRailShortcut';
import { NativeRailUnreadChats } from './RailUnreadChats';
import { RailPinnedJobs } from './RailPinnedJobs';
import { RailJobOpenerContext, type RailJobOpener } from '../repo-detail/RailJobStatuses';
import { ScheduleMainPane, parseScheduleMainPaneRoute, isSchedulesRoute } from '../schedules/ScheduleMainPane';
import type { ScheduleMainPaneRoute } from '../schedules/ScheduleMainPane';
import { useSchedulesInScheduledSlideEnabled } from '../../hooks/feature-flags/useSchedulesInScheduledSlideEnabled';
import { RalphWorkflowPaneContainer } from './RalphWorkflowPaneContainer';
import { getRalphSessionId, pickRalphSessionMainChat } from './ralph-session-grouping';
import { RALPH_SELECT_ITERATION_EVENT, type RalphSelectIterationDetail } from './ralphIterationSelect';
import { useUnifiedPanelHost } from '../repo-detail/unified-right-panel/unifiedPanelHost';
import { openRalphSessionPanelTab } from '../repo-detail/unified-right-panel/unifiedPanelOpen';
import { ForEachRunPane } from './ForEachRunPane';
import { MapReduceRunPane } from './MapReduceRunPane';
import { useUnseenChat } from './hooks/useUnseenChat';
import { useChatPaneNavigation } from './hooks/useChatPaneNavigation';
import { useHoverPeek } from './hooks/useHoverPeek';
import { ChatPreferencesProvider, ChatPrefsSync } from '../../contexts/ChatPreferencesContext';
import { useNotifications } from '../../contexts/NotificationContext';
import { useProcessSearch } from '../../processes/hooks/useProcessSearch';
import { adaptSearchResults } from '../../utils/search-adapter';
import type { ForEachRunSummary, MapReduceRunSummary, PinOrderEntry, ProcessGroupPin, ProcessGroupPinType, ProcessHistoryItem } from '@plusplusoneplusplus/coc-client';
import { ToastContext } from '../../contexts/ToastContext';
import { setPinOrder } from '../../queue/hooks/pinArchiveApi';
import { applyPendingChatStamps, applyPendingGroupStamps, stampPinOrder, type PendingPinOrder } from './pin-order-pending';
import { getGroupPinKey } from './group-pinning';
import { TaskDefs } from '@plusplusoneplusplus/coc-client';
import { queueJobHash } from '../../queue/queueJobRoute';
import { isQueueProcessId, toQueueProcessId, toTaskId } from '../../utils/queue-process-id';
import { mergeCompactingConversations, isCompactingProcess } from './compacting-conversations';
import { parseActivityDeepLink, parseTasksDeepLink, parseForEachRunDeepLink, parseMapReduceRunDeepLink, parseRalphSessionDeepLink } from '../../layout/Router';

export interface RepoChatTabProps {
    workspaceId: string;
    /** Clone-qualified identity of the active repository that owns this tab. */
    sourceSelectionId?: string;
    mode?: 'chats' | 'tasks';
    /**
     * When `'split-workspace'`, the tab renders ONLY its conversation list in
     * place and portals its detail pane into `detailContainer` (gated on
     * `detailActive`), so chat + git can feed ONE shared detail region — see
     * `SplitWorkspacePanel`. Absent ⇒ the tab renders its own list + detail
     * exactly as before (strict no-op, no regression on the flag-off path).
     */
    layout?: 'split-workspace';
    /** Portal target for the detail pane when `layout === 'split-workspace'`. */
    detailContainer?: HTMLElement | null;
    /**
     * Only portal the detail when this tab holds the last click (AC-04) — so the
     * shared region never shows chat and git detail at the same time.
     */
    detailActive?: boolean;
    /** Fired when the user clicks in the chat list, so the parent marks chat last-clicked. */
    onActivateDetail?: () => void;
    /**
     * Collapsed-rail host (`SplitWorkspacePanel` `railShortcuts`) for the
     * latest-Sentinel shortcut. Split layout only; null while the rail is hidden.
     */
    railShortcutContainer?: HTMLElement | null;
    /** Scope shown in the collapsed-rail pinned preview (defaults to the workspace id). */
    railScopeLabel?: string;
    /**
     * Pin the shared status/action cluster to the bottom of this tab's own
     * conversation-list column, instead of the app-wide `GlobalStatusDock`
     * painting a partial-width band beneath it. No-ops in classic / mobile via
     * `DockedStatusFooter`'s own gate.
     */
    dockStatusFooter?: boolean;
    /**
     * Split layout only: replaces the native conversation list (the repo-group
     * aggregated list) while this tab keeps owning selection and the detail pane.
     * `selectTask` is the native row-click path for this tab's own chats.
     */
    renderList?: (ctx: RepoChatTabListContext) => ReactNode;
    /** Replacement list's unread projection, using its existing owner-qualified selection. */
    renderUnreadRail?: (ctx: RepoChatTabListContext) => ReactNode;
    /** Split-layout owner-routed detail supplied by an aggregated workspace. */
    detailOverride?: ReactNode;
    /** Reload the replacement list through its owning feed. */
    refreshList?: () => Promise<void>;
    /** Shared owner-scoped Git status read; independent of chat refresh failures. */
    refreshGit?: () => Promise<void>;
    sidebarOwnerAvailable?: boolean;
}

export interface RepoChatTabListContext {
    selectedTaskId: string | null;
    selectTask: (id: string, task?: any) => void;
}

function getActivityTabSegment(mode: RepoChatTabProps['mode']): 'activity' | 'chats' | 'tasks' {
    return mode === 'tasks' ? 'tasks' : mode === 'chats' ? 'chats' : 'activity';
}

function buildRalphSessionHash(
    workspaceId: string,
    mode: RepoChatTabProps['mode'],
    sessionId: string,
    fileName?: string,
): string {
    const base = '#repos/' + encodeURIComponent(workspaceId)
        + '/' + getActivityTabSegment(mode)
        + '/ralph/' + encodeURIComponent(sessionId);
    return fileName ? base + '/' + encodeURIComponent(fileName) : base;
}

function buildForEachRunHash(
    workspaceId: string,
    mode: RepoChatTabProps['mode'],
    runId: string,
): string {
    return '#repos/' + encodeURIComponent(workspaceId)
        + '/' + getActivityTabSegment(mode)
        + '/for-each/' + encodeURIComponent(runId);
}

function buildMapReduceRunHash(
    workspaceId: string,
    mode: RepoChatTabProps['mode'],
    runId: string,
): string {
    return '#repos/' + encodeURIComponent(workspaceId)
        + '/' + getActivityTabSegment(mode)
        + '/map-reduce/' + encodeURIComponent(runId);
}

type QueuePauseOptions = { durationHours?: 1 | 2 | 3 | 4 | 8; until?: number | string };

function isQueuePauseOptions(value: unknown): value is QueuePauseOptions {
    return !!value
        && typeof value === 'object'
        && ('durationHours' in value || 'until' in value);
}

function getActiveProcessIds(tasks: any[]): string[] {
    return tasks.map((task: any) => task.processId ?? toQueueProcessId(task.id));
}

/**
 * True on pointer/desktop devices (mouse/trackpad with hover). Gates the
 * hover-to-float peek so touch devices keep the existing drawer behavior.
 * Defaults to true when matchMedia is unavailable (SSR / jsdom).
 */
function hasFinePointerDevice(): boolean {
    try {
        if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
        return window.matchMedia('(hover: hover) and (pointer: fine)').matches;
    } catch {
        return true;
    }
}

function getActivityLeftPanelWidthStorageKey(workspaceId: string): string {
    return `activity-left-panel-width-${workspaceId}`;
}

function getActivityListCollapsedStorageKey(workspaceId: string): string {
    return `activity-list-collapsed-${workspaceId}`;
}

function loadActivityListCollapsed(storageKey: string): boolean {
    try { return localStorage.getItem(storageKey) === 'true'; } catch { return false; }
}

export function RepoChatTab({ workspaceId, sourceSelectionId, mode, layout, detailContainer, detailActive, onActivateDetail, railShortcutContainer, railScopeLabel, dockStatusFooter, renderList, renderUnreadRail, detailOverride, refreshList, refreshGit, sidebarOwnerAvailable = true }: RepoChatTabProps) {
    const routeId = sourceSelectionId ?? workspaceId;
    const { state: queueState, dispatch: queueDispatch } = useQueue();

    // Per-clone client (AC-07): the Activity tab's conversation LIST + queue +
    // group-pins + forEach/mapReduce + pause/resume all load from THIS clone's
    // server. A local clone resolves to the default origin (unchanged).
    const cloneClient = useCocClient(routeId);

    // Seed from per-workspace caches so revisiting a repo renders the sidebar
    // instantly while the freshness fetch runs in the background.
    const source = workspaceReadSource(cloneClient);
    const unresolvedRemote = !sidebarOwnerAvailable || !!parseRemoteCloneKey(routeId) && !cloneClient.options?.baseUrl;
    const matchesSource = (recordSource?: string) => !unresolvedRemote && (recordSource
        ? recordSource === source : !cloneClient.options?.baseUrl);
    const cacheKey = workspaceReadCacheKey(workspaceId, source);
    const historyCache = queueState.repoHistoryMap?.[cacheKey];
    const queueCache = queueState.repoQueueMap[cacheKey];
    const cachedHistory = matchesSource(historyCache?.source) ? historyCache : undefined;
    const cachedQueue = matchesSource(queueCache?.taskDataSource) ? queueCache : undefined;

    const [running, setRunning] = useState<any[]>(cachedQueue?.running ?? []);
    const [queued, setQueued] = useState<any[]>(cachedQueue?.queued ?? []);
    const [history, setHistory] = useState<ProcessHistoryItem[]>(
        (cachedHistory?.items as ProcessHistoryItem[]) ?? [],
    );
    const [forEachRuns, setForEachRuns] = useState<ForEachRunSummary[]>([]);
    const [mapReduceRuns, setMapReduceRuns] = useState<MapReduceRunSummary[]>([]);
    const [groupPins, setGroupPins] = useState<ProcessGroupPin[]>([]);
    // A drag-reordered Pinned section waiting for the server to catch up. Fetch
    // results pass through it so a stale snapshot can't flash the old order back.
    const pendingPinOrderRef = useRef<PendingPinOrder | null>(null);
    const toast = useContext(ToastContext);
    const [loading, setLoading] = useState(!cachedHistory && !cachedQueue);
    const [hasMore, setHasMore] = useState<boolean>(cachedHistory?.hasMore ?? false);
    const [loadingMore, setLoadingMore] = useState(false);
    const [now, setNow] = useState(Date.now());
    const [isPaused, setIsPaused] = useState(false);
    const [pausedUntil, setPausedUntil] = useState<number | string | undefined>();
    const [pauseSource, setPauseSource] = useState<'manual' | 'quota' | undefined>();
    const [isPauseResumeLoading, setIsPauseResumeLoading] = useState(false);
    const [isRepoGateReleaseLoading, setIsRepoGateReleaseLoading] = useState(false);
    const [isAutopilotPaused, setIsAutopilotPaused] = useState(false);
    const [autopilotPausedUntil, setAutopilotPausedUntil] = useState<number | string | undefined>();
    const [autopilotPauseSource, setAutopilotPauseSource] = useState<'manual' | 'quota' | undefined>();
    const [isAutopilotPauseLoading, setIsAutopilotPauseLoading] = useState(false);
    const [taskDelayMinutes, setTaskDelayMinutes] = useState<number | undefined>();
    const [taskDelayUntil, setTaskDelayUntil] = useState<number | undefined>();
    const [autopilotTaskDelayMinutes, setAutopilotTaskDelayMinutes] = useState<number | undefined>();
    const [autopilotTaskDelayUntil, setAutopilotTaskDelayUntil] = useState<number | undefined>();
    const [isRefreshing, setIsRefreshing] = useState(false);
    const [pauseReason, setPauseReason] = useState<{ taskId: string; displayName: string; failedAt: string } | undefined>();

    // Server-side search state
    const [searchQuery, setSearchQuery] = useState('');
    const {
        results: rawSearchResults,
        total: searchTotal,
        loading: searchLoading,
        hasMore: searchHasMore,
        loadMore: searchLoadMore,
        loadingMore: searchLoadingMore,
    } = useProcessSearch(searchQuery, { workspace: workspaceId, ...(mode === 'chats' ? { typeFilter: 'chat' } : {}) });
    const searchResults = useMemo(
        () => searchQuery.length >= 2 ? adaptSearchResults(rawSearchResults) : null,
        [rawSearchResults, searchQuery],
    );

    const handleSearchQueryChange = useCallback((query: string) => {
        setSearchQuery(query);
    }, []);

    const { state: appState, dispatch: appDispatch } = useApp();
    const { refreshUnseenCounts } = useRepos();
    // Route navigation and inline openers share one server-qualified selection.
    // Mirroring it under the bare workspace id can retain a child when Back
    // reapplies an unchanged route, and conflates equal ids on different hosts.
    const selectedTaskId = queueState.selectedTaskIdByRepo[routeId] ?? null;
    const { isMobile, isTablet } = useBreakpoint();
    const activityLeftPanelWidthStorageKey = getActivityLeftPanelWidthStorageKey(workspaceId);
    const activityListCollapsedStorageKey = getActivityListCollapsedStorageKey(workspaceId);
    const { width: leftPanelWidth, isDragging, handleMouseDown, handleTouchStart } = useResizablePanel({
        initialWidth: isTablet ? 256 : 320,
        minWidth: 160,
        maxWidth: 600,
        storageKey: activityLeftPanelWidthStorageKey,
    });
    // On the mobile split-workspace path the shell owns the full-screen detail
    // push, so every existing `setMobileShowDetail` call site has to drive the
    // shell instead of this component's own branch. Wrapping the setter keeps
    // that to one place: outside the mobile Workspace panel the context is null
    // and this is exactly the plain `useState` it has always been (AC-02).
    const mobileWorkspacePane = useMobileWorkspacePane();
    const [ownMobileShowDetail, setOwnMobileShowDetail] = useState(false);
    const mobileShowDetail = mobileWorkspacePane ? mobileWorkspacePane.detailOpen : ownMobileShowDetail;
    const setMobileWorkspaceDetailOpen = mobileWorkspacePane?.setDetailOpen;
    const setMobileShowDetail = useCallback(
        (open: boolean) => {
            setOwnMobileShowDetail(open);
            setMobileWorkspaceDetailOpen?.(open);
        },
        [setMobileWorkspaceDetailOpen],
    );
    const [listCollapsed, setListCollapsed] = useState<boolean>(() => {
        return loadActivityListCollapsed(activityListCollapsedStorageKey);
    });
    useEffect(() => {
        setListCollapsed(loadActivityListCollapsed(activityListCollapsedStorageKey));
    }, [activityListCollapsedStorageKey]);
    const toggleListCollapsed = useCallback((collapsed: boolean) => {
        setListCollapsed(collapsed);
        try { localStorage.setItem(activityListCollapsedStorageKey, collapsed ? 'true' : 'false'); } catch { /* ignore */ }
    }, [activityListCollapsedStorageKey]);
    const listContainerRef = useRef<HTMLDivElement | null>(null);
    const detailContainerRef = useRef<HTMLDivElement | null>(null);
    const peekPanelRef = useRef<HTMLDivElement | null>(null);
    // Hover-to-float peek: only on pointer/desktop devices while the list is
    // collapsed. This is a temporary overlay layer — it never persists state.
    const [hasFinePointer] = useState(hasFinePointerDevice);
    const hoverPeek = useHoverPeek({
        enabled: !isMobile && listCollapsed && hasFinePointer,
        panelRef: peekPanelRef,
        scopeKey: `${routeId}:${source}:${workspaceId}`,
    });
    // Drive a one-shot slide-in once the peek mounts (matches the ~200ms drawer timing).
    const [peekVisible, setPeekVisible] = useState(false);
    useEffect(() => {
        if (!hoverPeek.isOpen) {
            setPeekVisible(false);
            return;
        }
        const raf = requestAnimationFrame(() => setPeekVisible(true));
        return () => cancelAnimationFrame(raf);
    }, [hoverPeek.isOpen]);
    // Ref to signal that mobileShowDetail=true was set intentionally for the new-chat flow,
    // so the selectedTaskId=null reset effect does not immediately clear it.
    const mobileNewChatRef = useRef(false);

    const repoQueue = cachedQueue;
    const fetchGenerationRef = useRef(0);
    const historyGenerationRef = useRef(0);
    const ownerKey = `${routeId}:${source}:${workspaceId}:${unresolvedRemote}`;
    const ownerRef = useRef(ownerKey);
    if (ownerRef.current !== ownerKey) {
        ownerRef.current = ownerKey;
        fetchGenerationRef.current++;
        historyGenerationRef.current++;
    }
    const liveRef = useRef({ queue: repoQueue });
    liveRef.current = { queue: repoQueue };
    const pinnedRefreshRef = useRef<(() => Promise<void>) | null>(null);
    const registerPinnedRefresh = useCallback((refresh: (() => Promise<void>) | null) => {
        pinnedRefreshRef.current = refresh;
    }, []);

    /** Match a task against selectedTaskId which may be a processId (queue_xxx). */
    function findBySelectedId(tasks: any[], selectedId: string): any | undefined {
        return tasks.find((t: any) =>
            t.id === selectedId ||
            t.processId === selectedId ||
            (!isQueueProcessId(t.id) && toQueueProcessId(t.id) === selectedId)
        );
    }

    // Track the selected task object for detail pane routing
    const [selectedTask, setSelectedTask] = useState<any>(null);
    const selectedTaskRef = useRef<any>(null);

    const withPendingChatStamps = useCallback((items: ProcessHistoryItem[]): ProcessHistoryItem[] => {
        const pending = pendingPinOrderRef.current;
        if (!pending || pending.workspaceId !== workspaceId || pending.chats.size === 0) return items;
        const result = applyPendingChatStamps(items, pending.chats);
        if (result.settled && pending.confirmed) pending.chats = new Map();
        return result.items;
    }, [workspaceId]);

    const withPendingGroupStamps = useCallback((pins: ProcessGroupPin[]): ProcessGroupPin[] => {
        const pending = pendingPinOrderRef.current;
        if (!pending || pending.workspaceId !== workspaceId || pending.groups.size === 0) return pins;
        const result = applyPendingGroupStamps(pins, pending.groups);
        if (result.settled && pending.confirmed) pending.groups = new Map();
        return result.pins;
    }, [workspaceId]);

    const fetchHistory = useCallback(async (offset = 0) => {
        if (unresolvedRemote) return;
        const request = ++historyGenerationRef.current;
        try {
            const data = await cloneClient.workspaces.history(workspaceId, { limit: 100, offset });
            if (request !== historyGenerationRef.current || ownerRef.current !== ownerKey) return;
            const items = withPendingChatStamps(data.history as ProcessHistoryItem[]);
            const nextHasMore = data.hasMore ?? false;
            if (offset === 0) {
                setHistory(items);
                queueDispatch({ type: 'REPO_HISTORY_UPDATED', repoId: workspaceId, source, items, hasMore: nextHasMore });
            } else {
                setHistory(prev => {
                    const merged = [...prev, ...items];
                    queueDispatch({ type: 'REPO_HISTORY_UPDATED', repoId: workspaceId, source, items: merged, hasMore: nextHasMore });
                    return merged;
                });
            }
            setHasMore(nextHasMore);
        } catch { /* Keep the last successful history snapshot. Manual refresh reports errors below. */ }
    }, [workspaceId, queueDispatch, cloneClient, withPendingChatStamps, ownerKey, source, unresolvedRemote]);

    useEffect(() => () => { fetchGenerationRef.current++; historyGenerationRef.current++; }, []);
    useEffect(() => () => readWorkspaceQueue.invalidate(cloneClient, workspaceId), [cloneClient, workspaceId]);
    const fetchQueueAndHistory = useCallback(async (refresh = false, reportErrors = false) => {
        // In container mode, skip fetch if agent hasn't been resolved yet —
        // the effect will re-fire once currentAgentId is set.
        if (isContainerMode() && !appState.currentAgentId) {
            if (reportErrors) { throw new Error('The sidebar owner is not resolved yet.'); }
            return;
        }
        if (unresolvedRemote) {
            setLoading(false);
            if (reportErrors) throw new Error('The owning server is unavailable.');
            return;
        }
        const generation = ++fetchGenerationRef.current;
        const historyGeneration = ++historyGenerationRef.current;
        const live = liveRef.current;
        const errors: unknown[] = [];
        const failed = (error: unknown) => { errors.push(error); return null; };
        try {
            const client = cloneClient;
            const groupPinsRequest = typeof client.processes.listGroupPins === 'function'
                ? client.processes.listGroupPins(workspaceId).catch(failed)
                : Promise.resolve(null);
            const [queueData, historyData, forEachData, mapReduceData, groupPinsData] = await Promise.all([
                readWorkspaceQueue(client, workspaceId, refresh).catch(failed),
                client.workspaces.history(workspaceId, { limit: 100, offset: 0 }).catch(failed),
                isForEachEnabled() ? client.forEach.list(workspaceId).catch(failed) : Promise.resolve(null),
                isMapReduceEnabled() ? client.mapReduce.list(workspaceId).catch(failed) : Promise.resolve(null),
                groupPinsRequest,
            ]);
            if (generation !== fetchGenerationRef.current || ownerRef.current !== ownerKey) return;
            // Each live snapshot takes precedence over reads admitted before it.
            // Only update queue/pause state when the queue fetch actually succeeded —
            // a transient network error must not clear the running list out from under
            // the user (this was the "no tasks in queue" flash on rapid repo switches).
            if (queueData) {
                queueDispatch({
                    type: 'REPO_QUEUE_UPDATED',
                    repoId: workspaceId,
                    source: workspaceReadSource(client),
                    expectedRevision: live.queue?.taskRevision ?? 0,
                    queue: queueData,
                });
            }

            if (historyData && historyGeneration === historyGenerationRef.current) {
                const items = withPendingChatStamps((historyData.history as ProcessHistoryItem[]) || []);
                const nextHasMore = historyData.hasMore ?? false;
                setHistory(items);
                setHasMore(nextHasMore);
                queueDispatch({
                    type: 'REPO_HISTORY_UPDATED',
                    repoId: workspaceId,
                    source,
                    items,
                    hasMore: nextHasMore,
                });
            }

            if (isForEachEnabled() && forEachData) {
                setForEachRuns(Array.isArray(forEachData) ? forEachData : []);
            } else if (!isForEachEnabled()) {
                setForEachRuns([]);
            }
            if (isMapReduceEnabled() && mapReduceData) {
                setMapReduceRuns(Array.isArray(mapReduceData) ? mapReduceData : []);
            } else if (!isMapReduceEnabled()) {
                setMapReduceRuns([]);
            }
            if (groupPinsData) {
                setGroupPins(withPendingGroupStamps(Array.isArray(groupPinsData.pins) ? groupPinsData.pins : []));
            }
        } catch (error) {
            errors.push(error);
            // Keep the last successful snapshot if a reader fails.
        }
        setLoading(false);
        if (!reportErrors && errors.length) console.warn('Could not refresh sidebar data', ...errors);
        if (reportErrors && errors.length) throw new Error(errors.map(error => error instanceof Error ? error.message : String(error)).join('; '));
    }, [workspaceId, queueDispatch, appState.currentAgentId, cloneClient, withPendingChatStamps, withPendingGroupStamps, unresolvedRemote, ownerKey, source]);

    const fetchQueue = fetchQueueAndHistory;

    useEffect(() => {
        if (unresolvedRemote) return;
        const baseUrl = cloneClient.options?.baseUrl || undefined;
        const eventName = baseUrl ? 'coc-remote-ws-connect' : 'coc-local-ws-connect';
        const onConnect = (event: Event) => {
            if ((event as CustomEvent).detail?.baseUrl !== baseUrl) return;
            // A new socket has no replay. Force a fresh read even if an earlier
            // request is still pending; the shared reader supersedes that result.
            void fetchQueue(true);
        };
        window.addEventListener(eventName, onConnect);
        return () => window.removeEventListener(eventName, onConnect);
    }, [cloneClient, unresolvedRemote, fetchQueue]);

    const handleLoadMore = useCallback(async () => {
        setLoadingMore(true);
        try {
            await fetchHistory(history.length);
        } finally {
            setLoadingMore(false);
        }
    }, [fetchHistory, history.length]);

    useEffect(() => {
        // Only show a loading spinner when we have nothing cached for this repo.
        // If a cache hit seeded `history`/`running`, fetch silently in the
        // background so the user never sees a flash of "loading…" on revisit.
        setGroupPins([]);
        pendingPinOrderRef.current = null;
        const hasCachedQueue = !!cachedQueue;
        const hasCachedHistory = !!cachedHistory;
        setRunning(cachedQueue?.running ?? []);
        setQueued(cachedQueue?.queued ?? []);
        setHistory((cachedHistory?.items as ProcessHistoryItem[]) ?? []);
        setHasMore(cachedHistory?.hasMore ?? false);
        if (!hasCachedQueue && !hasCachedHistory && !unresolvedRemote) {
            setLoading(true);
        }
        fetchQueue();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [workspaceId, fetchQueue]);

    // Refresh queue when a Ralph session completes (fired by App.tsx WS handler)
    useEffect(() => {
        const handler = (e: Event) => {
            const detail = (e as CustomEvent).detail;
            if (!detail?.repoId || detail.repoId === workspaceId) {
                fetchQueue();
                // A stopped awaiting-input session resets its asking process's
                // ralph.phase; refetch so the attention marker clears.
                fetchHistory();
            }
        };
        window.addEventListener('ralph-session-complete', handler);
        return () => window.removeEventListener('ralph-session-complete', handler);
    }, [workspaceId, fetchQueue, fetchHistory]);

    // A Ralph session paused on RALPH_NEEDS_INPUT: the server marked the asking
    // process `ralph.phase = 'awaiting-input'`, so refetch history to show the
    // attention marker on the session row.
    useEffect(() => {
        const handler = (e: Event) => {
            const detail = (e as CustomEvent).detail;
            if (!detail?.repoId || detail.repoId === workspaceId) {
                fetchHistory();
            }
        };
        window.addEventListener('ralph-session-awaiting-input', handler);
        return () => window.removeEventListener('ralph-session-awaiting-input', handler);
    }, [workspaceId, fetchHistory]);

    // Track active (running + queued) process IDs to detect departures and arrivals
    const prevActiveIdsRef = useRef<string[]>([]);

    // Apply per-repo WS updates
    useEffect(() => {
        if (!repoQueue) return;
        setRunning(repoQueue.running);
        setQueued(repoQueue.queued);

        const activeProcessIds = [
            ...getActiveProcessIds(repoQueue.running),
            ...getActiveProcessIds(repoQueue.queued),
        ];
        const activeProcessIdSet = new Set(activeProcessIds);
        setHistory(prev => {
            const next = prev.filter((task: any) => !activeProcessIdSet.has(task.id));
            return next.length === prev.length ? prev : next;
        });

        // Detect task departures or arrivals and refetch history.
        // Departure: a previously-active process disappeared (task completed/failed).
        // Arrival: a process already in local history became active again (follow-up re-queue).
        const currIds = activeProcessIds;
        const prevIds = prevActiveIdsRef.current;
        const hasDeparture = prevIds.some(id => !activeProcessIdSet.has(id));
        const historyIds = new Set(history.map((t: any) => t.id));
        const hasArrivalFromHistory = currIds.some(id => !prevIds.includes(id) && historyIds.has(id));
        prevActiveIdsRef.current = currIds;

        if (hasDeparture || hasArrivalFromHistory) {
            fetchHistory();
        }

        if (repoQueue?.stats?.isPaused !== undefined) {
            setIsPaused(repoQueue.stats.isPaused);
            setPausedUntil(repoQueue.stats.pausedUntil);
            setPauseSource(repoQueue.stats.pauseSource);
            setPauseReason(repoQueue.stats.pauseReason);
        }
        if (repoQueue?.stats?.isAutopilotPaused !== undefined) {
            setIsAutopilotPaused(repoQueue.stats.isAutopilotPaused);
            setAutopilotPausedUntil(repoQueue.stats.autopilotPausedUntil);
            setAutopilotPauseSource(repoQueue.stats.autopilotPauseSource);
        }
        setTaskDelayMinutes(repoQueue?.stats?.taskDelayMinutes);
        setTaskDelayUntil(repoQueue?.stats?.taskDelayUntil);
        setAutopilotTaskDelayMinutes(repoQueue?.stats?.autopilotTaskDelayMinutes);
        setAutopilotTaskDelayUntil(repoQueue?.stats?.autopilotTaskDelayUntil);
        setLoading(false);
    }, [repoQueue, history, fetchHistory]);

    // Merge title / customTitle / lastMessagePreview updates from process-updated
    // WS events into history items so the sidebar reflects renames and new turn
    // previews without a refetch.
    useEffect(() => {
        if (cloneClient.options?.baseUrl || unresolvedRemote || !history.length || !appState.processes.length) return;
        setHistory(prev => {
            let changed = false;
            const next = prev.map((item: any) => {
                const proc: any = appState.processes.find((p: any) => p.id === item.id);
                if (!proc) return item;
                const patch: any = {};
                if (proc.title !== undefined && proc.title !== item.title) patch.title = proc.title;
                if (proc.customTitle !== undefined && proc.customTitle !== item.customTitle) patch.customTitle = proc.customTitle;
                if (proc.lastMessagePreview !== undefined && proc.lastMessagePreview !== item.lastMessagePreview) patch.lastMessagePreview = proc.lastMessagePreview;
                if (Object.keys(patch).length === 0) return item;
                // Recompute displayName so downstream consumers stay consistent.
                if (patch.customTitle !== undefined || patch.title !== undefined) {
                    patch.displayName = patch.customTitle ?? item.customTitle ?? patch.title ?? item.title ?? item.displayName;
                }
                changed = true;
                return { ...item, ...patch };
            });
            return changed ? next : prev;
        });
    }, [appState.processes, history]); // eslint-disable-line react-hooks/exhaustive-deps

    // Clear selection if the selected task is no longer reachable.
    // Tasks from deep-links may not appear in the paginated history list,
    // so we verify via the API before clearing.
    useEffect(() => {
        if (!selectedTaskId || loading || unresolvedRemote) return;
        const allTasks = [...running, ...queued, ...history];
        if (findBySelectedId(allTasks, selectedTaskId)) return;

        let cancelled = false;
        // selectedTaskId is always a processId; probe /processes/ first, fall back to /queue/
        const probeProcess = cloneClient.processes.get(selectedTaskId, { exclude: 'conversation' })
            .then((data: any) => {
                if (cancelled) return;
                if (data?.process) return; // found
                // Not found as process — try queue with derived bare taskId
                const bareId = isQueueProcessId(selectedTaskId) ? toTaskId(selectedTaskId) : selectedTaskId;
                return cloneClient.queue.getTask(bareId).then((qData: any) => {
                    if (cancelled) return;
                    if (!qData?.task) throw new Error('not found');
                });
            })
            .catch(() => {
                if (cancelled) return;
                // An explicit URL is the requested identity even if the owner
                // cannot find it. Keep ChatDetail mounted to show its read error.
                const routePrefix = '#repos/' + encodeURIComponent(routeId) + '/';
                if (location.hash.startsWith(routePrefix)
                    && (parseActivityDeepLink(location.hash) ?? parseTasksDeepLink(location.hash)) === selectedTaskId) return;
                queueDispatch({ type: 'SELECT_QUEUE_TASK', id: null, repoId: routeId });
                setSelectedTask(null);
                selectedTaskRef.current = null;
                const activityBase = '#repos/' + encodeURIComponent(routeId) + '/activity';
                if (location.hash.startsWith(activityBase + '/')) {
                    location.hash = activityBase;
                }
            });
        void probeProcess;
        return () => { cancelled = true; };
    }, [selectedTaskId, running, queued, history, loading, unresolvedRemote, queueDispatch, workspaceId, routeId, cloneClient]);

    // Update selectedTask when lists change
    useEffect(() => {
        if (!selectedTaskId) {
            setSelectedTask(null);
            selectedTaskRef.current = null;
            return;
        }
        const allTasks = [...running, ...queued, ...history];
        const found = findBySelectedId(allTasks, selectedTaskId) || null;
        setSelectedTask(found);
        selectedTaskRef.current = found;
    }, [selectedTaskId, running, queued, history]);

    // Sync mobile detail view with selectedTaskId (handles deep links, back-button, page refresh)
    useEffect(() => {
        if (!selectedTaskId) {
            if (mobileNewChatRef.current) {
                mobileNewChatRef.current = false;
                return;
            }
            setMobileShowDetail(false);
        } else if (isMobile) {
            setMobileShowDetail(true);
        }
    }, [selectedTaskId, isMobile]);

    // Track unseen activity for completed tasks
    const { unseenProcessIds, markSeen: rawMarkSeen, markAllSeen: rawMarkAllSeen, markTasksSeen: rawMarkTasksSeen, markUnseen: rawMarkUnseen } = useUnseenChat(workspaceId, history, selectedTaskId);

    /**
     * Set of process IDs that currently have one or more pending ask-user questions
     * (i.e. the AI is waiting for user input). Derived from the global process index,
     * which is seeded from `/api/processes/summaries` on bootstrap and kept fresh by
     * `process-updated` WebSocket events. Falls back to `running` task entries that
     * carry a `pendingAskUserCount` from the /api/queue response so the indicator is
     * correct even if the process index has not arrived yet.
     */
    const awaitingInputProcessIds = useMemo(() => {
        const ids = new Set<string>();
        const procs = !cloneClient.options?.baseUrl && !unresolvedRemote && Array.isArray(appState.processes) ? appState.processes : [];
        for (const proc of procs) {
            if (proc && typeof proc.pendingAskUserCount === 'number' && proc.pendingAskUserCount > 0) {
                ids.add(proc.id);
            }
        }
        for (const task of running) {
            const count = typeof task?.pendingAskUserCount === 'number' ? task.pendingAskUserCount : 0;
            if (count > 0) {
                if (task.processId) ids.add(task.processId);
                if (task.id) ids.add(task.id);
            }
        }
        return ids;
    }, [appState.processes, running, cloneClient, unresolvedRemote]);
    const { markReadByProcessId } = useNotifications();

    // Chat-list feed: bucket a mid-`/compact` conversation into RUNNING TASKS.
    //
    // When a user runs `/compact` on an already-completed conversation, the
    // compact route flips the process-store status to `running` +
    // `metadata.compaction.state='running'` (restoring the prior terminal status
    // on settle) and broadcasts `process-updated`. That conversation finished
    // long ago, so it is NOT in the in-memory task queue that feeds the `running`
    // bucket — without this merge it stays in `history` and renders under
    // COMPLETED TASKS the whole time. Scope the process index to THIS workspace
    // (it is the global index) so a compaction in another workspace never
    // surfaces here, then let the pure, provider-agnostic helper promote matching
    // rows into `running` (and out of `history`). Returns the same references
    // when nothing is compacting, so the ChatListPane props stay stable.
    const workspaceProcesses = useMemo(
        () => (!cloneClient.options?.baseUrl && !unresolvedRemote && Array.isArray(appState.processes) ? appState.processes : [])
            .filter((p: any) => p?.workspaceId === workspaceId),
        [appState.processes, workspaceId, cloneClient, unresolvedRemote],
    );
    const { running: mergedRunning, history: mergedHistory } = useMemo(
        () => mergeCompactingConversations({ running, history, processes: workspaceProcesses as any }),
        [running, history, workspaceProcesses],
    );

    // On settle, pull the restored terminal row back into history. The
    // terminal-only history endpoint excludes a `running` process, so a reload
    // mid-compaction (or a compaction that started in another tab) leaves the
    // conversation absent from local `history` and shown only via a synthesized
    // running row. When it settles it is no longer promoted into `running`, so
    // without a refetch it would vanish entirely — refetch history so the
    // now-terminal row reappears under COMPLETED. Idempotent (and cheap) for the
    // common case where the row was already in local history.
    const prevCompactingIdsRef = useRef<Set<string>>(new Set());
    useEffect(() => {
        const current = new Set<string>();
        for (const proc of workspaceProcesses as any[]) {
            if (isCompactingProcess(proc)) current.add(proc.id);
        }
        let settled = false;
        for (const id of prevCompactingIdsRef.current) {
            if (!current.has(id)) { settled = true; break; }
        }
        prevCompactingIdsRef.current = current;
        if (settled) fetchHistory();
    }, [workspaceProcesses, fetchHistory]);

    // Wrap seen-state mutations to refresh badge counts after debounced API flush
    const scheduleUnseenRefresh = useCallback(() => {
        setTimeout(() => refreshUnseenCounts([workspaceId]), 300);
    }, [refreshUnseenCounts, workspaceId]);

    // Only refresh the workspace-scoped unseen count when the seen-state
    // actually changed. Reopening an already-seen conversation (a warm A→B→A
    // switch) no-ops the raw mark, so we skip the redundant `count` round-trip.
    const markSeen = useCallback((processId: string) => {
        if (rawMarkSeen(processId)) scheduleUnseenRefresh();
    }, [rawMarkSeen, scheduleUnseenRefresh]);

    const markAllSeen = useCallback(() => {
        if (rawMarkAllSeen()) scheduleUnseenRefresh();
    }, [rawMarkAllSeen, scheduleUnseenRefresh]);

    const markTasksSeen = useCallback((tasks: any[]) => {
        if (rawMarkTasksSeen(tasks)) scheduleUnseenRefresh();
    }, [rawMarkTasksSeen, scheduleUnseenRefresh]);

    const markUnseen = useCallback((processId: string) => {
        if (rawMarkUnseen(processId)) scheduleUnseenRefresh();
    }, [rawMarkUnseen, scheduleUnseenRefresh]);
    // Activity-specific selectTask: chat tasks stay inline instead of navigating away
    const selectTask = useCallback((id: string, task?: any) => {
        if (task?.type === TaskDefs.runWorkflow.kind && !task?.payload?.workItemId && !task?.workItemId) {
            location.hash = queueJobHash(routeId, task);
            return;
        }
        // Derive processId for seen-state, notifications, and URL
        const processId = isQueueProcessId(id) ? id : (task?.processId ?? toQueueProcessId(id));
        if (selectedTaskId === processId) {
            markSeen(processId);
            markReadByProcessId(processId);
            queueDispatch({ type: 'REFRESH_SELECTED_QUEUE_TASK' });
            if (isMobile) setMobileShowDetail(true);
            return;
        }
        markSeen(processId);
        markReadByProcessId(processId);
        queueDispatch({ type: 'SELECT_QUEUE_TASK', id: processId, repoId: routeId });
        setSelectedTask(task || null);
        selectedTaskRef.current = task || null;
        // Commit the mobile detail-pane state BEFORE updating location.hash.
        // The hash change triggers the Router's synchronous useLayoutEffect which
        // re-dispatches SELECT_QUEUE_TASK — if mobileShowDetail isn't already true
        // by then, an intermediate render shows the list with a "selected" highlight
        // instead of navigating to the detail pane (requiring a second tap).
        if (isMobile) setMobileShowDetail(true);
        // Use the canonical path segment matching `mode` so the Router doesn't
        // fire a legacy /activity/ → /chats/ redirect (location.replace), which
        // causes an extra hashchange + render cycle visible as a one-frame blink.
        const tabSegment = mode === 'tasks' ? 'tasks' : mode === 'chats' ? 'chats' : 'activity';
        location.hash = queueJobHash(routeId, { ...task, id, processId }, tabSegment);
    }, [queueDispatch, workspaceId, routeId, isMobile, selectedTaskId, markSeen, markReadByProcessId, mode]);

    // Selecting a conversation from the floating peek opens it in the main pane
    // and collapses the list back to the rail — without persisting (AC-05).
    const handlePeekSelectTask = useCallback((id: string, task?: any) => {
        selectTask(id, task);
        hoverPeek.close();
    }, [selectTask, hoverPeek]);

    // The collapsed-rail Sentinel shortcut opens through the same selection path
    // as a list click, leaving the rail collapsed.
    const handleOpenRailShortcut = useCallback((task: any) => {
        onActivateDetail?.();
        selectTask(task.id, task);
    }, [onActivateDetail, selectTask]);

    // The collapsed rail's Running/Queued Open job uses the same path, so the
    // owning route's selection (clone-qualified included) follows the click.
    const setRailJobOpener = useContext(RailJobOpenerContext);
    const railOpenRef = useRef(handleOpenRailShortcut);
    railOpenRef.current = handleOpenRailShortcut;
    useEffect(() => {
        if (!setRailJobOpener || layout !== 'split-workspace') return;
        const opener: RailJobOpener = { routeId, open: job => railOpenRef.current(job) };
        setRailJobOpener(opener);
        return () => setRailJobOpener(current => (current === opener ? null : current));
    }, [setRailJobOpener, layout, routeId]);

    // Auto-dismiss notification when a deep-linked task is viewed via hash URL
    useEffect(() => {
        if (!selectedTaskId) return;
        markReadByProcessId(selectedTaskId);
    }, [selectedTaskId, markReadByProcessId]);

    // Scroll selected task card into view
    useEffect(() => {
        if (!selectedTaskId) return;
        const timer = setTimeout(() => {
            let el = document.querySelector(`[data-task-id="${CSS.escape(selectedTaskId)}"]`);
            // Fallback: selectedTaskId is processId but card has bare taskId
            if (!el && isQueueProcessId(selectedTaskId)) {
                el = document.querySelector(`[data-task-id="${CSS.escape(toTaskId(selectedTaskId))}"]`);
            }
            el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }, 100);
        return () => clearTimeout(timer);
    }, [selectedTaskId]);

    // Live timer for running tasks and active queue deadlines.
    const hasActive = useMemo(
        () => running.length > 0
            || (isPaused && pausedUntil !== undefined)
            || (isAutopilotPaused && autopilotPausedUntil !== undefined)
            || (taskDelayUntil !== undefined && taskDelayUntil > now)
            || (autopilotTaskDelayUntil !== undefined && autopilotTaskDelayUntil > now),
        [autopilotPausedUntil, autopilotTaskDelayUntil, isAutopilotPaused, isPaused, now, pausedUntil, running, taskDelayUntil],
    );
    useEffect(() => {
        if (!hasActive) return;
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [hasActive]);

    async function handlePauseResume(options?: QueuePauseOptions) {
        setIsPauseResumeLoading(true);
        try {
            if (isPaused) {
                await cloneClient.queue.resume({ repoId: workspaceId });
            } else {
                await cloneClient.queue.pause({ repoId: workspaceId }, isQueuePauseOptions(options) ? options : undefined);
            }
            await fetchQueue(true);
        } finally {
            setIsPauseResumeLoading(false);
        }
    }

    async function handleReleaseRepoGate() {
        setIsRepoGateReleaseLoading(true);
        try {
            await cloneClient.queue.releaseRepoGate({ repoId: workspaceId });
            await fetchQueue(true);
        } finally {
            setIsRepoGateReleaseLoading(false);
        }
    }

    async function handlePauseResumeAutopilot(options?: QueuePauseOptions) {
        setIsAutopilotPauseLoading(true);
        try {
            if (isAutopilotPaused) {
                await cloneClient.queue.resumeAutopilot({ repoId: workspaceId });
            } else {
                await cloneClient.queue.pauseAutopilot({ repoId: workspaceId }, isQueuePauseOptions(options) ? options : undefined);
            }
            await fetchQueue(true);
        } finally {
            setIsAutopilotPauseLoading(false);
        }
    }

    async function handleSetTaskDelay(scope: 'all' | 'autopilot', delayMinutes: number | null) {
        await cloneClient.queue.setTaskDelay(
            { scope, delayMinutes },
            { repoId: workspaceId },
        );
        await fetchQueue(true);
    }

    async function handleSkipTaskDelay(scope: 'all' | 'autopilot') {
        await cloneClient.queue.skipTaskDelay(scope, { repoId: workspaceId });
        await fetchQueue(true);
    }

    const refreshFlightRef = useRef(false);
    const handleRefresh = useCallback(async () => {
        if (refreshFlightRef.current) return;
        refreshFlightRef.current = true;
        const owner = ownerKey;
        setIsRefreshing(true);
        try {
            const results = await Promise.allSettled([
                fetchQueue(true, true),
                pinnedRefreshRef.current?.(),
                refreshList?.(),
                refreshGit?.(),
            ]);
            if (ownerRef.current !== owner) return;
            const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
            if (errors.length) toast?.addToast(`Could not refresh sidebar: ${errors.map(result => result.reason?.message ?? String(result.reason)).join('; ')}`, 'error');
        } finally {
            refreshFlightRef.current = false;
            setIsRefreshing(false);
        }
    }, [fetchQueue, refreshList, refreshGit, ownerKey, toast]);

    const handleSetGroupPin = useCallback(async (type: ProcessGroupPinType, groupId: string, pinned: boolean) => {
        const previousPins = groupPins;
        const nextPinnedAt = new Date().toISOString();
        setGroupPins(prev => {
            const remaining = prev.filter(pin => !(pin.type === type && pin.groupId === groupId));
            return pinned ? [{ type, groupId, pinnedAt: nextPinnedAt }, ...remaining] : remaining;
        });
        try {
            const result = await cloneClient.processes.pinGroup(workspaceId, type, groupId, pinned);
            setGroupPins(prev => {
                const remaining = prev.filter(pin => !(pin.type === type && pin.groupId === groupId));
                return result.pin ? [result.pin, ...remaining] : remaining;
            });
        } catch {
            setGroupPins(previousPins);
        }
    }, [groupPins, workspaceId, cloneClient]);

    /**
     * Save a drag-reordered Pinned section. Pin time is the sort key, so the
     * new order renders at once by restamping chats and group pins locally
     * with the server's `now - i` scheme; the server's stamps replace them on
     * success, and a failure puts the old stamps back.
     */
    const handleReorderPins = useCallback(async (entries: PinOrderEntry[]) => {
        const previousChatStamps = new Map(history.map(item => [item.id, item.pinnedAt]));
        const previousPins = groupPins;
        const pending = stampPinOrder(workspaceId, entries, Date.now());
        pendingPinOrderRef.current = pending;
        setHistory(prev => applyPendingChatStamps(prev, pending.chats).items);
        setGroupPins(prev => applyPendingGroupStamps(prev, pending.groups).pins);
        try {
            const result = await setPinOrder(workspaceId, entries);
            if (pendingPinOrderRef.current !== pending) return;
            pending.chats = new Map(result.chats.map(chat => [chat.id, chat.pinnedAt]));
            pending.groups = new Map(result.groups
                .filter(pin => pending.groups.has(getGroupPinKey(pin.type, pin.groupId)))
                .map(pin => [getGroupPinKey(pin.type, pin.groupId), pin.pinnedAt]));
            pending.confirmed = true;
            setHistory(prev => applyPendingChatStamps(prev, pending.chats).items);
            setGroupPins(result.groups);
        } catch {
            if (pendingPinOrderRef.current !== pending) return;
            pendingPinOrderRef.current = null;
            setHistory(prev => prev.map(item => (pending.chats.has(item.id) && previousChatStamps.has(item.id)
                ? { ...item, pinnedAt: previousChatStamps.get(item.id) }
                : item)));
            setGroupPins(previousPins);
            toast?.addToast('Could not save the pinned order', 'error');
        }
    }, [history, groupPins, workspaceId, toast]);

    const [selectedRalphSessionId, setSelectedRalphSessionId] = useState<string | null>(null);
    const [selectedRalphFileName, setSelectedRalphFileName] = useState<string | null>(null);
    const [selectedForEachRunId, setSelectedForEachRunId] = useState<string | null>(null);
    const [selectedMapReduceRunId, setSelectedMapReduceRunId] = useState<string | null>(null);

    // Schedules-in-Scheduled-slide (flag `schedulesInScheduledSlide`, default
    // off): when a `#repos/{ws}/schedules/{id|new}` route is active, the main
    // pane hosts the schedule editor / detail (AC-02/03) instead of a chat.
    // Parsed straight from the hash so it is deep-linkable and survives reload;
    // no-op (null) when the flag is off, so the flag-off path is unchanged.
    const schedulesInSlideEnabled = useSchedulesInScheduledSlideEnabled();
    const [scheduleRoute, setScheduleRoute] = useState<ScheduleMainPaneRoute | null>(
        () => schedulesInSlideEnabled ? parseScheduleMainPaneRoute(location.hash, workspaceId) : null,
    );
    // Whether the active hash is *any* `#repos/{ws}/schedules...` route (bare
    // landing hash included, unlike `scheduleRoute`). Drives forcing the
    // chat-list "Scheduled" slide active so a deep-linked / redirected schedule
    // surface lands on the right sidebar segment (AC-03 deep-link / AC-04).
    const [scheduleScopeActive, setScheduleScopeActive] = useState<boolean>(
        () => schedulesInSlideEnabled ? isSchedulesRoute(location.hash, workspaceId) : false,
    );
    useEffect(() => {
        if (!schedulesInSlideEnabled) {
            setScheduleRoute(prev => (prev === null ? prev : null));
            setScheduleScopeActive(prev => (prev ? false : prev));
            return;
        }
        const apply = () => {
            const next = parseScheduleMainPaneRoute(location.hash, workspaceId);
            setScheduleRoute(prev => {
                if (prev === next) return prev;
                if (prev && next && prev.kind === next.kind
                    && (prev.kind !== 'detail' || (next.kind === 'detail' && prev.scheduleId === next.scheduleId))) {
                    return prev;
                }
                return next;
            });
            const scopeActive = isSchedulesRoute(location.hash, workspaceId);
            setScheduleScopeActive(prev => (prev === scopeActive ? prev : scopeActive));
        };
        apply();
        window.addEventListener('hashchange', apply);
        return () => window.removeEventListener('hashchange', apply);
    }, [schedulesInSlideEnabled, workspaceId]);

    // On mobile the list/detail share one column (`mobileShowDetail`). An active
    // schedule route (create / detail) takes over the detail pane, so opening a
    // schedule must flip to detail and closing it (route → null) must drop back
    // to the list. Reacts only to schedule-route transitions so it never fights
    // the chat-selection flow that otherwise owns `mobileShowDetail`; a no-op
    // when the flag is off (scheduleRoute stays null), keeping mobile unchanged.
    const prevScheduleRouteActiveRef = useRef(scheduleRoute !== null);
    useEffect(() => {
        const active = scheduleRoute !== null;
        const wasActive = prevScheduleRouteActiveRef.current;
        prevScheduleRouteActiveRef.current = active;
        if (!isMobile) return;
        if (active) setMobileShowDetail(true);
        else if (wasActive) setMobileShowDetail(false);
    }, [isMobile, scheduleRoute]);

    // When a chat task is selected, drop any active parent-run selection so
    // the right pane consistently reflects the user's most recent click.
    useEffect(() => {
        if (selectedTaskId) {
            if (selectedRalphSessionId) {
                setSelectedRalphSessionId(null);
                setSelectedRalphFileName(null);
            }
            if (selectedForEachRunId) {
                setSelectedForEachRunId(null);
            }
            if (selectedMapReduceRunId) {
                setSelectedMapReduceRunId(null);
            }
        }
    }, [selectedTaskId, selectedRalphSessionId, selectedForEachRunId, selectedMapReduceRunId]);

    const handleSelectRalphSession = useCallback((sessionId: string) => {
        // Selecting a Ralph session clears the chat-task selection.
        if (selectedTaskId) {
            queueDispatch({ type: 'SELECT_QUEUE_TASK', id: null, repoId: routeId });
            setSelectedTask(null);
            selectedTaskRef.current = null;
        }
        setSelectedRalphSessionId(sessionId);
        setSelectedRalphFileName(null);
        setSelectedForEachRunId(null);
        setSelectedMapReduceRunId(null);
        // Write a refresh-survivable hash. `mode === 'tasks' ? 'tasks' : ...`
        // mirrors the convention in `selectTask` so layout mode round-trips.
        const next = buildRalphSessionHash(routeId, mode, sessionId);
        if (location.hash !== next) location.hash = next;
        if (isMobile) setMobileShowDetail(true);
    }, [queueDispatch, workspaceId, routeId, selectedTaskId, isMobile, mode]);

    const handleSelectRalphFile = useCallback((fileName: string) => {
        if (!selectedRalphSessionId) return;
        setSelectedRalphFileName(fileName);
        const next = buildRalphSessionHash(routeId, mode, selectedRalphSessionId, fileName);
        if (location.hash !== next) location.hash = next;
    }, [routeId, mode, selectedRalphSessionId]);

    // Restore Ralph session selection from the URL hash on mount and on
    // hashchange (browser back / forward / refresh).
    useEffect(() => {
        const apply = () => {
            const parsed = parseRalphSessionDeepLink(location.hash);
            if (parsed && parsed.workspaceId === routeId) {
                setSelectedRalphSessionId((prev) => (prev === parsed.sessionId ? prev : parsed.sessionId));
                setSelectedRalphFileName((prev) => {
                    const next = parsed.fileName ?? null;
                    return prev === next ? prev : next;
                });
            } else {
                setSelectedRalphSessionId((prev) => (prev === null ? prev : null));
                setSelectedRalphFileName((prev) => (prev === null ? prev : null));
            }
        };
        apply();
        window.addEventListener('hashchange', apply);
        return () => window.removeEventListener('hashchange', apply);
    }, [routeId]);

    useEffect(() => {
        const apply = () => {
            const parsed = parseForEachRunDeepLink(location.hash);
            if (parsed && parsed.workspaceId === routeId && isForEachEnabled()) {
                if (selectedTaskId) {
                    queueDispatch({ type: 'SELECT_QUEUE_TASK', id: null, repoId: routeId });
                }
                setSelectedTask(null);
                selectedTaskRef.current = null;
                setSelectedRalphSessionId((prev) => (prev === null ? prev : null));
                setSelectedRalphFileName((prev) => (prev === null ? prev : null));
                setSelectedForEachRunId((prev) => (prev === parsed.runId ? prev : parsed.runId));
                setSelectedMapReduceRunId((prev) => (prev === null ? prev : null));
                if (isMobile) setMobileShowDetail(true);
            } else {
                setSelectedForEachRunId((prev) => (prev === null ? prev : null));
            }
        };
        apply();
        window.addEventListener('hashchange', apply);
        return () => window.removeEventListener('hashchange', apply);
    }, [workspaceId, routeId, selectedTaskId, queueDispatch, isMobile]);

    const handleSelectRalphIteration = useCallback((processId: string) => {
        // Switching to an iteration's chat detail clears the workflow pane.
        setSelectedRalphSessionId(null);
        setSelectedRalphFileName(null);
        setSelectedForEachRunId(null);
        setSelectedMapReduceRunId(null);
        queueDispatch({ type: 'SELECT_QUEUE_TASK', id: processId, repoId: routeId });
        if (isMobile) setMobileShowDetail(true);
    }, [queueDispatch, routeId, isMobile]);

    // Desktop with a unified right panel: a Ralph session's status lives in a
    // "Ralph" panel tab and the main pane shows one of its chats. Without a
    // panel (mobile, or hosts such as My Work) the workflow pane stays in main.
    const panelHost = useUnifiedPanelHost();
    const ralphInPanel = !isMobile && panelHost !== null;
    const findListTask = useCallback((id: string) => [...mergedRunning, ...queued, ...mergedHistory]
        .find(t => t.id === id || t.processId === id || toQueueProcessId(t.id) === id), [mergedRunning, queued, mergedHistory]);
    const openRalphPanelTab = useCallback((sessionId: string, chatId: string | null) => {
        if (!panelHost) return;
        openRalphSessionPanelTab(panelHost.workspaceId, {
            ownerWorkspaceId: workspaceId,
            ownerRoutingRef: panelHost.routingRef ?? null,
            chatId,
        }, sessionId);
    }, [panelHost, workspaceId]);

    // A selected session (list click or `/ralph/<id>` deep link) resolves to its
    // running iteration, else the latest iteration, else the grilling chat. The
    // chat selection then opens the Ralph tab (below).
    useEffect(() => {
        if (!ralphInPanel || !selectedRalphSessionId || loading) return;
        const target = pickRalphSessionMainChat([...mergedRunning, ...queued, ...mergedHistory], selectedRalphSessionId);
        if (target) selectTask(target.id, target);
        else openRalphPanelTab(selectedRalphSessionId, selectedTaskId);
        setSelectedRalphSessionId(null);
        setSelectedRalphFileName(null);
    }, [ralphInPanel, selectedRalphSessionId, loading, mergedRunning, queued, mergedHistory, selectTask, openRalphPanelTab, selectedTaskId]);

    // Selecting any chat of a Ralph session opens (or focuses) its Ralph tab,
    // once per selection so closing the tab sticks while the chat stays open.
    const ralphTabOpenedForRef = useRef<string | null>(null);
    useEffect(() => {
        if (!ralphInPanel || !selectedTaskId) {
            ralphTabOpenedForRef.current = null;
            return;
        }
        if (ralphTabOpenedForRef.current === selectedTaskId) return;
        const task = findListTask(selectedTaskId)
            ?? (selectedTask && (selectedTask.processId === selectedTaskId || selectedTask.id === selectedTaskId) ? selectedTask : null);
        if (!task) return;
        ralphTabOpenedForRef.current = selectedTaskId;
        const sessionId = getRalphSessionId(task);
        if (sessionId) openRalphPanelTab(sessionId, selectedTaskId);
    }, [ralphInPanel, selectedTaskId, selectedTask, findListTask, openRalphPanelTab]);

    // An iteration clicked inside this workspace's Ralph panel tab swaps the
    // main pane to that iteration's chat.
    useEffect(() => {
        if (!ralphInPanel) return;
        const handler = (event: Event) => {
            const detail = (event as CustomEvent<RalphSelectIterationDetail>).detail;
            if (!detail || detail.ownerWorkspaceId !== workspaceId) return;
            const task = findListTask(detail.processId);
            if (task) selectTask(task.id, task);
            else handleSelectRalphIteration(detail.processId);
        };
        window.addEventListener(RALPH_SELECT_ITERATION_EVENT, handler);
        return () => window.removeEventListener(RALPH_SELECT_ITERATION_EVENT, handler);
    }, [ralphInPanel, workspaceId, findListTask, selectTask, handleSelectRalphIteration]);

    const handleSelectForEachChildProcess = useCallback((processId: string) => {
        setSelectedForEachRunId(null);
        selectTask(processId);
    }, [selectTask]);

    const handleSelectForEachGenerationProcess = useCallback((processId: string) => {
        setSelectedForEachRunId(null);
        selectTask(processId);
    }, [selectTask]);

    const handleSelectMapReduceChildProcess = useCallback((processId: string) => {
        setSelectedMapReduceRunId(null);
        selectTask(processId);
    }, [selectTask]);

    const handleSelectMapReduceGenerationProcess = useCallback((processId: string) => {
        setSelectedMapReduceRunId(null);
        selectTask(processId);
    }, [selectTask]);

    const handleOpenForEachRun = useCallback((runId: string) => {
        if (!isForEachEnabled()) return;
        if (selectedTaskId) {
            queueDispatch({ type: 'SELECT_QUEUE_TASK', id: null, repoId: routeId });
            setSelectedTask(null);
            selectedTaskRef.current = null;
        }
        setSelectedRalphSessionId(null);
        setSelectedRalphFileName(null);
        setSelectedForEachRunId(runId);
        setSelectedMapReduceRunId(null);
        const next = buildForEachRunHash(routeId, mode, runId);
        if (location.hash !== next) location.hash = next;
        if (isMobile) setMobileShowDetail(true);
    }, [isMobile, mode, queueDispatch, selectedTaskId, workspaceId, routeId]);

    useEffect(() => {
        const apply = () => {
            const parsed = parseMapReduceRunDeepLink(location.hash);
            if (parsed && parsed.workspaceId === routeId && isMapReduceEnabled()) {
                if (selectedTaskId) {
                    queueDispatch({ type: 'SELECT_QUEUE_TASK', id: null, repoId: routeId });
                }
                setSelectedTask(null);
                selectedTaskRef.current = null;
                setSelectedRalphSessionId((prev) => (prev === null ? prev : null));
                setSelectedRalphFileName((prev) => (prev === null ? prev : null));
                setSelectedForEachRunId((prev) => (prev === null ? prev : null));
                setSelectedMapReduceRunId((prev) => (prev === parsed.runId ? prev : parsed.runId));
                if (isMobile) setMobileShowDetail(true);
            } else {
                setSelectedMapReduceRunId((prev) => (prev === null ? prev : null));
            }
        };
        apply();
        window.addEventListener('hashchange', apply);
        return () => window.removeEventListener('hashchange', apply);
    }, [workspaceId, routeId, selectedTaskId, queueDispatch, isMobile]);

    const handleOpenMapReduceRun = useCallback((runId: string) => {
        if (!isMapReduceEnabled()) return;
        if (selectedTaskId) {
            queueDispatch({ type: 'SELECT_QUEUE_TASK', id: null, repoId: routeId });
            setSelectedTask(null);
            selectedTaskRef.current = null;
        }
        setSelectedRalphSessionId(null);
        setSelectedRalphFileName(null);
        setSelectedForEachRunId(null);
        setSelectedMapReduceRunId(runId);
        const next = buildMapReduceRunHash(routeId, mode, runId);
        if (location.hash !== next) location.hash = next;
        if (isMobile) setMobileShowDetail(true);
    }, [isMobile, mode, queueDispatch, selectedTaskId, workspaceId, routeId]);

    const handleNewChat = useCallback(() => {
        if (isMobile) {
            mobileNewChatRef.current = true;
            setMobileShowDetail(true);
        }
        queueDispatch({ type: 'SELECT_QUEUE_TASK', id: null, repoId: routeId });
        setSelectedTask(null);
        selectedTaskRef.current = null;
        setSelectedRalphSessionId(null);
        setSelectedRalphFileName(null);
        setSelectedForEachRunId(null);
        setSelectedMapReduceRunId(null);
        const tabSegment = getActivityTabSegment(mode);
        location.hash = '#repos/' + encodeURIComponent(routeId) + '/' + tabSegment;
        if (isMobile) setMobileShowDetail(true);
    }, [isMobile, mode, queueDispatch, workspaceId, routeId]);

    const { focusedPane, cursorTaskId } = useChatPaneNavigation({
        listContainerRef,
        detailContainerRef,
        selectedTaskId,
        onSelectTask: (id) => selectTask(id),
        enabled: true,
        isMobile,
        mobileShowDetail,
        onEnterDetail: () => setMobileShowDetail(true),
        onEnterList: () => setMobileShowDetail(false),
    });

    // Focus the detail wrapper on pointer-down over non-interactive content so
    // Ctrl+F originates from [data-pane="detail"] and ChatListPane's guard lets
    // native find-in-page handle it instead of opening the list search.
    // Touch/pen taps are skipped: moving focus would blur the composer and
    // collapse the on-screen keyboard while the user long-presses to select.
    const handleDetailPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
        if (e.pointerType === 'touch' || e.pointerType === 'pen') return;
        const target = e.target as Element;
        if (target.closest('input, textarea, button, select, a[href], [contenteditable]:not([contenteditable="false"]), [tabindex]:not([tabindex="-1"])')) return;
        e.currentTarget.focus({ preventScroll: true });
    }, []);

    if (loading) {
        return (
            <ChatPreferencesProvider key={cacheKey} workspaceId={workspaceId} archiveScopeKey={unresolvedRemote ? undefined : cacheKey}>
                <ChatPrefsSync history={history} workspaceId={workspaceId} />
                <div className="p-4 text-sm text-[#848484]">Loading queue...</div>
            </ChatPreferencesProvider>
        );
    }

    const listPane = (
        <ChatListPane
            running={mergedRunning}
            queued={queued}
            history={mergedHistory}
            isPaused={isPaused}
            isPauseResumeLoading={isPauseResumeLoading}
            isRefreshing={isRefreshing}
            selectedTaskId={selectedTaskId}
            isMobile={isMobile}
            now={now}
            workspaceId={workspaceId}
            quotaRoutingTarget={sourceSelectionId ?? workspaceId}
            unseenProcessIds={unseenProcessIds}
            awaitingInputProcessIds={awaitingInputProcessIds}
            onMarkAllRead={markTasksSeen}
            onMarkRead={markSeen}
            onMarkUnread={markUnseen}
            onSelectTask={selectTask}
            onPauseResume={handlePauseResume}
            pausedUntil={pausedUntil}
            isAutopilotPaused={isAutopilotPaused}
            autopilotPausedUntil={autopilotPausedUntil}
            isAutopilotPauseLoading={isAutopilotPauseLoading}
            onPauseResumeAutopilot={handlePauseResumeAutopilot}
            pauseSource={pauseSource}
            autopilotPauseSource={autopilotPauseSource}
            taskDelayMinutes={taskDelayMinutes}
            taskDelayUntil={taskDelayUntil}
            autopilotTaskDelayMinutes={autopilotTaskDelayMinutes}
            autopilotTaskDelayUntil={autopilotTaskDelayUntil}
            onSetTaskDelay={handleSetTaskDelay}
            onSkipTaskDelay={handleSkipTaskDelay}
            onRefresh={handleRefresh}
            onOpenDialog={() => queueDispatch({ type: 'OPEN_DIALOG', workspaceId })}
            fetchQueue={fetchQueue}
            pauseReason={pauseReason}
            repoGate={repoQueue?.stats?.repoGate}
            onReleaseRepoGate={handleReleaseRepoGate}
            repoGateReleaseLoading={isRepoGateReleaseLoading}
            hasMore={hasMore}
            loadingMore={loadingMore}
            onLoadMore={handleLoadMore}
            searchResults={searchResults}
            searchLoading={searchLoading}
            searchTotal={searchTotal}
            searchHasMore={searchHasMore}
            searchLoadingMore={searchLoadingMore}
            onSearchQueryChange={handleSearchQueryChange}
            onLoadMoreSearchResults={searchLoadMore}
            activeTab={mode}
            selectedRalphSessionId={selectedRalphSessionId}
            onSelectRalphSession={handleSelectRalphSession}
            forEachRuns={forEachRuns}
            mapReduceRuns={mapReduceRuns}
            groupPins={groupPins}
            onSetGroupPin={handleSetGroupPin}
            onReorderPins={handleReorderPins}
            selectedForEachRunId={selectedForEachRunId}
            onSelectForEachRun={handleOpenForEachRun}
            selectedMapReduceRunId={selectedMapReduceRunId}
            onSelectMapReduceRun={handleOpenMapReduceRun}
            cursorTaskId={cursorTaskId}
            onNewChat={handleNewChat}
            forceScope={scheduleScopeActive ? 'loops' : undefined}
        />
    );

    // The detail pane content (schedule host / last-clicked chat / Ralph /
    // for-each / map-reduce). Shared by the desktop two-pane layout and the
    // split-workspace portal below, so the routing lives in one place. The
    // schedule host takes precedence when a `/schedules/{id|new}` route is
    // active + flag on (AC-02/03); otherwise the existing chat routing applies.
    const detailPaneContent = (schedulesInSlideEnabled && scheduleRoute) ? (
        <ScheduleMainPane workspaceId={workspaceId} route={scheduleRoute} />
    ) : selectedRalphSessionId && !ralphInPanel ? (
        <RalphWorkflowPaneContainer
            workspaceId={workspaceId}
            sessionId={selectedRalphSessionId}
            onClose={() => {
                setSelectedRalphSessionId(null);
                setSelectedRalphFileName(null);
            }}
            onSelectIteration={handleSelectRalphIteration}
            selectedFileName={selectedRalphFileName ?? undefined}
            onSelectFile={handleSelectRalphFile}
        />
    ) : selectedForEachRunId ? (
        <ForEachRunPane
            workspaceId={workspaceId}
            runId={selectedForEachRunId}
            onClose={() => setSelectedForEachRunId(null)}
            onSelectGenerationProcess={handleSelectForEachGenerationProcess}
            onSelectChildProcess={handleSelectForEachChildProcess}
        />
    ) : selectedMapReduceRunId ? (
        <MapReduceRunPane
            workspaceId={workspaceId}
            runId={selectedMapReduceRunId}
            onClose={() => setSelectedMapReduceRunId(null)}
            onSelectGenerationProcess={handleSelectMapReduceGenerationProcess}
            onSelectChildProcess={handleSelectMapReduceChildProcess}
        />
    ) : (
        <ChatDetailPane
            selectedTaskId={selectedTaskId}
            selectedTask={selectedTask}
            workspaceId={workspaceId}
            sourceSelectionId={sourceSelectionId}
            readOnly={mode === 'tasks'}
            onOpenForEachRun={handleOpenForEachRun}
            onOpenMapReduceRun={handleOpenMapReduceRun}
            searchHighlightQuery={searchQuery}
            targetTurnIndex={searchResults?.find(result => result.id === selectedTaskId)?._searchTurnIndex}
        />
    );

    // Split-workspace layout : render only
    // the conversation LIST in place and portal the detail pane into a
    // parent-provided container, so chat + git share ONE detail region. Only the
    // last-clicked tab (`detailActive`) portals, so the shared region never shows
    // two panes (AC-04). A capture-phase click anywhere in the list marks chat as
    // last-clicked — this also flips the pane back to chat on a re-click of the
    // already-selected conversation. The shell (`SplitWorkspacePanel`) owns the
    // width/height dividers and the narrow-width fallback, so this branch keeps no
    // resize handle or mobile split of its own.
    if (layout === 'split-workspace') {
        return (
            <ChatPreferencesProvider key={cacheKey} workspaceId={workspaceId} archiveScopeKey={unresolvedRemote ? undefined : cacheKey}>
                <ChatPrefsSync history={history} workspaceId={workspaceId} />
                <div
                    className="flex flex-col h-full min-h-0 overflow-hidden outline-none"
                    data-testid="activity-split-workspace-list"
                    onClickCapture={() => onActivateDetail?.()}
                >
                    {renderList ? renderList({ selectedTaskId, selectTask }) : listPane}
                </div>
                {railShortcutContainer
                    ? createPortal(
                        <>
                            <RefreshSidebarButton busy={isRefreshing} onRefresh={handleRefresh} />
                            <SentinelRailShortcut
                                running={mergedRunning}
                                history={mergedHistory}
                                selectedTaskId={selectedTaskId}
                                onOpen={handleOpenRailShortcut}
                            />
                            {sidebarOwnerAvailable && !unresolvedRemote && (renderUnreadRail
                                ? renderUnreadRail({ selectedTaskId, selectTask: (id, task) => {
                                    onActivateDetail?.();
                                    selectTask(id, task);
                                } })
                                : <NativeRailUnreadChats history={mergedHistory} unseenProcessIds={unseenProcessIds}
                                    client={cloneClient} workspaceId={workspaceId}
                                    routeId={routeId} tab={getActivityTabSegment(mode)} onOpen={handleOpenRailShortcut}
                                    scopeKey={`${routeId}:${workspaceReadSource(cloneClient)}`}
                                    scopeLabel={railScopeLabel ?? workspaceId} />)}
                            <RailPinnedJobs
                                onRefreshReady={registerPinnedRefresh}
                                ownerAvailable={sidebarOwnerAvailable}
                                workspaceId={workspaceId}
                                routeId={routeId}
                                client={cloneClient}
                                running={mergedRunning}
                                history={mergedHistory}
                                scopeLabel={railScopeLabel ?? workspaceId}
                                tab={getActivityTabSegment(mode)}
                                onOpen={handleOpenRailShortcut}
                            />
                        </>,
                        railShortcutContainer,
                    )
                    : null}
                {detailActive && detailContainer
                    ? createPortal(
                        <div
                            ref={detailContainerRef}
                            tabIndex={-1}
                            data-pane="detail"
                            className="flex flex-col h-full min-h-0 overflow-hidden outline-none"
                            onPointerDown={handleDetailPointerDown}
                        >
                            {detailOverride ?? detailPaneContent}
                        </div>,
                        detailContainer,
                    )
                    : null}
            </ChatPreferencesProvider>
        );
    }

    if (isMobile) {
        return (
            <ChatPreferencesProvider key={cacheKey} workspaceId={workspaceId} archiveScopeKey={unresolvedRemote ? undefined : cacheKey}>
                <ChatPrefsSync history={history} workspaceId={workspaceId} />
                <div className="flex flex-col flex-1 min-h-0 overflow-hidden" data-testid="activity-split-panel">
                    {mobileShowDetail ? (
                        <div
                            ref={detailContainerRef}
                            tabIndex={-1}
                            role="region"
                            aria-label="Chat detail"
                            data-pane-focus={focusedPane === 'detail' ? 'true' : undefined}
                            className={cn(
                                'flex-1 flex flex-col overflow-hidden outline-none',
                                focusedPane === 'detail' && 'ring-1 ring-[#0078d4]/30',
                            )}
                            data-testid="activity-detail-panel"
                            data-pane="detail"
                            onPointerDown={handleDetailPointerDown}
                        >
                            {(schedulesInSlideEnabled && scheduleRoute) ? (
                                <ScheduleMainPane workspaceId={workspaceId} route={scheduleRoute} />
                            ) : selectedRalphSessionId ? (
                                <RalphWorkflowPaneContainer
                                    workspaceId={workspaceId}
                                    sessionId={selectedRalphSessionId}
                                    onClose={() => {
                                        setSelectedRalphSessionId(null);
                                        setSelectedRalphFileName(null);
                                        setMobileShowDetail(false);
                                    }}
                                    onSelectIteration={handleSelectRalphIteration}
                                    selectedFileName={selectedRalphFileName ?? undefined}
                                    onSelectFile={handleSelectRalphFile}
                                />
                            ) : selectedForEachRunId ? (
                                <ForEachRunPane
                                    workspaceId={workspaceId}
                                    runId={selectedForEachRunId}
                                    onClose={() => {
                                        setSelectedForEachRunId(null);
                                        setMobileShowDetail(false);
                                    }}
                                    onSelectGenerationProcess={handleSelectForEachGenerationProcess}
                                    onSelectChildProcess={handleSelectForEachChildProcess}
                                />
                            ) : selectedMapReduceRunId ? (
                                <MapReduceRunPane
                                    workspaceId={workspaceId}
                                    runId={selectedMapReduceRunId}
                                    onClose={() => {
                                        setSelectedMapReduceRunId(null);
                                        setMobileShowDetail(false);
                                    }}
                                    onSelectGenerationProcess={handleSelectMapReduceGenerationProcess}
                                    onSelectChildProcess={handleSelectMapReduceChildProcess}
                                />
                            ) : (
                                <ChatDetailPane
                                    selectedTaskId={selectedTaskId}
                                    selectedTask={selectedTask}
                                     onBack={() => setMobileShowDetail(false)}
                                     workspaceId={workspaceId}
                                     sourceSelectionId={sourceSelectionId}
                                     readOnly={mode === 'tasks'}
                                     onOpenForEachRun={handleOpenForEachRun}
                                     onOpenMapReduceRun={handleOpenMapReduceRun}
                                     searchHighlightQuery={searchQuery}
                                     targetTurnIndex={searchResults?.find(result => result.id === selectedTaskId)?._searchTurnIndex}
                                  />
                            )}
                        </div>
                    ) : (
                        <div
                            ref={listContainerRef}
                            tabIndex={-1}
                            role="region"
                            aria-label="Chat list"
                            data-pane-focus={focusedPane === 'list' ? 'true' : undefined}
                            className={cn(
                                'flex-1 flex flex-col overflow-hidden outline-none',
                                focusedPane === 'list' && 'ring-1 ring-[#0078d4]/30',
                            )}
                            data-testid="activity-mobile-list"
                        >
                            {listPane}
                        </div>
                    )}
                </div>
            </ChatPreferencesProvider>
        );
    }

    return (
        <ChatPreferencesProvider key={cacheKey} workspaceId={workspaceId} archiveScopeKey={unresolvedRemote ? undefined : cacheKey}>
            <ChatPrefsSync history={history} workspaceId={workspaceId} />
            <div className={cn('relative flex h-full overflow-hidden', isDragging && 'select-none')} data-testid="activity-split-panel">
            {listCollapsed ? (
                <>
                {/* Collapsed rail — a thin strip with an expand affordance.
                    Hovering it floats the full list open as a temporary peek (AC-01). */}
                <div
                    className="w-9 flex-shrink-0 border-r border-[#e0e0e0] dark:border-[#3c3c3c] flex flex-col items-center pt-2"
                    data-testid="activity-list-collapsed"
                    onMouseEnter={hoverPeek.onRailPointerEnter}
                    onMouseLeave={hoverPeek.onRailPointerLeave}
                >
                    <button
                        type="button"
                        className="w-7 h-7 flex items-center justify-center rounded text-[#848484] hover:bg-[#e8e8e8] dark:hover:bg-[#2d2d2d]"
                        onClick={handleNewChat}
                        aria-label="Start a new conversation"
                        title="Start a new conversation"
                        data-testid="activity-list-collapsed-new-chat"
                    >
                        <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                            <path d="M7 2v10M2 7h10" />
                        </svg>
                    </button>
                    <button
                        type="button"
                        className="mt-1 w-7 h-7 flex items-center justify-center rounded text-[#848484] hover:bg-[#e8e8e8] dark:hover:bg-[#2d2d2d]"
                        onClick={() => toggleListCollapsed(false)}
                        aria-label="Show chat list"
                        title="Show chat list"
                        data-testid="activity-list-expand"
                    >
                        »
                    </button>
                    <span
                        className="mt-2 text-[10px] tracking-wide text-[#848484] select-none"
                        style={{ writingMode: 'vertical-rl' }}
                    >
                        Chats
                    </span>
                </div>
                {/* Floating peek — the full list overlaid on the conversation
                    (AC-02): no backdrop, no focus trap, reuses ChatListPane. */}
                {hoverPeek.isOpen && (
                    <div
                        ref={peekPanelRef}
                        className={cn(
                            'absolute inset-y-0 left-0 z-30 flex flex-col overflow-hidden',
                            'border-r border-[#e0e0e0] dark:border-[#3c3c3c]',
                            'bg-[#fafafa] dark:bg-[#1e1e1e] shadow-xl',
                            'transition-transform duration-200 ease-out',
                            peekVisible ? 'translate-x-0' : '-translate-x-full',
                        )}
                        style={{ width: leftPanelWidth }}
                        data-testid="activity-list-peek"
                        {...hoverPeek.panelProps}
                        onMouseEnter={hoverPeek.onPanelPointerEnter}
                        onMouseLeave={hoverPeek.onPanelPointerLeave}
                    >
                        {cloneElement(listPane, { onSelectTask: handlePeekSelectTask })}
                    </div>
                )}
                </>
            ) : (
                <>
                {/* Left panel — task list */}
                <div
                    ref={listContainerRef}
                    tabIndex={-1}
                    role="region"
                    aria-label="Chat list"
                    data-pane-focus={focusedPane === 'list' ? 'true' : undefined}
                    className={cn(
                        'flex-shrink-0 border-r border-[#e0e0e0] dark:border-[#3c3c3c] flex flex-col overflow-hidden outline-none',
                        focusedPane === 'list' && 'ring-1 ring-inset ring-[#0078d4]/30',
                    )}
                    style={{ width: leftPanelWidth }}
                    data-testid="activity-list-panel"
                >
                    {listPane}
                    {/* Group / virtual workspaces host the status cluster here so
                        the chat detail pane keeps full height (GlobalStatusDock
                        stands down for this sub-tab). */}
                    {dockStatusFooter && <DockedStatusFooter />}
                </div>

                {/* Resize handle + collapse affordance */}
                <div className="relative flex items-stretch flex-shrink-0 group">
                    <div
                        className="flex items-center justify-center w-1 cursor-col-resize hover:bg-[#007acc]/30 active:bg-[#007acc]/50 transition-colors h-full"
                        onMouseDown={handleMouseDown}
                        onTouchStart={handleTouchStart}
                        data-testid="activity-resize-handle"
                        role="separator"
                        aria-orientation="vertical"
                        aria-label="Resize activity panel"
                        tabIndex={0}
                    />
                    <button
                        type="button"
                        className="absolute top-1 -left-6 w-6 h-6 flex items-center justify-center rounded text-[#848484] bg-[#fafafa] dark:bg-[#1e1e1e] border border-[#e0e0e0] dark:border-[#3c3c3c] opacity-0 group-hover:opacity-100 hover:text-[#333] dark:hover:text-[#ddd] transition-opacity"
                        onClick={() => toggleListCollapsed(true)}
                        aria-label="Hide chat list"
                        title="Hide chat list"
                        data-testid="activity-list-collapse"
                    >
                        «
                    </button>
                </div>
                </>
            )}

            {/* Right panel — workflow pane (Ralph session selected) or chat detail */}
            <div
                ref={detailContainerRef}
                tabIndex={-1}
                role="region"
                aria-label="Chat detail"
                data-pane-focus={focusedPane === 'detail' ? 'true' : undefined}
                className={cn(
                    'flex-1 min-w-0 overflow-hidden flex flex-col outline-none',
                    focusedPane === 'detail' && 'ring-1 ring-inset ring-[#0078d4]/30',
                )}
                data-testid="activity-detail-panel"
                data-pane="detail"
                onPointerDown={handleDetailPointerDown}
            >
                {detailPaneContent}
            </div>
        </div>
        </ChatPreferencesProvider>
    );
}
