/** ChatListPane — shared queue-style left rail for Activity and Queue tabs. */

import React, { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { Button, cn } from '../../ui';
import { ensureQueueProcessId, isQueueProcessId, toQueueProcessId } from '../../utils/queue-process-id';
import { ContextMenu, type ContextMenuItem } from '../../tasks/comments/ContextMenu';
import { RenameDialog } from '../../ui/RenameDialog';
import { useCocClient } from '../../repos/cloneRouting';
import { lookupCloneBaseUrl } from '../../repos/cloneRegistry';
import { useBotControlUpdates } from './hooks/useBotControlUpdates';
import { useContainerWidth } from './hooks/useContainerWidth';
import type { BotControlPresentation, QueueRepoGate } from '@plusplusoneplusplus/coc-shared/coc';
import { useChatPrefs } from '../../contexts/ChatPreferencesContext';
import { useApp } from '../../contexts/AppContext';
import { useScopedFindShortcut, isWithinDetailPane } from '../../hooks/useScopedFindShortcut';
import { SummarizeChatDialog } from './SummarizeChatDialog';
import { getGroupPinKey } from './group-pinning';
import { isCronEnabled } from '../../utils/config';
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
import { type PauseMenuScope, type QueuePauseOptions } from './ChatListPauseMenus';
import { type ActivityScope } from './chat-list-task-utils';
import { RepoGateBanner } from './RepoGateBanner';
import { useNewChatSessionDrop } from './hooks/useNewChatSessionDrop';
import { useActivityScope } from './hooks/useActivityScope';
import { ChatListChatsTab } from './ChatListChatsTab';
import { ChatListQueueToolbar } from './ChatListQueueToolbar';
import type { ChatListSearch } from './ChatListSearchBox';
import { ChatListHistorySections } from './ChatListHistorySections';
import { ChatListQueueSections } from './ChatListQueueSections';
import { ChatListSearchResults } from './ChatListSearchResults';
import { useChatListFolders } from './hooks/useChatListFolders';
import { useChatListGroups, type ChatListFilter } from './hooks/useChatListGroups';
import { useChatListQueueControls } from './hooks/useChatListQueueControls';
import { useChatListRow } from './hooks/useChatListRow';
import { useChatListRowDrag } from './hooks/useChatListRowDrag';
import { useChatListRowGroups } from './hooks/useChatListRowGroups';
import { useChatListSelection } from './hooks/useChatListSelection';
import { useChatListTasks } from './hooks/useChatListTasks';
import { buildChatListContextMenuItems, type ChatListContextMenuState } from './chat-list-context-menu';
import { useChatListSectionVisibility } from './hooks/useChatListSectionVisibility';
import { summarizeChats } from '../../queue/queueRpc';
import { chatRpc } from '../../api/chatRpc';
import { tr } from '../../../i18n';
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

export function ChatListPane(props: ChatListPaneProps) {
    const {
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
        onMarkRead,
        onMarkUnread,
        onSelectTask,
        onPauseResume,
        pausedUntil,
        isAutopilotPaused,
        autopilotPausedUntil,
        onPauseResumeAutopilot,
        taskDelayUntil,
        autopilotTaskDelayUntil,
        onSetTaskDelay,
        onSkipTaskDelay,
        onOpenDialog,
        fetchQueue,
        repoGate,
        onReleaseRepoGate,
        repoGateReleaseLoading,
        searchResults,
        onSearchQueryChange,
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
    } = props;
    const { quotaData } = useAgentProvidersQuota(quotaRoutingTarget ?? workspaceId);

    // Per-clone client: list-row queue/history/summarize/rename actions target this clone's server. workspaceId may
    // be undefined (e.g. floating panes) → default origin client, unchanged.
    const cloneClient = useCocClient(workspaceId);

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
    const { cronStateByProcess, processIdsWithCrons } = useAllCrons();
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
    const newChatDrop = useNewChatSessionDrop({
        seedWorkspaceId: quotaRoutingTarget ?? workspaceId,
        openNewChat: onNewChat ?? onOpenDialog,
    });

    const [searchQuery, setSearchQueryRaw] = useState('');
    const [searchVisible, setSearchVisible] = useState(false);
    const searchInputRef = useRef<HTMLInputElement>(null);
    const containerRef = useRef<HTMLDivElement>(null);
    const { isWide: showFullBotBadge } = useContainerWidth(containerRef, { wideThreshold: 360, mediumThreshold: 280 });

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
    const queueControls = useChatListQueueControls({
        workspaceId, quotaRoutingTarget, now, pausedUntil, autopilotPausedUntil, taskDelayUntil, autopilotTaskDelayUntil,
        onPauseResume, onPauseResumeAutopilot, onSetTaskDelay, onSkipTaskDelay, fetchQueue, cloneClient,
    });
    const {
        handleAdmit, handleUnadmit, handleCancel, handleFreeze, handleUnfreeze,
        handleMoveUp, handleMoveToTop, deleteChatDirect, handleDeleteChat,
    } = queueControls;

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

    const visibility = useChatListSectionVisibility();

    /** Filter chip selection on the redesigned chats tab. */
    const [chatFilter, setChatFilter] = useState<ChatListFilter>('all');

    const groups = useChatListGroups({
        running, history, activeTab, workspaceId, unseenProcessIds,
        tasks, groupPins, excludedTypes, searchQuery, chatFilter, pinnedChatIds, archivedChatIds,
        chatFolders, folderIdByProcess, groupFolderMap, collapsedFolderIds,
    });
    const { folderSearchQuery, groupFolderIndex, chatGroups, visibleHistorySelectionIds } = groups;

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

    const rowGroups = useChatListRowGroups({
        workspaceId, selectedTaskId, selectedRalphSessionId, now, unseenProcessIds, isMobile, onSelectTask, onSelectRalphSession, onSetGroupPin,
        renderChatListRow, tasks, groups, folders, folderDnd, pinnedDnd, drag: rowDrag, selection,
        selectedHistoryIds, setSelectedHistoryIds, setContextMenu, isGroupPinned, setGroupPinned,
    });
    const search: ChatListSearch = { searchQuery, setSearchQuery, searchVisible, searchInputRef, isServerSearchActive };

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
                    <ChatListChatsTab
                        pane={props} search={search} chatGroups={chatGroups} chatAllItems={tasks.chatAllItems} groups={groups}
                        visibility={visibility} rowGroups={rowGroups} renderChatListRow={renderChatListRow}
                        chatFilter={chatFilter} setChatFilter={setChatFilter} cloneClient={cloneClient}
                    />
                )}

                {/* ── Tasks tab: queue-style sections ── */}
                {activeTab !== 'chats' && (
                    <React.Fragment>
                <ChatListQueueToolbar
                    pane={props} search={search} tasks={tasks} groups={groups} queueControls={queueControls} newChatDrop={newChatDrop}
                    cronEnabled={cronEnabled} activeScope={activeScope} setActiveScope={setActiveScope} quotaData={quotaData}
                />

                <ChatListQueueSections
                    pane={props} tasks={tasks} groups={groups} queueControls={queueControls} visibility={visibility}
                    renderChatListRow={renderChatListRow} renderSpawnedTreeEntry={rowGroups.renderSpawnedTreeEntry} quotaData={quotaData}
                />

                {isServerSearchActive ? (
                    /* ── Server-side search results ── */
                    <ChatListSearchResults pane={props} searchQuery={searchQuery} renderChatListRow={renderChatListRow} />
                ) : (
                    /* ── Normal history view (pinned + unpinned + archived + load more) ── */
                    <ChatListHistorySections
                        pane={props} tasks={tasks} groups={groups} visibility={visibility} rowGroups={rowGroups}
                        renderChatListRow={renderChatListRow} pinnedChatIds={pinnedChatIds}
                        selectedHistoryIds={selectedHistoryIds} setSelectedHistoryIds={setSelectedHistoryIds}
                        setAnchorHistoryId={setAnchorHistoryId} setContextMenu={setContextMenu}
                        expandedGroupState={expandedGroupState} toggleGroup={toggleGroup}
                        searchQuery={searchQuery} cloneClient={cloneClient}
                    />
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
