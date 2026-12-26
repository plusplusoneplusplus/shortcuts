/** ChatListPane — shared queue-style left rail for Activity and Queue tabs. */

import React, { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { Button, cn } from '../../ui';
import { ensureQueueProcessId, isQueueProcessId, toQueueProcessId } from '../../utils/queue-process-id';
import { useQueueDragDrop } from '../../queue/hooks/useQueueDragDrop';
import { useQueueTouchDragDrop } from '../../queue/hooks/useQueueTouchDragDrop';
import { ContextMenu, type ContextMenuItem } from '../../tasks/comments/ContextMenu';
import { RenameDialog } from '../../ui/RenameDialog';
import { useCocClient } from '../../repos/cloneRouting';
import { lookupCloneBaseUrl } from '../../repos/cloneRegistry';
import { useBotControlUpdates } from './hooks/useBotControlUpdates';
import { useContainerWidth } from './hooks/useContainerWidth';
import type { BotControlPresentation, QueueRepoGate } from '@plusplusoneplusplus/coc-shared/coc';
import { ScheduledSlideSchedules } from '../schedules/ScheduledSlideSchedules';
import { useChatPrefs } from '../../contexts/ChatPreferencesContext';
import { useQueue } from '../../contexts/QueueContext';
import { useApp } from '../../contexts/AppContext';
import { useScopedFindShortcut, isWithinDetailPane } from '../../hooks/useScopedFindShortcut';
import { SummarizeChatDialog } from './SummarizeChatDialog';
import { CopilotCliSessionsSection } from './CopilotCliSessionsSection';
import { isRepoGroupWorkspaceId } from '../../repos/virtualWorkspaceIds';
import { HistoryGroupHeader, computeAggregateMode } from '../git/commits/HistoryGroupHeader';
import { type RalphHistoryEntry, type RalphSession } from './ralph-session-grouping';
import { isSpawnedTreeEntry, type SpawnedTreeEntry } from './spawned-tree-grouping';
import { getGroupPinKey, type PinnedListEntry } from './group-pinning';
import { isCronEnabled } from '../../utils/config';
import { SchedulerDelayHint, schedulerDelayLabel } from './SchedulerDelayHint';
import { ChatFolderArchiveDialog } from './ChatFolderArchiveDialog';
import { ChatFolderDeleteDialog } from './ChatFolderDeleteDialog';
import { ChatFolderUndoToast } from './ChatFolderUndoToast';
import { useChatFolderDragDrop } from './hooks/useChatFolderDragDrop';
import { usePinnedReorderDragDrop } from './hooks/usePinnedReorderDragDrop';
import { buildPinnedFullOrder } from './pinned-reorder-drag';
import { useChatListDragAutoScroll } from './hooks/useChatListDragAutoScroll';
import { buildArchiveUndoMessage } from './chat-folder-archive';
import { useAllCrons } from './hooks/useAllCrons';
import { getSessionCategory, isChatTask, taskMatchesFilter } from './task-type-filter';
import type { PinOrderEntry, ProcessGroupFolderType, ProcessGroupPin, ProcessGroupPinType } from '@plusplusoneplusplus/coc-shared/coc';
import { useAgentProvidersQuota } from '../../shared/useAgentProvidersQuota';
import { getMostConstrainedProviderQuota, getQuotaRiskClass } from '../../shared/quotaUtils';
import { PauseDurationMenu, PauseInsertZone, PauseMarkerRow, type PauseMenuScope, type QueuePauseOptions } from './ChatListPauseMenus';
import { type ActivityScope } from './chat-list-task-utils';
import { entryHasUnseen } from './chat-list-history-range';
import { RepoGateBanner } from './RepoGateBanner';
import { useNewChatSessionDrop } from './hooks/useNewChatSessionDrop';
import { useActivityScope } from './hooks/useActivityScope';
import { useChatListFolders } from './hooks/useChatListFolders';
import { useChatListGroups } from './hooks/useChatListGroups';
import { useChatListQueueControls } from './hooks/useChatListQueueControls';
import { useChatListRow } from './hooks/useChatListRow';
import { useChatListRowDrag } from './hooks/useChatListRowDrag';
import { useChatListRowGroups } from './hooks/useChatListRowGroups';
import { useChatListSelection } from './hooks/useChatListSelection';
import { useChatListTasks } from './hooks/useChatListTasks';
import { buildChatListContextMenuItems, type ChatListContextMenuState } from './chat-list-context-menu';
import { useChatListSectionVisibility, platformShortcutLabel } from './hooks/useChatListSectionVisibility';
import { SnippetText } from '../../layout/quick-switcher/SnippetText';
import { summarizeChats } from '../../queue/queueRpc';
import { chatRpc } from '../../api/chatRpc';
import { locale, tr } from '../../../i18n';
import { Tr } from '../../../i18n/Tr';
export { TASK_TYPE_LABELS, SESSION_CATEGORY_LABELS, isAutomationTask, isScheduledTask, taskInScope, taskMatchesSearch, getTaskTypeIcon, getTaskModeKey, getTaskModeLabel, getTaskPromptPreview } from './chat-list-task-utils';
export type { ActivityScope } from './chat-list-task-utils';
export { RALPH_SESSION_RANGE_ID_PREFIX, getRalphSessionRangeId, getRalphSessionSubIds, resolveGroupSelectionState, buildHistoryRangeRows, resolveHistoryRangeSelection } from './chat-list-history-range';
export type { HistoryRangeRow, GroupSelectionState } from './chat-list-history-range';
export { QueueTaskItem } from './QueueTaskItem';

export type ActivityTabMode = 'chats' | 'tasks';
const EMPTY_GROUP_PINS: ProcessGroupPin[] = [];

export { FROZEN_SECTION_EXPANDED_KEY } from './hooks/useChatListSectionVisibility';

export { getSessionCategory, isChatTask, taskMatchesFilter };

/**
 * Whether an event target sits inside the right conversation panel — the detail pane, marked with
 * `data-pane="detail"`, which wraps both the reading area and the message composer. Ctrl+F uses this to decide, by
 * keyboard focus (never mouse hover), whether to open the list search or yield to the native find-in-page.
 */
export { isWithinDetailPane };

export interface ChatListPaneProps {
    running: any[];
    queued: any[];
    history: any[];
    isPaused: boolean;
    isPauseResumeLoading: boolean;
    isRefreshing: boolean;
    selectedTaskId: string | null;
    isMobile: boolean;
    now: number;
    workspaceId?: string;
    /** Clone-qualified owner used for provider quota and provenance routing. */
    quotaRoutingTarget?: string;
    /** Set of process IDs with unseen activity (bold + dot indicator). */
    unseenProcessIds?: Set<string>;
    /**
     * Set of process / task IDs whose AI is currently awaiting interactive user input (an `ask_user` tool call is
     * pending). When a running row's id or processId is in this set, the row swaps the "Thinking" indicator for a
     * prominent "Needs input" affordance and uses an amber accent so the user can spot it at a glance.
     */
    awaitingInputProcessIds?: Set<string>;
    /** Mark all completed tasks as read (receives the currently-filtered task list). */
    onMarkAllRead?: (tasks: any[]) => void;
    /** Mark a single completed task as read. */
    onMarkRead?: (taskId: string) => void;
    /** Mark a single completed task as unread. */
    onMarkUnread?: (taskId: string) => void;
    onSelectTask: (id: string, task?: any) => void;
    onPauseResume: (options?: QueuePauseOptions) => void | Promise<void>;
    /** Epoch milliseconds or ISO timestamp when the queue pause expires. */
    pausedUntil?: number | string;
    /** Whether the autopilot scheduler is currently paused. */
    isAutopilotPaused?: boolean;
    /** Epoch milliseconds or ISO timestamp when the autopilot pause expires. */
    autopilotPausedUntil?: number | string;
    /** True while the pause/resume autopilot request is in-flight. */
    isAutopilotPauseLoading?: boolean;
    /** Toggle autopilot pause/resume. */
    onPauseResumeAutopilot?: (options?: QueuePauseOptions) => void | Promise<void>;
    /** Why the ALL queue is currently paused — 'manual' (user) or 'quota' (watcher). */
    pauseSource?: 'manual' | 'quota';
    /** Why the autopilot queue is currently paused — 'manual' (user) or 'quota' (watcher). */
    autopilotPauseSource?: 'manual' | 'quota';
    /** Configured repeating cooldown for the whole queue, in minutes. */
    taskDelayMinutes?: number;
    /** Epoch milliseconds when the active whole-queue cooldown ends. */
    taskDelayUntil?: number;
    /** Configured repeating cooldown for autopilot tasks, in minutes. */
    autopilotTaskDelayMinutes?: number;
    /** Epoch milliseconds when the active autopilot cooldown ends. */
    autopilotTaskDelayUntil?: number;
    /** Persist a repeating cooldown for the selected scope; null turns it off. */
    onSetTaskDelay: (scope: PauseMenuScope, minutes: number | null) => Promise<void>;
    /** Release the current cooldown without changing the repeating setting. */
    onSkipTaskDelay: (scope: PauseMenuScope) => Promise<void>;
    onRefresh: () => void;
    onOpenDialog: () => void;
    fetchQueue: () => Promise<void>;
    /** Reason for the current pause (present when auto-paused due to task failure). */
    pauseReason?: { taskId: string; displayName: string; failedAt: string };
    /** Active implement-plan chain holding this repository until its PR merges. */
    repoGate?: QueueRepoGate;
    /** Manually drop the active repo gate and resume this repository. */
    onReleaseRepoGate?: () => void;
    repoGateReleaseLoading?: boolean;
    /** True when there are more completed tasks to load from the server. */
    hasMore?: boolean;
    /** True while a "Load more" request is in-flight. */
    loadingMore?: boolean;
    /** Callback to load the next page of completed tasks. */
    onLoadMore?: () => void;
    /** Server-side FTS5 search results (null = not searching, [] = no results). */
    searchResults?: any[] | null;
    /** True while server search is in-flight. */
    searchLoading?: boolean;
    /** Total number of server-side search matches. */
    searchTotal?: number;
    /** Whether there are more search results to load. */
    searchHasMore?: boolean;
    /** True while loading more search results. */
    searchLoadingMore?: boolean;
    /** Callback when user types in search — drives server-side search from parent. */
    onSearchQueryChange?: (query: string) => void;
    /** Callback to load more server-side search results. */
    onLoadMoreSearchResults?: () => void;
    /** Active tab mode — 'chats' shows a flat time-sorted chat list; 'tasks' shows queue-style sections. */
    activeTab?: ActivityTabMode;
    /** Deselect the current task so the inline NewChatArea is shown. */
    onNewChat?: () => void;
    /** When set, the matching ralph-session row is highlighted as selected. */
    selectedRalphSessionId?: string | null;
    /** Called when the user clicks a Ralph session row body (right-pane switch). */
    onSelectRalphSession?: (sessionId: string) => void;
    /** Workspace-scoped parent-row group pins for Ralph sessions. */
    groupPins?: ProcessGroupPin[];
    /** Toggle a workspace-scoped parent-row group pin without mutating child process pins. */
    onSetGroupPin?: (type: ProcessGroupPinType, groupId: string, pinned: boolean) => void;
    /** Save a new Pinned-section order (every pinned entry, top first). */
    onReorderPins?: (entries: PinOrderEntry[]) => void;
    /** Keyboard cursor highlight id from useChatPaneNavigation. May differ from selectedTaskId. */
    cursorTaskId?: string | null;
    /**
     * When set (schedules-in-slide flag ON + a `#repos/{ws}/schedules...` route is active), forces the "Scheduled"
     * (`loops`) slide active so a deep-linked or redirected schedule surface lands on the right segment (AC-03
     * deep-link / AC-04 redirect).
     */
    forceScope?: ActivityScope;
}

export function ChatListPane({
    running,
    queued,
    history,
    isPaused,
    isPauseResumeLoading,
    isRefreshing,
    selectedTaskId,
    isMobile,
    now,
    workspaceId,
    unseenProcessIds,
    awaitingInputProcessIds,
    onMarkAllRead,
    onMarkRead,
    onMarkUnread,
    onSelectTask,
    onPauseResume,
    pausedUntil,
    isAutopilotPaused,
    autopilotPausedUntil,
    isAutopilotPauseLoading,
    onPauseResumeAutopilot,
    pauseSource,
    autopilotPauseSource,
    taskDelayMinutes,
    taskDelayUntil,
    autopilotTaskDelayMinutes,
    autopilotTaskDelayUntil,
    onSetTaskDelay,
    onSkipTaskDelay,
    onRefresh,
    onOpenDialog,
    fetchQueue,
    pauseReason,
    repoGate,
    onReleaseRepoGate,
    repoGateReleaseLoading,
    hasMore,
    loadingMore,
    onLoadMore,
    searchResults,
    searchLoading,
    searchTotal,
    searchHasMore,
    searchLoadingMore,
    onSearchQueryChange,
    onLoadMoreSearchResults,
    activeTab,
    onNewChat,
    selectedRalphSessionId,
    onSelectRalphSession,
    groupPins = EMPTY_GROUP_PINS,
    onSetGroupPin,
    onReorderPins,
    cursorTaskId,
    forceScope,
    quotaRoutingTarget,
}: ChatListPaneProps) {
    const { state: queueState } = useQueue();
    const isTaskSubmitting = queueState.isTaskSubmitting;

    const { quotaData } = useAgentProvidersQuota(quotaRoutingTarget ?? workspaceId);

    // Quota risk for the pause pills — computed once so both pills share the same value.
    const pillMostConstrained = getMostConstrainedProviderQuota(quotaData);
    const pillRemainingPercent = pillMostConstrained?.remainingPercent ?? 100;
    const pillRiskClass = getQuotaRiskClass(pillRemainingPercent);

    // Per-clone client: list-row queue/history/summarize/rename actions target this clone's server. workspaceId may
    // be undefined (e.g. floating panes) → default origin client, unchanged.
    const cloneClient = useCocClient(workspaceId);
    const allDelayLabel = schedulerDelayLabel(taskDelayMinutes, 'all');
    const autopilotDelayLabel = schedulerDelayLabel(autopilotTaskDelayMinutes, 'autopilot');

    /** Check if a task is the currently selected one (processId-aware). */
    const isSelected = useCallback((taskId: string): boolean => {
        if (!selectedTaskId) return false;
        if (taskId === selectedTaskId) return true;
        // selectedTaskId is a processId; check if bare taskId matches via prefix
        if (!isQueueProcessId(taskId) && toQueueProcessId(taskId) === selectedTaskId) return true;
        return false;
    }, [selectedTaskId]);

    const { state: appState } = useApp();
    const botControlBaseUrl = lookupCloneBaseUrl(quotaRoutingTarget ?? workspaceId);
    const botControlScope = `${botControlBaseUrl ?? ''}|${workspaceId ?? ''}`;
    const [botControlSnapshots, setBotControlSnapshots] = useState<{
        scope: string;
        controls: Map<string, { original: unknown; current?: BotControlPresentation }>;
    }>({ scope: botControlScope, controls: new Map() });
    useBotControlUpdates(botControlBaseUrl, workspaceId, update => {
        const row = [...running, ...queued, ...history].find(
            item => (item.processId ?? ensureQueueProcessId(item.id)) === update.processId || item.id === update.processId,
        );
        if (!row) return;
        setBotControlSnapshots(prev => {
            const controls = new Map(prev.scope === botControlScope ? prev.controls : []);
            controls.set(row.id, { original: row.botControl, current: update.control });
            return { scope: botControlScope, controls };
        });
    });
    useEffect(() => {
        const rows = [...running, ...queued, ...history];
        setBotControlSnapshots(prev => {
            if (prev.scope !== botControlScope) return { scope: botControlScope, controls: new Map() };
            const controls = new Map([...prev.controls].filter(([id, snapshot]) => (
                rows.some(row => row.id === id && row.botControl === snapshot.original)
            )));
            return controls.size === prev.controls.size ? prev : { ...prev, controls };
        });
    }, [running, queued, history, botControlScope]);
    /**
     * The activity tab no longer renders a type-filter dropdown — chats and automations are surfaced through the
     * scope segmented control instead. `excludedTypes` is still read from `AppContext` so any filters persisted
     * server-side via `SET_WELCOME_PREFERENCES` remain applied.
     */
    const excludedTypes = useMemo(() => new Set(appState.myWorkExcludedTypes), [appState.myWorkExcludedTypes]);

    // Fetch all crons server-wide for inline indicators and the "Scheduled" scope tab.
    const { cronStateByProcess, processIdsWithCrons, cronProcessCount } = useAllCrons();
    const cronEnabled = isCronEnabled();

    // Pin / archive state. Read before the folder block below, which needs the archived set to keep an all-archived
    // folder on screen at count 0.
    const prefs = useChatPrefs();
    const { pinnedChatIds, archivedChatIds, pinChat: onPinChat, unpinChat: onUnpinChat, archiveChat: onArchiveChat, unarchiveChat: onUnarchiveChat, archiveChats: onArchiveChats, unarchiveChats: onUnarchiveChats } = prefs;

    // ── Chat folders (AC-04) ───────────────────────────────────────────────
    const folders = useChatListFolders({ workspaceId, pinnedChatIds, archivedChatIds, onArchiveChats, onUnarchiveChats });
    const {
        chatFolders, foldersById, folderIdByProcess, groupFolderMap, collapsedFolderIds,
        chatFolderMutations, chatFolderArchive, moveToFolder, moveGroupToFolder,
        folderMenu, closeFolderMenu, folderMenuItems, buildMoveToFolderItems, buildGroupMoveToFolderItems,
    } = folders;

    // The desktop "+ New chat" button is a drop target for session-context drags.
    const {
        newChatDropActive,
        resetNewChatDropState,
        handleNewChatDragEnter,
        handleNewChatDragOver,
        handleNewChatDragLeave,
        handleNewChatDrop,
    } = useNewChatSessionDrop({
        seedWorkspaceId: quotaRoutingTarget ?? workspaceId,
        openNewChat: onNewChat ?? onOpenDialog,
    });

    const [searchQuery, setSearchQueryRaw] = useState('');
    const [searchVisible, setSearchVisible] = useState(false);
    const searchInputRef = useRef<HTMLInputElement>(null);
    const containerRef = useRef<HTMLDivElement>(null);
    const { isWide: showFullBotBadge } = useContainerWidth(containerRef, { wideThreshold: 360, mediumThreshold: 280 });
    const pauseAllTriggerRef = useRef<HTMLButtonElement>(null);
    const pauseAutopilotTriggerRef = useRef<HTMLButtonElement>(null);

    // ── Folder drag and drop (AC-07) ───────────────────────────────────────
    // The list already hosts three drags: queue reorder, queue touch-reorder,
    // and session-context. Folder filing adds no fourth gesture — it rides the
    // chat-row drag with a second MIME, and only the targets are new. Every
    // handler below declines a drag that does not advertise a folder MIME, so
    // the queued section stays a reorder-only target and its handlers, which
    // already require `QUEUE_DRAG_MIME`, never see a folder payload they would
    // act on.
    const chatListAutoScroll = useChatListDragAutoScroll(containerRef);
    const folderDnd = useChatFolderDragDrop({
        workspaceId,
        folderIdByProcess,
        moveToFolder,
        // A dropped GROUP row files against its key with one write, never a batch over its children — the same call
        // the context menu makes.
        groupFolderByKey: groupFolderMap,
        moveGroupToFolder: (type, groupId, folderId) =>
            moveGroupToFolder(type as ProcessGroupFolderType, groupId, folderId),
        reorderFolders: chatFolderMutations.reorderFolders,
        onDragFinished: chatListAutoScroll.stop,
    });

    // ── Pinned reorder drag ────────────────────────────────────────────────
    // Rides the same row drag as folder filing (one more MIME); only wrappers
    // around Pinned-section entries answer it. The full order covers every pin,
    // including ones hidden by a filter or shown under Running, so those keep
    // their slots when the new order is saved.
    const pinnedFullOrder = useMemo(() => {
        if (!onReorderPins) return [];
        const pinnedAtById = new Map<string, string | undefined>();
        for (const task of [...running, ...history]) {
            if (task && typeof task.id === 'string' && !pinnedAtById.has(task.id)) pinnedAtById.set(task.id, task.pinnedAt);
        }
        return buildPinnedFullOrder(pinnedChatIds ?? [], pinnedAtById, groupPins);
    }, [onReorderPins, running, history, pinnedChatIds, groupPins]);
    const pinnedDnd = usePinnedReorderDragDrop({
        enabled: !!onReorderPins,
        workspaceId,
        fullOrder: pinnedFullOrder,
        onReorder: (entries) => onReorderPins?.(entries),
        onDragFinished: chatListAutoScroll.stop,
    });

    /** Spread onto every region a chat can be dragged out of a folder into. */
    const unfiledDropProps = useMemo(() => ({
        onDragOver: folderDnd.handleUnfiledDragOver,
        onDrop: folderDnd.handleUnfiledDrop,
        'data-drop-unfile': folderDnd.unfiledDropActive ? 'true' : undefined,
    }), [folderDnd.handleUnfiledDragOver, folderDnd.handleUnfiledDrop, folderDnd.unfiledDropActive]);

    /**
     * Activity-tab scope segmented control: filters by task source.
     *   - 'chat' → chat tasks that are not scheduled runs
     *   - 'auto' → automations (run-script / run-workflow) that are not scheduled runs
     *   - 'loops' → "Scheduled" scope: scheduled-job runs ∪ chats with a `/cron` (id kept as 'loops' for the
     *     persisted value + test ids)
     *   - 'all' → no source filter Persisted in localStorage so the user's choice survives reloads. Default is 'all'
     *     to preserve the pre-existing behavior of showing every task.
     */
    const { activeScope, setActiveScope } = useActivityScope(forceScope);

    const setSearchQuery = useCallback((q: string) => {
        setSearchQueryRaw(q);
        onSearchQueryChange?.(q);
    }, [onSearchQueryChange]);

    const isServerSearchActive = searchResults != null;
    const [contextMenu, setContextMenu] = useState<ChatListContextMenuState | null>(null);
    const [selectedHistoryIds, setSelectedHistoryIds] = useState<Set<string>>(new Set());
    const [anchorHistoryId, setAnchorHistoryId] = useState<string | null>(null);
    const [summarizeDialogOpen, setSummarizeDialogOpen] = useState(false);
    const [summarizeDialogIds, setSummarizeDialogIds] = useState<string[]>([]);
    const [renameTarget, setRenameTarget] = useState<{ taskId: string; title: string } | null>(null);
    const {
        pauseMenuScope, setPauseMenuScope, selectPauseDuration, selectTaskDelay, skipTaskDelay,
        queuePauseRemaining, queuePauseResumeTime, autopilotPauseRemaining, queueTaskDelayRemaining, autopilotTaskDelayRemaining,
        insertingPauseAt, setInsertingPauseAt, pauseMarkerMenuIndex, setPauseMarkerMenuIndex,
        openPauseMarkerMenu, handleInsertPauseMarker, handleRemovePauseMarker,
        isAdmitting, handleAdmit, handleUnadmit, handleCancel, handleFreeze, handleUnfreeze,
        handleMoveUp, handleMoveToTop, handleMoveToPosition, deleteChatDirect, handleDeleteChat,
    } = useChatListQueueControls({
        workspaceId, quotaRoutingTarget, now, pausedUntil, autopilotPausedUntil, taskDelayUntil, autopilotTaskDelayUntil,
        onPauseResume, onPauseResumeAutopilot, onSetTaskDelay, onSkipTaskDelay, fetchQueue, cloneClient,
    });

    const groupPinKeys = useMemo(
        () => new Set(groupPins.map(pin => getGroupPinKey(pin.type, pin.groupId))),
        [groupPins],
    );
    const isGroupPinned = useCallback(
        (type: ProcessGroupPinType, groupId: string) => groupPinKeys.has(getGroupPinKey(type, groupId)),
        [groupPinKeys],
    );
    const setGroupPinned = useCallback((type: ProcessGroupPinType, groupId: string, pinned: boolean) => {
        onSetGroupPin?.(type, groupId, pinned);
    }, [onSetGroupPin]);

    useEffect(() => {
        setSearchQueryRaw('');
        onSearchQueryChange?.('');
        setSearchVisible(false);
    }, [workspaceId]);

    useEffect(() => {
        const root = containerRef.current;
        if (!root) return;
        const prev = root.querySelectorAll<HTMLElement>('[data-cursor="true"]');
        prev.forEach(el => {
            el.removeAttribute('data-cursor');
            el.classList.remove('outline', 'outline-1', 'outline-accent/60');
        });
        if (!cursorTaskId) return;
        let target: HTMLElement | null = null;
        try {
            target = root.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(cursorTaskId)}"]`);
        } catch {
            target = null;
        }
        if (!target) return;
        target.setAttribute('data-cursor', 'true');
        target.classList.add('outline', 'outline-1', 'outline-accent/60');
    }, [cursorTaskId, running, queued, history, searchResults]);

    // Ctrl+F opens the list search, routed by keyboard focus through the shared helper (yields to native find in the
    // detail pane, bails when this pane is hidden, and never steals focus from another visible search panel).
    useScopedFindShortcut(containerRef, () => {
        setSearchVisible(true);
        setTimeout(() => searchInputRef.current?.focus(), 0);
    });

    useEffect(() => {
        const handler = (e: KeyboardEvent) => {
            // Focus tracking for the list shortcuts. `focusInList` is true when the keydown originates from inside
            // the chat-list pane; Ctrl+N gates on `focusElsewhereWithChatOpen`.
            const target = e.target as Node | null;
            const focusInList = !!(target && containerRef.current?.contains(target));
            const focusElsewhereWithChatOpen = !focusInList && !!selectedTaskId;
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n' && !e.shiftKey && !e.altKey) {
                // ⌘N / Ctrl+N — primary "New chat" shortcut. Only intercept when the activity pane is visible and
                // focus isn't in an open conversation (so users editing a chat aren't disrupted).
                if (!containerRef.current || containerRef.current.offsetParent === null) return;
                if (focusElsewhereWithChatOpen) return;
                e.preventDefault();
                (onNewChat ?? onOpenDialog)?.();
            }
            if (e.key === 'Escape' && searchVisible) {
                setSearchQuery('');
                setSearchVisible(false);
            }
            if (e.key === 'Escape' && selectedHistoryIds.size > 0) {
                setSelectedHistoryIds(new Set());
                setAnchorHistoryId(null);
            }
        };
        document.addEventListener('keydown', handler);
        return () => document.removeEventListener('keydown', handler);
    }, [searchVisible, onNewChat, onOpenDialog, selectedHistoryIds.size, selectedTaskId]);

    const rowDrag = useChatListRowDrag({ running, queued, history, workspaceId, selectedHistoryIds, folderDnd });
    const tasks = useChatListTasks({
        running, queued, history, activeTab, unseenProcessIds,
        excludedTypes, searchQuery, activeScope, processIdsWithCrons, pinnedChatIds, archivedChatIds,
    });
    const {
        tabFilteredRunning, tabFilteredQueued, visibleTabFilteredRunning, visibleTabFilteredQueued, activeQueued, frozenQueued,
        archivedSpawnedTreeGroups, scopeCounts, visibleFilteredArchived, chatAllItems,
    } = tasks;

    // Only explicit user expansions are tracked; groups otherwise render
    // collapsed immediately, including the first paint after workspace changes.
    const [expandedGroupState, setExpandedGroupState] = useState<{ workspaceId?: string; groups: Set<string> }>({
        workspaceId,
        groups: new Set(),
    });
    const toggleGroup = useCallback((planFilePath: string) => {
        setExpandedGroupState(prev => {
            const groups = new Set(prev.workspaceId === workspaceId ? prev.groups : []);
            groups.has(planFilePath) ? groups.delete(planFilePath) : groups.add(planFilePath);
            return { workspaceId, groups };
        });
    }, [workspaceId]);

    useEffect(() => {
        setExpandedGroupState(prev => {
            if (prev.workspaceId === workspaceId && prev.groups.size === 0) return prev;
            return { workspaceId, groups: new Set() };
        });
    }, [workspaceId]);

    // Count pinned tasks that are still running (not yet in history)
    const pinnedRunningCount = useMemo(() => {
        if (!pinnedChatIds) return 0;
        return visibleTabFilteredRunning.filter(t => pinnedChatIds.has(t.id)).length;
    }, [visibleTabFilteredRunning, pinnedChatIds]);

    const {
        showRunning, setShowRunning,
        showQueued, setShowQueued,
        showFrozen, setShowFrozen,
        showPinned, setShowPinned,
        showHistory, setShowHistory,
        showArchived, setShowArchived,
    } = useChatListSectionVisibility();

    /** Filter chip selection on the redesigned chats tab. */
    const [chatFilter, setChatFilter] = useState<'all' | 'running' | 'failed'>('all');

    /** Platform-aware modifier key labels for the search and New chat kbd hints. */
    const kbdLabel = useMemo(() => platformShortcutLabel('F'), []);
    const newChatKbdLabel = useMemo(() => platformShortcutLabel('N'), []);

    const groups = useChatListGroups({
        running, history, activeTab, workspaceId, unseenProcessIds,
        tasks, groupPins, excludedTypes, searchQuery, chatFilter, pinnedChatIds, archivedChatIds,
        chatFolders, folderIdByProcess, groupFolderMap, collapsedFolderIds,
    });
    const {
        folderSearchQuery, groupFolderIndex, activityFolderRows, chatFolderRows,
        activityRunningEntries, pinnedActivityEntries, pinnedActivityMarkReadTasks,
        dateBucketedHistory, activityCompletedEntries, activityCompletedMarkReadTasks,
        chatGroups, todayGrouped, weekGrouped, olderGrouped,
        chatRangeRows, activityRangeRows, visibleHistorySelectionIds,
    } = groups;

    const {
        draggedTaskId,
        dropTargetIndex,
        dropPosition,
        createDragStartHandler,
        createDragEndHandler,
        createDragOverHandler,
        createDragEnterHandler,
        createDragLeaveHandler,
        createDropHandler,
    } = useQueueDragDrop();

    const touchDrag = useQueueTouchDragDrop();

    // Merge drag state from desktop (HTML5) and mobile (touch) hooks
    const activeDraggedTaskId = draggedTaskId || touchDrag.draggedTaskId;
    const activeDropTargetIndex = dropTargetIndex ?? touchDrag.dropTargetIndex;
    const activeDropPosition = dropPosition || touchDrag.dropPosition;

    const selection = useChatListSelection({
        onSelectTask, isMobile, selectedHistoryIds, setSelectedHistoryIds, anchorHistoryId, setAnchorHistoryId, setContextMenu, visibleHistorySelectionIds,
    });
    const { closeContextMenu } = selection;

    const handleRenameConfirm = useCallback(async (newTitle: string) => {
        if (!renameTarget) return;
        const processId = ensureQueueProcessId(renameTarget.taskId);
        setRenameTarget(null);
        try {
            await chatRpc(cloneClient).updateChat({ chat: { id: processId, title: newTitle }, updateMask: { paths: ['title'] } });
            fetchQueue();
        } catch { /* WS will sync eventually */ }
    }, [renameTarget, fetchQueue, cloneClient]);

    const contextMenuItems = useMemo<ContextMenuItem[]>(() => buildChatListContextMenuItems({
        contextMenu,
        queued,
        running,
        history,
        unseenProcessIds,
        pinnedChatIds,
        archivedChatIds,
        onMarkRead,
        onMarkUnread,
        onPinChat,
        onUnpinChat,
        onArchiveChat,
        onUnarchiveChat,
        onArchiveChats,
        onUnarchiveChats,
        onSetGroupPin,
        setGroupPinned,
        closeContextMenu,
        deleteChatDirect,
        isAutopilotPaused,
        buildMoveToFolderItems,
        buildGroupMoveToFolderItems,
        handleAdmit,
        handleCancel,
        handleDeleteChat,
        handleFreeze,
        handleMoveToTop,
        handleMoveUp,
        handleUnadmit,
        handleUnfreeze,
        setRenameTarget,
        setSelectedHistoryIds,
        setSummarizeDialogIds,
        setSummarizeDialogOpen,
    }), [contextMenu, queued, running, history, unseenProcessIds, pinnedChatIds, archivedChatIds, onMarkRead, onMarkUnread, onPinChat, onUnpinChat, onArchiveChat, onUnarchiveChat, onArchiveChats, onUnarchiveChats, onSetGroupPin, setGroupPinned, closeContextMenu, deleteChatDirect, workspaceId, onSelectTask, fetchQueue, isAutopilotPaused, buildMoveToFolderItems, buildGroupMoveToFolderItems]);

    const renderChatListRow = useChatListRow({
        running, unseenProcessIds, awaitingInputProcessIds, isAutopilotPaused, workspaceId, quotaRoutingTarget, isMobile, onSelectTask,
        drag: rowDrag, selection, prefs, selectedHistoryIds, isSelected, folderSearchQuery, foldersById, folderIdByProcess, groupFolderIndex,
        botControlSnapshots, botControlScope, showFullBotBadge, cronEnabled, cronStateByProcess, setRenameTarget,
    });

    const { renderRalphSessionGroup, renderSpawnedTreeEntry, renderFoldersSection, renderPinnedEntry, renderPinnedActivityEntry } = useChatListRowGroups({
        workspaceId, selectedTaskId, selectedRalphSessionId, now, unseenProcessIds, isMobile, onSelectTask, onSelectRalphSession, onSetGroupPin,
        renderChatListRow, tasks, groups, folders, folderDnd, pinnedDnd, drag: rowDrag, selection,
        selectedHistoryIds, setSelectedHistoryIds, setContextMenu, isGroupPinned, setGroupPinned,
    });

    // When a server-side search is active, always render the main body so FTS5 results
    // can be displayed even when the locally-loaded history page is empty.
    if (running.length === 0 && queued.length === 0 && history.length === 0 && !isServerSearchActive) {
        return (
            <>
            {activeTab !== 'chats' && repoGate && (
                <div className="p-2 pb-0">
                    <RepoGateBanner gate={repoGate} onRelease={onReleaseRepoGate} releasing={repoGateReleaseLoading} />
                </div>
            )}
            <div className="p-4 text-center text-sm text-ink-faint" data-testid="queue-empty-state">
                {isRefreshing && (
                    <div className="mb-2 animate-pulse" data-testid="queue-refreshing-indicator">{tr('chat.refreshing')}</div>
                )}
                {activeTab === 'chats' ? (
                    <div>{tr('chat.noChatsYet')}</div>
                ) : isPaused ? (
                    <>
                        <div className="mb-2">{tr('chat.queueIsPaused')}</div>
                        <Button
                            variant="ghost"
                            size="sm"
                            disabled={isPauseResumeLoading}
                            onClick={() => onPauseResume()}
                            data-testid="repo-pause-resume-btn-empty"
                        >
                            {tr('chat.resume2')}
                        </Button>
                    </>
                ) : (
                    <>
                        <div className="mb-2">{workspaceId ? tr('chat.noTasksInQueueForThis') : tr('chat.noTasksInQueue')}</div>
                        {/* Activity-tab empty state exposes a desktop-visible "+ New" action so users can start a chat
                            without switching tabs or relying on the mobile-only FAB. */}
                        {!activeTab && onNewChat && workspaceId && (
                            <Button
                                variant="ghost"
                                size="sm"
                                onClick={onNewChat}
                                className={cn(isMobile && 'hidden')}
                                data-testid="activity-empty-new-chat-btn"
                            >
                                {tr('chat.new')}
                            </Button>
                        )}
                    </>
                )}
            </div>
            {isMobile && onNewChat && (
                <button
                    className="mobile-fab"
                    onClick={onNewChat}
                    data-testid="mobile-new-chat-fab-empty"
                    aria-label={tr('chat.newChat')}
                >
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                        <path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"/>
                    </svg>
                </button>
            )}
            </>
        );
    }

    return (
        <>
            {/* No top padding on this scroll container: the sticky "New chat" header (`top-0`) full-bleeds to the
                container edges, so any top padding here would sit ABOVE it as a gap (sticky top-0 clamps to the
                padding edge, so a negative header margin can't cancel it). */}
            <div
                ref={containerRef}
                className="px-2 pb-2 md:px-4 md:pb-4 flex flex-col gap-2 md:gap-3 overflow-y-auto flex-1"
                data-testid="chat-list-pane"
            >
                {/* ── Chats tab: redesigned status-grouped list ── */}
                {activeTab === 'chats' && chatGroups && (
                    <>
                        <div
                            className="sticky top-0 z-10 -mx-2 md:-mx-4 px-2 md:px-4 py-1.5 md:py-2 flex flex-col gap-2 md:gap-3 border-b border-line dark:border-line-dark bg-white/[0.98] dark:bg-page-dark/[0.98] backdrop-blur-md backdrop-saturate-150"
                            data-testid="chat-list-fixed-header"
                        >
                        <div className="flex items-center justify-between gap-2">
                            <Button variant="ghost" size="sm" onClick={onNewChat ?? onOpenDialog} className={cn("self-start", isMobile && "hidden")} data-testid="new-chat-btn">
                                {tr('chat.newChat2')}
                            </Button>
                        </div>

                        {/* Search bar — hidden by default; revealed with Ctrl+F / ⌘F (see the keydown handler). */}
                        {searchVisible && (
                        <div className="relative">
                            <span className="absolute left-[7px] top-1/2 -translate-y-1/2 text-ink-faint dark:text-ink-dark-soft pointer-events-none" aria-hidden="true">
                                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                                    <circle cx="7" cy="7" r="4.5" />
                                    <path d="M10.5 10.5l3 3" />
                                </svg>
                            </span>
                            <input
                                ref={searchInputRef}
                                type="text"
                                placeholder={tr('chat.search')}
                                value={searchQuery}
                                onChange={e => setSearchQuery(e.target.value)}
                                className="w-full h-7 rounded-md border border-line dark:border-[#474749] bg-[#f7f7f8] dark:bg-page-dark pl-[26px] pr-14 text-[12.5px] leading-none text-ink dark:text-ink-dark placeholder:text-ink-faint outline-none focus:border-accent dark:focus:border-accent-dark focus:bg-white dark:focus:bg-panel-dark focus:shadow-[0_0_0_3px_rgba(91,75,219,0.22)]"
                                data-testid="queue-search-input"
                                aria-label={tr('chat.searchConversations')}
                            />
                            {searchLoading && (
                                <span className="absolute right-2 top-1/2 -translate-y-1/2 text-ink-faint animate-pulse" data-testid="search-loading-indicator">⏳</span>
                            )}
                            {!searchQuery && !searchLoading && (
                                <kbd className="[@media(pointer:coarse)]:hidden absolute right-[6px] top-1/2 -translate-y-1/2 text-[10.5px] font-mono text-ink-faint dark:text-ink-dark-soft border border-line dark:border-[#474749] bg-white dark:bg-panel-dark rounded-[3px] px-1 py-px pointer-events-none select-none">
                                    {kbdLabel}
                                </kbd>
                            )}
                            {searchQuery && !searchLoading && (
                                <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1.5">
                                    <span className="text-ink-faint tabular-nums text-[10px]" data-testid="search-match-count">
                                        {isServerSearchActive ? searchTotal ?? 0 : chatAllItems.pinned.length + chatAllItems.unpinned.length + chatAllItems.archived.length}
                                    </span>
                                    <button
                                        className="text-ink-faint hover:text-[#333] dark:hover:text-ink-dark leading-none text-[12px]"
                                        onClick={() => setSearchQuery('')}
                                        data-testid="chat-search-close"
                                        aria-label={tr('chat.clearSearch')}
                                    >✕</button>
                                </div>
                            )}
                        </div>
                        )}

                        {/* Filter chips: All / Running / Failed (chips with zero count auto-hide except All) */}
                        {!isServerSearchActive && (
                            <div className="flex flex-wrap gap-[3px]" role="tablist" aria-label={tr('chat.filterChats')}>
                                {([
                                    { id: 'all' as const, label: tr('common.all'), count: chatGroups.counts.all },
                                    { id: 'running' as const, label: tr('chat.running2'), count: chatGroups.counts.running, dot: 'running' as const },
                                    { id: 'failed' as const, label: tr('chat.failed2'), count: chatGroups.counts.failed, dot: 'failed' as const },
                                ]).filter(c => c.id === 'all' || c.count > 0).map(chip => {
                                    const isOn = chatFilter === chip.id;
                                    return (
                                        <button
                                            key={chip.id}
                                            role="tab"
                                            aria-selected={isOn}
                                            data-filter={chip.id}
                                            data-testid={`chat-filter-chip-${chip.id}`}
                                            onClick={() => setChatFilter(chip.id)}
                                            className={cn(
                                                'inline-flex items-center gap-[5px] rounded-[5px] border px-[7px] py-[4px] text-[11.5px] leading-none transition-[background-color,color,border-color] duration-100',
                                                isOn
                                                    ? 'text-ink dark:text-[#ffffff] bg-accent/[0.10] dark:bg-accent-dark/[0.16] border-accent/35 dark:border-accent-dark/40'
                                                    : 'text-[#606060] dark:text-ink-dark-muted border-transparent hover:bg-[#f5f5f5] dark:hover:bg-[#2a2a2b] hover:text-ink dark:hover:text-ink-dark',
                                            )}
                                        >
                                            {chip.dot === 'running' && (
                                                <span className="inline-block w-[5px] h-[5px] rounded-full bg-accent dark:bg-accent-dark animate-pulse" aria-hidden="true" />
                                            )}
                                            {chip.dot === 'failed' && (
                                                <span className="inline-block w-[5px] h-[5px] rounded-full bg-red-500" aria-hidden="true" />
                                            )}
                                            <span>{chip.label}</span>
                                            <span className={cn('font-mono text-[10.5px] tabular-nums', isOn ? 'text-accent dark:text-accent-dark' : 'text-[#9d9d9d] dark:text-[#7d7d7d]')}>
                                                {chip.count}
                                            </span>
                                        </button>
                                    );
                                })}
                            </div>
                        )}
                        </div>

                        {/* FTS5 server-side search results (replaces normal sections when active) */}
                        {isServerSearchActive ? (
                            <div data-testid="chat-search-results">
                                <div className="flex items-center gap-1 text-[11px] uppercase text-ink-faint dark:text-ink-dark-soft font-medium mb-1">
                                    {tr('chat.searchResults')}
                                    <span className="text-[10px]">({searchResults!.length}{searchTotal != null && searchTotal > searchResults!.length ? ` ${tr('chat.ofSearchTotal', { searchTotal })}` : ''})</span>
                                </div>
                                {searchQuery.length === 1 && (
                                    <div className="text-[10px] text-ink-faint dark:text-[#bbb] italic" data-testid="chat-search-min-chars-hint">
                                        {tr('chat.type2CharactersToSearchAll')}
                                    </div>
                                )}
                                {searchResults!.length === 0 && !searchLoading && (
                                    <div className="text-[10px] text-ink-faint dark:text-[#bbb]" data-testid="chat-search-no-results">
                                        {tr('chat.noMatchingChatsFound')}
                                    </div>
                                )}
                                <div className="-mx-2 md:-mx-4 mt-1 flex flex-col">
                                    {searchResults!.map(task => (
                                        <React.Fragment key={task.id}>
                                            {renderChatListRow(task, searchResults!, { dataTestid: 'chat-search-result-item' })}
                                            {task._searchSnippet && (
                                                <div
                                                    className="px-3 pb-1 -mt-px text-[10px] truncate text-ink-faint dark:text-[#bbb] [&_mark]:bg-yellow-200 [&_mark]:dark:bg-yellow-700/50 [&_mark]:text-inherit [&_mark]:rounded-sm [&_mark]:px-px"
                                                    data-testid="chat-search-snippet"
                                                >
                                                    <SnippetText snippet={task._searchSnippet} />
                                                </div>
                                            )}
                                        </React.Fragment>
                                    ))}
                                </div>
                                {searchHasMore && onLoadMoreSearchResults && (
                                    <div className="px-4 py-2">
                                        <button
                                            onClick={onLoadMoreSearchResults}
                                            disabled={searchLoadingMore}
                                            className="w-full text-xs text-ink-faint dark:text-[#858585] hover:text-[#3c3c3c] dark:hover:text-ink-dark disabled:opacity-50 disabled:cursor-not-allowed py-1"
                                            data-testid="chat-search-load-more-btn"
                                        >
                                            {searchLoadingMore ? tr('common.loading') : tr('chat.loadMoreResults')}
                                        </button>
                                    </div>
                                )}
                            </div>
                        ) : (
                            /* Status-priority groups: Running → Pinned → Today → This week → Older → Archived */
                            <div className="-mx-2 md:-mx-4 flex flex-col">
                                {(() => {
                                    const sections = [
                                        { id: 'running', label: tr('chat.running2'), items: chatGroups.runningChats, variant: 'running' as const },
                                        { id: 'pinned', label: tr('chat.pinned'), items: chatGroups.pinnedChats, variant: 'pinned' as const },
                                        // Folders sit here — after Running/Pinned, before the date buckets.
                                        { id: 'today', label: tr('chat.today'), items: todayGrouped, variant: 'plain' as const },
                                        { id: 'week', label: tr('chat.thisWeek'), items: weekGrouped, variant: 'plain' as const },
                                        { id: 'older', label: tr('chat.older'), items: olderGrouped, variant: 'plain' as const },
                                    ];
                                    const visible = sections.filter(s => s.items.length > 0);
                                    const dateBucketIds = new Set(['today', 'week', 'older']);
                                    const rendered = visible
                                        .map(section => (
                                            <div
                                                key={section.id}
                                                data-section={section.id}
                                                // Dragging a chat back out onto a date bucket unfiles
                                                // it; Running and Pinned are not unfile targets, since
                                                // a filed row legitimately appears in both.
                                                {...(dateBucketIds.has(section.id) ? unfiledDropProps : {})}
                                            >
                                                <div
                                                    className={cn(
                                                        'sticky top-0 z-[2] flex items-center justify-between px-3 py-1 border-b backdrop-blur-md backdrop-saturate-150',
                                                        section.variant === 'running' && 'bg-accent/[0.07] dark:bg-accent-dark/[0.10] border-line/80 dark:border-line-dark/80',
                                                        section.variant === 'pinned' && 'bg-white/[0.94] dark:bg-page-dark/[0.94] border-line/80 dark:border-line-dark/80',
                                                        section.variant === 'plain' && 'bg-white/[0.94] dark:bg-page-dark/[0.94] border-line/80 dark:border-line-dark/80',
                                                    )}
                                                >
                                                    <span className={cn(
                                                        'inline-flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em]',
                                                        section.variant === 'running' && 'text-accent dark:text-accent-dark',
                                                        section.variant === 'pinned' && 'text-ink-faint dark:text-ink-dark-soft',
                                                        section.variant === 'plain' && 'text-ink-faint dark:text-ink-dark-soft',
                                                    )}>
                                                        {section.variant === 'running' && (
                                                            <span className="w-[5px] h-[5px] rounded-full bg-accent dark:bg-accent-dark animate-pulse" aria-hidden="true" />
                                                        )}
                                                        {section.variant === 'pinned' && (
                                                            <span className="w-[5px] h-[5px] rounded-full bg-accent dark:bg-accent-dark" aria-hidden="true" />
                                                        )}
                                                        {section.label}
                                                    </span>
                                                    <span className={cn(
                                                        'text-[10px] leading-none font-mono tabular-nums',
                                                        section.variant === 'running' ? 'text-accent dark:text-accent-dark font-semibold' : 'text-ink-faint dark:text-ink-dark-soft',
                                                    )}>{section.items.length}</span>
                                                 </div>
                                                 {section.variant === 'pinned' && section.items.map(entry => renderPinnedEntry(entry as PinnedListEntry, chatRangeRows))}
                                                 {section.variant !== 'pinned' && section.items.map((entry: RalphHistoryEntry | SpawnedTreeEntry) => {
                                                       if (isSpawnedTreeEntry(entry)) {
                                                           return renderSpawnedTreeEntry(entry, chatRangeRows);
                                                       }
                                                       if (entry.kind === 'ralph-session') {
                                                           return renderRalphSessionGroup(entry as RalphSession, chatRangeRows);
                                                       }
                                                     return renderChatListRow(entry, chatRangeRows);
                                                 })}
                                            </div>
                                        ));
                                    const firstDateBucket = visible.findIndex(s => dateBucketIds.has(s.id));
                                    const cut = firstDateBucket === -1 ? rendered.length : firstDateBucket;
                                    return [
                                        ...rendered.slice(0, cut),
                                        <React.Fragment key="folders">{renderFoldersSection(chatFolderRows, chatRangeRows)}</React.Fragment>,
                                        ...rendered.slice(cut),
                                    ];
                                })()}

                                {chatGroups.flatVisible.length === 0 && !searchQuery && (
                                    <div className="text-center text-xs text-ink-faint py-4 px-3">
                                        {chatFilter === 'all' ? tr('chat.noChatSessionsYet') : tr('chat.noChatsMatchThisFilter')}
                                    </div>
                                )}
                                {chatGroups.flatVisible.length === 0 && searchQuery && (
                                    <div className="text-center text-xs text-ink-faint py-4 px-3" data-testid="chat-search-empty-state">
                                        {tr('chat.noChatsMatchingSearchQuery', { searchQuery })}
                                    </div>
                                )}

                                {workspaceId && !isRepoGroupWorkspaceId(workspaceId) && !searchQuery && (
                                    <CopilotCliSessionsSection
                                        client={cloneClient}
                                        repoId={workspaceId}
                                        onOpenChat={chatId => onSelectTask(chatId)}
                                        onImported={onRefresh}
                                    />
                                )}

                                {(chatGroups.archivedChats.length > 0 || chatGroups.archivedSpawnedTrees.length > 0) && (
                                    <div data-section="archived">
                                        <button
                                            className="sticky top-0 z-[2] w-full flex items-center justify-between px-3 py-1 border-b bg-white/[0.94] dark:bg-page-dark/[0.94] border-line/80 dark:border-line-dark/80 hover:bg-[#f5f5f5] dark:hover:bg-panel-dark transition-colors backdrop-blur-md backdrop-saturate-150"
                                            onClick={() => setShowArchived(!showArchived)}
                                            data-testid="chat-archived-toggle"
                                        >
                                            <span className="inline-flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-ink-faint dark:text-ink-dark-soft">
                                                <span className="text-[10px]">{showArchived ? '▼' : '▶'}</span>
                                                {tr('chat.archived')}
                                            </span>
                                            <span className="text-[10px] leading-none font-mono tabular-nums text-ink-faint dark:text-ink-dark-soft">{chatGroups.archivedChats.length + chatGroups.archivedSpawnedTrees.length}</span>
                                        </button>
                                        {showArchived && (
                                            <div className="opacity-70">
                                                {chatGroups.archivedSpawnedTrees.map(entry => renderSpawnedTreeEntry(entry, chatRangeRows))}
                                                {chatGroups.archivedChats.map(task => renderChatListRow(task, chatGroups.archivedChats))}
                                            </div>
                                        )}
                                    </div>
                                )}
                            </div>
                        )}
                    </>
                )}

                {/* ── Tasks tab: queue-style sections ── */}
                {activeTab !== 'chats' && (
                    <React.Fragment>
                <div
                    className="scheduler-delay-toolbar sticky top-0 z-10 -mx-2 md:-mx-4 px-2 md:px-4 py-1.5 md:py-2 flex flex-col gap-2 md:gap-3 border-b border-line dark:border-line-dark bg-white/[0.98] dark:bg-page-dark/[0.98] backdrop-blur-md backdrop-saturate-150"
                    data-testid="chat-list-fixed-header"
                >
                {repoGate && (
                    <RepoGateBanner gate={repoGate} onRelease={onReleaseRepoGate} releasing={repoGateReleaseLoading} />
                )}
                {isPaused && (
                    <div className="rounded bg-yellow-500/10 text-yellow-700 dark:text-yellow-400 px-3 py-1.5 text-xs flex items-center gap-2" data-testid="queue-paused-banner">
                        <span className="flex-1">
                            {pauseReason
                                ? <><Tr k="chat.queuePausedDisplayNameFailedAtValue" vars={{ displayName: pauseReason.displayName, value: new Date(pauseReason.failedAt).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' }) }} tags={{ b: <strong /> }} /></>
                                : queuePauseRemaining
                                    ? <>{tr('chat.queueIsPausedForQueuePauseRemaining', { queuePauseRemaining })}{queuePauseResumeTime ? <>{' '}{tr('chat.resumesAtQueuePauseResumeTime', { queuePauseResumeTime })}</> : <>.</>}</>
                                    : <>{tr('chat.queueIsPausedNewTasksWill')}</>
                            }
                        </span>
                        {pauseReason && (
                            <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => onSelectTask(pauseReason.taskId)}
                                data-testid="queue-banner-view-task-btn"
                            >
                                {tr('chat.viewTask')}
                            </Button>
                        )}
                        <Button variant="ghost" size="sm" disabled={isPauseResumeLoading} onClick={() => onPauseResume()} data-testid="queue-banner-resume-btn">
                            {tr('chat.resume2')}
                        </Button>
                    </div>
                )}

                {/* Activity toolbar wrapper — the action bar, scope segmented control, and search input form a tight
                    3-row block. The parent container's `gap-2 md:gap-3` is too loose between these rows, so they get
                    their own sub-container with a compact `gap-1.5` spacing. Each row's own `mb-*` margins have been
                    removed to avoid double-spacing. */}
                <div className="flex flex-col gap-1.5">
                {/* Action bar — primary "New chat", refresh utility, and a split pause pill that exposes BOTH "Pause
                    All" and "Pause AP" toggles in the activity-compact reference style. Functionality is unchanged:
                    each pause toggle drives the same handler that the legacy "⏸ All / ⏸ AP" buttons used (open
                    duration menu when running, resume immediately when paused). */}
                <div className={cn('flex items-center gap-1.5')}>
                    <button
                        type="button"
                        onClick={onNewChat ?? onOpenDialog}
                        title={newChatDropActive ? tr('chat.dropToStartANewChat') : tr('chat.newChatNewChatKbdLabel', { newChatKbdLabel })}
                        data-testid="toolbar-new-chat-btn"
                        data-drop-active={newChatDropActive || undefined}
                        onDragEnter={handleNewChatDragEnter}
                        onDragOver={handleNewChatDragOver}
                        onDragLeave={handleNewChatDragLeave}
                        onDragEnd={resetNewChatDropState}
                        onDrop={handleNewChatDrop}
                        className={cn(
                            'flex-1 min-w-0 inline-flex items-center gap-1.5 h-7 pl-2 pr-2 rounded-md text-[12px] leading-none font-medium tracking-tight transition-colors active:translate-y-[0.5px]',
                            newChatDropActive
                                ? 'bg-[#f2f1fd] dark:bg-[#06314f] text-accent-strong dark:text-[#9cdcfe] ring-2 ring-accent/60 ring-inset'
                                : 'bg-panel hover:bg-hover dark:bg-page-dark dark:hover:bg-hover-dark-soft text-ink dark:text-white',
                        )}
                    >
                        <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true" className="flex-shrink-0">
                            <path d="M7 2v10M2 7h10" />
                        </svg>
                        <span className="flex-1 text-left truncate" data-testid={newChatDropActive ? 'new-chat-drop-hint' : undefined}>
                            {newChatDropActive ? tr('chat.dropToStartANewChat') : tr('chat.newChat')}
                        </span>
                        {!newChatDropActive && (
                            <kbd className="[@media(pointer:coarse)]:hidden font-mono text-[10px] tracking-wider rounded-[3px] px-1 py-px border border-[#1e1e1e]/30 dark:border-white/30 text-ink/85 dark:text-white/85 select-none flex-shrink-0">{newChatKbdLabel}</kbd>
                        )}
                    </button>

                    <Button
                        variant="ghost"
                        size="sm"
                        disabled={isRefreshing}
                        loading={isRefreshing}
                        onClick={onRefresh}
                        title={tr('chat.refreshQueue')}
                        data-testid="queue-refresh-btn"
                        className="!h-7 !w-7 !p-0 !min-h-0 grid place-items-center bg-white dark:bg-page-dark border border-line dark:border-[#474749] rounded-md !text-[#606060] dark:!text-ink-dark-muted hover:!bg-[#f5f5f5] dark:hover:!bg-panel-dark hover:!text-ink dark:hover:!text-ink-dark"
                    >
                        {!isRefreshing && (
                            <span className={(isAdmitting || isTaskSubmitting) ? 'inline-block animate-spin' : 'inline-block'}>
                                ↺
                            </span>
                        )}
                    </Button>

                    <div className="relative">
                        <div
                            className={cn(
                                'inline-flex items-stretch h-7 rounded-md border overflow-hidden transition-colors',
                                (isPaused || isAutopilotPaused)
                                    ? 'bg-amber-50 border-amber-300 dark:bg-amber-900/10 dark:border-amber-700/40'
                                    : 'bg-white dark:bg-page-dark border-line dark:border-[#474749]',
                            )}
                            data-testid="pause-toggle-group"
                        >
                            <button
                                ref={pauseAllTriggerRef}
                                type="button"
                                disabled={isPauseResumeLoading}
                                onClick={() => isPaused ? onPauseResume() : setPauseMenuScope(pauseMenuScope === 'all' ? null : 'all')}
                                title={[isPaused ? tr('chat.resumeAllTasks') : tr('chat.pauseAllTasks'), allDelayLabel].filter(Boolean).join('. ')}
                                aria-label={allDelayLabel ? `${isPaused ? tr('chat.resumeAllTasks') : tr('chat.pauseAllTasks')}. ${allDelayLabel}` : undefined}
                                data-testid="repo-pause-resume-btn"
                                className={cn(
                                    'tap-target inline-flex items-center gap-1.5 px-2 transition-colors disabled:opacity-50 disabled:cursor-not-allowed',
                                    isPaused
                                        ? 'hover:bg-amber-500/10'
                                        : 'hover:bg-black/[0.04] dark:hover:bg-white/[0.04]',
                                )}
                            >
                                <span className={cn(
                                    'w-[7px] h-[7px] rounded-full flex-shrink-0',
                                    isPaused
                                        ? 'bg-amber-500 ring-2 ring-amber-500/25 animate-pulse'
                                        : pillRiskClass === 'risk'
                                            ? 'bg-red-500 ring-2 ring-red-500/25'
                                            : pillRiskClass === 'watch'
                                                ? 'bg-amber-500 ring-2 ring-amber-500/25'
                                                : 'bg-emerald-500 ring-2 ring-emerald-500/25',
                                )} aria-hidden="true" />
                                <span
                                    className={cn(
                                        'font-mono text-[10px] font-semibold tracking-[0.08em] whitespace-nowrap',
                                        isPaused
                                            ? 'text-amber-700 dark:text-amber-400'
                                            : 'text-emerald-700 dark:text-emerald-400',
                                    )}
                                >
                                    {tr('chat.all')}
                                </span>
                                {allDelayLabel && <SchedulerDelayHint minutes={taskDelayMinutes!} scope="all" />}
                                {isPaused && (
                                    <>
                                        {pauseSource === 'quota' && (
                                            <span
                                                className="font-mono text-[9px] font-bold tracking-widest px-1 py-px rounded bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400 whitespace-nowrap"
                                                data-testid="pause-pill-quota-badge-all"
                                            >
                                                {tr('chat.quota')}
                                            </span>
                                        )}
                                        <span
                                            className="text-[11.5px] font-semibold leading-none whitespace-nowrap text-amber-700 dark:text-amber-400"
                                            aria-label={tr('chat.resumeAllTasks2')}
                                        >
                                            {queuePauseRemaining || tr('chat.paused')}
                                        </span>
                                    </>
                                )}
                                {!isPaused && queueTaskDelayRemaining && (
                                    <span
                                        className="text-[10px] font-medium leading-none whitespace-nowrap text-emerald-700 dark:text-emerald-400"
                                        data-testid="task-delay-countdown-all"
                                    >
                                        {tr('chat.nextInQueueTaskDelayRemaining', { queueTaskDelayRemaining })}
                                    </span>
                                )}
                            </button>
                            {onPauseResumeAutopilot && (
                                <>
                                    <div className={cn(
                                        'w-px self-stretch',
                                        (isPaused || isAutopilotPaused)
                                            ? 'bg-amber-300 dark:bg-amber-700/40'
                                            : 'bg-line dark:bg-[#474749]',
                                    )} />
                                    <button
                                        ref={pauseAutopilotTriggerRef}
                                        type="button"
                                        disabled={isAutopilotPauseLoading}
                                        onClick={() => isAutopilotPaused ? onPauseResumeAutopilot() : setPauseMenuScope(pauseMenuScope === 'autopilot' ? null : 'autopilot')}
                                        title={[isAutopilotPaused ? tr('chat.resumeAutopilotTasks') : tr('chat.pauseAutopilotTasks'), autopilotDelayLabel].filter(Boolean).join('. ')}
                                        aria-label={autopilotDelayLabel ? `${isAutopilotPaused ? tr('chat.resumeAutopilotTasks') : tr('chat.pauseAutopilotTasks')}. ${autopilotDelayLabel}` : undefined}
                                        data-testid="autopilot-pause-resume-btn"
                                        className={cn(
                                            'tap-target inline-flex items-center gap-1.5 px-2 transition-colors disabled:opacity-50 disabled:cursor-not-allowed',
                                            isAutopilotPaused
                                                ? 'hover:bg-amber-500/10'
                                                : 'hover:bg-black/[0.04] dark:hover:bg-white/[0.04]',
                                        )}
                                    >
                                        <span className={cn(
                                            'w-[7px] h-[7px] rounded-full flex-shrink-0',
                                            isAutopilotPaused
                                                ? 'bg-amber-500 ring-2 ring-amber-500/25 animate-pulse'
                                                : pillRiskClass === 'risk'
                                                    ? 'bg-red-500 ring-2 ring-red-500/25'
                                                    : pillRiskClass === 'watch'
                                                        ? 'bg-amber-500 ring-2 ring-amber-500/25'
                                                        : 'bg-emerald-500 ring-2 ring-emerald-500/25',
                                        )} aria-hidden="true" />
                                        <span
                                            className={cn(
                                                'font-mono text-[10px] font-semibold tracking-[0.08em] whitespace-nowrap',
                                                isAutopilotPaused
                                                    ? 'text-amber-700 dark:text-amber-400'
                                                    : 'text-emerald-700 dark:text-emerald-400',
                                            )}
                                        >
                                            {tr('chat.ap')}
                                        </span>
                                        {autopilotDelayLabel && <SchedulerDelayHint minutes={autopilotTaskDelayMinutes!} scope="autopilot" />}
                                        {isAutopilotPaused && (
                                            <>
                                                {autopilotPauseSource === 'quota' && (
                                                    <span
                                                        className="font-mono text-[9px] font-bold tracking-widest px-1 py-px rounded bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400 whitespace-nowrap"
                                                        data-testid="pause-pill-quota-badge-ap"
                                                    >
                                                        {tr('chat.quota')}
                                                    </span>
                                                )}
                                                <span
                                                    className="text-[11.5px] font-semibold leading-none whitespace-nowrap text-amber-700 dark:text-amber-400"
                                                    aria-label={tr('chat.resumeAutopilot')}
                                                >
                                                    {autopilotPauseRemaining || tr('chat.paused')}
                                                </span>
                                            </>
                                        )}
                                        {!isAutopilotPaused && autopilotTaskDelayRemaining && (
                                            <span
                                                className="text-[10px] font-medium leading-none whitespace-nowrap text-emerald-700 dark:text-emerald-400"
                                                data-testid="task-delay-countdown-autopilot"
                                            >
                                                {tr('chat.nextInAutopilotTaskDelayRemaining', { autopilotTaskDelayRemaining })}
                                            </span>
                                        )}
                                    </button>
                                </>
                            )}
                        </div>
                        {pauseMenuScope && (
                            <PauseDurationMenu
                                key={pauseMenuScope}
                                anchorRef={pauseMenuScope === 'all' ? pauseAllTriggerRef : pauseAutopilotTriggerRef}
                                onClose={() => setPauseMenuScope(null)}
                                testIdScope={pauseMenuScope}
                                sections={[{
                                    testIdScope: pauseMenuScope,
                                    onSelect: (options) => selectPauseDuration(pauseMenuScope, options),
                                }]}
                                quotaData={quotaData}
                                taskDelay={{
                                    scope: pauseMenuScope,
                                    activeMinutes: pauseMenuScope === 'all' ? taskDelayMinutes : autopilotTaskDelayMinutes,
                                    pending: pauseMenuScope === 'all'
                                        ? queueTaskDelayRemaining !== undefined
                                        : autopilotTaskDelayRemaining !== undefined,
                                    onSelect: (minutes) => selectTaskDelay(pauseMenuScope, minutes),
                                    onSkip: () => skipTaskDelay(pauseMenuScope),
                                }}
                            />
                        )}
                    </div>
                </div>

                {/* Scope segmented control — Chats / [Scheduled] / Automations / All. Only rendered in the Activity
                    branch (`!activeTab`); Chats and Tasks tabs already have their own narrow scope. The "Scheduled"
                    segment (internal id `loops`) is shown when crons are enabled OR any scheduled-job run exists, so
                    it appears whenever it has content even if the cron feature flag is off. Inner spans use
                    `whitespace-nowrap` and `min-w-0 truncate` on the label so narrow widths show ellipsis on the
                    longest label ("Automations") instead of wrapping the count below. */}
                {!activeTab && (
                    <div
                        className={cn('grid gap-0 p-0.5 bg-[#f5f5f5] dark:bg-panel-dark border border-line dark:border-[#474749] rounded-md', (cronEnabled || scopeCounts.hasScheduledRuns) ? 'grid-cols-4' : 'grid-cols-3')}
                        role="tablist"
                        aria-label={tr('chat.activityScope')}
                        data-testid="activity-scope-tabs"
                    >
                        {([
                            {
                                id: 'chat' as const,
                                label: tr('chat.chats'),
                                count: scopeCounts.chat,
                                icon: (
                                    <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true">
                                        <path d="M2 4a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H6l-3 2.5V10a2 2 0 0 1-1-1.7Z" />
                                    </svg>
                                ),
                                hidden: false,
                            },
                            {
                                // Internal id stays `loops` (localStorage value + test ids
                                // unchanged); only the visible label reads "Scheduled".
                                id: 'loops' as const,
                                label: tr('chat.scheduled2'),
                                count: scopeCounts.loops,
                                icon: (
                                    <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true">
                                        <rect x="2" y="3" width="10" height="9" rx="1.5" />
                                        <path d="M2 6h10M5 1.5v2.5M9 1.5v2.5" />
                                    </svg>
                                ),
                                hidden: !(cronEnabled || scopeCounts.hasScheduledRuns),
                            },
                            {
                                id: 'auto' as const,
                                label: tr('chat.automations'),
                                count: scopeCounts.auto,
                                icon: (
                                    <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true">
                                        <circle cx="7" cy="7" r="2" />
                                        <path d="M7 1v2M7 11v2M1 7h2M11 7h2M2.8 2.8l1.4 1.4M9.8 9.8l1.4 1.4M2.8 11.2l1.4-1.4M9.8 4.2l1.4-1.4" />
                                    </svg>
                                ),
                                hidden: false,
                            },
                            {
                                id: 'all' as const,
                                label: tr('common.all'),
                                count: scopeCounts.all,
                                icon: (
                                    <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true">
                                        <rect x="1.5" y="1.5" width="4" height="4" rx="0.5" />
                                        <rect x="8.5" y="1.5" width="4" height="4" rx="0.5" />
                                        <rect x="1.5" y="8.5" width="4" height="4" rx="0.5" />
                                        <rect x="8.5" y="8.5" width="4" height="4" rx="0.5" />
                                    </svg>
                                ),
                                hidden: false,
                            },
                        ]).filter(s => !s.hidden).map(scope => {
                            const on = activeScope === scope.id;
                            return (
                                <button
                                    key={scope.id}
                                    type="button"
                                    role="tab"
                                    aria-selected={on}
                                    aria-label={`${scope.label} (${scope.count})`}
                                    title={scope.label}
                                    onClick={() => setActiveScope(scope.id)}
                                    className={cn(
                                        'h-[26px] [@media(pointer:coarse)]:h-9 min-w-0 px-1 inline-flex items-center justify-center gap-1 text-[11.5px] leading-none font-medium rounded transition-[background-color,color,box-shadow] duration-100',
                                        on
                                            ? 'bg-white dark:bg-page-dark text-ink dark:text-ink-dark shadow-[0_1px_0_rgba(0,0,0,0.04),0_0_0_1px_rgba(224,224,224,0.7)] dark:shadow-[0_1px_0_rgba(0,0,0,0.20),0_0_0_1px_rgba(71,71,73,0.7)]'
                                            : 'text-[#606060] dark:text-ink-dark-muted hover:text-ink dark:hover:text-ink-dark',
                                    )}
                                    data-testid={`activity-scope-tab-${scope.id}`}
                                    data-active={on || undefined}
                                >
                                    <span className="opacity-80 flex-shrink-0">{scope.icon}</span>
                                    <span
                                        className={cn(
                                            'text-[10.5px] font-mono tabular-nums whitespace-nowrap flex-shrink-0',
                                            on ? 'text-accent dark:text-accent-dark' : 'text-[#9d9d9d] dark:text-[#7d7d7d]',
                                        )}
                                        data-testid={`activity-scope-count-${scope.id}`}
                                    >
                                        {scope.count}
                                    </span>
                                </button>
                            );
                        })}
                    </div>
                )}

                {/* Scheduled slide: schedule-definitions section (feature-flagged, self-gating).
                    Sits above the scheduled run instances ("Recent runs"), which keep
                    rendering as the Running / Queued / History sections below. */}
                {!activeTab && activeScope === 'loops' && workspaceId && (
                    <ScheduledSlideSchedules workspaceId={workspaceId} />
                )}

                {/* Search bar — hidden by default; revealed with Ctrl+F / ⌘F (see the keydown handler). */}
                {searchVisible && (
                <div className="relative">
                    <span className="absolute left-[7px] top-1/2 -translate-y-1/2 text-ink-faint dark:text-ink-dark-soft pointer-events-none" aria-hidden="true">
                        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                            <circle cx="7" cy="7" r="4.5" />
                            <path d="M10.5 10.5l3 3" />
                        </svg>
                    </span>
                    <input
                        ref={searchInputRef}
                        type="text"
                        placeholder={tr('chat.searchAllConversations')}
                        value={searchQuery}
                        onChange={e => setSearchQuery(e.target.value)}
                        className="w-full h-7 rounded-md border border-line dark:border-[#474749] bg-[#f7f7f8] dark:bg-page-dark pl-[26px] pr-14 text-[12.5px] leading-none text-ink dark:text-ink-dark placeholder:text-ink-faint outline-none focus:border-accent dark:focus:border-accent-dark focus:bg-white dark:focus:bg-panel-dark focus:shadow-[0_0_0_3px_rgba(91,75,219,0.22)]"
                        data-testid="queue-search-input"
                        aria-label={tr('chat.searchConversations')}
                    />
                    {searchLoading ? (
                        <span className="absolute right-2 top-1/2 -translate-y-1/2 text-ink-faint animate-pulse" data-testid="search-loading-indicator">⏳</span>
                    ) : !searchQuery ? (
                        <kbd className="[@media(pointer:coarse)]:hidden absolute right-[6px] top-1/2 -translate-y-1/2 text-[10.5px] font-mono text-ink-faint dark:text-ink-dark-soft border border-line dark:border-[#474749] bg-white dark:bg-panel-dark rounded-[3px] px-1 py-px pointer-events-none select-none">
                            {kbdLabel}
                        </kbd>
                    ) : (
                        <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1.5">
                            <span className="text-ink-faint tabular-nums text-[10px]">
                                {isServerSearchActive
                                    ? searchTotal ?? 0
                                    : activityRunningEntries.length
                                        + visibleTabFilteredQueued.filter((t: any) => t.kind !== 'pause-marker').length
                                        + pinnedActivityEntries.length
                                        + activityCompletedEntries.length
                                        + visibleFilteredArchived.length
                                        + archivedSpawnedTreeGroups.length}
                            </span>
                            <button
                                className="text-ink-faint hover:text-[#333] dark:hover:text-ink-dark leading-none text-[12px]"
                                onClick={() => setSearchQuery('')}
                                data-testid="queue-search-close"
                                aria-label={tr('chat.clearSearch')}
                            >✕</button>
                        </div>
                    )}
                </div>
                )}
                </div>
                </div>

                {activityRunningEntries.length > 0 && (
                    <div data-section="running" className="-mx-2 md:-mx-4">
                        <button
                            type="button"
                            className="sticky top-0 z-[2] w-full flex items-center justify-between px-3 py-1 border-b backdrop-blur-md backdrop-saturate-150 bg-accent/[0.07] dark:bg-accent-dark/[0.10] border-line/80 dark:border-line-dark/80 hover:brightness-95 transition-[filter]"
                            onClick={() => setShowRunning(!showRunning)}
                            data-testid="running-tasks-section-toggle"
                            aria-expanded={showRunning}
                        >
                            <span className="inline-flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-accent dark:text-accent-dark">
                                <span className="text-[10px]">{showRunning ? '▼' : '▶'}</span>
                                <span className="w-[5px] h-[5px] rounded-full bg-accent dark:bg-accent-dark animate-pulse" aria-hidden="true" />
                                {tr('chat.runningTasks')}
                            </span>
                            <span className="text-[10px] leading-none font-mono tabular-nums text-accent dark:text-accent-dark font-semibold">{activityRunningEntries.length}</span>
                        </button>
                        {showRunning && (
                            <div className="flex flex-col">
                                {activityRunningEntries.map(entry => {
                                    if (isSpawnedTreeEntry(entry)) return renderSpawnedTreeEntry(entry, activityRangeRows);
                                    return renderChatListRow(entry, activityRangeRows, { taskStatus: 'running' });
                                })}
                            </div>
                        )}
                    </div>
                )}

                {activeQueued.length > 0 && (
                    <div data-section="queued" className="-mx-2 md:-mx-4">
                        <button
                            type="button"
                            className="sticky top-0 z-[2] w-full flex items-center justify-between px-3 py-1 border-b backdrop-blur-md backdrop-saturate-150 bg-white/[0.94] dark:bg-page-dark/[0.94] border-line/80 dark:border-line-dark/80 hover:bg-[#f5f5f5] dark:hover:bg-panel-dark transition-colors"
                            onClick={() => setShowQueued(!showQueued)}
                            data-testid="queued-tasks-section-toggle"
                            aria-expanded={showQueued}
                        >
                            <span className="inline-flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-ink-faint dark:text-ink-dark-soft">
                                <span className="text-[10px]">{showQueued ? '▼' : '▶'}</span>
                                {tr('chat.queuedTasks')}
                            </span>
                            <span className="text-[10px] leading-none font-mono tabular-nums text-ink-faint dark:text-ink-dark-soft">{activeQueued.filter((t: any) => t.kind !== 'pause-marker').length}</span>
                        </button>
                        {showQueued && (
                            <div className="flex flex-col">
                                {!isMobile && (
                                    <PauseInsertZone
                                        index={-1}
                                        active={insertingPauseAt === -1 || pauseMarkerMenuIndex === -1}
                                        menuOpen={pauseMarkerMenuIndex === -1}
                                        onCloseMenu={() => { setPauseMarkerMenuIndex(null); setInsertingPauseAt(null); }}
                                        onMouseEnter={() => setInsertingPauseAt(-1)}
                                        onMouseLeave={() => setInsertingPauseAt(null)}
                                        onClick={() => openPauseMarkerMenu(-1)}
                                        onSelectDuration={(options) => handleInsertPauseMarker(-1, options)}
                                        quotaData={quotaData}
                                    />
                                )}
                                {activeQueued.map((item: any) => {
                                    // Drag indexes stay positions in the full visible queue
                                    // (frozen rows included) so reorders keep their old mapping.
                                    const index = visibleTabFilteredQueued.indexOf(item);
                                    const globalIndex = queued.findIndex((q: any) => q.id === item.id);
                                    if (item.kind === 'pause-marker') {
                                        return (
                                            <PauseMarkerRow
                                                key={item.id}
                                                markerId={item.id}
                                                durationHours={item.durationHours}
                                                scope={item.scope}
                                                onRemove={() => handleRemovePauseMarker(item.id)}
                                            />
                                        );
                                    }
                                    return (
                                        <div key={item.id}>
                                            <div
                                                data-queue-index={index}
                                                draggable={!isMobile}
                                                onDragStart={isMobile ? undefined : createDragStartHandler(item.id, index)}
                                                onDragEnd={isMobile ? undefined : createDragEndHandler()}
                                                onDragOver={isMobile ? undefined : createDragOverHandler(index)}
                                                onDragEnter={isMobile ? undefined : createDragEnterHandler(index)}
                                                onDragLeave={isMobile ? undefined : createDragLeaveHandler(index)}
                                                onDrop={isMobile ? undefined : createDropHandler(index, handleMoveToPosition)}
                                                onTouchStart={isMobile ? touchDrag.createTouchStartHandler(item.id, index, handleMoveToPosition) : undefined}
                                                className={cn(
                                                    !isMobile && 'cursor-grab active:cursor-grabbing',
                                                    activeDraggedTaskId === item.id && 'opacity-40',
                                                    activeDropTargetIndex === index && activeDropPosition === 'above' && 'border-t-2 border-[#007fd4]',
                                                    activeDropTargetIndex === index && activeDropPosition === 'below' && 'border-b-2 border-[#007fd4]',
                                                )}
                                            >
                                                {renderChatListRow(item, activeQueued, { taskStatus: 'queued' })}
                                            </div>
                                            {!isMobile && (
                                                <PauseInsertZone
                                                    index={globalIndex}
                                                    active={insertingPauseAt === globalIndex || pauseMarkerMenuIndex === globalIndex}
                                                    menuOpen={pauseMarkerMenuIndex === globalIndex}
                                                    onCloseMenu={() => { setPauseMarkerMenuIndex(null); setInsertingPauseAt(null); }}
                                                    onMouseEnter={() => setInsertingPauseAt(globalIndex)}
                                                    onMouseLeave={() => setInsertingPauseAt(null)}
                                                    onClick={() => openPauseMarkerMenu(globalIndex)}
                                                    onSelectDuration={(options) => handleInsertPauseMarker(globalIndex, options)}
                                                    quotaData={quotaData}
                                                />
                                            )}
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                )}

                {frozenQueued.length > 0 && (
                    <div data-section="frozen" className="-mx-2 md:-mx-4">
                        <button
                            type="button"
                            className="sticky top-0 z-[2] w-full flex items-center justify-between px-3 py-1 border-b backdrop-blur-md backdrop-saturate-150 bg-white/[0.94] dark:bg-page-dark/[0.94] border-line/80 dark:border-line-dark/80 hover:bg-[#f5f5f5] dark:hover:bg-panel-dark transition-colors"
                            onClick={() => setShowFrozen(!showFrozen)}
                            data-testid="frozen-tasks-section-toggle"
                            aria-expanded={showFrozen}
                        >
                            <span className="inline-flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-ink-faint dark:text-ink-dark-soft">
                                <span className="text-[10px]">{showFrozen ? '▼' : '▶'}</span>
                                <span aria-hidden="true">❄️</span>
                                {tr('chat.frozenTasks')}
                            </span>
                            <span className="text-[10px] leading-none font-mono tabular-nums text-ink-faint dark:text-ink-dark-soft">{frozenQueued.length}</span>
                        </button>
                        {showFrozen && (
                            <div className="flex flex-col">
                                {frozenQueued.map((item: any) => (
                                    <div key={item.id}>
                                        {renderChatListRow(item, frozenQueued, { taskStatus: 'queued' })}
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>
                )}

                {isServerSearchActive ? (
                    /* ── Server-side search results ── */
                    <div data-section="search-results" className="-mx-2 md:-mx-4">
                        <div className="sticky top-0 z-[2] flex items-center justify-between px-3 py-1 border-b backdrop-blur-md backdrop-saturate-150 bg-white/[0.94] dark:bg-page-dark/[0.94] border-line/80 dark:border-line-dark/80">
                            <span className="inline-flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-ink-faint dark:text-ink-dark-soft">
                                {tr('chat.searchResults')}
                            </span>
                            <span className="text-[10px] leading-none font-mono tabular-nums text-ink-faint dark:text-ink-dark-soft">
                                {searchResults!.length}{searchTotal != null && searchTotal > searchResults!.length ? ` ${tr('chat.ofSearchTotal', { searchTotal })}` : ''}
                            </span>
                        </div>
                        {searchQuery.length === 1 && (
                            <div className="text-[10px] text-ink-faint dark:text-[#bbb] italic px-3 py-1" data-testid="search-min-chars-hint">
                                {tr('chat.type2CharactersToSearchAll')}
                            </div>
                        )}
                        {searchResults!.length === 0 && !searchLoading && (
                            <div className="text-[10px] text-ink-faint dark:text-[#bbb] px-3 py-1" data-testid="search-no-results">
                                {tr('chat.noMatchingConversationsFound')}
                            </div>
                        )}
                        <div className="flex flex-col">
                            {searchResults!.map(task => (
                                <React.Fragment key={task.id}>
                                    {renderChatListRow(task, searchResults!, { dataTestid: 'search-result-item' })}
                                    {task._searchSnippet && (
                                        <div
                                            className="px-3 pb-1 -mt-px text-[10px] truncate text-ink-faint dark:text-[#bbb] [&_mark]:bg-yellow-200 [&_mark]:dark:bg-yellow-700/50 [&_mark]:text-inherit [&_mark]:rounded-sm [&_mark]:px-px"
                                            data-testid="search-snippet"
                                        >
                                            <SnippetText snippet={task._searchSnippet} />
                                        </div>
                                    )}
                                </React.Fragment>
                            ))}
                        </div>
                        {searchHasMore && onLoadMoreSearchResults && (
                            <div className="px-4 py-2">
                                <button
                                    onClick={onLoadMoreSearchResults}
                                    disabled={searchLoadingMore}
                                    className="w-full text-xs text-ink-faint dark:text-[#858585] hover:text-[#3c3c3c] dark:hover:text-ink-dark disabled:opacity-50 disabled:cursor-not-allowed py-1"
                                    data-testid="search-load-more-btn"
                                >
                                    {searchLoadingMore ? tr('common.loading') : tr('chat.loadMoreResults')}
                                </button>
                            </div>
                        )}
                    </div>
                ) : (
                    /* ── Normal history view (pinned + unpinned + archived + load more) ── */
                    <>
                {(pinnedActivityEntries.length > 0 || pinnedRunningCount > 0) && (
                    <div data-section="pinned" className="-mx-2 md:-mx-4">
                        <div className="sticky top-0 z-[2] flex flex-wrap items-center gap-1.5 px-3 py-1 border-b backdrop-blur-md backdrop-saturate-150 bg-white/[0.94] dark:bg-page-dark/[0.94] border-line/80 dark:border-line-dark/80">
                            <button
                                type="button"
                                className="flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-ink-faint dark:text-ink-dark-soft hover:text-accent dark:hover:text-accent-dark transition-colors"
                                onClick={() => setShowPinned(!showPinned)}
                                data-testid="pinned-chats-section-toggle"
                                aria-expanded={showPinned}
                            >
                                <span className="text-[10px]">{showPinned ? '▼' : '▶'}</span>
                                <span className="w-[5px] h-[5px] rounded-full bg-accent dark:bg-accent-dark" aria-hidden="true" />
                                {tr('chat.pinned')}
                                {unseenProcessIds && (() => {
                                    const count = pinnedActivityEntries.filter(entry => entryHasUnseen(entry, unseenProcessIds)).length;
                                    return count > 0 ? (
                                        <span className="ml-1 text-[9px] bg-accent text-white px-1.5 py-px rounded-full" data-testid="unseen-pinned-count-badge">{count}</span>
                                    ) : null;
                                })()}
                            </button>
                            <span className="ml-auto text-[10px] leading-none font-mono tabular-nums text-ink-faint dark:text-ink-dark-soft">{pinnedActivityEntries.length + pinnedRunningCount}</span>
                            {onMarkAllRead && unseenProcessIds && pinnedActivityEntries.some(entry => entryHasUnseen(entry, unseenProcessIds)) && (
                                <button
                                    className="text-[10px] text-accent dark:text-accent-dark hover:underline transition-colors"
                                    onClick={() => onMarkAllRead(pinnedActivityMarkReadTasks)}
                                    data-testid="mark-all-read-pinned-btn"
                                >
                                    {tr('chat.markAllRead')}
                                </button>
                            )}
                        </div>
                        {showPinned && (
                            <div className="flex flex-col">
                                {pinnedActivityEntries.map(renderPinnedActivityEntry)}
                            </div>
                        )}
                    </div>
                )}

                {renderFoldersSection(activityFolderRows, activityRangeRows)}

                {activityCompletedEntries.length > 0 && (
                    <div data-section="completed" className="-mx-2 md:-mx-4" {...unfiledDropProps}>
                        <div className="sticky top-0 z-[2] flex flex-wrap items-center gap-1.5 px-3 py-1 border-b backdrop-blur-md backdrop-saturate-150 bg-white/[0.94] dark:bg-page-dark/[0.94] border-line/80 dark:border-line-dark/80">
                            <button
                                type="button"
                                className="flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-ink-faint dark:text-ink-dark-soft hover:text-accent dark:hover:text-accent-dark transition-colors"
                                onClick={() => { setShowHistory(!showHistory); setSelectedHistoryIds(new Set()); setAnchorHistoryId(null); }}
                                aria-expanded={showHistory}
                            >
                                <span className="text-[10px]">{showHistory ? '▼' : '▶'}</span>
                                {tr('chat.completedTasks')}
                                {unseenProcessIds && (() => {
                                    const count = activityCompletedEntries.filter(entry => entryHasUnseen(entry, unseenProcessIds)).length;
                                    return count > 0 ? (
                                        <span className="ml-1 text-[9px] bg-accent text-white px-1.5 py-px rounded-full" data-testid="unseen-count-badge">{count}</span>
                                    ) : null;
                                })()}
                            </button>
                            <span className="ml-auto text-[10px] leading-none font-mono tabular-nums text-ink-faint dark:text-ink-dark-soft">{activityCompletedEntries.length}</span>
                            {onMarkAllRead && unseenProcessIds && activityCompletedEntries.some(entry => entryHasUnseen(entry, unseenProcessIds)) && (
                                <button
                                    className="text-[10px] text-accent dark:text-accent-dark hover:underline transition-colors"
                                    onClick={() => onMarkAllRead(activityCompletedMarkReadTasks)}
                                    data-testid="mark-all-read-btn"
                                >
                                    {tr('chat.markAllRead')}
                                </button>
                            )}
                            {selectedHistoryIds.size >= 2 && (
                                <span className="inline-flex items-center gap-1 text-[10px] bg-accent/15 text-accent dark:bg-accent-dark/15 dark:text-accent-dark px-2 py-0.5 rounded-full" data-testid="selection-count-pill">
                                    {tr('chat.sizeSelected', { size: selectedHistoryIds.size })}
                                    <button className="leading-none hover:text-red-500" onClick={() => { setSelectedHistoryIds(new Set()); setAnchorHistoryId(null); }} data-testid="selection-clear-btn">✕</button>
                                </span>
                            )}
                        </div>
                        {showHistory && (
                            <div className="flex flex-col">
                                {(() => {
                                    const renderEntry = (entry: any) => {
                                        if (isSpawnedTreeEntry(entry)) {
                                            return renderSpawnedTreeEntry(entry, activityRangeRows);
                                        }
                                        if (entry.kind === 'ralph-session') {
                                            return renderRalphSessionGroup(entry as RalphSession, activityRangeRows);
                                        }
                                        if (entry.kind === 'group') {
                                            const expanded = expandedGroupState.workspaceId === workspaceId && expandedGroupState.groups.has(entry.planFilePath);
                                            const aggregateMode = computeAggregateMode(entry.children);
                                            const groupHasUnseen = !!unseenProcessIds && entry.children.some((c: any) => unseenProcessIds.has(c.id));
                                            return (
                                                <div
                                                    key={entry.planFilePath}
                                                    data-testid="history-group"
                                                    data-expanded={expanded ? 'true' : 'false'}
                                                    className={cn(expanded && 'bg-[#f7f7f8] dark:bg-[#1f1f20]/80')}
                                                >
                                                    <HistoryGroupHeader
                                                        group={entry}
                                                        isExpanded={expanded}
                                                        isUnseen={groupHasUnseen}
                                                        aggregateMode={aggregateMode}
                                                        onToggle={() => toggleGroup(entry.planFilePath)}
                                                        onContextMenu={e => {
                                                            e.preventDefault();
                                                            e.stopPropagation();
                                                            const ids = entry.children.map((c: any) => c.id);
                                                            setSelectedHistoryIds(new Set(ids));
                                                            setContextMenu({ x: e.clientX, y: e.clientY, taskId: ids[0], taskStatus: 'completed', bulkIds: ids });
                                                        }}
                                                    />
                                                    {expanded && (
                                                        <div
                                                            className="flex flex-col ml-3 pl-2 border-l border-line dark:border-line-dark"
                                                            data-testid="history-group-children"
                                                        >
                                                            {entry.children.map((task: any) => renderChatListRow(task, entry.children, { taskStatus: 'completed', isGroupChild: true }))}
                                                        </div>
                                                    )}
                                                </div>
                                            );
                                        }
                                        return renderChatListRow(entry, activityRangeRows, { taskStatus: 'completed' });
                                    };
                                    const dateSections = [
                                        { id: 'today' as const, label: tr('chat.today'), items: dateBucketedHistory.today },
                                        { id: 'week' as const, label: tr('chat.thisWeek'), items: dateBucketedHistory.week },
                                        { id: 'older' as const, label: tr('chat.older'), items: dateBucketedHistory.older },
                                    ].filter(s => s.items.length > 0);
                                    return dateSections.map(section => (
                                        <div key={section.id} data-section={`completed-${section.id}`}>
                                            <div className="px-3 pt-1 pb-0.5 flex items-center justify-between text-[10px] leading-none font-mono uppercase tracking-[0.1em] text-ink-faint dark:text-ink-dark-soft">
                                                <span>{section.label}</span>
                                                <span className="tabular-nums">{section.items.length}</span>
                                            </div>
                                            {section.items.map(renderEntry)}
                                        </div>
                                    ));
                                })()}
                            </div>
                        )}
                    </div>
                )}
            {workspaceId && !isRepoGroupWorkspaceId(workspaceId) && !searchQuery && (
                <CopilotCliSessionsSection
                    client={cloneClient}
                    repoId={workspaceId}
                    onOpenChat={chatId => onSelectTask(chatId)}
                    onImported={onRefresh}
                />
            )}
            {(visibleFilteredArchived.length > 0 || archivedSpawnedTreeGroups.length > 0) && (
                <div data-section="archived" className="-mx-2 md:-mx-4">
                    <div className="sticky top-0 z-[2] flex flex-wrap items-center gap-1.5 px-3 py-1 border-b backdrop-blur-md backdrop-saturate-150 bg-white/[0.94] dark:bg-page-dark/[0.94] border-line/80 dark:border-line-dark/80">
                        <button
                            type="button"
                            className="flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-ink-faint dark:text-ink-dark-soft hover:text-accent dark:hover:text-accent-dark transition-colors"
                            onClick={() => setShowArchived(!showArchived)}
                            data-testid="archived-chats-section-toggle"
                            aria-expanded={showArchived}
                        >
                            <span className="text-[10px]">{showArchived ? '▼' : '▶'}</span>
                            {tr('chat.archived2')}
                            {unseenProcessIds && (() => {
                                const count = visibleFilteredArchived.filter(t => unseenProcessIds.has(t.id)).length;
                                return count > 0 ? (
                                    <span className="ml-1 text-[9px] bg-accent text-white px-1.5 py-px rounded-full" data-testid="unseen-archived-count-badge">{count}</span>
                                ) : null;
                            })()}
                        </button>
                        <span className="ml-auto text-[10px] leading-none font-mono tabular-nums text-ink-faint dark:text-ink-dark-soft">{visibleFilteredArchived.length + archivedSpawnedTreeGroups.length}</span>
                        {onMarkAllRead && unseenProcessIds && visibleFilteredArchived.some(t => unseenProcessIds.has(t.id)) && (
                            <button
                                className="text-[10px] text-accent dark:text-accent-dark hover:underline transition-colors"
                            onClick={() => onMarkAllRead(visibleFilteredArchived)}
                                data-testid="mark-all-read-archived-btn"
                            >
                                {tr('chat.markAllRead')}
                            </button>
                        )}
                    </div>
                        {showArchived && (
                            <div className="flex flex-col">
                                {archivedSpawnedTreeGroups.map(entry => renderSpawnedTreeEntry(entry, activityRangeRows))}
                                {visibleFilteredArchived.map(task => renderChatListRow(task, visibleFilteredArchived, { taskStatus: 'completed' }))}
                            </div>
                        )}
                </div>
            )}
            {hasMore && onLoadMore && (
                <div className="px-4 py-2">
                    <button
                        onClick={onLoadMore}
                        disabled={loadingMore}
                        className="w-full text-xs text-ink-faint dark:text-[#858585] hover:text-[#3c3c3c] dark:hover:text-ink-dark disabled:opacity-50 disabled:cursor-not-allowed py-1"
                        data-testid="activity-load-more-btn"
                    >
                        {loadingMore ? tr('common.loading') : tr('chat.loadMore')}
                    </button>
                </div>
            )}
                    </>
                )}
                    </React.Fragment>
                )}
        </div>
        {contextMenu && (
            <ContextMenu
                position={{ x: contextMenu.x, y: contextMenu.y }}
                items={contextMenuItems}
                onClose={closeContextMenu}
            />
        )}
        {folderMenu && folderMenuItems.length > 0 && (
            <ContextMenu
                position={{ x: folderMenu.x, y: folderMenu.y }}
                items={folderMenuItems}
                onClose={closeFolderMenu}
            />
        )}
        <ChatFolderDeleteDialog
            open={!!chatFolderMutations.pendingDelete}
            folderName={chatFolderMutations.pendingDelete?.folder.name ?? ''}
            memberCount={chatFolderMutations.pendingDelete?.memberIds.length ?? 0}
            onCancel={chatFolderMutations.cancelDelete}
            onConfirm={() => { void chatFolderMutations.confirmDelete(); }}
        />
        {chatFolderMutations.undoSnapshot && (
            <ChatFolderUndoToast
                folderName={chatFolderMutations.undoSnapshot.folder.name}
                memberCount={chatFolderMutations.undoSnapshot.memberIds.length}
                onUndo={() => { void chatFolderMutations.undoDelete(); }}
                onDismiss={chatFolderMutations.dismissUndo}
            />
        )}
        <ChatFolderArchiveDialog
            open={!!chatFolderArchive.pendingArchive}
            folderName={chatFolderArchive.pendingArchive?.folder.name ?? ''}
            archiveCount={chatFolderArchive.pendingArchive?.targets.archivableIds.length ?? 0}
            pinnedSkipped={chatFolderArchive.pendingArchive?.targets.pinnedSkippedIds.length ?? 0}
            onCancel={chatFolderArchive.cancelArchive}
            onConfirm={chatFolderArchive.confirmArchive}
        />
        {chatFolderArchive.undoArchive && (
            <ChatFolderUndoToast
                testIdPrefix="chat-folder-archive-undo"
                folderName={chatFolderArchive.undoArchive.folderName}
                memberCount={chatFolderArchive.undoArchive.archivedIds.length}
                message={buildArchiveUndoMessage(
                    chatFolderArchive.undoArchive.folderName,
                    chatFolderArchive.undoArchive.archivedIds.length,
                    chatFolderArchive.undoArchive.pinnedSkipped,
                )}
                onUndo={chatFolderArchive.performUndoArchive}
                onDismiss={chatFolderArchive.dismissUndoArchive}
            />
        )}
        <SummarizeChatDialog
            open={summarizeDialogOpen}
            chatCount={summarizeDialogIds.length}
            onClose={() => setSummarizeDialogOpen(false)}
            onConfirm={async (userPrompt) => {
                if (!workspaceId) return;
                const data = await summarizeChats(cloneClient, {
                    processIds: summarizeDialogIds,
                    workspaceId,
                    userPrompt: userPrompt || undefined,
                });
                setSummarizeDialogOpen(false);
                if (data.taskId) {
                    onSelectTask(data.taskId);
                }
                fetchQueue();
            }}
        />
        <RenameDialog
            open={!!renameTarget}
            currentTitle={renameTarget?.title ?? ''}
            onConfirm={handleRenameConfirm}
            onCancel={() => setRenameTarget(null)}
        />
        {isMobile && onNewChat && (
            <button
                className="mobile-fab"
                onClick={onNewChat}
                data-testid="mobile-new-chat-fab"
                aria-label={tr('chat.newChat')}
            >
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                    <path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"/>
                </svg>
            </button>
        )}
    </>
    );
}
