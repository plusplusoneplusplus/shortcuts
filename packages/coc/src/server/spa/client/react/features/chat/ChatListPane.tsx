/**
 * ChatListPane — shared queue-style left rail for Activity and Queue tabs.
 *
 * Renders running/queued/history sections with filters, drag/drop,
 * pause markers, context menus, and selection highlighting.
 */

import React, { useState, useMemo, useCallback, useEffect, useLayoutEffect, useRef, useContext } from 'react';
import { Button, cn } from '../../ui';
import { formatRelativeTime, statusLabel } from '../../utils/format';
import { ensureQueueProcessId, isQueueProcessId, toQueueProcessId } from '../../utils/queue-process-id';
import { useQueueDragDrop } from '../../queue/hooks/useQueueDragDrop';
import { useQueueTouchDragDrop } from '../../queue/hooks/useQueueTouchDragDrop';
import { ContextMenu, type ContextMenuItem } from '../../tasks/comments/ContextMenu';
import { RenameDialog } from '../../ui/RenameDialog';
import { useCocClient } from '../../repos/cloneRouting';
import { lookupCloneBaseUrl } from '../../repos/cloneRegistry';
import { BotManagementBadge } from './BotManagementBadge';
import { useBotControlUpdates } from './hooks/useBotControlUpdates';
import { useContainerWidth } from './hooks/useContainerWidth';
import type { BotControlPresentation, QueueFreezeDurationHours, QueueRepoGate } from '@plusplusoneplusplus/coc-client';
import { ScheduledSlideSchedules } from '../schedules/ScheduledSlideSchedules';
import { getDraft } from './hooks/useDraftStore';
import { useLongPress } from '../../hooks/ui/useLongPress';
import { useChatPrefs } from '../../contexts/ChatPreferencesContext';
import { usePopOut } from '../../contexts/PopOutContext';
import { ToastContext } from '../../contexts/ToastContext';
import { isDesktopShell } from '../../hooks/ui/useDesktopShell';
import { openChatPopOut } from './hooks/useChatWindowActions';
import { useQueue } from '../../contexts/QueueContext';
import { useApp } from '../../contexts/AppContext';
import { useDisplaySettings } from '../../hooks/preferences/useDisplaySettings';
import { useScopedFindShortcut, isWithinDetailPane } from '../../hooks/useScopedFindShortcut';
import { SwipeableHistoryItem } from './SwipeableHistoryItem';
import { SummarizeChatDialog } from './SummarizeChatDialog';
import { ImportCopilotChatDialog } from './ImportCopilotChatDialog';
import { useNativeCliSessionsEnabled } from '../../hooks/feature-flags/useNativeCliSessionsEnabled';
import { groupHistoryByPlanFile, type HistoryGroup } from '../git/history-grouping';
import { HistoryGroupHeader, computeAggregateMode } from '../git/commits/HistoryGroupHeader';
import { groupByRalphSession, type RalphHistoryEntry, type RalphSession } from './ralph-session-grouping';
import { RalphSessionRow } from './RalphSessionRow';
import { groupByForEachRun, getForEachRunId, type ForEachRunGroup, type ForEachRunHistoryEntry } from './for-each-run-grouping';
import { ForEachRunRow } from './ForEachRunRow';
import { groupByMapReduceRun, getMapReduceRunId, type MapReduceRunGroup, type MapReduceRunHistoryEntry } from './map-reduce-run-grouping';
import { useTaskGroupExpansion } from './task-group-expansion';
import { MapReduceRunRow } from './MapReduceRunRow';
import { buildSpawnedTreeChatView, isSpawnedTreeEntry, partitionSpawnedTreesByArchived, type SpawnedTreeEntry } from './spawned-tree-grouping';
import { SpawnedTreeRow } from './SpawnedTreeRow';
import { isSpawnedTreeViewEnabled, loadCollapsedSpawnedRootIds, toggleCollapsedSpawnedRoot } from './spawned-tree-view-state';
import { getGroupPinKey, isPinnedGroupEntry, mergePinnedEntries, partitionPinnedGroups, type PinnedGroupEntry, type PinnedListEntry } from './group-pinning';
import { isRalphEnabled, isCronEnabled, isSessionContextAttachmentsEnabled, isForEachEnabled, isMapReduceEnabled, isCommitChatLensEnabled } from '../../utils/config';
import { getListModeConfig } from './list-mode-config';
import { useSchedulerDelayHintEnabled } from '../../hooks/feature-flags/useSchedulerDelayHintEnabled';
import { SchedulerDelayHint, schedulerDelayLabel } from './SchedulerDelayHint';
import { useChatFoldersEnabled } from '../../hooks/feature-flags/useChatFoldersEnabled';
import { useChatFolders } from './hooks/useChatFolders';
import { useChatFolderMembership } from './hooks/useChatFolderMembership';
import { useGroupFolders } from './hooks/useGroupFolders';
import { ChatFolderSection, ChatFolderChip } from './ChatFolderSection';
import { ChatFolderArchiveDialog } from './ChatFolderArchiveDialog';
import { ChatFolderDeleteDialog } from './ChatFolderDeleteDialog';
import { ChatFolderUndoToast } from './ChatFolderUndoToast';
import { folderNameExists } from './chat-folder-mutations';
import { useChatFolderMutations } from './hooks/useChatFolderMutations';
import { useChatFolderAssignment } from './hooks/useChatFolderAssignment';
import { useChatFolderDragDrop } from './hooks/useChatFolderDragDrop';
import { usePinnedReorderDragDrop } from './hooks/usePinnedReorderDragDrop';
import { buildPinnedFullOrder, pinnedEntryKey } from './pinned-reorder-drag';
import { useChatListDragAutoScroll } from './hooks/useChatListDragAutoScroll';
import { useChatFolderArchive } from './hooks/useChatFolderArchive';
import { buildArchiveUndoMessage, canArchiveFolder } from './chat-folder-archive';
import {
    anySelectionFiled,
    buildMoveToFolderLabel,
    shouldShowFolderFilter,
} from './chat-folder-assignment';
import { CHAT_FOLDER_COLORS } from '../../../../../processes/chat-folder-validation';
import type { ChatFolderColor } from '@plusplusoneplusplus/coc-client';
import {
    buildChatFolderRows,
    buildFolderMemberCounts,
    buildGroupFolderIndex,
    buildSearchChatFolderRows,
    groupEntriesByFolder,
    partitionFiledEntries,
    resolveEntryFolderId,
    type ChatFolderRow,
} from './chat-folder-tree';
import { getGroupFolderKey, type GroupFolderTarget } from './group-folder-key';
import { collapseAllChatFolders, loadCollapsedChatFolderIds, toggleCollapsedChatFolder } from './chat-folder-view-state';
import { useAllCrons } from './hooks/useAllCrons';
import { CronIcon } from './icons/CronIcon';
import { isRalphTask } from '../../../../../tasks/task-types';
import { getTaskChatProvider } from './ProviderBadge';
import { CHAT_ROW_LAYOUT_CLASSES, CHAT_ROW_SELECTED_CLASSES, getChatRowDotClasses, getChatRowModeBadgeClasses } from './chat-row-style';
import { normalizeChatMode } from '../../repos/modeConfig';
import { getSessionCategory, isChatTask, taskMatchesFilter } from './task-type-filter';
import { compareChatRecency, getChatRowTitle } from './latestSentinelChat';
import { createRalphSessionContextDragPayload, createSessionContextDragPayload, writeSessionContextDragBundle, writeSessionContextDragData, type SessionContextDragPayload } from './sessionContextDrag';
import type { ForEachRunSummary, MapReduceRunSummary, PinOrderEntry, ProcessGroupFolderType, ProcessGroupPin, ProcessGroupPinType } from '@plusplusoneplusplus/coc-client';
import { useAgentProvidersQuota } from '../../shared/useAgentProvidersQuota';
import { getMostConstrainedProviderQuota, getQuotaRiskClass } from '../../shared/quotaUtils';
import { PauseDurationMenu, PauseInsertZone, PauseMarkerRow, type PauseMenuScope, type QueuePauseInsertOptions, type QueuePauseOptions, formatPauseRemaining, formatPauseResumeTime } from './ChatListPauseMenus';
import { type ActivityScope, CHAT_MODE_LABELS, SESSION_CATEGORY_LABELS, forEachRunMatchesSearch, formatFrozenRemaining, getChatTitle, getForEachGenerationPreview, getMapReduceGenerationPreview, getTaskModeKey, getTaskModeLabel, isAutomation, isChat, isRunningForEachRunGroup, isRunningMapReduceRunGroup, isScheduledTask, mapReduceRunMatchesSearch, taskIdentityMatches, taskInScope, taskMatchesSearch } from './chat-list-task-utils';
import { type HistoryRangeInput, addHistoryRangeRowSelectionIds, buildHistoryRangeRows, entryHasUnseen, getEntryChildTasks, getForEachRunRangeId, getForEachRunSubIds, getMapReduceRunRangeId, getMapReduceRunSubIds, getRalphSessionRangeId, getRalphSessionSubIds, resolveGroupSelectionState, resolveHistoryRangeSelection, resolveListEntryTimestamp } from './chat-list-history-range';
import { RepoGateBanner } from './RepoGateBanner';
import { useNewChatSessionDrop } from './hooks/useNewChatSessionDrop';
import { useActivityScope } from './hooks/useActivityScope';
import { buildChatListContextMenuItems, type ChatListContextMenuState, type GroupPinMenuTarget } from './chat-list-context-menu';
import { useChatListSectionVisibility, platformShortcutLabel } from './hooks/useChatListSectionVisibility';
export { TASK_TYPE_LABELS, SESSION_CATEGORY_LABELS, isAutomationTask, isScheduledTask, taskInScope, taskMatchesSearch, getTaskTypeIcon, getTaskModeKey, getTaskModeLabel, getTaskPromptPreview } from './chat-list-task-utils';
export type { ActivityScope } from './chat-list-task-utils';
export { RALPH_SESSION_RANGE_ID_PREFIX, FOR_EACH_RUN_RANGE_ID_PREFIX, MAP_REDUCE_RUN_RANGE_ID_PREFIX, getRalphSessionRangeId, getForEachRunRangeId, getMapReduceRunRangeId, getRalphSessionSubIds, getForEachRunSubIds, getMapReduceRunSubIds, resolveGroupSelectionState, buildHistoryRangeRows, resolveHistoryRangeSelection } from './chat-list-history-range';
export type { HistoryRangeRow, GroupSelectionState } from './chat-list-history-range';
export { QueueTaskItem } from './QueueTaskItem';

export type ActivityTabMode = 'chats' | 'tasks';
const EMPTY_GROUP_PINS: ProcessGroupPin[] = [];

export { FROZEN_SECTION_EXPANDED_KEY } from './hooks/useChatListSectionVisibility';

export { getSessionCategory, isChatTask, taskMatchesFilter };

/** Get a display title for a chat task, falling back to a truncated prompt preview. */
/**
 * The drag image for a multi-selection drag: the primary row's title plus a
 * count chip (AC-07). The node must be in the document when `setDragImage`
 * snapshots it, so it is parked off-screen and the caller removes it on
 * `dragend` — no timer is involved, because a timer outliving component
 * teardown is exactly the failure shape this feature has to avoid.
 */
function createMultiSelectDragImage(
    dataTransfer: DataTransfer,
    label: string,
    count: number,
): HTMLElement | null {
    if (typeof document === 'undefined' || typeof (dataTransfer as any)?.setDragImage !== 'function') {return null;}
    const node = document.createElement('div');
    node.setAttribute('data-testid', 'chat-folder-drag-image');
    node.style.cssText = [
        'position:fixed', 'top:-1000px', 'left:-1000px', 'pointer-events:none',
        'padding:4px 8px', 'border-radius:4px', 'font:12px/1 sans-serif',
        'background:#1e1e1e', 'color:#cccccc', 'white-space:nowrap',
    ].join(';');
    node.textContent = count > 1 ? `${label}  (${count})` : label;
    document.body.appendChild(node);
    try {
        (dataTransfer as any).setDragImage(node, 12, 12);
    } catch {
        node.remove();
        return null;
    }
    return node;
}

/**
 * Whether an event target sits inside the right conversation panel — the detail
 * pane, marked with `data-pane="detail"`, which wraps both the reading area and
 * the message composer. Ctrl+F uses this to decide, by keyboard focus (never
 * mouse hover), whether to open the list search or yield to the native
 * find-in-page (AC-01). Re-exported from the shared find-shortcut hook so all
 * search-owning panels share one detail-pane test.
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
     * Set of process / task IDs whose AI is currently awaiting interactive user
     * input (an `ask_user` tool call is pending). When a running row's id or
     * processId is in this set, the row swaps the "Thinking" indicator for a
     * prominent "Needs input" affordance and uses an amber accent so the user
     * can spot it at a glance.
     */
    awaitingInputProcessIds?: Set<string>;
    /** Mark all completed tasks as read (receives the currently-filtered task list). */
    onMarkAllRead?: (tasks: any[]) => void;
    /** Mark a single completed task as read. */
    onMarkRead?: (taskId: string) => void;
    /** Mark a single completed task as unread. */
    onMarkUnread?: (taskId: string) => void;
    onSelectTask: (id: string, task?: any) => void;
    onPauseResume: (options?: QueuePauseOptions) => void;
    /** Epoch milliseconds or ISO timestamp when the queue pause expires. */
    pausedUntil?: number | string;
    /** Whether the autopilot scheduler is currently paused. */
    isAutopilotPaused?: boolean;
    /** Epoch milliseconds or ISO timestamp when the autopilot pause expires. */
    autopilotPausedUntil?: number | string;
    /** True while the pause/resume autopilot request is in-flight. */
    isAutopilotPauseLoading?: boolean;
    /** Toggle autopilot pause/resume. */
    onPauseResumeAutopilot?: (options?: QueuePauseOptions) => void;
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
    /** Persisted For Each runs to surface as parent groups. */
    forEachRuns?: ForEachRunSummary[];
    /** Persisted Map Reduce runs to surface as parent groups. */
    mapReduceRuns?: MapReduceRunSummary[];
    /** Workspace-scoped parent-row group pins for Ralph sessions, For Each runs, and Map Reduce runs. */
    groupPins?: ProcessGroupPin[];
    /** Toggle a workspace-scoped parent-row group pin without mutating child process pins. */
    onSetGroupPin?: (type: ProcessGroupPinType, groupId: string, pinned: boolean) => void;
    /**
     * Save a new Pinned-section order (every pinned entry, top first). When set,
     * pinned rows can be dragged within the Pinned section to reorder them.
     */
    onReorderPins?: (entries: PinOrderEntry[]) => void;
    /** When set, the matching For Each run row is highlighted as selected. */
    selectedForEachRunId?: string | null;
    /** Called when the user clicks a For Each run row body (right-pane switch). */
    onSelectForEachRun?: (runId: string) => void;
    /** When set, the matching Map Reduce run row is highlighted as selected. */
    selectedMapReduceRunId?: string | null;
    /** Called when the user clicks a Map Reduce run row body (right-pane switch). */
    onSelectMapReduceRun?: (runId: string) => void;
    /** Keyboard cursor highlight id from useChatPaneNavigation. May differ from selectedTaskId. */
    cursorTaskId?: string | null;
    /**
     * When set (schedules-in-slide flag ON + a `#repos/{ws}/schedules...` route
     * is active), forces the "Scheduled" (`loops`) slide active so a
     * deep-linked or redirected schedule surface lands on the right segment
     * (AC-03 deep-link / AC-04 redirect). Applied once when it changes to a
     * value, leaving the user free to switch segments afterward. Omitted (flag
     * OFF / non-schedule routes) → the persisted scope is used unchanged.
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
    forEachRuns = [],
    mapReduceRuns = [],
    groupPins = EMPTY_GROUP_PINS,
    onSetGroupPin,
    onReorderPins,
    selectedForEachRunId,
    onSelectForEachRun,
    selectedMapReduceRunId,
    onSelectMapReduceRun,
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

    // Desktop-only left-panel double-click → pop-out (see onDoubleClick below).
    // The per-row useChatWindowActions hook can't be called inside the render
    // loop, so grab markPoppedOut + addToast once here and call the shared
    // openChatPopOut helper directly.
    const { markPoppedOut } = usePopOut();
    const toastCtx = useContext(ToastContext);

    // Per-clone client (AC-07): list-row queue/history/summarize/rename actions
    // target this clone's server. workspaceId may be undefined (e.g. floating
    // panes) → default origin client, unchanged.
    const cloneClient = useCocClient(workspaceId);
    const nativeCliSessionsEnabled = useNativeCliSessionsEnabled();
    const schedulerDelayHintEnabled = useSchedulerDelayHintEnabled();
    const allDelayLabel = schedulerDelayHintEnabled ? schedulerDelayLabel(taskDelayMinutes, 'all') : undefined;
    const autopilotDelayLabel = schedulerDelayHintEnabled ? schedulerDelayLabel(autopilotTaskDelayMinutes, 'autopilot') : undefined;
    const [importCopilotOpen, setImportCopilotOpen] = useState(false);
    const handleCopilotChatImported = useCallback((targetWorkspaceId: string, processId: string) => {
        setImportCopilotOpen(false);
        if (targetWorkspaceId === workspaceId) {
            onRefresh();
            onSelectTask(processId);
        } else {
            // Repo-group view: the chat lives in the chosen member repo's list.
            location.hash = '#repos/' + encodeURIComponent(targetWorkspaceId) + '/chats/' + encodeURIComponent(processId);
        }
    }, [workspaceId, onRefresh, onSelectTask]);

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
     * The activity tab no longer renders a type-filter dropdown — chats and
     * automations are surfaced through the scope segmented control instead.
     * `excludedTypes` is still read from `AppContext` so any filters persisted
     * server-side via `SET_WELCOME_PREFERENCES` remain applied.
     */
    const excludedTypes = useMemo(() => new Set(appState.myWorkExcludedTypes), [appState.myWorkExcludedTypes]);

    // Fetch all crons server-wide for inline indicators and the "Scheduled" scope tab.
    const { cronStateByProcess, processIdsWithCrons, cronProcessCount } = useAllCrons();
    const cronEnabled = isCronEnabled();

    // Pin / archive state. Read before the folder block below, which needs the
    // archived set to keep an all-archived folder on screen at count 0 (AC-09).
    const { pinnedChatIds, archivedChatIds, pinChat: onPinChat, unpinChat: onUnpinChat, archiveChat: onArchiveChat, unarchiveChat: onUnarchiveChat, archiveChats: onArchiveChats, unarchiveChats: onUnarchiveChats } = useChatPrefs();

    // ── Chat folders (AC-04) ───────────────────────────────────────────────
    // Flag-gated end to end: with `features.chatFolders` off the fetch never
    // runs, the maps stay empty, and every derivation below degrades to the
    // list exactly as it renders today.
    const chatFoldersEnabled = useChatFoldersEnabled();
    const { folders: chatFolders, setFolders: setChatFolders, refresh: refreshChatFolders } = useChatFolders(workspaceId, chatFoldersEnabled);
    /**
     * `processId -> folderId`, fetched workspace-scoped through the clone
     * registry — the queue and history endpoints that feed the list rows do not
     * carry the field, and the global `appState.processes` index only ever holds
     * page-origin processes, so a remote SSH workspace's membership would read
     * as empty from it. It is a field lookup on the summaries, not a join
     * against a folder-members endpoint.
     */
    const {
        folderIdByProcess,
        refresh: refreshFolderMembership,
        applyOverride: applyFolderMembershipOverride,
    } = useChatFolderMembership(workspaceId, chatFoldersEnabled);
    /**
     * `"<type>:<groupId>" -> folderId` for whole chat *groups* — ralph sessions,
     * spawned trees, for-each and map-reduce runs. Kept separate from the
     * per-chat map because a group is filed as a unit against a server-side
     * sidecar keyed on the group, which is what lets a child enqueued after the
     * move inherit the folder with no extra write.
     */
    const {
        groupFolderMap,
        refresh: refreshGroupFolders,
        moveGroupToFolder,
    } = useGroupFolders(workspaceId, chatFoldersEnabled, { onError: message => { toastCtx?.addToast?.(message, 'error'); } });
    const foldersById = useMemo(() => new Map(chatFolders.map(f => [f.id, f])), [chatFolders]);
    const [collapsedFolderIds, setCollapsedFolderIds] = useState<Set<string>>(() => loadCollapsedChatFolderIds(workspaceId));
    // Re-seed when the workspace changes; collapse state is per-workspace, like
    // the folder set itself.
    useEffect(() => {
        setCollapsedFolderIds(loadCollapsedChatFolderIds(workspaceId));
    }, [workspaceId]);
    const toggleFolderCollapsed = useCallback((folderId: string) => {
        setCollapsedFolderIds(prev => toggleCollapsedChatFolder(workspaceId, prev, folderId));
    }, [workspaceId]);
    const [showFolders, setShowFolders] = useState(true);

    /**
     * The one seam every optimistic membership change goes through: layer the
     * move onto the membership map so it is visible before the next
     * workspace-scoped summaries fetch reconciles it.
     */
    const handleProcessFoldersChanged = useCallback((processIds: string[], folderId: string | null) => {
        applyFolderMembershipOverride(processIds, folderId);
    }, [applyFolderMembershipOverride]);
    const handleFolderError = useCallback((message: string) => { toastCtx?.addToast?.(message, 'error'); }, [toastCtx]);
    /** Folders and membership reconcile together — a failed write rolls both back against the server. */
    const refreshChatFoldersAndMembership = useCallback(() => {
        refreshChatFolders();
        refreshFolderMembership();
        // Deleting a folder unfiles the groups keyed to it as well, so the
        // group map has to be re-read alongside the per-chat membership.
        refreshGroupFolders();
    }, [refreshChatFolders, refreshFolderMembership, refreshGroupFolders]);

    // ── Folder mutations (AC-05) ───────────────────────────────────────────
    // Create / rename / recolor / delete, with a single-level undo. The
    // inline-editing state lives in the hook so this renderer only wires it up.
    const chatFolderMutations = useChatFolderMutations({
        workspaceId,
        setFolders: setChatFolders,
        refresh: refreshChatFoldersAndMembership,
        folderIdByProcess,
        folders: chatFolders,
        // Undo re-files the remembered members into a brand-new folder id, so
        // the process-summary index has to be patched or the tree would keep
        // pointing every restored row at the folder that no longer exists.
        onProcessFoldersChanged: handleProcessFoldersChanged,
        onError: handleFolderError,
    });

    // ── Folder archive (AC-09) ─────────────────────────────────────────────
    // Archiving is a chat preference, so membership rows are untouched and an
    // unarchived chat comes back to the folder it never left.
    const chatFolderArchive = useChatFolderArchive({
        folderIdByProcess,
        pinnedChatIds,
        archivedChatIds,
        archiveChats: onArchiveChats,
        unarchiveChats: onUnarchiveChats,
    });

    // ── Folder assignment (AC-06) ──────────────────────────────────────────
    const { moveToFolder } = useChatFolderAssignment({
        workspaceId,
        folderIdByProcess,
        onProcessFoldersChanged: handleProcessFoldersChanged,
        onError: handleFolderError,
    });
    /**
     * Rows waiting on "+ New folder…" — the submenu opens the same inline create
     * row AC-05 already owns, and the ids are filed once that row commits. A
     * cancelled create therefore moves nothing.
     */
    const pendingFileIdsRef = useRef<string[]>([]);
    /**
     * The group waiting on "+ New folder…". Kept apart from the id list because
     * a group is filed with one write against its own key (AC-03), never as a
     * batch over its children.
     */
    const pendingFileGroupRef = useRef<GroupFolderTarget | null>(null);
    const startCreateFolderAndFile = useCallback((ids: readonly string[]) => {
        pendingFileIdsRef.current = [...ids];
        pendingFileGroupRef.current = null;
        chatFolderMutations.startCreate();
    }, [chatFolderMutations]);
    const startCreateFolderAndFileGroup = useCallback((target: GroupFolderTarget) => {
        pendingFileIdsRef.current = [];
        pendingFileGroupRef.current = target;
        chatFolderMutations.startCreate();
    }, [chatFolderMutations]);
    const handleCommitFolderCreate = useCallback(async (name: string, color: ChatFolderColor) => {
        const ids = pendingFileIdsRef.current;
        const group = pendingFileGroupRef.current;
        pendingFileIdsRef.current = [];
        pendingFileGroupRef.current = null;
        const folder = await chatFolderMutations.commitCreate(name, color);
        if (!folder) {return;}
        if (group) {
            await moveGroupToFolder(group.type, group.groupId, folder.id);
        } else if (ids.length > 0) {
            await moveToFolder(ids, folder.id);
        }
    }, [chatFolderMutations, moveToFolder, moveGroupToFolder]);
    const handleCancelFolderCreate = useCallback(() => {
        pendingFileIdsRef.current = [];
        pendingFileGroupRef.current = null;
        chatFolderMutations.cancelCreate();
    }, [chatFolderMutations]);
    const isDuplicateFolderName = useCallback(
        (name: string, excludeId?: string) => folderNameExists(chatFolders, name, excludeId),
        [chatFolders],
    );
    const collapseAllFolders = useCallback(() => {
        setCollapsedFolderIds(collapseAllChatFolders(workspaceId, chatFolders.map(f => f.id)));
    }, [workspaceId, chatFolders]);

    /** The folder ⋯ menu. Kept apart from the chat-row menu: different subject, different items. */
    const [folderMenu, setFolderMenu] = useState<{ x: number; y: number; folderId: string } | null>(null);
    const openFolderMenu = useCallback((folderId: string, event: React.MouseEvent) => {
        setFolderMenu({ x: event.clientX, y: event.clientY, folderId });
    }, []);
    const closeFolderMenu = useCallback(() => setFolderMenu(null), []);
    const folderMenuItems = useMemo<ContextMenuItem[]>(() => {
        if (!folderMenu) {return [];}
        const folder = chatFolders.find(f => f.id === folderMenu.folderId);
        if (!folder) {return [];}
        return [
            {
                label: 'Rename…',
                icon: '✏️',
                title: 'F2',
                onClick: () => chatFolderMutations.startRename(folder.id),
            },
            {
                label: 'Folder color',
                icon: '🎨',
                onClick: () => { /* submenu parent */ },
                children: CHAT_FOLDER_COLORS.map(color => ({
                    label: color.charAt(0).toUpperCase() + color.slice(1),
                    icon: color === folder.color ? '●' : '○',
                    onClick: () => { void chatFolderMutations.recolorFolder(folder.id, color); },
                })),
            },
            {
                label: 'Collapse all',
                icon: '⇱',
                onClick: collapseAllFolders,
            },
            { label: '', separator: true, onClick: () => {} },
            {
                // Disabled rather than hidden when there is nothing to archive:
                // an empty folder, or one holding only archived or pinned rows.
                label: 'Archive all chats',
                icon: '📥',
                disabled: !canArchiveFolder(chatFolderArchive.resolveTargets(folder.id)),
                title: 'Moves every chat in this folder to Archived; the folder stays',
                onClick: () => chatFolderArchive.requestArchiveAll(folder),
            },
            {
                label: 'Delete folder',
                icon: '🗑️',
                onClick: () => chatFolderMutations.requestDelete(folder.id, chatFolders),
            },
        ];
    }, [folderMenu, chatFolders, chatFolderMutations, chatFolderArchive, collapseAllFolders]);
    /**
     * The "Move to folder ▸" block for the *row* context menu (AC-06). Sits
     * after Pin and before Archive in every branch that renders it, and returns
     * nothing at all when the flag is off.
     */
    const buildMoveToFolderItems = useCallback((ids: readonly string[]): ContextMenuItem[] => {
        if (!chatFoldersEnabled || ids.length === 0) {return [];}
        const children: ContextMenuItem[] = [
            ...chatFolders.map(folder => ({
                label: folder.name,
                icon: '●',
                onClick: () => { void moveToFolder(ids, folder.id); },
            })),
            ...(chatFolders.length > 0 ? [{ label: '', separator: true, onClick: () => {} }] : []),
            {
                label: '+ New folder…',
                // The escape hatch must survive any filter query, or a user who
                // typed a name that matches nothing would have no way to make it.
                keepOnFilter: true,
                onClick: () => startCreateFolderAndFile(ids),
            },
        ];
        return [
            {
                label: buildMoveToFolderLabel(ids.length),
                icon: '🗂️',
                filterable: shouldShowFolderFilter(chatFolders.length),
                filterPlaceholder: 'Filter folders…',
                children,
                onClick: () => { /* submenu parent */ },
            },
            // Mixed selections get the item as soon as ANY row is filed; it is a
            // plain action, not a toggle, so it never has to reflect a mix.
            ...(anySelectionFiled(ids, folderIdByProcess) ? [{
                label: 'Remove from folder',
                icon: '↩',
                onClick: () => { void moveToFolder(ids, null); },
            }] : []),
        ];
    }, [chatFoldersEnabled, chatFolders, folderIdByProcess, moveToFolder, startCreateFolderAndFile]);
    /**
     * The same "Move to folder ▸" block for a whole *group* row (AC-03). Files
     * the group with one PATCH against `"<type>:<groupId>"` instead of a batch
     * over its children, which is what lets a child enqueued later inherit the
     * folder for free (AC-05).
     */
    const buildGroupMoveToFolderItems = useCallback((target: GroupFolderTarget): ContextMenuItem[] => {
        if (!chatFoldersEnabled) {return [];}
        const currentFolderId = groupFolderMap.get(getGroupFolderKey(target.type, target.groupId));
        const children: ContextMenuItem[] = [
            ...chatFolders.map(folder => ({
                label: folder.name,
                icon: '●',
                onClick: () => { void moveGroupToFolder(target.type, target.groupId, folder.id); },
            })),
            ...(chatFolders.length > 0 ? [{ label: '', separator: true, onClick: () => {} }] : []),
            {
                label: '+ New folder…',
                keepOnFilter: true,
                onClick: () => startCreateFolderAndFileGroup(target),
            },
        ];
        return [
            {
                label: buildMoveToFolderLabel(1),
                icon: '🗂️',
                filterable: shouldShowFolderFilter(chatFolders.length),
                filterPlaceholder: 'Filter folders…',
                children,
                onClick: () => { /* submenu parent */ },
            },
            ...(currentFolderId ? [{
                label: 'Remove from folder',
                icon: '↩',
                onClick: () => { void moveGroupToFolder(target.type, target.groupId, null); },
            }] : []),
        ];
    }, [chatFoldersEnabled, chatFolders, groupFolderMap, moveGroupToFolder, startCreateFolderAndFileGroup]);

    const sessionContextDragEnabled = isSessionContextAttachmentsEnabled();

    // AC-01: the desktop "+ New chat" button is a drop target for session-context drags.
    const {
        newChatDropActive,
        resetNewChatDropState,
        handleNewChatDragEnter,
        handleNewChatDragOver,
        handleNewChatDragLeave,
        handleNewChatDrop,
    } = useNewChatSessionDrop({
        enabled: sessionContextDragEnabled,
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
    const chatListAutoScroll = useChatListDragAutoScroll(containerRef, chatFoldersEnabled || !!onReorderPins);
    const folderDnd = useChatFolderDragDrop({
        enabled: chatFoldersEnabled,
        workspaceId,
        folderIdByProcess,
        moveToFolder,
        // A dropped GROUP row files against its key with one write, never a
        // batch over its children (AC-04) — the same call the context menu makes.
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
    const unfiledDropProps = useMemo(() => (chatFoldersEnabled ? {
        onDragOver: folderDnd.handleUnfiledDragOver,
        onDrop: folderDnd.handleUnfiledDrop,
        'data-drop-unfile': folderDnd.unfiledDropActive ? 'true' : undefined,
    } : {}), [chatFoldersEnabled, folderDnd.handleUnfiledDragOver, folderDnd.handleUnfiledDrop, folderDnd.unfiledDropActive]);

    /**
     * Activity-tab scope segmented control: filters by task source.
     *   - 'chat'  → chat tasks that are not scheduled runs
     *   - 'auto'  → automations (run-script / run-workflow) that are not scheduled runs
     *   - 'loops' → "Scheduled" scope: scheduled-job runs ∪ chats with a `/cron`
     *               (id kept as 'loops' for the persisted value + test ids)
     *   - 'all'   → no source filter
     * Persisted in localStorage so the user's choice survives reloads.
     * Default is 'all' to preserve the pre-existing behavior of showing every task.
     */
    const { activeScope, setActiveScope } = useActivityScope(forceScope);

    const setSearchQuery = useCallback((q: string) => {
        setSearchQueryRaw(q);
        onSearchQueryChange?.(q);
    }, [onSearchQueryChange]);

    const isServerSearchActive = searchResults != null;
    const [contextMenu, setContextMenu] = useState<ChatListContextMenuState | null>(null);
    const [insertingPauseAt, setInsertingPauseAt] = useState<number | null>(null);
    const [pauseMarkerMenuIndex, setPauseMarkerMenuIndex] = useState<number | null>(null);
    const [selectedHistoryIds, setSelectedHistoryIds] = useState<Set<string>>(new Set());
    const [anchorHistoryId, setAnchorHistoryId] = useState<string | null>(null);
    const [summarizeDialogOpen, setSummarizeDialogOpen] = useState(false);
    const [summarizeDialogIds, setSummarizeDialogIds] = useState<string[]>([]);
    const [renameTarget, setRenameTarget] = useState<{ taskId: string; title: string } | null>(null);
    const [pauseMenuScope, setPauseMenuScope] = useState<PauseMenuScope | null>(null);
    const pauseMenuSession = useMemo(() => ({}), [pauseMenuScope, workspaceId, quotaRoutingTarget, cloneClient]);
    const pauseMenuSessionRef = useRef(pauseMenuSession);
    pauseMenuSessionRef.current = pauseMenuSession;
    useLayoutEffect(() => {
        setPauseMenuScope(null);
        setInsertingPauseAt(null);
        setPauseMarkerMenuIndex(null);
    }, [workspaceId, quotaRoutingTarget, cloneClient]);
    const queuePauseRemaining = formatPauseRemaining(pausedUntil, now);
    const autopilotPauseRemaining = formatPauseRemaining(autopilotPausedUntil, now);
    const queueTaskDelayRemaining = formatPauseRemaining(taskDelayUntil, now);
    const autopilotTaskDelayRemaining = formatPauseRemaining(autopilotTaskDelayUntil, now);
    const queuePauseResumeTime = formatPauseResumeTime(pausedUntil);

    const selectPauseDuration = useCallback((scope: PauseMenuScope, options?: QueuePauseOptions) => {
        if (scope === 'all') {
            onPauseResume(options);
        } else {
            onPauseResumeAutopilot?.(options);
        }
        setPauseMenuScope(null);
    }, [onPauseResume, onPauseResumeAutopilot]);

    const selectTaskDelay = useCallback(async (scope: PauseMenuScope, minutes: number | null) => {
        const session = pauseMenuSessionRef.current;
        await onSetTaskDelay(scope, minutes);
        if (pauseMenuSessionRef.current === session) setPauseMenuScope(null);
    }, [onSetTaskDelay]);

    const skipTaskDelay = useCallback(async (scope: PauseMenuScope) => {
        const session = pauseMenuSessionRef.current;
        await onSkipTaskDelay(scope);
        if (pauseMenuSessionRef.current === session) setPauseMenuScope(null);
    }, [onSkipTaskDelay]);

    const { taskCardDensity, historyGrouping } = useDisplaySettings();
    const isDense = taskCardDensity === 'dense';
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
            el.classList.remove('outline', 'outline-1', 'outline-[#0078d4]/60');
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
        target.classList.add('outline', 'outline-1', 'outline-[#0078d4]/60');
    }, [cursorTaskId, running, queued, history, searchResults]);

    // AC-01: Ctrl+F opens the list search, routed by keyboard focus through the
    // shared helper (yields to native find in the detail pane, bails when this
    // pane is hidden, and never steals focus from another visible search panel).
    useScopedFindShortcut(containerRef, () => {
        setSearchVisible(true);
        setTimeout(() => searchInputRef.current?.focus(), 0);
    });

    useEffect(() => {
        const handler = (e: KeyboardEvent) => {
            // Focus tracking for the list shortcuts. `focusInList` is true when
            // the keydown originates from inside the chat-list pane; Ctrl+N gates
            // on `focusElsewhereWithChatOpen`.
            const target = e.target as Node | null;
            const focusInList = !!(target && containerRef.current?.contains(target));
            const focusElsewhereWithChatOpen = !focusInList && !!selectedTaskId;
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n' && !e.shiftKey && !e.altKey) {
                // ⌘N / Ctrl+N — primary "New chat" shortcut. Only intercept when
                // the activity pane is visible and focus isn't in an open
                // conversation (so users editing a chat aren't disrupted).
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

    const allTasks = useMemo(
        () => [...running, ...queued.filter((t: any) => t.kind !== 'pause-marker'), ...history],
        [running, queued, history],
    );

    /** The off-screen node handed to `setDragImage`, removed on `dragend`. */
    const chatDragImageRef = useRef<HTMLElement | null>(null);

    // Lookups used to bundle a multi-selection into a single drag payload (AC-02).
    const taskById = useMemo(() => {
        const map = new Map<string, any>();
        for (const t of allTasks) {
            if (t && typeof t.id === 'string') map.set(t.id, t);
        }
        return map;
    }, [allTasks]);
    const runningIdSet = useMemo(() => new Set<string>(running.map((t: any) => t.id)), [running]);
    const queuedIdSet = useMemo(() => new Set<string>(queued.map((t: any) => t.id)), [queued]);

    // Build a chat drag payload for an arbitrary selected task, mirroring the
    // per-row idSource logic (a queued/running row without a processId resolves
    // its queue-task id; everything else uses its process id).
    const buildChatSessionContextPayload = useCallback((task: any): SessionContextDragPayload | null => {
        if (!sessionContextDragEnabled) return null;
        const isRunningTask = runningIdSet.has(task.id);
        const isQueuedTask = queuedIdSet.has(task.id);
        return createSessionContextDragPayload(task, {
            activeWorkspaceId: workspaceId,
            idSource: task.processId || (!isRunningTask && !isQueuedTask) ? 'process' : 'queue-task',
        });
    }, [sessionContextDragEnabled, runningIdSet, queuedIdSet, workspaceId]);

    // Bundle every selected chat when a drag starts inside an active
    // multi-selection (AC-02); an unselected row carries just itself. The
    // dragged item stays first so singular readers see it as the primary.
    const handleChatRowDragStart = useCallback((
        e: React.DragEvent,
        task: any,
        primaryPayload: SessionContextDragPayload | null,
        folderFilable: boolean,
        groupFolder?: GroupFolderTarget,
    ) => {
        const draggedId = task.id as string;
        const inSelection = selectedHistoryIds.size > 1 && selectedHistoryIds.has(draggedId);
        // The dragged row stays first so singular readers see it as the primary.
        const selectionIds = inSelection
            ? [draggedId, ...[...selectedHistoryIds].filter(id => id !== draggedId)]
            : [draggedId];

        if (primaryPayload) {
            if (inSelection) {
                const selectedPayloads: SessionContextDragPayload[] = [];
                for (const id of selectionIds) {
                    if (id === draggedId) continue;
                    const selectedTask = taskById.get(id);
                    if (!selectedTask) continue;
                    const payload = buildChatSessionContextPayload(selectedTask);
                    if (payload) selectedPayloads.push(payload);
                }
                writeSessionContextDragBundle(e.dataTransfer, [primaryPayload, ...selectedPayloads]);
            } else {
                writeSessionContextDragData(e.dataTransfer, primaryPayload);
            }
        }

        // AC-07: the folder-move flavour rides the SAME gesture, written last so
        // its `effectAllowed = 'copyMove'` supersedes the session-context
        // writer's `'copy'`. A folder target then answers 'move' and a composer
        // still answers 'copy', so the cursor tells the truth either way.
        // A row that ROOTS a filable group (today: a spawned tree's root chat)
        // writes the group flavour instead of its own id, so the drop files the
        // whole tree — matching what its context menu already does (AC-03/AC-04).
        const wroteMove = folderFilable && (groupFolder
            ? folderDnd.writeGroupRowMoveData(e.dataTransfer, groupFolder, selectionIds)
            : folderDnd.writeChatRowMoveData(e.dataTransfer, selectionIds));
        if (wroteMove) {
            if (selectionIds.length > 1) {
                chatDragImageRef.current = createMultiSelectDragImage(
                    e.dataTransfer,
                    getChatTitle(task),
                    selectionIds.length,
                );
            }
        }
        // `writeChatRowMoveData` is a stable callback, so this handler's identity
        // tracks the selection only — a folder highlight changing mid-drag must
        // not re-create the row renderer that depends on it.
    }, [selectedHistoryIds, taskById, buildChatSessionContextPayload, folderDnd.writeChatRowMoveData, folderDnd.writeGroupRowMoveData]);

    /**
     * One end for every drag this list starts: drops the off-screen drag image,
     * clears folder highlights, and stops the edge auto-scroll — including a
     * drag cancelled with Esc or released outside the window, both of which
     * still fire `dragend` on the source row.
     */
    const handleChatRowDragEnd = useCallback(() => {
        chatDragImageRef.current?.remove();
        chatDragImageRef.current = null;
        folderDnd.handleDragEnd();
    }, [folderDnd.handleDragEnd]);

    /**
     * Drag props for a whole-group row (a ralph session, a for-each or
     * map-reduce run) so it can be dropped on a folder (AC-04). The payload is
     * tagged with the group, so the drop issues one write against the group key
     * rather than a batch over `memberIds` — the ids ride along only so the
     * "already in this folder" check has something to look at.
     *
     * Empty when folders are off or there is no workspace to file into, which
     * leaves the row exactly as draggable as it was before (Ralph rows still
     * carry their session-context drag; the run rows stay undraggable).
     */
    const buildGroupRowDragProps = useCallback((target: GroupFolderTarget, memberIds: readonly string[]): {
        draggable?: boolean;
        onDragStart?: (e: React.DragEvent<HTMLDivElement>) => void;
        onDragEnd?: () => void;
    } => {
        if (!chatFoldersEnabled || !workspaceId) {return {};}
        return {
            draggable: true,
            onDragStart: (e: React.DragEvent<HTMLDivElement>) => {
                folderDnd.writeGroupRowMoveData(e.dataTransfer, target, memberIds);
            },
            onDragEnd: handleChatRowDragEnd,
        };
    }, [chatFoldersEnabled, workspaceId, folderDnd.writeGroupRowMoveData, handleChatRowDragEnd]);
    const filteredRunning = useMemo(() => running.filter(t => taskMatchesFilter(t, excludedTypes) && taskMatchesSearch(t, searchQuery)), [running, excludedTypes, searchQuery]);
    const filteredQueued = useMemo(
        () => queued.filter(t => t.kind === 'pause-marker' || (taskMatchesFilter(t, excludedTypes) && taskMatchesSearch(t, searchQuery))),
        [queued, excludedTypes, searchQuery],
    );
    const filteredHistory = useMemo(() => history.filter(t => taskMatchesFilter(t, excludedTypes) && taskMatchesSearch(t, searchQuery)), [history, excludedTypes, searchQuery]);

    // Tab-aware filtered arrays for empty state detection
    const isTaskItem = useCallback((t: any) => !isChat(t), []);

    /** Scope filter applied inside the Activity branch (`!activeTab`). The
     *  Chats and Tasks branches keep their existing per-tab filters intact. */
    const passesScope = useCallback((task: any): boolean => {
        if (activeTab === 'chats' || activeTab === 'tasks') return true;
        const hasCron = processIdsWithCrons.has(task.id) || processIdsWithCrons.has(task.processId);
        return taskInScope(activeScope, task, hasCron);
    }, [activeTab, activeScope, processIdsWithCrons]);

    const tabFilteredRunning = useMemo(() => {
        if (activeTab === 'chats') return filteredRunning.filter(isChat);
        if (activeTab === 'tasks') return filteredRunning.filter(isTaskItem);
        return filteredRunning.filter(passesScope);
    }, [activeTab, filteredRunning, isTaskItem, passesScope]);
    const tabFilteredQueued = useMemo(() => {
        if (activeTab === 'chats') return [];
        if (activeTab === 'tasks') return filteredQueued.filter(isTaskItem);
        return filteredQueued.filter((t: any) => t.kind === 'pause-marker' || passesScope(t));
    }, [activeTab, filteredQueued, isTaskItem, passesScope]);
    const tabFilteredHistory = useMemo(() => {
        if (activeTab === 'chats') return filteredHistory.filter(isChat);
        if (activeTab === 'tasks') return filteredHistory.filter(isTaskItem);
        return filteredHistory.filter(passesScope);
    }, [activeTab, filteredHistory, isTaskItem, passesScope]);

    const forEachFeatureEnabled = isForEachEnabled();
    const mapReduceFeatureEnabled = isMapReduceEnabled();
    const showForEachRunGroups = activeTab === 'chats' || (!activeTab && (activeScope === 'chat' || activeScope === 'all'));
    const showMapReduceRunGroups = showForEachRunGroups;
    const visibleForEachRuns = useMemo(() => {
        if (!forEachFeatureEnabled) return [];
        if (!searchQuery) return forEachRuns;
        const matchingRunIds = new Set<string>();
        for (const task of [...filteredRunning, ...filteredQueued, ...filteredHistory]) {
            const runId = getForEachRunId(task);
            if (runId) matchingRunIds.add(runId);
        }
        return forEachRuns.filter(run => forEachRunMatchesSearch(run, searchQuery) || matchingRunIds.has(run.runId));
    }, [forEachFeatureEnabled, forEachRuns, searchQuery, filteredRunning, filteredQueued, filteredHistory]);
    const visibleMapReduceRuns = useMemo(() => {
        if (!mapReduceFeatureEnabled) return [];
        if (!searchQuery) return mapReduceRuns;
        const matchingRunIds = new Set<string>();
        for (const task of [...filteredRunning, ...filteredQueued, ...filteredHistory]) {
            const runId = getMapReduceRunId(task);
            if (runId) matchingRunIds.add(runId);
        }
        return mapReduceRuns.filter(run => mapReduceRunMatchesSearch(run, searchQuery) || matchingRunIds.has(run.runId));
    }, [mapReduceFeatureEnabled, mapReduceRuns, searchQuery, filteredRunning, filteredQueued, filteredHistory]);

    const forEachGroupedEntries = useMemo<ForEachRunHistoryEntry[]>(() => {
        if (!forEachFeatureEnabled || !showForEachRunGroups || visibleForEachRuns.length === 0 || activeTab === 'tasks') return [];
        const queueTasks = tabFilteredQueued.filter((task: any) => task.kind !== 'pause-marker');
        return groupByForEachRun(
            [...tabFilteredRunning, ...queueTasks, ...tabFilteredHistory],
            visibleForEachRuns,
            unseenProcessIds,
        );
    }, [activeTab, forEachFeatureEnabled, showForEachRunGroups, tabFilteredRunning, tabFilteredQueued, tabFilteredHistory, visibleForEachRuns, unseenProcessIds]);

    const forEachRunGroups = useMemo(
        () => forEachGroupedEntries.filter((entry): entry is ForEachRunGroup => entry.kind === 'for-each-run'),
        [forEachGroupedEntries],
    );
    const mapReduceGroupedEntries = useMemo<MapReduceRunHistoryEntry[]>(() => {
        if (!mapReduceFeatureEnabled || !showMapReduceRunGroups || visibleMapReduceRuns.length === 0 || activeTab === 'tasks') return [];
        const queueTasks = tabFilteredQueued.filter((task: any) => task.kind !== 'pause-marker');
        return groupByMapReduceRun(
            [...tabFilteredRunning, ...queueTasks, ...tabFilteredHistory],
            visibleMapReduceRuns,
            unseenProcessIds,
        );
    }, [activeTab, mapReduceFeatureEnabled, showMapReduceRunGroups, tabFilteredRunning, tabFilteredQueued, tabFilteredHistory, visibleMapReduceRuns, unseenProcessIds]);

    const mapReduceRunGroups = useMemo(
        () => mapReduceGroupedEntries.filter((entry): entry is MapReduceRunGroup => entry.kind === 'map-reduce-run'),
        [mapReduceGroupedEntries],
    );

    const {
        pinnedGroups: pinnedForEachRunGroups,
        unpinnedGroups: unpinnedForEachRunGroups,
    } = useMemo(
        () => partitionPinnedGroups(forEachRunGroups.filter(group => !isRunningForEachRunGroup(group)), groupPins),
        [forEachRunGroups, groupPins],
    );
    const {
        pinnedGroups: pinnedMapReduceRunGroups,
        unpinnedGroups: unpinnedMapReduceRunGroups,
    } = useMemo(
        () => partitionPinnedGroups(mapReduceRunGroups.filter(group => !isRunningMapReduceRunGroup(group)), groupPins),
        [mapReduceRunGroups, groupPins],
    );

    const activityRunningForEachRunGroups = useMemo(
        () => forEachRunGroups.filter(isRunningForEachRunGroup),
        [forEachRunGroups],
    );
    const activityRunningMapReduceRunGroups = useMemo(
        () => mapReduceRunGroups.filter(isRunningMapReduceRunGroup),
        [mapReduceRunGroups],
    );

    const forEachGroupedTaskIds = useMemo(() => {
        const ids = new Set<string>();
        for (const group of forEachRunGroups) {
            for (const child of group.children) {
                if (typeof child.id === 'string') ids.add(child.id);
                if (typeof child.processId === 'string') ids.add(child.processId);
            }
        }
        return ids;
    }, [forEachRunGroups]);
    const workflowGroupedTaskIds = useMemo(() => {
        const ids = new Set(forEachGroupedTaskIds);
        for (const group of mapReduceRunGroups) {
            for (const child of group.children) {
                if (typeof child.id === 'string') ids.add(child.id);
                if (typeof child.processId === 'string') ids.add(child.processId);
            }
        }
        return ids;
    }, [forEachGroupedTaskIds, mapReduceRunGroups]);

    // AC-03: group chats that spawned others (via `send_to_conversation`) into
    // recursive trees by `parentProcessId`, behind a default-ON toggle. Built
    // from the same flat running/queued/history list the for-each grouping uses,
    // skipping chats already owned by a for-each / map-reduce group so existing
    // grouping wins. The root + descendants are hidden from the flat list and
    // re-rendered inside a <SpawnedTreeRow>. When the toggle is off, the view is
    // a no-op and chats render flat. The backend parent link (AC-01) is applied
    // regardless of this toggle.
    const spawnedTreeEnabled = isSpawnedTreeViewEnabled();
    const spawnedTreeView = useMemo(() => {
        const queueTasks = tabFilteredQueued.filter((task: any) => task.kind !== 'pause-marker');
        // Individual pins render in Pinned (or Running), never inside a spawn
        // tree. Keep parent links intact so unpinning restores normal grouping.
        const treeTasks = [...tabFilteredRunning, ...queueTasks, ...tabFilteredHistory]
            .filter(task => !pinnedChatIds || !taskIdentityMatches(task, pinnedChatIds));
        return buildSpawnedTreeChatView(
            treeTasks,
            { enabled: spawnedTreeEnabled, unseenIds: unseenProcessIds, excludeIds: workflowGroupedTaskIds },
        );
    }, [spawnedTreeEnabled, tabFilteredRunning, tabFilteredQueued, tabFilteredHistory, unseenProcessIds, workflowGroupedTaskIds, pinnedChatIds]);
    const spawnedTreeGroups = spawnedTreeView.groups;

    // AC-01/AC-02: when a chat that is a spawned-tree node is archived, its whole
    // subtree must leave COMPLETED and render as a nested tree under ARCHIVED.
    // Split each tree at the shallowest explicitly-archived node (display-only,
    // recomputed from `archivedChatIds` each render — no cascade write): the
    // active remainder stays in COMPLETED, the archived subtree(s) move to
    // ARCHIVED, and a root/leaf pruned to a childless node demotes to a flat row.
    // When the flag is off `spawnedTreeGroups` is empty, so the partition is inert.
    const spawnedArchivePartition = useMemo(
        () => partitionSpawnedTreesByArchived(spawnedTreeGroups, archivedChatIds, unseenProcessIds),
        [spawnedTreeGroups, archivedChatIds, unseenProcessIds],
    );
    const activeSpawnedTreeGroups = spawnedArchivePartition.activeGroups;
    const archivedSpawnedTreeGroups = spawnedArchivePartition.archivedGroups;

    const groupedTaskIds = useMemo(() => {
        if (spawnedTreeView.hiddenIds.size === 0) return workflowGroupedTaskIds;
        const ids = new Set(workflowGroupedTaskIds);
        for (const id of spawnedTreeView.hiddenIds) ids.add(id);
        // Roots/leaves demoted to a childless node by archiving no longer render
        // inside a tree — surface them back into the flat lists so an active
        // demoted root lands in COMPLETED and an archived demoted node lands in
        // ARCHIVED, each keyed on its own per-chat state.
        for (const task of spawnedArchivePartition.activeTasks) {
            ids.delete(task.id);
            if (typeof task.processId === 'string') ids.delete(task.processId);
        }
        for (const task of spawnedArchivePartition.archivedTasks) {
            ids.delete(task.id);
            if (typeof task.processId === 'string') ids.delete(task.processId);
        }
        return ids;
    }, [workflowGroupedTaskIds, spawnedTreeView, spawnedArchivePartition]);

    const visibleTabFilteredRunning = useMemo(
        () => tabFilteredRunning.filter(task => !taskIdentityMatches(task, groupedTaskIds)),
        [tabFilteredRunning, groupedTaskIds],
    );

    const visibleTabFilteredQueued = useMemo(
        () => tabFilteredQueued.filter((task: any) => task.kind === 'pause-marker' || !taskIdentityMatches(task, groupedTaskIds)),
        [tabFilteredQueued, groupedTaskIds],
    );

    /** Frozen tasks get their own "Frozen Tasks" section; the Queued section
     *  keeps pause markers and the tasks that will actually run next. */
    const { activeQueued, frozenQueued } = useMemo(() => {
        const active: any[] = [];
        const frozen: any[] = [];
        for (const item of visibleTabFilteredQueued) {
            if (item.kind !== 'pause-marker' && item.frozen) frozen.push(item);
            else active.push(item);
        }
        return { activeQueued: active, frozenQueued: frozen };
    }, [visibleTabFilteredQueued]);

    /** Source-bucketed counts for the scope segmented control. Counts come
     *  from the unfiltered task lists so the chips stay meaningful regardless
     *  of which scope the user is currently viewing. */
    const scopeCounts = useMemo(() => {
        const liveQueue = queued.filter((t: any) => t.kind !== 'pause-marker');
        const allRaw = [...running, ...liveQueue, ...history];
        const all = allRaw.filter((task: any) => !taskIdentityMatches(task, groupedTaskIds));
        let chat = forEachRunGroups.length + mapReduceRunGroups.length + activeSpawnedTreeGroups.length + archivedSpawnedTreeGroups.length;
        let auto = 0;
        for (const t of all) {
            // Scheduled runs are pulled out of Chats/Automations and shown under
            // the "Scheduled" scope instead, so exclude them from those counts.
            if (isScheduledTask(t)) continue;
            if (isChat(t)) chat++;
            else if (isAutomation(t)) auto++;
        }
        // "Scheduled" scope (internal id `loops`) = scheduled runs ∪ chats with a
        // `/cron`. A task that is BOTH is counted once via the single guard.
        let loops = 0;
        let hasScheduledRuns = false;
        for (const t of allRaw) {
            const scheduled = isScheduledTask(t);
            if (scheduled) hasScheduledRuns = true;
            if (scheduled || processIdsWithCrons.has(t.id) || processIdsWithCrons.has(t.processId)) loops++;
        }
        return { chat, auto, loops, all: all.length + forEachRunGroups.length + mapReduceRunGroups.length + activeSpawnedTreeGroups.length + archivedSpawnedTreeGroups.length, hasScheduledRuns };
    }, [running, queued, history, processIdsWithCrons, groupedTaskIds, forEachRunGroups.length, mapReduceRunGroups.length, activeSpawnedTreeGroups.length, archivedSpawnedTreeGroups.length]);

    // Separate archived from non-archived history (uses tab-filtered history for proper exclusions)
    const { activeHistory, filteredArchived } = useMemo(() => {
        const base = tabFilteredHistory;
        if (!archivedChatIds || archivedChatIds.size === 0) {
            return { activeHistory: base, filteredArchived: [] };
        }
        const active: any[] = [];
        const archived: any[] = [];
        for (const task of base) {
            if (archivedChatIds.has(task.id)) archived.push(task);
            else active.push(task);
        }
        return { activeHistory: active, filteredArchived: archived };
    }, [tabFilteredHistory, archivedChatIds]);

    // Split active history into pinned and non-pinned, preserving pin order
    const { filteredPinned, filteredUnpinned } = useMemo(() => {
        if (!pinnedChatIds || pinnedChatIds.size === 0) {
            return { filteredPinned: [], filteredUnpinned: activeHistory };
        }
        const pinned: any[] = [];
        const unpinned: any[] = [];
        const historyById = new Map(activeHistory.map((t: any) => [t.id, t]));
        // Preserve pin order (newest pinned first)
        for (const id of pinnedChatIds) {
            const task = historyById.get(id);
            if (task) pinned.push(task);
        }
        for (const task of activeHistory) {
            if (!pinnedChatIds.has(task.id)) unpinned.push(task);
        }
        return { filteredPinned: pinned, filteredUnpinned: unpinned };
    }, [activeHistory, pinnedChatIds]);

    const visibleFilteredPinned = useMemo(
        () => filteredPinned.filter(task => !taskIdentityMatches(task, groupedTaskIds)),
        [filteredPinned, groupedTaskIds],
    );

    const visibleFilteredUnpinned = useMemo(
        () => filteredUnpinned.filter(task => !taskIdentityMatches(task, groupedTaskIds)),
        [filteredUnpinned, groupedTaskIds],
    );

    const visibleFilteredArchived = useMemo(
        () => filteredArchived.filter(task => !taskIdentityMatches(task, groupedTaskIds)),
        [filteredArchived, groupedTaskIds],
    );

    // Chats tab: merge running chats + history chats into a single time-sorted list
    const chatAllItems = useMemo(() => {
        if (activeTab !== 'chats') return { pinned: [] as any[], unpinned: [] as any[], archived: [] as any[] };
        const runningChats = filteredRunning.filter(isChat);
        const historyChats = filteredHistory.filter(isChat);
        const all = [...runningChats, ...historyChats];
        // Deduplicate by processId — running tasks take priority
        const seenProcessIds = new Set<string>();
        const deduped = all.filter(t => {
            if (taskIdentityMatches(t, groupedTaskIds)) return false;
            const key = t.processId || t.payload?.processId || t.id;
            if (seenProcessIds.has(key)) return false;
            seenProcessIds.add(key);
            return true;
        });
        deduped.sort(compareChatRecency);
        const pinned: any[] = [];
        const unpinned: any[] = [];
        const archived: any[] = [];
        const pinnedById = new Map<string, any>();
        for (const t of deduped) {
            if (archivedChatIds?.has(t.id)) { archived.push(t); continue; }
            if (pinnedChatIds?.has(t.id)) { pinnedById.set(t.id, t); continue; }
            unpinned.push(t);
        }
        if (pinnedChatIds) {
            for (const id of pinnedChatIds) {
                const t = pinnedById.get(id);
                if (t) pinned.push(t);
            }
        }
        return { pinned, unpinned, archived };
    }, [activeTab, filteredRunning, filteredHistory, pinnedChatIds, archivedChatIds, groupedTaskIds]);

    const groupedUnpinned = useMemo(
        () => historyGrouping ? groupHistoryByPlanFile(visibleFilteredUnpinned, unseenProcessIds) : null,
        [visibleFilteredUnpinned, unseenProcessIds, historyGrouping],
    );

    /** Resolved list-mode config for the active tab — drives ralph/plan grouping
     *  in the Activity branch. The Chats branch still uses its own `chatGroups`
     *  pipeline below, so this config is currently consumed only by
     *  {@link dateBucketedHistory} and the Activity render branch. */
    const listModeConfig = useMemo(() => getListModeConfig(activeTab), [activeTab]);

    const activityRalphGrouping = useMemo(() => {
        if (!listModeConfig.enableRalphGrouping || !isRalphEnabled()) {
            return {
                pinnedRalphGroups: [] as Array<PinnedGroupEntry<RalphSession>>,
                unpinnedRalphGroups: [] as RalphSession[],
                nonRalphEntries: visibleFilteredUnpinned,
            };
        }
        const ralphEntries = groupByRalphSession(visibleFilteredUnpinned, unseenProcessIds);
        const ralphSessions = ralphEntries.filter((entry: any) => entry.kind === 'ralph-session') as RalphSession[];
        const nonRalphEntries = ralphEntries.filter((entry: any) => entry.kind !== 'ralph-session');
        const { pinnedGroups, unpinnedGroups } = partitionPinnedGroups(ralphSessions, groupPins);
        return {
            pinnedRalphGroups: pinnedGroups,
            unpinnedRalphGroups: unpinnedGroups,
            nonRalphEntries,
        };
    }, [listModeConfig.enableRalphGrouping, visibleFilteredUnpinned, unseenProcessIds, groupPins]);

    const pinnedActivityEntries = useMemo(
        () => mergePinnedEntries(visibleFilteredPinned, [
            ...activityRalphGrouping.pinnedRalphGroups,
            ...pinnedForEachRunGroups,
            ...pinnedMapReduceRunGroups,
        ]),
        [visibleFilteredPinned, activityRalphGrouping.pinnedRalphGroups, pinnedForEachRunGroups, pinnedMapReduceRunGroups],
    );

    const pinnedActivityMarkReadTasks = useMemo(
        () => pinnedActivityEntries.flatMap(getEntryChildTasks),
        [pinnedActivityEntries],
    );

    /**
     * Bucket the completed-history entries (For Each runs + ralph sessions + plan-file groups
     * + standalone tasks) into Today / This week / Older time windows so the
     * activity tab matches the activity-compact reference UI. The bucketing is
     * purely visual — the underlying entries (and their plan-file children) are
     * unchanged.
     *
     * Precedence: when a ralph iteration also has a `planFilePath`, the ralph
     * session wins. We split filteredUnpinned via {@link groupByRalphSession}
     * first, then plan-group only the non-ralph residuals.
     */
    const rawDateBucketedHistory = useMemo(() => {
        // Resolve the sort timestamp for any entry kind. for-each-run,
        // ralph-session, and plan-file group entries carry a precomputed timestamp
        // (already phase-aware for ralph — completed sessions use end-time,
        // not lastActivityAt; see ralph-session-grouping.ts). Standalone
        // tasks fall back to the activity-aware chain.
        let entries: Array<HistoryGroup | RalphSession | ForEachRunGroup | MapReduceRunGroup | (any & { kind?: undefined })>;
        if (listModeConfig.enableRalphGrouping && isRalphEnabled()) {
            const planned = (historyGrouping && listModeConfig.enablePlanGrouping)
                ? groupHistoryByPlanFile(activityRalphGrouping.nonRalphEntries, unseenProcessIds)
                : activityRalphGrouping.nonRalphEntries;
            // Merge ralph sessions and plan-file groups, then sort by their
            // resolved timestamp descending. Without this sort, ralph sessions
            // would always cluster at the top regardless of recency, even
            // after lastActivityAt drift was fixed in ralph-session-grouping.
            entries = [...unpinnedForEachRunGroups, ...unpinnedMapReduceRunGroups, ...activeSpawnedTreeGroups, ...activityRalphGrouping.unpinnedRalphGroups, ...planned].sort((a: any, b: any) => resolveListEntryTimestamp(b) - resolveListEntryTimestamp(a)) as any;
        } else if (groupedUnpinned) {
            entries = [...unpinnedForEachRunGroups, ...unpinnedMapReduceRunGroups, ...activeSpawnedTreeGroups, ...groupedUnpinned].sort((a: any, b: any) => resolveListEntryTimestamp(b) - resolveListEntryTimestamp(a)) as any;
        } else {
            entries = [...unpinnedForEachRunGroups, ...unpinnedMapReduceRunGroups, ...activeSpawnedTreeGroups, ...visibleFilteredUnpinned].sort((a: any, b: any) => resolveListEntryTimestamp(b) - resolveListEntryTimestamp(a)) as any;
        }
        const today: typeof entries = [];
        const week: typeof entries = [];
        const older: typeof entries = [];
        const nowMs = Date.now();
        for (const entry of entries) {
            const time = resolveListEntryTimestamp(entry);
            const ageH = time ? (nowMs - time) / 3600000 : Infinity;
            if (ageH < 24) today.push(entry);
            else if (ageH < 24 * 7) week.push(entry);
            else older.push(entry);
        }
        return { today, week, older };
    }, [groupedUnpinned, visibleFilteredUnpinned, unpinnedForEachRunGroups, unpinnedMapReduceRunGroups, activeSpawnedTreeGroups, listModeConfig, historyGrouping, unseenProcessIds, activityRalphGrouping]);

    /**
     * Which of the currently rendered group rows are filed, and which chats
     * live inside them. Built from the group entries themselves rather than
     * from the bucketed output, so one index serves both the Activity and the
     * Chats pipelines — a group's key is the same whichever pipeline built the
     * row. Groups absent from this render are not indexed, so a stale server
     * assignment cannot inflate a folder's count badge.
     */
    const groupFolderIndex = useMemo(() => buildGroupFolderIndex([
        ...forEachRunGroups,
        ...mapReduceRunGroups,
        ...activeSpawnedTreeGroups,
        ...archivedSpawnedTreeGroups,
        ...activityRalphGrouping.pinnedRalphGroups,
        ...activityRalphGrouping.unpinnedRalphGroups,
    ], groupFolderMap), [
        forEachRunGroups, mapReduceRunGroups, activeSpawnedTreeGroups,
        archivedSpawnedTreeGroups, activityRalphGrouping, groupFolderMap,
    ]);

    // Archived members are excluded so a folder whose chats are all archived
    // reads as "empty everywhere" and stays on screen at count 0, rather than
    // as "has members, none on this tab" — which would hide it (AC-09). A filed
    // group counts as one member, and its children stop counting individually.
    const folderMemberCounts = useMemo(
        () => buildFolderMemberCounts(folderIdByProcess, archivedChatIds, groupFolderIndex),
        [folderIdByProcess, archivedChatIds, groupFolderIndex],
    );

    /** Ids of rows currently running, for the folder row's live-run dot. */
    const runningRowIds = useMemo(() => new Set<string>(running.map((r: any) => r.id)), [running]);

    /** True when a text search is narrowing the list and folders must flatten (AC-08). */
    const folderSearchQuery = chatFoldersEnabled ? searchQuery : '';

    /**
     * Every member of every folder for the current tab, deliberately *not*
     * filtered by the search query.
     *
     * A folder whose name matches the query renders expanded with all of its
     * contents — that is the whole point of matching on folder names — so the
     * search path cannot reuse the query-filtered candidate lists the tree is
     * built from. The type filter, pin/archive precedence and grouped-row
     * exclusions still apply, exactly as they do in the unsearched pipelines.
     */
    const searchFolderMembersByFolder = useMemo(() => {
        if (!folderSearchQuery || chatFolders.length === 0) {return new Map<string, any[]>();}
        const known = new Set(chatFolders.map(f => f.id));
        const candidates = history
            .filter((t: any) => (activeTab === 'chats' ? isChat(t) : true))
            .filter((t: any) => taskMatchesFilter(t, excludedTypes))
            .filter((t: any) => !runningRowIds.has(t.id))
            .filter((t: any) => !(pinnedChatIds?.has(t.id) ?? false))
            .filter((t: any) => !(archivedChatIds?.has(t.id) ?? false))
            .filter((t: any) => !taskIdentityMatches(t, groupedTaskIds))
            .sort((a: any, b: any) => resolveListEntryTimestamp(b) - resolveListEntryTimestamp(a));
        return groupEntriesByFolder(candidates, folderIdByProcess, known, groupFolderIndex);
    }, [folderSearchQuery, chatFolders, history, activeTab, excludedTypes, runningRowIds, pinnedChatIds, archivedChatIds, groupedTaskIds, folderIdByProcess, groupFolderIndex]);

    /**
     * Folder rows for the Activity / Tasks surfaces, derived from the *unfiled*
     * date-bucket candidates. Folder membership is computed first so the date
     * buckets below can drop exactly the rows the folder section adopted —
     * a row is never in both places, and never in neither.
     */
    const activityFolderRows = useMemo<ChatFolderRow[]>(() => {
        if (!chatFoldersEnabled || chatFolders.length === 0) {return [];}
        // While searching, the tree flattens: only name-matched folders survive,
        // and every other folder's matching members fall back into the date
        // buckets, which happens for free because the visible-folder-id set
        // below is derived from these rows (AC-08).
        if (folderSearchQuery) {
            return buildSearchChatFolderRows({
                folders: chatFolders,
                query: folderSearchQuery,
                matches: taskMatchesSearch,
                membersByFolder: searchFolderMembersByFolder,
                folderMemberCounts,
                runningIds: runningRowIds,
            });
        }
        return buildChatFolderRows({
            folders: chatFolders,
            entries: [
                ...rawDateBucketedHistory.today,
                ...rawDateBucketedHistory.week,
                ...rawDateBucketedHistory.older,
            ],
            folderIdByProcess,
            groupIndex: groupFolderIndex,
            folderMemberCounts,
            collapsedIds: collapsedFolderIds,
            runningIds: runningRowIds,
        });
    }, [chatFoldersEnabled, chatFolders, folderSearchQuery, searchFolderMembersByFolder, rawDateBucketedHistory, folderIdByProcess, groupFolderIndex, folderMemberCounts, collapsedFolderIds, runningRowIds]);

    const activityVisibleFolderIds = useMemo(
        () => new Set(activityFolderRows.map(row => row.folder.id)),
        [activityFolderRows],
    );

    const dateBucketedHistory = useMemo(() => {
        if (activityVisibleFolderIds.size === 0) {return rawDateBucketedHistory;}
        return {
            today: partitionFiledEntries(rawDateBucketedHistory.today, folderIdByProcess, activityVisibleFolderIds, groupFolderIndex).unfiled,
            week: partitionFiledEntries(rawDateBucketedHistory.week, folderIdByProcess, activityVisibleFolderIds, groupFolderIndex).unfiled,
            older: partitionFiledEntries(rawDateBucketedHistory.older, folderIdByProcess, activityVisibleFolderIds, groupFolderIndex).unfiled,
        };
    }, [rawDateBucketedHistory, folderIdByProcess, activityVisibleFolderIds, groupFolderIndex]);

    const activityCompletedEntries = useMemo(
        () => [
            ...dateBucketedHistory.today,
            ...dateBucketedHistory.week,
            ...dateBucketedHistory.older,
        ],
        [dateBucketedHistory],
    );

    const activityCompletedMarkReadTasks = useMemo(
        () => activityCompletedEntries.flatMap(getEntryChildTasks),
        [activityCompletedEntries],
    );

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

    /**
     * Filter chip selection on the redesigned chats tab.
     * Chip counts are computed against the unfiltered list so badges remain
     * meaningful regardless of the active filter.
     */
    const [chatFilter, setChatFilter] = useState<'all' | 'running' | 'failed'>('all');

    /** Platform-aware modifier key labels for the search and New chat kbd hints. */
    const kbdLabel = useMemo(() => platformShortcutLabel('F'), []);
    const newChatKbdLabel = useMemo(() => platformShortcutLabel('N'), []);

    // Time-bucketed groups for the redesigned chats tab.
    // Splits the chats list into Running / Pinned / Today / This Week / Older
    // (and a separate Archived bucket). The chatFilter chip is applied to each
    // bucket; chip counts are derived from the unfiltered list.
    const rawChatGroups = useMemo(() => {
        if (activeTab !== 'chats') return null;

        const runningIdSet = new Set(running.map((r: any) => r.id));
        const isRunningTask = (t: any) => runningIdSet.has(t.id);

        const passesFilter = (t: any): boolean => {
            if (chatFilter === 'all') return true;
            if (chatFilter === 'running') return isRunningTask(t);
            if (chatFilter === 'failed') return t.status === 'failed';
            return true;
        };

        const allActive = chatAllItems.pinned.concat(chatAllItems.unpinned);
        const runningChats = allActive.filter(t => isRunningTask(t) && passesFilter(t));
        const pinnedChats = chatAllItems.pinned.filter(t => !isRunningTask(t) && passesFilter(t));
        const recentNonRunning = chatAllItems.unpinned.filter(t => !isRunningTask(t) && passesFilter(t));
        const archivedChats = chatAllItems.archived.filter(passesFilter);
        const passesForEachFilter = (group: ForEachRunGroup): boolean => {
            if (chatFilter === 'all') return true;
            if (chatFilter === 'running') return isRunningForEachRunGroup(group, runningIdSet);
            if (chatFilter === 'failed') return group.run.status === 'failed';
            return true;
        };
        const filteredForEachGroups = forEachRunGroups.filter(passesForEachFilter);
        const runningForEachGroups = filteredForEachGroups.filter(group => isRunningForEachRunGroup(group, runningIdSet));
        const nonRunningForEachGroups = filteredForEachGroups.filter(group => !isRunningForEachRunGroup(group, runningIdSet));
        const {
            pinnedGroups: pinnedNonRunningForEachGroups,
            unpinnedGroups: unpinnedNonRunningForEachGroups,
        } = partitionPinnedGroups(nonRunningForEachGroups, groupPins);
        const passesMapReduceFilter = (group: MapReduceRunGroup): boolean => {
            if (chatFilter === 'all') return true;
            if (chatFilter === 'running') return isRunningMapReduceRunGroup(group, runningIdSet);
            if (chatFilter === 'failed') return group.run.status === 'failed' || group.run.reduceStatus === 'failed';
            return true;
        };
        const filteredMapReduceGroups = mapReduceRunGroups.filter(passesMapReduceFilter);
        const runningMapReduceGroups = filteredMapReduceGroups.filter(group => isRunningMapReduceRunGroup(group, runningIdSet));
        const nonRunningMapReduceGroups = filteredMapReduceGroups.filter(group => !isRunningMapReduceRunGroup(group, runningIdSet));
        const {
            pinnedGroups: pinnedNonRunningMapReduceGroups,
            unpinnedGroups: unpinnedNonRunningMapReduceGroups,
        } = partitionPinnedGroups(nonRunningMapReduceGroups, groupPins);

        const recentRalphEntries = isRalphEnabled()
            ? groupByRalphSession(recentNonRunning, unseenProcessIds)
            : recentNonRunning;
        const recentRalphSessions = recentRalphEntries.filter((entry: any) => entry.kind === 'ralph-session') as RalphSession[];
        const recentNonRalph = recentRalphEntries.filter((entry: any) => entry.kind !== 'ralph-session');
        const {
            pinnedGroups: pinnedRalphGroups,
            unpinnedGroups: unpinnedRalphGroups,
        } = partitionPinnedGroups(recentRalphSessions, groupPins);
        const pinnedChatsAndGroups = mergePinnedEntries(pinnedChats, [
            ...pinnedRalphGroups,
            ...pinnedNonRunningForEachGroups,
            ...pinnedNonRunningMapReduceGroups,
        ]);

        const today: Array<any | RalphSession | ForEachRunGroup | MapReduceRunGroup | SpawnedTreeEntry> = [];
        const week: Array<any | RalphSession | ForEachRunGroup | MapReduceRunGroup | SpawnedTreeEntry> = [];
        const older: Array<any | RalphSession | ForEachRunGroup | MapReduceRunGroup | SpawnedTreeEntry> = [];
        const nowMs = Date.now();
        for (const t of [...recentNonRalph, ...unpinnedRalphGroups, ...unpinnedNonRunningForEachGroups, ...unpinnedNonRunningMapReduceGroups, ...activeSpawnedTreeGroups]) {
            const time = resolveListEntryTimestamp(t);
            const ageH = time ? (nowMs - time) / 3600000 : Infinity;
            if (ageH < 24) today.push(t);
            else if (ageH < 24 * 7) week.push(t);
            else older.push(t);
        }

        const counts = {
            all: allActive.length + forEachRunGroups.length + mapReduceRunGroups.length + activeSpawnedTreeGroups.length,
            running: allActive.filter(isRunningTask).length
                + forEachRunGroups.filter(group => isRunningForEachRunGroup(group, runningIdSet)).length
                + mapReduceRunGroups.filter(group => isRunningMapReduceRunGroup(group, runningIdSet)).length,
            failed: allActive.filter(t => t.status === 'failed').length
                + forEachRunGroups.filter(group => group.run.status === 'failed').length
                + mapReduceRunGroups.filter(group => group.run.status === 'failed' || group.run.reduceStatus === 'failed').length,
        };

        // Flat list across visible sections, used for shift-click range selection
        const flatVisible = [...runningChats, ...runningForEachGroups, ...runningMapReduceGroups, ...pinnedChatsAndGroups, ...today, ...week, ...older];

        return {
            runningChats: [...runningChats, ...runningForEachGroups, ...runningMapReduceGroups],
            pinnedChats: pinnedChatsAndGroups,
            today,
            week,
            older,
            archivedChats,
            archivedSpawnedTrees: archivedSpawnedTreeGroups,
            counts,
            flatVisible,
        };
    }, [activeTab, running, chatAllItems, chatFilter, forEachRunGroups, mapReduceRunGroups, activeSpawnedTreeGroups, archivedSpawnedTreeGroups, groupPins, unseenProcessIds]);

    /**
     * Folder rows for the Chats surface. Same shape as the Activity path — one
     * builder, one set of rules; only the candidate list differs, which is what
     * makes the count badge tab-filtered by construction.
     */
    const chatFolderRows = useMemo<ChatFolderRow[]>(() => {
        if (!chatFoldersEnabled || chatFolders.length === 0 || !rawChatGroups) {return [];}
        if (folderSearchQuery) {
            return buildSearchChatFolderRows({
                folders: chatFolders,
                query: folderSearchQuery,
                matches: taskMatchesSearch,
                membersByFolder: searchFolderMembersByFolder,
                folderMemberCounts,
                runningIds: runningRowIds,
            });
        }
        return buildChatFolderRows({
            folders: chatFolders,
            entries: [...rawChatGroups.today, ...rawChatGroups.week, ...rawChatGroups.older],
            folderIdByProcess,
            groupIndex: groupFolderIndex,
            folderMemberCounts,
            collapsedIds: collapsedFolderIds,
            runningIds: runningRowIds,
        });
    }, [chatFoldersEnabled, chatFolders, folderSearchQuery, searchFolderMembersByFolder, rawChatGroups, folderIdByProcess, groupFolderIndex, folderMemberCounts, collapsedFolderIds, runningRowIds]);

    const chatVisibleFolderIds = useMemo(
        () => new Set(chatFolderRows.map(row => row.folder.id)),
        [chatFolderRows],
    );

    const chatGroups = useMemo(() => {
        if (!rawChatGroups || chatVisibleFolderIds.size === 0) {return rawChatGroups;}
        const today = partitionFiledEntries(rawChatGroups.today, folderIdByProcess, chatVisibleFolderIds, groupFolderIndex).unfiled;
        const week = partitionFiledEntries(rawChatGroups.week, folderIdByProcess, chatVisibleFolderIds, groupFolderIndex).unfiled;
        const older = partitionFiledEntries(rawChatGroups.older, folderIdByProcess, chatVisibleFolderIds, groupFolderIndex).unfiled;
        return {
            ...rawChatGroups,
            today,
            week,
            older,
            // Folder members are still visible rows: they belong in the flat
            // list so shift-click spans them, and so a list whose every chat is
            // filed does not fall through to the "no chat sessions yet" state.
            flatVisible: [
                ...rawChatGroups.runningChats,
                ...rawChatGroups.pinnedChats,
                ...chatFolderRows.filter(row => !row.collapsed).flatMap(row => row.members),
                ...today,
                ...week,
                ...older,
            ],
        };
    }, [rawChatGroups, folderIdByProcess, chatVisibleFolderIds, groupFolderIndex, chatFolderRows]);

    /** Folder members in section order — shift-click spans them like any chat row. */
    const visibleFolderMemberRows = useMemo(
        () => (activeTab === 'chats' ? chatFolderRows : activityFolderRows)
            .filter(row => !row.collapsed)
            .flatMap(row => row.members),
        [activeTab, chatFolderRows, activityFolderRows],
    );

    const applyRalphGrouping = useCallback((items: any[]): Array<RalphHistoryEntry | ForEachRunGroup | MapReduceRunGroup | SpawnedTreeEntry> => {
        const forEachEntries = items.filter((entry): entry is ForEachRunGroup => entry.kind === 'for-each-run');
        const mapReduceEntries = items.filter((entry): entry is MapReduceRunGroup => entry.kind === 'map-reduce-run');
        const spawnedTreeEntries = items.filter(isSpawnedTreeEntry);
        const nonWorkflowGroups = items.filter(entry => entry.kind !== 'for-each-run' && entry.kind !== 'map-reduce-run' && entry.kind !== 'spawned-tree');
        const grouped = isRalphEnabled() ? groupByRalphSession(nonWorkflowGroups, unseenProcessIds) : nonWorkflowGroups;
        return [...grouped, ...forEachEntries, ...mapReduceEntries, ...spawnedTreeEntries].sort((a, b) => resolveListEntryTimestamp(b) - resolveListEntryTimestamp(a));
    }, [unseenProcessIds]);

    const todayGrouped = useMemo(
        () => chatGroups ? applyRalphGrouping(chatGroups.today) : [],
        [chatGroups, applyRalphGrouping],
    );
    const weekGrouped = useMemo(
        () => chatGroups ? applyRalphGrouping(chatGroups.week) : [],
        [chatGroups, applyRalphGrouping],
    );
    const olderGrouped = useMemo(
        () => chatGroups ? applyRalphGrouping(chatGroups.older) : [],
        [chatGroups, applyRalphGrouping],
    );

    // Workspace-scoped expand/collapse for all task-group kinds (Ralph
    // sessions, For Each runs, Map Reduce runs) lives in one keyed state.
    const taskGroupExpansion = useTaskGroupExpansion(workspaceId);
    const expandedRalphSessionIds = taskGroupExpansion.expandedIds('ralph');
    const expandedForEachRunIds = taskGroupExpansion.expandedIds('for-each');
    const expandedMapReduceRunIds = taskGroupExpansion.expandedIds('map-reduce');
    const toggleTaskGroup = taskGroupExpansion.toggle;
    const toggleRalphSession = useCallback((sessionId: string) => toggleTaskGroup('ralph', sessionId), [toggleTaskGroup]);
    const toggleForEachRun = useCallback((runId: string) => toggleTaskGroup('for-each', runId), [toggleTaskGroup]);
    const toggleMapReduceRun = useCallback((runId: string) => toggleTaskGroup('map-reduce', runId), [toggleTaskGroup]);

    // Per-root collapse state for spawned-conversation trees (AC-03). Seeded
    // from localStorage so a collapsed root survives reload; default expanded
    // for roots the user has never touched. Persistence happens inside
    // toggleCollapsedSpawnedRoot. Keyed globally by root process id (unique), so
    // unlike the workflow-group expand state it is not reset per workspace.
    const [collapsedSpawnedIds, setCollapsedSpawnedIds] = useState<Set<string>>(() => loadCollapsedSpawnedRootIds());
    const toggleSpawnedCollapsed = useCallback((nodeId: string) => {
        setCollapsedSpawnedIds(prev => toggleCollapsedSpawnedRoot(prev, nodeId));
    }, []);

    const activityRunningEntries = useMemo<Array<any | ForEachRunGroup | MapReduceRunGroup>>(
        () => [...visibleTabFilteredRunning, ...activityRunningForEachRunGroups, ...activityRunningMapReduceRunGroups],
        [visibleTabFilteredRunning, activityRunningForEachRunGroups, activityRunningMapReduceRunGroups],
    );

    const chatRangeRows = useMemo(
        () => chatGroups
            ? buildHistoryRangeRows(
                [
                    ...chatGroups.runningChats,
                    ...chatGroups.pinnedChats,
                    ...visibleFolderMemberRows,
                    ...todayGrouped,
                    ...weekGrouped,
                    ...olderGrouped,
                ],
                expandedRalphSessionIds,
                expandedForEachRunIds,
                expandedMapReduceRunIds,
                collapsedSpawnedIds,
            )
            : [],
        [chatGroups, visibleFolderMemberRows, todayGrouped, weekGrouped, olderGrouped, expandedRalphSessionIds, expandedForEachRunIds, expandedMapReduceRunIds, collapsedSpawnedIds],
    );

    const activityRangeRows = useMemo(
        () => buildHistoryRangeRows(
            [
                ...activityRunningEntries,
                ...pinnedActivityEntries,
                ...visibleFolderMemberRows,
                ...dateBucketedHistory.today,
                ...dateBucketedHistory.week,
                ...dateBucketedHistory.older,
            ],
            expandedRalphSessionIds,
            expandedForEachRunIds,
            expandedMapReduceRunIds,
            collapsedSpawnedIds,
        ),
        [activityRunningEntries, pinnedActivityEntries, visibleFolderMemberRows, dateBucketedHistory, expandedRalphSessionIds, expandedForEachRunIds, expandedMapReduceRunIds, collapsedSpawnedIds],
    );

    const visibleHistoryRangeRows = activeTab === 'chats' ? chatRangeRows : activityRangeRows;

    const visibleHistorySelectionIds = useMemo(() => {
        const ids = new Set<string>();
        for (const row of visibleHistoryRangeRows) {
            addHistoryRangeRowSelectionIds(row, ids);
        }
        return ids;
    }, [visibleHistoryRangeRows]);

    const handleCancel = async (taskId: string) => {
        await cloneClient.queue.cancel(taskId);
        fetchQueue();
    };

    const deleteChatDirect = async (taskId: string) => {
        if (workspaceId) {
            await cloneClient.workspaces.deleteHistory(workspaceId, taskId);
        } else {
            await cloneClient.queue.deleteHistoryEntry(taskId);
        }
        fetchQueue();
    };

    const handleDeleteChat = async (taskId: string) => {
        if (!confirm('Delete this chat? This cannot be undone.')) return;
        await deleteChatDirect(taskId);
    };

    const handleMoveUp = async (taskId: string) => {
        await cloneClient.queue.moveUp(taskId);
        fetchQueue();
    };

    const handleMoveToTop = async (taskId: string) => {
        await cloneClient.queue.moveToTop(taskId);
        fetchQueue();
    };

    const handleMoveToPosition = async (taskId: string, newIndex: number) => {
        await cloneClient.queue.moveToPosition(taskId, newIndex);
        fetchQueue();
    };

    const handleFreeze = async (taskId: string, durationHours?: QueueFreezeDurationHours) => {
        await cloneClient.queue.freeze(taskId, durationHours === undefined ? undefined : { durationHours });
        fetchQueue();
    };

    const handleUnfreeze = async (taskId: string) => {
        await cloneClient.queue.unfreeze(taskId);
        fetchQueue();
    };

    const [isAdmitting, setIsAdmitting] = useState(false);

    const handleAdmit = async (taskId: string) => {
        setIsAdmitting(true);
        try {
            await cloneClient.queue.admit(taskId);
            await fetchQueue();
        } finally {
            setIsAdmitting(false);
        }
    };

    const handleUnadmit = async (taskId: string) => {
        await cloneClient.queue.unadmit(taskId);
        fetchQueue();
    };

    const handleInsertPauseMarker = async (afterIndex: number, options?: QueuePauseInsertOptions) => {
        setInsertingPauseAt(null);
        setPauseMarkerMenuIndex(null);
        await cloneClient.queue.insertPauseMarker({
            afterIndex,
            ...(workspaceId ? { repoId: workspaceId } : {}),
            ...(options?.durationHours !== undefined ? { durationHours: options.durationHours } : {}),
            // An all-scoped marker omits `scope` entirely, so the request stays
            // byte-identical to what pre-scope clients sent.
            ...(options?.scope === 'autopilot' ? { scope: 'autopilot' as const } : {}),
        });
        fetchQueue();
    };

    const openPauseMarkerMenu = useCallback((afterIndex: number) => {
        setInsertingPauseAt(afterIndex);
        setPauseMarkerMenuIndex(current => current === afterIndex ? null : afterIndex);
    }, []);

    const handleRemovePauseMarker = async (markerId: string) => {
        await cloneClient.queue.removePauseMarker(markerId);
        fetchQueue();
    };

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

    // ── History/archived long-press via shared useLongPress hook ──
    const historyLongPressTaskRef = useRef<string>('');

    const historyLongPress = useLongPress(
        (x: number, y: number) => {
            const taskId = historyLongPressTaskRef.current;
            const bulkIds =
                selectedHistoryIds.size >= 2 && selectedHistoryIds.has(taskId)
                    ? Array.from(selectedHistoryIds)
                    : undefined;
            setContextMenu({ x, y, taskId, taskStatus: 'completed', bulkIds });
        },
    );
    const groupLongPressTargetRef = useRef<{
        taskId: string;
        bulkIds?: string[];
        ralphSession?: RalphSession;
        forEachRun?: ForEachRunGroup;
        mapReduceRun?: MapReduceRunGroup;
        groupPin: GroupPinMenuTarget;
        groupFolder?: GroupFolderTarget;
    } | null>(null);
    const groupLongPress = useLongPress(
        (x: number, y: number) => {
            const target = groupLongPressTargetRef.current;
            if (!target) return;
            if (target.bulkIds) setSelectedHistoryIds(new Set(target.bulkIds));
            else setSelectedHistoryIds(new Set());
            setContextMenu({
                x,
                y,
                taskId: target.taskId,
                taskStatus: 'completed',
                bulkIds: target.bulkIds,
                ralphSession: target.ralphSession,
                forEachRun: target.forEachRun,
                mapReduceRun: target.mapReduceRun,
                groupPin: target.groupPin,
                groupFolder: target.groupFolder,
            });
        },
    );

    // Clean up stale selection when the filtered list changes
    useEffect(() => {
        if (selectedHistoryIds.size === 0) return;
        const cleaned = new Set([...selectedHistoryIds].filter(id => visibleHistorySelectionIds.has(id)));
        if (cleaned.size !== selectedHistoryIds.size) {
            setSelectedHistoryIds(cleaned);
        }
    }, [visibleHistorySelectionIds, selectedHistoryIds]);

    const handleHistoryItemClick = useCallback(
        (e: React.MouseEvent, task: any, listForRange: HistoryRangeInput[]) => {
            const id = task.id as string;

            if (e.shiftKey && anchorHistoryId) {
                const selection = resolveHistoryRangeSelection(listForRange, anchorHistoryId, id);
                if (selection) {
                    setSelectedHistoryIds(selection);
                    return;
                }
            }

            if (e.ctrlKey || e.metaKey) {
                setSelectedHistoryIds(prev => {
                    const next = new Set(prev);
                    next.has(id) ? next.delete(id) : next.add(id);
                    return next;
                });
                setAnchorHistoryId(id);
                return;
            }

            // Plain click: clear multi-selection, open detail
            setSelectedHistoryIds(new Set());
            setAnchorHistoryId(id);
            onSelectTask(id, task);
        },
        [anchorHistoryId, onSelectTask],
    );

    const handleHistoryGroupClick = useCallback((
        e: React.MouseEvent,
        groupRangeId: string,
        listForRange: HistoryRangeInput[],
        onPlainClick: () => void,
    ) => {
        if (!isMobile && e.shiftKey && anchorHistoryId) {
            const selection = resolveHistoryRangeSelection(listForRange, anchorHistoryId, groupRangeId);
            if (selection) {
                setSelectedHistoryIds(selection);
                return;
            }
        }

        setSelectedHistoryIds(new Set());
        setAnchorHistoryId(groupRangeId);
        onPlainClick();
    }, [anchorHistoryId, isMobile]);

    const handleTaskContextMenu= useCallback((e: React.MouseEvent, taskId: string, taskStatus: 'running' | 'queued' | 'completed', groupFolder?: GroupFolderTarget) => {
        if (e.shiftKey) return; // Allow native browser context menu on shift+right-click
        e.preventDefault();
        e.stopPropagation();

        const bulkIds =
            taskStatus === 'completed' &&
            selectedHistoryIds.size >= 1 &&
            selectedHistoryIds.has(taskId)
                ? Array.from(selectedHistoryIds)
                : taskStatus === 'completed'
                    ? [taskId]
                    : undefined;

        // A multi-row selection is about those rows, not about the group the
        // right-clicked row happens to root, so the group affordance drops out.
        const groupTarget = bulkIds && bulkIds.length > 1 ? undefined : groupFolder;
        setContextMenu({ x: e.clientX, y: e.clientY, taskId, taskStatus, bulkIds, groupFolder: groupTarget });
    }, [selectedHistoryIds]);

    const closeContextMenu = useCallback(() => setContextMenu(null), []);

    const handleRenameConfirm = useCallback(async (newTitle: string) => {
        if (!renameTarget) return;
        const processId = ensureQueueProcessId(renameTarget.taskId);
        setRenameTarget(null);
        try {
            await cloneClient.processes.update(processId, { customTitle: newTitle });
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

    /** Render a single history card (shared between flat and grouped layouts). */
    /**
     * Render a single compact row, used for ALL task types (chat, workflow, script)
     * across both the chats and activity branches.
     *
     * Layout (CSS grid): [status-dot 10px] [MODE pill 20px] [title 1fr] [right auto]
     * - The right column holds the optional folder chip *and* the timestamp in a
     *   single child, so the four-column template is never overflowed.
     * - Mode pill: ASK / AUTO (chat) or AUTO / SCRP (non-chat).
     * - Status dot encodes runtime state independently of the mode pill.
     * - On hover the timestamp swaps to inline pin/archive/more buttons.
     * - Queue states (held / scheduled / frozen) are surfaced via inline indicator badges.
     */
    const renderChatListRow = useCallback((task: any, listForRange: HistoryRangeInput[], options?: {
        dataTestid?: string;
        /** Override status derivation when caller knows the section the row is rendered in. */
        taskStatus?: 'running' | 'queued' | 'completed';
        /** True when the row is rendered as a child under an expanded HistoryGroupHeader.
         *  Enables muted mode-pill variant + a `data-group-child` marker so the row
         *  reads as nested rather than a sibling top-level chat. */
        isGroupChild?: boolean;
        /** Replaces the status dot in the first grid column when provided (e.g. a
         *  spawned-tree expand/collapse chevron) so the mode pill/avatar stays aligned. */
        leadingElement?: React.ReactNode;
        /** Files a whole group instead of this one chat when the row roots a
         *  filable group — today the root of a spawned tree (AC-03). */
        groupFolder?: GroupFolderTarget;
        /** True when the row is rendered underneath its own folder in the Folders
         *  section. Suppresses the folder-name chip, which would only repeat the
         *  name of the folder the row already sits in. `isGroupChild` is not a
         *  substitute: a spawned-tree root renders at depth 0 inside a folder and
         *  is therefore not a group child. */
        insideFolder?: boolean;
    }) => {
        const isUnseen = unseenProcessIds?.has(task.id) ?? false;
        const hasDraft = !!getDraft(task.id);
        const isInRunning = running.some((r: any) => r.id === task.id);
        const taskStatus: 'running' | 'queued' | 'completed' = options?.taskStatus
            ?? (isInRunning ? 'running' : 'completed');
        const isRunning = taskStatus === 'running';
        const isQueued = taskStatus === 'queued';
        const isFailed = !isRunning && task.status === 'failed';
        const isPinned = pinnedChatIds?.has(task.id) ?? false;
        const isArchived = archivedChatIds?.has(task.id) ?? false;
        const isHistorySelected = selectedHistoryIds.has(task.id);
        const isRowSelected = isSelected(task.id);
        const isFrozen = !!task.frozen;
        const frozenRemaining = isFrozen ? formatFrozenRemaining(task.frozenUntil) : undefined;
        const isHeld = isAutopilotPaused === true && isQueued && task.payload?.mode === 'autopilot' && !task.admitted;
        const isAdmitted = isAutopilotPaused === true && isQueued && task.payload?.mode === 'autopilot' && !!task.admitted;
        const askUserCountOnTask = typeof task?.pendingAskUserCount === 'number' ? task.pendingAskUserCount : 0;
        const isAwaitingInput = isRunning && (
            (!!task.processId && (awaitingInputProcessIds?.has(task.processId) ?? false))
            || (awaitingInputProcessIds?.has(task.id) ?? false)
            || askUserCountOnTask > 0
        );
        const taskProvider = getTaskChatProvider(task);
        // A filed row still appears in Running / Queued when it is active — it is
        // never hidden from those sections — so it carries a folder-name chip to
        // say where it lives. Search results carry one for the same reason: the
        // tree flattens while a query is active, so the chip is the only thing
        // left saying where a result lives (AC-08). Rows rendered *inside* a
        // folder need no chip, and an unfiled row gets none rather than one
        // reading "Unfiled".
        const rowFolder = chatFoldersEnabled && !options?.isGroupChild && !options?.insideFolder && (isRunning || isQueued || !!folderSearchQuery)
            ? foldersById.get(resolveEntryFolderId(task, folderIdByProcess, groupFolderIndex) ?? '')
            : undefined;
        const forEachGenerationPreview = getForEachGenerationPreview(task);
        const mapReduceGenerationPreview = getMapReduceGenerationPreview(task);
        const controlSnapshot = botControlSnapshots.scope === botControlScope
            ? botControlSnapshots.controls.get(task.id)
            : undefined;
        const botControl = controlSnapshot && controlSnapshot.original === task.botControl
            ? controlSnapshot.current
            : task.botControl;

        const modeKey = getTaskModeKey(task);
        const modeLabel = getTaskModeLabel(task);
        const taskModeLabel = task.type === 'chat'
            ? CHAT_MODE_LABELS[normalizeChatMode(task.payload?.mode ?? task.mode) ?? 'autopilot']
            : undefined;
        const modeTitle = task.type === 'chat'
            ? (isRalphTask(task)
                ? 'Ralph'
                : (taskModeLabel || 'Autopilot'))
            : task.type === 'run-script' ? 'Script' : 'Workflow';

        // Display title for the sidebar row.
        // Priority (per rename feature):
        //   1) User-set custom title (rename UI)
        //   2) Latest message preview (denormalized snapshot of newest turn)
        //   3) Prompt-based fallback (truncated)
        //   4) Task type / 'Task'
        const titleText = getChatRowTitle(task);

        const ts = task.completedAt ?? task.endTime ?? task.startedAt ?? task.startTime ?? task.createdAt;
        const timeText = isRunning
            ? statusLabel('running', task.type)
            : (ts ? formatRelativeTime(new Date(ts).toISOString()) : '');

        const isGroupChild = !!options?.isGroupChild;
        const modeBadgeClasses = getChatRowModeBadgeClasses(modeKey, isGroupChild);
        const dotClasses = getChatRowDotClasses({ isRunning, isQueued, isFailed, isAwaitingInput, provider: taskProvider });

        const stopAndCall = (cb: () => void) => (e: React.MouseEvent) => { e.stopPropagation(); cb(); };

        const contextMenuKind: 'running' | 'queued' | 'completed' = taskStatus;
        const defaultTestid = isRunning ? 'running-task-row' : isQueued ? 'queued-task-row' : 'history-task-row';
        const rowTitle = isAwaitingInput ? `${titleText} — waiting for your input` : titleText;
        const sessionContextPayload = sessionContextDragEnabled
            ? createSessionContextDragPayload(task, {
                activeWorkspaceId: workspaceId,
                idSource: task.processId || (!isRunning && !isQueued) ? 'process' : 'queue-task',
            })
            : null;
        /**
         * Whether this row may also carry a folder-move payload (AC-07).
         * Queued rows are excluded on purpose: their gesture belongs to the
         * queue's reorder drag, and AC-06 already left them out of the
         * "Move to folder" menu for the same reason.
         */
        const folderFilable = chatFoldersEnabled && !isQueued && !!workspaceId;
        const rowDraggable = !!sessionContextPayload || folderFilable;

        return (
            <SwipeableHistoryItem
                key={task.id}
                isMobile={isMobile}
                onArchive={() => onArchiveChat(task.id)}
                onUnarchive={() => onUnarchiveChat(task.id)}
            >
                <div
                    className={cn(
                        CHAT_ROW_LAYOUT_CLASSES,
                        isFrozen && 'opacity-70 task-frozen',
                        isArchived && 'opacity-70',
                        isAwaitingInput && 'bg-amber-50/70 dark:bg-amber-500/[0.08] border-l-2 border-l-amber-400 dark:border-l-amber-500',
                        !isAwaitingInput && isPinned && !isQueued && 'border-l-2 border-l-amber-400 dark:border-l-amber-500',
                        isHistorySelected && 'bg-[#0078d4]/10 dark:bg-[#3794ff]/10 outline outline-1 outline-[#0078d4]/40 dark:outline-[#3794ff]/40',
                        !isHistorySelected && isRowSelected && CHAT_ROW_SELECTED_CLASSES,
                        selectedHistoryIds.size > 0 && 'select-none',
                    )}
                    onClick={(e) => {
                        if (historyLongPress.didLongPress()) return;
                        if (isQueued || isMobile) {
                            // Queue rows and mobile taps don't participate in shift-range
                            // selection — go straight to detail on a single tap.
                            onSelectTask(task.id, task);
                            return;
                        }
                        handleHistoryItemClick(e, task, listForRange);
                    }}
                    onContextMenu={(e) => handleTaskContextMenu(e, task.id, contextMenuKind, options?.groupFolder)}
                    draggable={rowDraggable}
                    onDragStart={rowDraggable ? (e) => handleChatRowDragStart(e, task, sessionContextPayload, folderFilable, options?.groupFolder) : undefined}
                    onDragEnd={rowDraggable ? handleChatRowDragEnd : undefined}
                    onTouchStart={(e) => {
                        historyLongPressTaskRef.current = task.id;
                        historyLongPress.onTouchStart(e);
                    }}
                    onTouchEnd={historyLongPress.onTouchEnd}
                    onTouchMove={historyLongPress.onTouchMove}
                    data-task-id={task.id}
                    data-testid={options?.dataTestid ?? defaultTestid}
                    data-unseen={isUnseen || undefined}
                    data-selected={isHistorySelected || undefined}
                    data-pinned={isPinned ? 'true' : undefined}
                    data-archived={isArchived ? 'true' : undefined}
                    data-group-child={isGroupChild ? 'true' : undefined}
                    data-awaiting-input={isAwaitingInput ? 'true' : undefined}
                    data-session-context-source={sessionContextPayload ? 'true' : undefined}
                    data-session-context-status={sessionContextPayload?.status}
                    title={sessionContextPayload ? `${rowTitle} — drag to attach as session context` : rowTitle}
                >
                    {options?.leadingElement ?? (
                        <span className={dotClasses} aria-label={`status: ${isAwaitingInput ? 'awaiting input' : isRunning ? 'running' : isFailed ? 'failed' : isQueued ? 'queued' : 'done'}`} />
                    )}
                    <span className={modeBadgeClasses} title={modeTitle}>{modeLabel}</span>
                    <span className="min-w-0 flex items-center gap-1 overflow-hidden">
                        {isHistorySelected && (
                            <span className="shrink-0 text-[#0078d4] dark:text-[#3794ff] text-[10px]" data-testid="selection-checkbox">☑</span>
                        )}
                        {isUnseen && (
                            <span className="shrink-0 w-1.5 h-1.5 rounded-full bg-[#0078d4] dark:bg-[#3794ff]" data-testid="unseen-dot" />
                        )}
                        {isPinned && !isQueued && (
                            <span className="shrink-0 text-[10px] text-amber-500 dark:text-amber-400" title="Pinned" aria-hidden="true">📌</span>
                        )}
                        {isFrozen && (
                            frozenRemaining
                                ? <span className="shrink-0 text-[10px] text-[#848484]" title={`Frozen ${frozenRemaining}`}>❄️ {frozenRemaining}</span>
                                : <span className="shrink-0 text-[10px] text-[#848484]" title="Frozen" aria-hidden="true">❄️</span>
                        )}
                        <span
                            className={cn('chat-title truncate text-[#1e1e1e] dark:text-[#cccccc] cursor-text select-none', isUnseen && 'font-semibold', isFailed && 'text-red-700 dark:text-red-400', isFrozen && 'text-[#848484]')}
                            title={isDesktopShell() ? 'Double-click to open in a new window' : 'Double-click to rename'}
                            onDoubleClick={(e) => {
                                e.stopPropagation();
                                if (isDesktopShell()) {
                                    openChatPopOut({ taskId: task.id, workspaceId, sourceSelectionId: quotaRoutingTarget, markPoppedOut, addToast: toastCtx?.addToast });
                                    return;
                                }
                                setRenameTarget({ taskId: task.id, title: (task as any).customTitle || '' });
                            }}
                        >
                            {titleText}
                        </span>
                        <BotManagementBadge control={botControl} compact={isMobile || !showFullBotBadge} />
                        {forEachGenerationPreview && (
                            <>
                                <span
                                    className="shrink-0 rounded-full border border-sky-400/60 dark:border-sky-400/50 bg-sky-50/80 dark:bg-sky-400/10 px-1.5 py-[1px] text-[9.5px] font-semibold leading-none text-sky-700 dark:text-sky-300"
                                    title="For Each generation chat"
                                    data-testid="for-each-generation-badge"
                                >
                                    For Each
                                </span>
                                <span
                                    className="shrink min-w-0 max-w-[150px] truncate text-[10px] font-medium leading-none text-sky-700 dark:text-sky-300"
                                    title={forEachGenerationPreview}
                                    data-testid="for-each-generation-preview"
                                >
                                    {forEachGenerationPreview}
                                </span>
                            </>
                        )}
                        {mapReduceGenerationPreview && (
                            <>
                                <span
                                    className="shrink-0 rounded-full border border-indigo-400/60 dark:border-indigo-400/50 bg-indigo-50/80 dark:bg-indigo-400/10 px-1.5 py-[1px] text-[9.5px] font-semibold leading-none text-indigo-700 dark:text-indigo-300"
                                    title="Map Reduce generation chat"
                                    data-testid="map-reduce-generation-badge"
                                >
                                    Map Reduce
                                </span>
                                <span
                                    className="shrink min-w-0 max-w-[170px] truncate text-[10px] font-medium leading-none text-indigo-700 dark:text-indigo-300"
                                    title={mapReduceGenerationPreview}
                                    data-testid="map-reduce-generation-preview"
                                >
                                    {mapReduceGenerationPreview}
                                </span>
                            </>
                        )}
                        {isHeld && (
                            <span className="shrink-0 text-[10px] text-amber-600 dark:text-amber-400 font-medium" data-testid="held-badge">[held]</span>
                        )}
                        {isAdmitted && (
                            <span className="shrink-0 text-[10px] text-green-600 dark:text-green-400 font-medium" data-testid="admitted-badge">[scheduled]</span>
                        )}
                        {hasDraft && (
                            <span className="shrink-0 text-[10px] text-[#848484]" title="Unsent draft" data-testid="draft-badge">✏️</span>
                        )}
                        {(() => {
                            const cat = getSessionCategory(task);
                            const m = cat ? SESSION_CATEGORY_LABELS[cat] : undefined;
                            return m ? (
                                <span className={cn('shrink-0 text-[10px] font-medium', m.color)} data-testid="session-category-badge">{m.icon}</span>
                            ) : null;
                        })()}
                        {(() => {
                            if (!cronEnabled) return null;
                            const taskProcessId = task.processId || task.id;
                            const state = cronStateByProcess.get(task.id) ?? cronStateByProcess.get(taskProcessId);
                            if (!state) return null;
                            return (
                                <span
                                    className={cn(
                                        'shrink-0 text-[10px]',
                                        state === 'active'
                                            ? 'text-[#15703a] dark:text-[#4ade80]'
                                            : 'text-[#8a5a00] dark:text-[#fbbf24]',
                                    )}
                                    title={state === 'active' ? 'Has active crons' : 'Has paused crons'}
                                    data-testid="cron-indicator"
                                >
                                    <CronIcon className="w-3.5 h-3.5" />
                                </span>
                            );
                        })()}
                    </span>
                    {/* The folder chip and the time/hover-actions share ONE grid child:
                        the row template has exactly four columns, so rendering the chip as a
                        fifth direct child would auto-place the time span onto an implicit
                        second grid row at column 1 — outside the fixed-height row box. */}
                    <span className="flex items-center gap-2">
                        {rowFolder && <ChatFolderChip name={rowFolder.name} color={rowFolder.color} />}
                        <span className={cn('flex items-center gap-1', isAwaitingInput ? 'text-amber-700 dark:text-amber-300 font-medium' : 'text-[#848484] dark:text-[#999]')}>
                            <span className="chat-row-when text-[10.5px] font-mono tabular-nums whitespace-nowrap group-hover:hidden">
                                {isRunning ? (
                                    isAwaitingInput ? (
                                        <span className="inline-flex items-center gap-1" data-testid="awaiting-input-indicator">
                                            <span className="inline-block w-1.5 h-1.5 rounded-full bg-amber-500 dark:bg-amber-400" />
                                            Needs input
                                        </span>
                                    ) : (
                                        <span className="inline-flex items-center gap-1" data-testid="thinking-indicator">
                                            <span className="inline-block w-1.5 h-1.5 rounded-full bg-[#0078d4] dark:bg-[#3794ff] animate-pulse" />
                                            {statusLabel('running', task.type)}
                                        </span>
                                    )
                                ) : timeText}
                            </span>
                            <span className="chat-row-actions hidden group-hover:flex items-center gap-0">
                                {!isQueued && (
                                    <button
                                        type="button"
                                        className="h-5 w-5 grid place-items-center rounded text-[#848484] hover:text-[#1e1e1e] dark:hover:text-[#cccccc] hover:bg-[#ececec] dark:hover:bg-[#2f2f30]"
                                        title={isPinned ? 'Unpin' : 'Pin'}
                                        aria-label={isPinned ? 'Unpin chat' : 'Pin chat'}
                                        data-testid="chat-row-pin"
                                        onClick={stopAndCall(() => (isPinned ? onUnpinChat?.(task.id) : onPinChat?.(task.id)))}
                                    >
                                        <svg width="12" height="12" viewBox="0 0 14 14" fill={isPinned ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true">
                                            <path d="M9 1.5l3.5 3.5-2 1-1.5 4-2-2-3 3-.5-.5 3-3-2-2 4-1.5 1-1z"/>
                                        </svg>
                                    </button>
                                )}
                                {!isRunning && !isQueued && (
                                    <button
                                        type="button"
                                        className="h-5 w-5 grid place-items-center rounded text-[#848484] hover:text-[#1e1e1e] dark:hover:text-[#cccccc] hover:bg-[#ececec] dark:hover:bg-[#2f2f30]"
                                        title={isArchived ? 'Unarchive' : 'Archive'}
                                        aria-label={isArchived ? 'Unarchive chat' : 'Archive chat'}
                                        data-testid="chat-row-archive"
                                        onClick={stopAndCall(() => (isArchived ? onUnarchiveChat?.(task.id) : onArchiveChat?.(task.id)))}
                                    >
                                        <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
                                            <rect x="2" y="2.5" width="10" height="2.5" rx=".5"/>
                                            <path d="M3 5v6.5h8V5M5.5 7.5h3"/>
                                        </svg>
                                    </button>
                                )}
                                <button
                                    type="button"
                                    className="h-5 w-5 grid place-items-center rounded text-[#848484] hover:text-[#1e1e1e] dark:hover:text-[#cccccc] hover:bg-[#ececec] dark:hover:bg-[#2f2f30]"
                                    title="More"
                                    aria-label="More actions"
                                    data-testid="chat-row-more"
                                    onClick={(e) => { e.stopPropagation(); handleTaskContextMenu(e, task.id, contextMenuKind); }}
                                >
                                    <svg width="12" height="12" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true">
                                        <circle cx="3.5" cy="7" r="1"/>
                                        <circle cx="7" cy="7" r="1"/>
                                        <circle cx="10.5" cy="7" r="1"/>
                                    </svg>
                                </button>
                            </span>
                        </span>
                    </span>
                </div>
            </SwipeableHistoryItem>
        );
    }, [
        unseenProcessIds,
        awaitingInputProcessIds,
        running,
        chatFoldersEnabled,
        folderSearchQuery,
        foldersById,
        folderIdByProcess,
        pinnedChatIds,
        archivedChatIds,
        selectedHistoryIds,
        isAutopilotPaused,
        isMobile,
        isSelected,
        handleHistoryItemClick,
        handleTaskContextMenu,
        onArchiveChat,
        onUnarchiveChat,
        onPinChat,
        onUnpinChat,
        cronStateByProcess,
        cronEnabled,
        sessionContextDragEnabled,
        handleChatRowDragStart,
        handleChatRowDragEnd,
        onSelectTask,
        historyLongPress,
        workspaceId,
        botControlSnapshots,
        botControlScope,
        showFullBotBadge,
    ]);

    const getGroupedChildTaskStatus = useCallback((task: any): 'running' | 'queued' | 'completed' => {
        if (tabFilteredRunning.some(candidate => candidate.id === task.id || candidate.processId === task.id || candidate.id === task.processId || candidate.processId === task.processId)) {
            return 'running';
        }
        if (tabFilteredQueued.some((candidate: any) => candidate.id === task.id || candidate.processId === task.id || candidate.id === task.processId || candidate.processId === task.processId)) {
            return 'queued';
        }
        return 'completed';
    }, [tabFilteredRunning, tabFilteredQueued]);

    const renderRalphSessionGroup = useCallback((session: RalphSession, listForRange: HistoryRangeInput[], insideFolder = false) => {
        const ralphSubIds = getRalphSessionSubIds(session);
        const { isFullySelected: isRalphRangeSelected, isPartiallySelected: isRalphPartiallySelected } =
            resolveGroupSelectionState(ralphSubIds, selectedHistoryIds);
        const isPinned = isPinnedGroupEntry(session) || isGroupPinned('ralph-session', session.sessionId);
        const groupPin: GroupPinMenuTarget = {
            type: 'ralph-session',
            groupId: session.sessionId,
            isPinned,
            label: 'Ralph session',
        };
        const ralphSessionContextPayload = sessionContextDragEnabled
            ? createRalphSessionContextDragPayload(session, { activeWorkspaceId: workspaceId })
            : null;
        // Rides the SAME gesture as the session-context drag, written second so
        // its wider `effectAllowed` wins — a composer still gets 'copy', a
        // folder row gets 'move' (AC-04).
        const ralphDragProps = buildGroupRowDragProps({ type: 'ralph-session', groupId: session.sessionId }, ralphSubIds);
        const openContextMenu = (x: number, y: number) => {
            const ids = [session.grillingProcess?.id, ...session.iterations.map((i: any) => i.id)].filter(Boolean) as string[];
            setSelectedHistoryIds(new Set(ids));
            setContextMenu({
                x,
                y,
                taskId: ids[0] ?? session.sessionId,
                taskStatus: 'completed',
                bulkIds: ids,
                ralphSession: session,
                groupPin,
                groupFolder: { type: 'ralph-session', groupId: session.sessionId },
            });
        };
        return (
            <RalphSessionRow
                key={`${workspaceId ?? '__all'}:${session.sessionId}`}
                session={session}
                selectedTaskId={selectedTaskId}
                selectedSessionId={selectedRalphSessionId}
                isRangeSelected={isRalphRangeSelected}
                isPartiallySelected={isRalphPartiallySelected}
                expanded={expandedRalphSessionIds.has(session.sessionId)}
                onToggleExpanded={() => toggleRalphSession(session.sessionId)}
                now={now}
                unseenProcessIds={unseenProcessIds}
                onSelectTask={onSelectTask}
                onSelectSession={(_sessionId, e) => handleHistoryGroupClick(
                    e,
                    getRalphSessionRangeId(session.sessionId),
                    listForRange,
                    () => {
                        if (onSelectRalphSession) onSelectRalphSession(session.sessionId);
                        else toggleRalphSession(session.sessionId);
                    },
                )}
                isPinned={isPinned}
                onTogglePin={onSetGroupPin ? () => setGroupPinned('ralph-session', session.sessionId, !isPinned) : undefined}
                onMoreActions={onSetGroupPin ? e => openContextMenu(e.clientX, e.clientY) : undefined}
                sessionContextPayload={ralphSessionContextPayload}
                onFolderMoveDragStart={ralphDragProps.onDragStart}
                onDragEnd={ralphDragProps.onDragEnd}
                onContextMenu={e => {
                    if (e.shiftKey) return;
                    e.preventDefault();
                    e.stopPropagation();
                    openContextMenu(e.clientX, e.clientY);
                }}
                onTouchStart={e => {
                    groupLongPressTargetRef.current = {
                        taskId: ralphSubIds[0] ?? session.sessionId,
                        bulkIds: ralphSubIds,
                        ralphSession: session,
                        groupPin,
                        groupFolder: { type: 'ralph-session', groupId: session.sessionId },
                    };
                    groupLongPress.onTouchStart(e);
                }}
                onTouchEnd={groupLongPress.onTouchEnd}
                onTouchMove={groupLongPress.onTouchMove}
                renderTaskCard={(task) => renderChatListRow(task, listForRange, { isGroupChild: true, insideFolder })}
            />
        );
    }, [
        buildGroupRowDragProps,
        expandedRalphSessionIds,
        groupLongPress,
        isGroupPinned,
        now,
        onSetGroupPin,
        onSelectRalphSession,
        onSelectTask,
        renderChatListRow,
        selectedHistoryIds,
        selectedRalphSessionId,
        selectedTaskId,
        sessionContextDragEnabled,
        handleHistoryGroupClick,
        toggleRalphSession,
        unseenProcessIds,
        workspaceId,
        setGroupPinned,
    ]);

    const renderForEachRunGroup = useCallback((group: ForEachRunGroup, listForRange: HistoryRangeInput[], insideFolder = false) => {
        const forEachSubIds = getForEachRunSubIds(group);
        const { isFullySelected: isForEachRangeSelected, isPartiallySelected: isForEachPartiallySelected } =
            resolveGroupSelectionState(forEachSubIds, selectedHistoryIds);
        const isPinned = isPinnedGroupEntry(group) || isGroupPinned('for-each-run', group.runId);
        const groupPin: GroupPinMenuTarget = {
            type: 'for-each-run',
            groupId: group.runId,
            isPinned,
            label: 'For Each run',
        };
        const openContextMenu = (x: number, y: number) => {
            setSelectedHistoryIds(new Set(forEachSubIds));
            setContextMenu({
                x,
                y,
                taskId: forEachSubIds[0] ?? group.runId,
                taskStatus: 'completed',
                bulkIds: forEachSubIds.length > 0 ? forEachSubIds : undefined,
                forEachRun: group,
                groupPin,
                groupFolder: { type: 'for-each-run', groupId: group.runId },
            });
        };
        return (
            <ForEachRunRow
                key={`${workspaceId ?? '__all'}:for-each:${group.runId}`}
                group={group}
                selectedRunId={selectedForEachRunId}
                isRangeSelected={isForEachRangeSelected}
                isPartiallySelected={isForEachPartiallySelected}
                expanded={expandedForEachRunIds.has(group.runId)}
                onToggleExpanded={() => toggleForEachRun(group.runId)}
                now={now}
                onSelectRun={(_runId, e) => handleHistoryGroupClick(
                    e,
                    getForEachRunRangeId(group.runId),
                    listForRange,
                    () => {
                        if (onSelectForEachRun) onSelectForEachRun(group.runId);
                        else toggleForEachRun(group.runId);
                    },
                )}
                isPinned={isPinned}
                onTogglePin={onSetGroupPin ? () => setGroupPinned('for-each-run', group.runId, !isPinned) : undefined}
                onMoreActions={onSetGroupPin ? e => openContextMenu(e.clientX, e.clientY) : undefined}
                {...buildGroupRowDragProps({ type: 'for-each-run', groupId: group.runId }, forEachSubIds)}
                onContextMenu={e => {
                    if (e.shiftKey) return;
                    e.preventDefault();
                    e.stopPropagation();
                    openContextMenu(e.clientX, e.clientY);
                }}
                onTouchStart={e => {
                    groupLongPressTargetRef.current = {
                        taskId: forEachSubIds[0] ?? group.runId,
                        bulkIds: forEachSubIds.length > 0 ? forEachSubIds : undefined,
                        forEachRun: group,
                        groupPin,
                        groupFolder: { type: 'for-each-run', groupId: group.runId },
                    };
                    groupLongPress.onTouchStart(e);
                }}
                onTouchEnd={groupLongPress.onTouchEnd}
                onTouchMove={groupLongPress.onTouchMove}
                renderTaskCard={(task) => renderChatListRow(task, listForRange, {
                    taskStatus: getGroupedChildTaskStatus(task),
                    isGroupChild: true,
                    insideFolder,
                })}
            />
        );
    }, [
        buildGroupRowDragProps,
        expandedForEachRunIds,
        getGroupedChildTaskStatus,
        groupLongPress,
        handleHistoryGroupClick,
        isGroupPinned,
        now,
        onSelectForEachRun,
        onSetGroupPin,
        renderChatListRow,
        selectedForEachRunId,
        selectedHistoryIds,
        setGroupPinned,
        toggleForEachRun,
        workspaceId,
    ]);

    const renderMapReduceRunGroup = useCallback((group: MapReduceRunGroup, listForRange: HistoryRangeInput[], insideFolder = false) => {
        const mapReduceSubIds = getMapReduceRunSubIds(group);
        const { isFullySelected: isMapReduceRangeSelected, isPartiallySelected: isMapReducePartiallySelected } =
            resolveGroupSelectionState(mapReduceSubIds, selectedHistoryIds);
        const isPinned = isPinnedGroupEntry(group) || isGroupPinned('map-reduce-run', group.runId);
        const groupPin: GroupPinMenuTarget = {
            type: 'map-reduce-run',
            groupId: group.runId,
            isPinned,
            label: 'Map Reduce run',
        };
        const openContextMenu = (x: number, y: number) => {
            setSelectedHistoryIds(new Set(mapReduceSubIds));
            setContextMenu({
                x,
                y,
                taskId: mapReduceSubIds[0] ?? group.runId,
                taskStatus: 'completed',
                bulkIds: mapReduceSubIds.length > 0 ? mapReduceSubIds : undefined,
                mapReduceRun: group,
                groupPin,
                groupFolder: { type: 'map-reduce-run', groupId: group.runId },
            });
        };
        return (
            <MapReduceRunRow
                key={`${workspaceId ?? '__all'}:map-reduce:${group.runId}`}
                group={group}
                selectedRunId={selectedMapReduceRunId}
                isRangeSelected={isMapReduceRangeSelected}
                isPartiallySelected={isMapReducePartiallySelected}
                expanded={expandedMapReduceRunIds.has(group.runId)}
                onToggleExpanded={() => toggleMapReduceRun(group.runId)}
                now={now}
                onSelectRun={(_runId, e) => handleHistoryGroupClick(
                    e,
                    getMapReduceRunRangeId(group.runId),
                    listForRange,
                    () => {
                        if (onSelectMapReduceRun) onSelectMapReduceRun(group.runId);
                        else toggleMapReduceRun(group.runId);
                    },
                )}
                isPinned={isPinned}
                onTogglePin={onSetGroupPin ? () => setGroupPinned('map-reduce-run', group.runId, !isPinned) : undefined}
                onMoreActions={onSetGroupPin ? e => openContextMenu(e.clientX, e.clientY) : undefined}
                {...buildGroupRowDragProps({ type: 'map-reduce-run', groupId: group.runId }, mapReduceSubIds)}
                onContextMenu={e => {
                    if (e.shiftKey) return;
                    e.preventDefault();
                    e.stopPropagation();
                    openContextMenu(e.clientX, e.clientY);
                }}
                onTouchStart={e => {
                    groupLongPressTargetRef.current = {
                        taskId: mapReduceSubIds[0] ?? group.runId,
                        bulkIds: mapReduceSubIds.length > 0 ? mapReduceSubIds : undefined,
                        mapReduceRun: group,
                        groupPin,
                        groupFolder: { type: 'map-reduce-run', groupId: group.runId },
                    };
                    groupLongPress.onTouchStart(e);
                }}
                onTouchEnd={groupLongPress.onTouchEnd}
                onTouchMove={groupLongPress.onTouchMove}
                renderTaskCard={(task) => renderChatListRow(task, listForRange, {
                    taskStatus: getGroupedChildTaskStatus(task),
                    isGroupChild: true,
                    insideFolder,
                })}
            />
        );
    }, [
        buildGroupRowDragProps,
        expandedMapReduceRunIds,
        getGroupedChildTaskStatus,
        groupLongPress,
        handleHistoryGroupClick,
        isGroupPinned,
        now,
        onSelectMapReduceRun,
        onSetGroupPin,
        renderChatListRow,
        selectedMapReduceRunId,
        selectedHistoryIds,
        setGroupPinned,
        toggleMapReduceRun,
        workspaceId,
    ]);

    const renderSpawnedTreeEntry = useCallback((entry: SpawnedTreeEntry, listForRange: HistoryRangeInput[], insideFolder = false) => {
        return (
            <SpawnedTreeRow
                key={`${workspaceId ?? '__all'}:spawned-tree:${entry.rootProcessId}`}
                entry={entry}
                collapsedIds={collapsedSpawnedIds}
                onToggleCollapsed={toggleSpawnedCollapsed}
                renderTaskCard={(task, opts) => renderChatListRow(task, listForRange, {
                    taskStatus: getGroupedChildTaskStatus(task),
                    isGroupChild: opts.isGroupChild,
                    insideFolder,
                    leadingElement: opts.leadingElement,
                    // Only the root row files the tree; a descendant keeps its
                    // own single-chat "Move to folder".
                    groupFolder: opts.isGroupChild
                        ? undefined
                        : { type: 'spawned-tree', groupId: entry.rootProcessId },
                })}
            />
        );
    }, [collapsedSpawnedIds, toggleSpawnedCollapsed, renderChatListRow, getGroupedChildTaskStatus, workspaceId]);

    /**
     * One row inside a folder. A filed *group* — a ralph session, a for-each or
     * map-reduce run, a spawned tree — renders with its own group renderer so
     * it keeps its children nested and its header affordances, exactly as it
     * would in a date bucket; only a plain chat falls through to the flat row.
     *
     * Every branch passes `insideFolder` so no row here repeats the name of the
     * folder it is already sitting under — including a spawned-tree root, which
     * renders at depth 0 and so is not flagged as a group child.
     */
    const renderFolderMember = useCallback((entry: any, listForRange: HistoryRangeInput[]): React.ReactNode => {
        if (entry?.kind === 'ralph-session') {return renderRalphSessionGroup(entry, listForRange, true);}
        if (entry?.kind === 'for-each-run') {return renderForEachRunGroup(entry, listForRange, true);}
        if (entry?.kind === 'map-reduce-run') {return renderMapReduceRunGroup(entry, listForRange, true);}
        if (entry?.kind === 'spawned-tree') {return renderSpawnedTreeEntry(entry, listForRange, true);}
        return renderChatListRow(entry, listForRange, { isGroupChild: true, insideFolder: true });
    }, [renderRalphSessionGroup, renderForEachRunGroup, renderMapReduceRunGroup, renderSpawnedTreeEntry, renderChatListRow]);

    /**
     * The Folders section, rendered from a single place for every list surface.
     * Activity, Chats, Tasks and a repo group's Workspace tab all go through
     * this component — one renderer, not four copies of the JSX.
     */
    const renderFoldersSection = useCallback((
        rows: ChatFolderRow[],
        listForRange: HistoryRangeInput[],
    ): React.ReactNode => {
        if (!chatFoldersEnabled) {return null;}
        return (
            <ChatFolderSection
                rows={rows}
                expanded={showFolders}
                onToggleSection={() => setShowFolders(prev => !prev)}
                onToggleFolder={toggleFolderCollapsed}
                renderMember={entry => renderFolderMember(entry, listForRange)}
                onOpenFolderMenu={openFolderMenu}
                creating={chatFolderMutations.creating}
                onCommitCreate={(name, color) => { void handleCommitFolderCreate(name, color); }}
                onCancelCreate={handleCancelFolderCreate}
                renamingFolderId={chatFolderMutations.renamingFolderId}
                onStartRename={chatFolderMutations.startRename}
                onCommitRename={(folderId, name) => { void chatFolderMutations.commitRename(folderId, name); }}
                onCancelRename={chatFolderMutations.cancelRename}
                isDuplicateName={isDuplicateFolderName}
                dropTarget={folderDnd.dropTarget}
                draggingFolderId={folderDnd.draggingFolderId}
                onFolderDragStart={folderDnd.handleFolderDragStart}
                onFolderDragEnd={folderDnd.handleDragEnd}
                onFolderDragOver={folderDnd.handleFolderDragOver}
                onFolderDragLeave={folderDnd.handleFolderDragLeave}
                onFolderDrop={folderDnd.handleFolderDrop}
                onNewFolder={() => { setShowFolders(true); chatFolderMutations.startCreate(); }}
                onCollapseAll={collapseAllFolders}
                collapseAllDisabled={chatFolders.length === 0}
                showWhenEmpty={!folderSearchQuery}
            />
        );
    }, [chatFoldersEnabled, showFolders, toggleFolderCollapsed, renderFolderMember, openFolderMenu, chatFolderMutations, isDuplicateFolderName, handleCommitFolderCreate, handleCancelFolderCreate, folderDnd, collapseAllFolders, chatFolders.length, folderSearchQuery]);

    /**
     * Wrap an entry rendered in a Pinned section so it can be dragged to a new
     * slot: the wrapper is the drag source (the row's own drag bubbles into it)
     * and the drop target, and draws the drop line and the mobile grip.
     */
    const renderPinnedReorderable = useCallback((entry: PinnedListEntry, node: React.ReactNode) => {
        const key = pinnedEntryKey(entry);
        const multiSelected = !isPinnedGroupEntry(entry) && selectedHistoryIds.size > 1 && selectedHistoryIds.has(key);
        const props = pinnedDnd.entryProps(key, { multiSelected });
        if (!props) return node;
        const dropPosition = props['data-pinned-drop'];
        return (
            <div
                key={`pinned-reorder:${key}`}
                {...props}
                className={cn('relative', props['data-pinned-dragging'] && 'opacity-50')}
            >
                {node}
                {dropPosition && (
                    <div
                        aria-hidden="true"
                        className={cn(
                            'absolute left-0 right-0 h-[2px] bg-[#0078d4] dark:bg-[#3794ff] pointer-events-none z-[3]',
                            dropPosition === 'above' ? 'top-0' : 'bottom-0',
                        )}
                    />
                )}
                {isMobile && (
                    <span
                        role="button"
                        aria-label="Drag to reorder"
                        data-testid="pinned-reorder-grip"
                        className="absolute left-0 top-0 bottom-0 w-4 flex items-center justify-center text-[10px] text-[#a0a0a0] touch-none select-none z-[3]"
                        onTouchStart={pinnedDnd.gripTouchStart(key)}
                    >
                        ⋮⋮
                    </span>
                )}
            </div>
        );
    }, [pinnedDnd, selectedHistoryIds, isMobile]);

    /** One entry of a Pinned section (Chats tab or Activity). Running pins render under Running. */
    const renderPinnedEntry = useCallback((entry: PinnedListEntry, listForRange: HistoryRangeInput[]) => {
        if (isPinnedGroupEntry(entry) && entry.kind === 'for-each-run') {
            return renderPinnedReorderable(entry, renderForEachRunGroup(entry, listForRange));
        }
        if (isPinnedGroupEntry(entry) && entry.kind === 'map-reduce-run') {
            return renderPinnedReorderable(entry, renderMapReduceRunGroup(entry, listForRange));
        }
        if (isPinnedGroupEntry(entry) && entry.kind === 'ralph-session') {
            return renderPinnedReorderable(entry, renderRalphSessionGroup(entry, listForRange));
        }
        return renderPinnedReorderable(entry, renderChatListRow(entry, listForRange, { taskStatus: 'completed' }));
    }, [renderChatListRow, renderForEachRunGroup, renderMapReduceRunGroup, renderRalphSessionGroup, renderPinnedReorderable]);

    const renderPinnedActivityEntry = useCallback(
        (entry: PinnedListEntry) => renderPinnedEntry(entry, activityRangeRows),
        [renderPinnedEntry, activityRangeRows],
    );

    // When a server-side search is active, always render the main body so FTS5 results
    // can be displayed even when the locally-loaded history page is empty.
    if (running.length === 0 && queued.length === 0 && history.length === 0 && forEachRunGroups.length === 0 && mapReduceRunGroups.length === 0 && !isServerSearchActive) {
        return (
            <>
            {activeTab !== 'chats' && repoGate && (
                <div className="p-2 pb-0">
                    <RepoGateBanner gate={repoGate} onRelease={onReleaseRepoGate} releasing={repoGateReleaseLoading} />
                </div>
            )}
            <div className="p-4 text-center text-sm text-[#848484]" data-testid="queue-empty-state">
                {isRefreshing && (
                    <div className="mb-2 animate-pulse" data-testid="queue-refreshing-indicator">Refreshing…</div>
                )}
                {activeTab === 'chats' ? (
                    <div>No chats yet</div>
                ) : isPaused ? (
                    <>
                        <div className="mb-2">Queue is paused</div>
                        <Button
                            variant="ghost"
                            size="sm"
                            disabled={isPauseResumeLoading}
                            onClick={onPauseResume}
                            data-testid="repo-pause-resume-btn-empty"
                        >
                            ▶ Resume
                        </Button>
                    </>
                ) : (
                    <>
                        <div className="mb-2">{workspaceId ? 'No tasks in queue for this repository' : 'No tasks in queue'}</div>
                        {/* Activity-tab empty state exposes a desktop-visible "+ New"
                            action so users can start a chat without switching tabs or
                            relying on the mobile-only FAB. Scoped to the Activity tab
                            (`!activeTab`) and repo-scoped (`workspaceId`); reuses the
                            same `onNewChat` flow as the Activity/Chat list new-chat
                            action. Hidden on mobile, where the FAB below handles it. */}
                        {!activeTab && onNewChat && workspaceId && (
                            <Button
                                variant="ghost"
                                size="sm"
                                onClick={onNewChat}
                                className={cn(isMobile && 'hidden')}
                                data-testid="activity-empty-new-chat-btn"
                            >
                                + New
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
                    aria-label="New chat"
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
            {/* No top padding on this scroll container: the sticky "New chat"
                header (`top-0`) full-bleeds to the container edges, so any top
                padding here would sit ABOVE it as a gap (sticky top-0 clamps to
                the padding edge, so a negative header margin can't cancel it).
                Keep horizontal + bottom padding. */}
            <div
                ref={containerRef}
                className="px-2 pb-2 md:px-4 md:pb-4 flex flex-col gap-2 md:gap-3 overflow-y-auto flex-1"
                data-testid="chat-list-pane"
            >
                {/* ── Chats tab: redesigned status-grouped list ── */}
                {activeTab === 'chats' && chatGroups && (
                    <>
                        <div
                            className="sticky top-0 z-10 -mx-2 md:-mx-4 px-2 md:px-4 py-1.5 md:py-2 flex flex-col gap-2 md:gap-3 border-b border-[#e0e0e0] dark:border-[#3c3c3c] bg-white/[0.98] dark:bg-[#1e1e1e]/[0.98] backdrop-blur-md backdrop-saturate-150"
                            data-testid="chat-list-fixed-header"
                        >
                        <div className="flex items-center justify-between gap-2">
                            <Button variant="ghost" size="sm" onClick={onNewChat ?? onOpenDialog} className={cn("self-start", isMobile && "hidden")} data-testid="new-chat-btn">
                                💬 New Chat
                            </Button>
                        </div>

                        {/* Search bar — hidden by default; revealed with Ctrl+F / ⌘F (see the keydown handler). */}
                        {searchVisible && (
                        <div className="relative">
                            <span className="absolute left-[7px] top-1/2 -translate-y-1/2 text-[#848484] dark:text-[#a0a0a0] pointer-events-none" aria-hidden="true">
                                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                                    <circle cx="7" cy="7" r="4.5" />
                                    <path d="M10.5 10.5l3 3" />
                                </svg>
                            </span>
                            <input
                                ref={searchInputRef}
                                type="text"
                                placeholder="Search…"
                                value={searchQuery}
                                onChange={e => setSearchQuery(e.target.value)}
                                className="w-full h-7 rounded-md border border-[#e0e0e0] dark:border-[#474749] bg-[#f7f7f8] dark:bg-[#1e1e1e] pl-[26px] pr-14 text-[12.5px] leading-none text-[#1e1e1e] dark:text-[#cccccc] placeholder:text-[#848484] outline-none focus:border-[#0078d4] dark:focus:border-[#3794ff] focus:bg-white dark:focus:bg-[#252526] focus:shadow-[0_0_0_3px_rgba(0,120,212,0.22)]"
                                data-testid="queue-search-input"
                                aria-label="Search conversations"
                            />
                            {searchLoading && (
                                <span className="absolute right-2 top-1/2 -translate-y-1/2 text-[#848484] animate-pulse" data-testid="search-loading-indicator">⏳</span>
                            )}
                            {!searchQuery && !searchLoading && (
                                <kbd className="absolute right-[6px] top-1/2 -translate-y-1/2 text-[10.5px] font-mono text-[#848484] dark:text-[#a0a0a0] border border-[#e0e0e0] dark:border-[#474749] bg-white dark:bg-[#252526] rounded-[3px] px-1 py-px pointer-events-none select-none">
                                    {kbdLabel}
                                </kbd>
                            )}
                            {searchQuery && !searchLoading && (
                                <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1.5">
                                    <span className="text-[#848484] tabular-nums text-[10px]" data-testid="search-match-count">
                                        {isServerSearchActive ? searchTotal ?? 0 : chatAllItems.pinned.length + chatAllItems.unpinned.length + chatAllItems.archived.length}
                                    </span>
                                    <button
                                        className="text-[#848484] hover:text-[#333] dark:hover:text-[#ccc] leading-none text-[12px]"
                                        onClick={() => setSearchQuery('')}
                                        data-testid="chat-search-close"
                                        aria-label="Clear search"
                                    >✕</button>
                                </div>
                            )}
                        </div>
                        )}

                        {/* Filter chips: All / Running / Failed (chips with zero count auto-hide except All) */}
                        {!isServerSearchActive && (
                            <div className="flex flex-wrap gap-[3px]" role="tablist" aria-label="Filter chats">
                                {([
                                    { id: 'all' as const, label: 'All', count: chatGroups.counts.all },
                                    { id: 'running' as const, label: 'Running', count: chatGroups.counts.running, dot: 'running' as const },
                                    { id: 'failed' as const, label: 'Failed', count: chatGroups.counts.failed, dot: 'failed' as const },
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
                                                    ? 'text-[#1e1e1e] dark:text-[#ffffff] bg-[#0078d4]/[0.10] dark:bg-[#3794ff]/[0.16] border-[#0078d4]/35 dark:border-[#3794ff]/40'
                                                    : 'text-[#606060] dark:text-[#9d9d9d] border-transparent hover:bg-[#f5f5f5] dark:hover:bg-[#2a2a2b] hover:text-[#1e1e1e] dark:hover:text-[#cccccc]',
                                            )}
                                        >
                                            {chip.dot === 'running' && (
                                                <span className="inline-block w-[5px] h-[5px] rounded-full bg-[#0078d4] dark:bg-[#3794ff] animate-pulse" aria-hidden="true" />
                                            )}
                                            {chip.dot === 'failed' && (
                                                <span className="inline-block w-[5px] h-[5px] rounded-full bg-red-500" aria-hidden="true" />
                                            )}
                                            <span>{chip.label}</span>
                                            <span className={cn('font-mono text-[10.5px] tabular-nums', isOn ? 'text-[#0078d4] dark:text-[#3794ff]' : 'text-[#9d9d9d] dark:text-[#7d7d7d]')}>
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
                                <div className="flex items-center gap-1 text-[11px] uppercase text-[#848484] dark:text-[#a0a0a0] font-medium mb-1">
                                    🔍 Search Results
                                    <span className="text-[10px]">({searchResults!.length}{searchTotal != null && searchTotal > searchResults!.length ? ` of ${searchTotal}` : ''})</span>
                                </div>
                                {searchQuery.length === 1 && (
                                    <div className="text-[10px] text-[#848484] dark:text-[#bbb] italic" data-testid="chat-search-min-chars-hint">
                                        Type 2+ characters to search all conversations
                                    </div>
                                )}
                                {searchResults!.length === 0 && !searchLoading && (
                                    <div className="text-[10px] text-[#848484] dark:text-[#bbb]" data-testid="chat-search-no-results">
                                        No matching chats found
                                    </div>
                                )}
                                <div className="-mx-2 md:-mx-4 mt-1 flex flex-col">
                                    {searchResults!.map(task => (
                                        <React.Fragment key={task.id}>
                                            {renderChatListRow(task, searchResults!, { dataTestid: 'chat-search-result-item' })}
                                            {task._searchSnippet && (
                                                <div
                                                    className="px-3 pb-1 -mt-px text-[10px] truncate text-[#848484] dark:text-[#bbb] [&_mark]:bg-yellow-200 [&_mark]:dark:bg-yellow-700/50 [&_mark]:text-inherit [&_mark]:rounded-sm [&_mark]:px-px"
                                                    data-testid="chat-search-snippet"
                                                    dangerouslySetInnerHTML={{ __html: task._searchSnippet }}
                                                />
                                            )}
                                        </React.Fragment>
                                    ))}
                                </div>
                                {searchHasMore && onLoadMoreSearchResults && (
                                    <div className="px-4 py-2">
                                        <button
                                            onClick={onLoadMoreSearchResults}
                                            disabled={searchLoadingMore}
                                            className="w-full text-xs text-[#848484] dark:text-[#858585] hover:text-[#3c3c3c] dark:hover:text-[#cccccc] disabled:opacity-50 disabled:cursor-not-allowed py-1"
                                            data-testid="chat-search-load-more-btn"
                                        >
                                            {searchLoadingMore ? 'Loading…' : 'Load more results'}
                                        </button>
                                    </div>
                                )}
                            </div>
                        ) : (
                            /* Status-priority groups: Running → Pinned → Today → This week → Older → Archived */
                            <div className="-mx-2 md:-mx-4 flex flex-col">
                                {(() => {
                                    const sections = [
                                        { id: 'running', label: 'Running', items: chatGroups.runningChats, variant: 'running' as const },
                                        { id: 'pinned', label: 'Pinned', items: chatGroups.pinnedChats, variant: 'pinned' as const },
                                        // Folders sit here — after Running/Pinned, before the date buckets.
                                        { id: 'today', label: 'Today', items: todayGrouped, variant: 'plain' as const },
                                        { id: 'week', label: 'This week', items: weekGrouped, variant: 'plain' as const },
                                        { id: 'older', label: 'Older', items: olderGrouped, variant: 'plain' as const },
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
                                                        section.variant === 'running' && 'bg-[#0078d4]/[0.07] dark:bg-[#3794ff]/[0.10] border-[#e0e0e0]/80 dark:border-[#3c3c3c]/80',
                                                        section.variant === 'pinned' && 'bg-white/[0.94] dark:bg-[#1e1e1e]/[0.94] border-[#e0e0e0]/80 dark:border-[#3c3c3c]/80',
                                                        section.variant === 'plain' && 'bg-white/[0.94] dark:bg-[#1e1e1e]/[0.94] border-[#e0e0e0]/80 dark:border-[#3c3c3c]/80',
                                                    )}
                                                >
                                                    <span className={cn(
                                                        'inline-flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em]',
                                                        section.variant === 'running' && 'text-[#0078d4] dark:text-[#3794ff]',
                                                        section.variant === 'pinned' && 'text-[#848484] dark:text-[#a0a0a0]',
                                                        section.variant === 'plain' && 'text-[#848484] dark:text-[#a0a0a0]',
                                                    )}>
                                                        {section.variant === 'running' && (
                                                            <span className="w-[5px] h-[5px] rounded-full bg-[#0078d4] dark:bg-[#3794ff] animate-pulse" aria-hidden="true" />
                                                        )}
                                                        {section.variant === 'pinned' && (
                                                            <span className="w-[5px] h-[5px] rounded-full bg-[#0078d4] dark:bg-[#3794ff]" aria-hidden="true" />
                                                        )}
                                                        {section.label}
                                                    </span>
                                                    <span className={cn(
                                                        'text-[10px] leading-none font-mono tabular-nums',
                                                        section.variant === 'running' ? 'text-[#0078d4] dark:text-[#3794ff] font-semibold' : 'text-[#848484] dark:text-[#a0a0a0]',
                                                    )}>{section.items.length}</span>
                                                 </div>
                                                 {section.variant === 'pinned' && section.items.map(entry => renderPinnedEntry(entry as PinnedListEntry, chatRangeRows))}
                                                 {section.variant !== 'pinned' && section.items.map((entry: RalphHistoryEntry | ForEachRunGroup | MapReduceRunGroup | SpawnedTreeEntry) => {
                                                       if (entry.kind === 'for-each-run') {
                                                           return renderForEachRunGroup(entry, chatRangeRows);
                                                       }
                                                       if (entry.kind === 'map-reduce-run') {
                                                           return renderMapReduceRunGroup(entry, chatRangeRows);
                                                       }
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
                                    <div className="text-center text-xs text-[#848484] py-4 px-3">
                                        {chatFilter === 'all' ? 'No chat sessions yet' : 'No chats match this filter'}
                                    </div>
                                )}
                                {chatGroups.flatVisible.length === 0 && searchQuery && (
                                    <div className="text-center text-xs text-[#848484] py-4 px-3" data-testid="chat-search-empty-state">
                                        No chats matching &ldquo;{searchQuery}&rdquo;
                                    </div>
                                )}

                                {(chatGroups.archivedChats.length > 0 || chatGroups.archivedSpawnedTrees.length > 0) && (
                                    <div data-section="archived">
                                        <button
                                            className="sticky top-0 z-[2] w-full flex items-center justify-between px-3 py-1 border-b bg-white/[0.94] dark:bg-[#1e1e1e]/[0.94] border-[#e0e0e0]/80 dark:border-[#3c3c3c]/80 hover:bg-[#f5f5f5] dark:hover:bg-[#252526] transition-colors backdrop-blur-md backdrop-saturate-150"
                                            onClick={() => setShowArchived(!showArchived)}
                                            data-testid="chat-archived-toggle"
                                        >
                                            <span className="inline-flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-[#848484] dark:text-[#a0a0a0]">
                                                <span className="text-[10px]">{showArchived ? '▼' : '▶'}</span>
                                                Archived
                                            </span>
                                            <span className="text-[10px] leading-none font-mono tabular-nums text-[#848484] dark:text-[#a0a0a0]">{chatGroups.archivedChats.length + chatGroups.archivedSpawnedTrees.length}</span>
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
                    className="scheduler-delay-toolbar sticky top-0 z-10 -mx-2 md:-mx-4 px-2 md:px-4 py-1.5 md:py-2 flex flex-col gap-2 md:gap-3 border-b border-[#e0e0e0] dark:border-[#3c3c3c] bg-white/[0.98] dark:bg-[#1e1e1e]/[0.98] backdrop-blur-md backdrop-saturate-150"
                    data-testid="chat-list-fixed-header"
                >
                {repoGate && (
                    <RepoGateBanner gate={repoGate} onRelease={onReleaseRepoGate} releasing={repoGateReleaseLoading} />
                )}
                {isPaused && (
                    <div className="rounded bg-yellow-500/10 text-yellow-700 dark:text-yellow-400 px-3 py-1.5 text-xs flex items-center gap-2" data-testid="queue-paused-banner">
                        <span className="flex-1">
                            {pauseReason
                                ? <>⏸ Queue paused — <strong>{pauseReason.displayName}</strong> failed at {new Date(pauseReason.failedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.</>
                                : queuePauseRemaining
                                    ? <>⏸ Queue is paused for {queuePauseRemaining}{queuePauseResumeTime ? <> — resumes at {queuePauseResumeTime}.</> : <>.</>}</>
                                    : <>⏸ Queue is paused — new tasks will not start.</>
                            }
                        </span>
                        {pauseReason && (
                            <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => onSelectTask(pauseReason.taskId)}
                                data-testid="queue-banner-view-task-btn"
                            >
                                View Task
                            </Button>
                        )}
                        <Button variant="ghost" size="sm" disabled={isPauseResumeLoading} onClick={onPauseResume} data-testid="queue-banner-resume-btn">
                            ▶ Resume
                        </Button>
                    </div>
                )}

                {/*
                 * Activity toolbar wrapper — the action bar, scope segmented
                 * control, and search input form a tight 3-row block. The
                 * parent container's `gap-2 md:gap-3` is too loose between
                 * these rows, so they get their own sub-container with a
                 * compact `gap-1.5` spacing. Each row's own `mb-*` margins
                 * have been removed to avoid double-spacing.
                 */}
                <div className="flex flex-col gap-1.5">
                {/*
                 * Action bar — primary "New chat", refresh utility, and a split
                 * pause pill that exposes BOTH "Pause All" and "Pause AP" toggles
                 * in the activity-compact reference style. Functionality is
                 * unchanged: each pause toggle drives the same handler that the
                 * legacy "⏸ All / ⏸ AP" buttons used (open duration menu when
                 * running, resume immediately when paused).
                 */}
                <div className={cn('flex items-center gap-1.5')}>
                    <button
                        type="button"
                        onClick={onNewChat ?? onOpenDialog}
                        title={newChatDropActive ? 'Drop to start a new chat' : `New chat (${newChatKbdLabel})`}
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
                                ? 'bg-[#eaf4ff] dark:bg-[#06314f] text-[#005a9e] dark:text-[#9cdcfe] ring-2 ring-[#0078d4]/60 ring-inset'
                                : 'bg-[#f3f3f3] hover:bg-[#e8e8e8] dark:bg-[#1e1e1e] dark:hover:bg-[#2a2a2a] text-[#1e1e1e] dark:text-white',
                        )}
                    >
                        <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true" className="flex-shrink-0">
                            <path d="M7 2v10M2 7h10" />
                        </svg>
                        <span className="flex-1 text-left truncate" data-testid={newChatDropActive ? 'new-chat-drop-hint' : undefined}>
                            {newChatDropActive ? 'Drop to start a new chat' : 'New chat'}
                        </span>
                        {!newChatDropActive && (
                            <kbd className="font-mono text-[10px] tracking-wider rounded-[3px] px-1 py-px border border-[#1e1e1e]/30 dark:border-white/30 text-[#1e1e1e]/85 dark:text-white/85 select-none flex-shrink-0">{newChatKbdLabel}</kbd>
                        )}
                    </button>

                    {nativeCliSessionsEnabled && workspaceId && (
                        <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setImportCopilotOpen(true)}
                            title="Import Copilot chat…"
                            aria-label="Import Copilot chat…"
                            data-testid="toolbar-import-copilot-chat-btn"
                            className="!h-7 !w-7 !p-0 !min-h-0 grid place-items-center bg-white dark:bg-[#1e1e1e] border border-[#e0e0e0] dark:border-[#474749] rounded-md !text-[#606060] dark:!text-[#9d9d9d] hover:!bg-[#f5f5f5] dark:hover:!bg-[#252526] hover:!text-[#1e1e1e] dark:hover:!text-[#cccccc]"
                        >
                            <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <path d="M7 1.5v7.5M4 6l3 3 3-3M2 10.5v1.5h10v-1.5" />
                            </svg>
                        </Button>
                    )}

                    <Button
                        variant="ghost"
                        size="sm"
                        disabled={isRefreshing}
                        loading={isRefreshing}
                        onClick={onRefresh}
                        title="Refresh queue"
                        data-testid="queue-refresh-btn"
                        className="!h-7 !w-7 !p-0 !min-h-0 grid place-items-center bg-white dark:bg-[#1e1e1e] border border-[#e0e0e0] dark:border-[#474749] rounded-md !text-[#606060] dark:!text-[#9d9d9d] hover:!bg-[#f5f5f5] dark:hover:!bg-[#252526] hover:!text-[#1e1e1e] dark:hover:!text-[#cccccc]"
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
                                    : 'bg-white dark:bg-[#1e1e1e] border-[#e0e0e0] dark:border-[#474749]',
                            )}
                            data-testid="pause-toggle-group"
                        >
                            <button
                                ref={pauseAllTriggerRef}
                                type="button"
                                disabled={isPauseResumeLoading}
                                onClick={() => isPaused ? onPauseResume() : setPauseMenuScope(pauseMenuScope === 'all' ? null : 'all')}
                                title={[isPaused ? 'Resume all tasks' : 'Pause all tasks', allDelayLabel].filter(Boolean).join('. ')}
                                aria-label={allDelayLabel ? `${isPaused ? 'Resume all tasks' : 'Pause all tasks'}. ${allDelayLabel}` : undefined}
                                data-testid="repo-pause-resume-btn"
                                className={cn(
                                    'inline-flex items-center gap-1.5 px-2 transition-colors disabled:opacity-50 disabled:cursor-not-allowed',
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
                                    ALL
                                </span>
                                {allDelayLabel && <SchedulerDelayHint minutes={taskDelayMinutes!} scope="all" />}
                                {isPaused && (
                                    <>
                                        {pauseSource === 'quota' && (
                                            <span
                                                className="font-mono text-[9px] font-bold tracking-widest px-1 py-px rounded bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400 whitespace-nowrap"
                                                data-testid="pause-pill-quota-badge-all"
                                            >
                                                QUOTA
                                            </span>
                                        )}
                                        <span
                                            className="text-[11.5px] font-semibold leading-none whitespace-nowrap text-amber-700 dark:text-amber-400"
                                            aria-label="▶ Resume all tasks"
                                        >
                                            {queuePauseRemaining || 'PAUSED'}
                                        </span>
                                    </>
                                )}
                                {!isPaused && queueTaskDelayRemaining && (
                                    <span
                                        className="text-[10px] font-medium leading-none whitespace-nowrap text-emerald-700 dark:text-emerald-400"
                                        data-testid="task-delay-countdown-all"
                                    >
                                        next in {queueTaskDelayRemaining}
                                    </span>
                                )}
                            </button>
                            {onPauseResumeAutopilot && (
                                <>
                                    <div className={cn(
                                        'w-px self-stretch',
                                        (isPaused || isAutopilotPaused)
                                            ? 'bg-amber-300 dark:bg-amber-700/40'
                                            : 'bg-[#e0e0e0] dark:bg-[#474749]',
                                    )} />
                                    <button
                                        ref={pauseAutopilotTriggerRef}
                                        type="button"
                                        disabled={isAutopilotPauseLoading}
                                        onClick={() => isAutopilotPaused ? onPauseResumeAutopilot() : setPauseMenuScope(pauseMenuScope === 'autopilot' ? null : 'autopilot')}
                                        title={[isAutopilotPaused ? 'Resume autopilot tasks' : 'Pause autopilot tasks', autopilotDelayLabel].filter(Boolean).join('. ')}
                                        aria-label={autopilotDelayLabel ? `${isAutopilotPaused ? 'Resume autopilot tasks' : 'Pause autopilot tasks'}. ${autopilotDelayLabel}` : undefined}
                                        data-testid="autopilot-pause-resume-btn"
                                        className={cn(
                                            'inline-flex items-center gap-1.5 px-2 transition-colors disabled:opacity-50 disabled:cursor-not-allowed',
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
                                            AP
                                        </span>
                                        {autopilotDelayLabel && <SchedulerDelayHint minutes={autopilotTaskDelayMinutes!} scope="autopilot" />}
                                        {isAutopilotPaused && (
                                            <>
                                                {autopilotPauseSource === 'quota' && (
                                                    <span
                                                        className="font-mono text-[9px] font-bold tracking-widest px-1 py-px rounded bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400 whitespace-nowrap"
                                                        data-testid="pause-pill-quota-badge-ap"
                                                    >
                                                        QUOTA
                                                    </span>
                                                )}
                                                <span
                                                    className="text-[11.5px] font-semibold leading-none whitespace-nowrap text-amber-700 dark:text-amber-400"
                                                    aria-label="▶ Resume autopilot"
                                                >
                                                    {autopilotPauseRemaining || 'PAUSED'}
                                                </span>
                                            </>
                                        )}
                                        {!isAutopilotPaused && autopilotTaskDelayRemaining && (
                                            <span
                                                className="text-[10px] font-medium leading-none whitespace-nowrap text-emerald-700 dark:text-emerald-400"
                                                data-testid="task-delay-countdown-autopilot"
                                            >
                                                next in {autopilotTaskDelayRemaining}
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

                {/* Scope segmented control — Chats / [Scheduled] / Automations / All.
                    Only rendered in the Activity branch (`!activeTab`); Chats and
                    Tasks tabs already have their own narrow scope. The "Scheduled"
                    segment (internal id `loops`) is shown when crons are enabled OR
                    any scheduled-job run exists, so it appears whenever it has
                    content even if the cron feature flag is off. Inner spans use
                    `whitespace-nowrap` and `min-w-0 truncate` on the label so narrow
                    widths show ellipsis on the longest label ("Automations")
                    instead of wrapping the count below. */}
                {!activeTab && (
                    <div
                        className={cn('grid gap-0 p-0.5 bg-[#f5f5f5] dark:bg-[#252526] border border-[#e0e0e0] dark:border-[#474749] rounded-md', (cronEnabled || scopeCounts.hasScheduledRuns) ? 'grid-cols-4' : 'grid-cols-3')}
                        role="tablist"
                        aria-label="Activity scope"
                        data-testid="activity-scope-tabs"
                    >
                        {([
                            {
                                id: 'chat' as const,
                                label: 'Chats',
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
                                label: 'Scheduled',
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
                                label: 'Automations',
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
                                label: 'All',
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
                                        'h-[26px] min-w-0 px-1 inline-flex items-center justify-center gap-1 text-[11.5px] leading-none font-medium rounded transition-[background-color,color,box-shadow] duration-100',
                                        on
                                            ? 'bg-white dark:bg-[#1e1e1e] text-[#1e1e1e] dark:text-[#cccccc] shadow-[0_1px_0_rgba(0,0,0,0.04),0_0_0_1px_rgba(224,224,224,0.7)] dark:shadow-[0_1px_0_rgba(0,0,0,0.20),0_0_0_1px_rgba(71,71,73,0.7)]'
                                            : 'text-[#606060] dark:text-[#9d9d9d] hover:text-[#1e1e1e] dark:hover:text-[#cccccc]',
                                    )}
                                    data-testid={`activity-scope-tab-${scope.id}`}
                                    data-active={on || undefined}
                                >
                                    <span className="opacity-80 flex-shrink-0">{scope.icon}</span>
                                    <span
                                        className={cn(
                                            'text-[10.5px] font-mono tabular-nums whitespace-nowrap flex-shrink-0',
                                            on ? 'text-[#0078d4] dark:text-[#3794ff]' : 'text-[#9d9d9d] dark:text-[#7d7d7d]',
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
                    <span className="absolute left-[7px] top-1/2 -translate-y-1/2 text-[#848484] dark:text-[#a0a0a0] pointer-events-none" aria-hidden="true">
                        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                            <circle cx="7" cy="7" r="4.5" />
                            <path d="M10.5 10.5l3 3" />
                        </svg>
                    </span>
                    <input
                        ref={searchInputRef}
                        type="text"
                        placeholder="Search all conversations…"
                        value={searchQuery}
                        onChange={e => setSearchQuery(e.target.value)}
                        className="w-full h-7 rounded-md border border-[#e0e0e0] dark:border-[#474749] bg-[#f7f7f8] dark:bg-[#1e1e1e] pl-[26px] pr-14 text-[12.5px] leading-none text-[#1e1e1e] dark:text-[#cccccc] placeholder:text-[#848484] outline-none focus:border-[#0078d4] dark:focus:border-[#3794ff] focus:bg-white dark:focus:bg-[#252526] focus:shadow-[0_0_0_3px_rgba(0,120,212,0.22)]"
                        data-testid="queue-search-input"
                        aria-label="Search conversations"
                    />
                    {searchLoading ? (
                        <span className="absolute right-2 top-1/2 -translate-y-1/2 text-[#848484] animate-pulse" data-testid="search-loading-indicator">⏳</span>
                    ) : !searchQuery ? (
                        <kbd className="absolute right-[6px] top-1/2 -translate-y-1/2 text-[10.5px] font-mono text-[#848484] dark:text-[#a0a0a0] border border-[#e0e0e0] dark:border-[#474749] bg-white dark:bg-[#252526] rounded-[3px] px-1 py-px pointer-events-none select-none">
                            {kbdLabel}
                        </kbd>
                    ) : (
                        <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1.5">
                            <span className="text-[#848484] tabular-nums text-[10px]">
                                {isServerSearchActive
                                    ? searchTotal ?? 0
                                    : activityRunningEntries.length
                                        + visibleTabFilteredQueued.filter((t: any) => t.kind !== 'pause-marker').length
                                        + pinnedActivityEntries.length
                                        + activityCompletedEntries.length
                                        + visibleFilteredArchived.length
                                        + archivedSpawnedTreeGroups.length
                                }
                            </span>
                            <button
                                className="text-[#848484] hover:text-[#333] dark:hover:text-[#ccc] leading-none text-[12px]"
                                onClick={() => setSearchQuery('')}
                                data-testid="queue-search-close"
                                aria-label="Clear search"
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
                            className="sticky top-0 z-[2] w-full flex items-center justify-between px-3 py-1 border-b backdrop-blur-md backdrop-saturate-150 bg-[#0078d4]/[0.07] dark:bg-[#3794ff]/[0.10] border-[#e0e0e0]/80 dark:border-[#3c3c3c]/80 hover:brightness-95 transition-[filter]"
                            onClick={() => setShowRunning(!showRunning)}
                            data-testid="running-tasks-section-toggle"
                            aria-expanded={showRunning}
                        >
                            <span className="inline-flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-[#0078d4] dark:text-[#3794ff]">
                                <span className="text-[10px]">{showRunning ? '▼' : '▶'}</span>
                                <span className="w-[5px] h-[5px] rounded-full bg-[#0078d4] dark:bg-[#3794ff] animate-pulse" aria-hidden="true" />
                                Running Tasks
                            </span>
                            <span className="text-[10px] leading-none font-mono tabular-nums text-[#0078d4] dark:text-[#3794ff] font-semibold">{activityRunningEntries.length}</span>
                        </button>
                        {showRunning && (
                            <div className="flex flex-col">
                                {activityRunningEntries.map(entry => {
                                    if (entry.kind === 'for-each-run') return renderForEachRunGroup(entry, activityRangeRows);
                                    if (entry.kind === 'map-reduce-run') return renderMapReduceRunGroup(entry, activityRangeRows);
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
                            className="sticky top-0 z-[2] w-full flex items-center justify-between px-3 py-1 border-b backdrop-blur-md backdrop-saturate-150 bg-white/[0.94] dark:bg-[#1e1e1e]/[0.94] border-[#e0e0e0]/80 dark:border-[#3c3c3c]/80 hover:bg-[#f5f5f5] dark:hover:bg-[#252526] transition-colors"
                            onClick={() => setShowQueued(!showQueued)}
                            data-testid="queued-tasks-section-toggle"
                            aria-expanded={showQueued}
                        >
                            <span className="inline-flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-[#848484] dark:text-[#a0a0a0]">
                                <span className="text-[10px]">{showQueued ? '▼' : '▶'}</span>
                                Queued Tasks
                            </span>
                            <span className="text-[10px] leading-none font-mono tabular-nums text-[#848484] dark:text-[#a0a0a0]">{activeQueued.filter((t: any) => t.kind !== 'pause-marker').length}</span>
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
                            className="sticky top-0 z-[2] w-full flex items-center justify-between px-3 py-1 border-b backdrop-blur-md backdrop-saturate-150 bg-white/[0.94] dark:bg-[#1e1e1e]/[0.94] border-[#e0e0e0]/80 dark:border-[#3c3c3c]/80 hover:bg-[#f5f5f5] dark:hover:bg-[#252526] transition-colors"
                            onClick={() => setShowFrozen(!showFrozen)}
                            data-testid="frozen-tasks-section-toggle"
                            aria-expanded={showFrozen}
                        >
                            <span className="inline-flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-[#848484] dark:text-[#a0a0a0]">
                                <span className="text-[10px]">{showFrozen ? '▼' : '▶'}</span>
                                <span aria-hidden="true">❄️</span>
                                Frozen Tasks
                            </span>
                            <span className="text-[10px] leading-none font-mono tabular-nums text-[#848484] dark:text-[#a0a0a0]">{frozenQueued.length}</span>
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
                        <div className="sticky top-0 z-[2] flex items-center justify-between px-3 py-1 border-b backdrop-blur-md backdrop-saturate-150 bg-white/[0.94] dark:bg-[#1e1e1e]/[0.94] border-[#e0e0e0]/80 dark:border-[#3c3c3c]/80">
                            <span className="inline-flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-[#848484] dark:text-[#a0a0a0]">
                                🔍 Search Results
                            </span>
                            <span className="text-[10px] leading-none font-mono tabular-nums text-[#848484] dark:text-[#a0a0a0]">
                                {searchResults!.length}{searchTotal != null && searchTotal > searchResults!.length ? ` of ${searchTotal}` : ''}
                            </span>
                        </div>
                        {searchQuery.length === 1 && (
                            <div className="text-[10px] text-[#848484] dark:text-[#bbb] italic px-3 py-1" data-testid="search-min-chars-hint">
                                Type 2+ characters to search all conversations
                            </div>
                        )}
                        {searchResults!.length === 0 && !searchLoading && (
                            <div className="text-[10px] text-[#848484] dark:text-[#bbb] px-3 py-1" data-testid="search-no-results">
                                No matching conversations found
                            </div>
                        )}
                        <div className="flex flex-col">
                            {searchResults!.map(task => (
                                <React.Fragment key={task.id}>
                                    {renderChatListRow(task, searchResults!, { dataTestid: 'search-result-item' })}
                                    {task._searchSnippet && (
                                        <div
                                            className="px-3 pb-1 -mt-px text-[10px] truncate text-[#848484] dark:text-[#bbb] [&_mark]:bg-yellow-200 [&_mark]:dark:bg-yellow-700/50 [&_mark]:text-inherit [&_mark]:rounded-sm [&_mark]:px-px"
                                            data-testid="search-snippet"
                                            dangerouslySetInnerHTML={{ __html: task._searchSnippet }}
                                        />
                                    )}
                                </React.Fragment>
                            ))}
                        </div>
                        {searchHasMore && onLoadMoreSearchResults && (
                            <div className="px-4 py-2">
                                <button
                                    onClick={onLoadMoreSearchResults}
                                    disabled={searchLoadingMore}
                                    className="w-full text-xs text-[#848484] dark:text-[#858585] hover:text-[#3c3c3c] dark:hover:text-[#cccccc] disabled:opacity-50 disabled:cursor-not-allowed py-1"
                                    data-testid="search-load-more-btn"
                                >
                                    {searchLoadingMore ? 'Loading…' : 'Load more results'}
                                </button>
                            </div>
                        )}
                    </div>
                ) : (
                    /* ── Normal history view (pinned + unpinned + archived + load more) ── */
                    <>
                {(pinnedActivityEntries.length > 0 || pinnedRunningCount > 0) && (
                    <div data-section="pinned" className="-mx-2 md:-mx-4">
                        <div className="sticky top-0 z-[2] flex flex-wrap items-center gap-1.5 px-3 py-1 border-b backdrop-blur-md backdrop-saturate-150 bg-white/[0.94] dark:bg-[#1e1e1e]/[0.94] border-[#e0e0e0]/80 dark:border-[#3c3c3c]/80">
                            <button
                                type="button"
                                className="flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-[#848484] dark:text-[#a0a0a0] hover:text-[#0078d4] dark:hover:text-[#3794ff] transition-colors"
                                onClick={() => setShowPinned(!showPinned)}
                                data-testid="pinned-chats-section-toggle"
                                aria-expanded={showPinned}
                            >
                                <span className="text-[10px]">{showPinned ? '▼' : '▶'}</span>
                                <span className="w-[5px] h-[5px] rounded-full bg-[#0078d4] dark:bg-[#3794ff]" aria-hidden="true" />
                                Pinned
                                {unseenProcessIds && (() => {
                                    const count = pinnedActivityEntries.filter(entry => entryHasUnseen(entry, unseenProcessIds)).length;
                                    return count > 0 ? (
                                        <span className="ml-1 text-[9px] bg-[#0078d4] text-white px-1.5 py-px rounded-full" data-testid="unseen-pinned-count-badge">{count}</span>
                                    ) : null;
                                })()}
                            </button>
                            <span className="ml-auto text-[10px] leading-none font-mono tabular-nums text-[#848484] dark:text-[#a0a0a0]">{pinnedActivityEntries.length + pinnedRunningCount}</span>
                            {onMarkAllRead && unseenProcessIds && pinnedActivityEntries.some(entry => entryHasUnseen(entry, unseenProcessIds)) && (
                                <button
                                    className="text-[10px] text-[#0078d4] dark:text-[#3794ff] hover:underline transition-colors"
                                    onClick={() => onMarkAllRead(pinnedActivityMarkReadTasks)}
                                    data-testid="mark-all-read-pinned-btn"
                                >
                                    Mark all read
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
                        <div className="sticky top-0 z-[2] flex flex-wrap items-center gap-1.5 px-3 py-1 border-b backdrop-blur-md backdrop-saturate-150 bg-white/[0.94] dark:bg-[#1e1e1e]/[0.94] border-[#e0e0e0]/80 dark:border-[#3c3c3c]/80">
                            <button
                                type="button"
                                className="flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-[#848484] dark:text-[#a0a0a0] hover:text-[#0078d4] dark:hover:text-[#3794ff] transition-colors"
                                onClick={() => { setShowHistory(!showHistory); setSelectedHistoryIds(new Set()); setAnchorHistoryId(null); }}
                                aria-expanded={showHistory}
                            >
                                <span className="text-[10px]">{showHistory ? '▼' : '▶'}</span>
                                Completed Tasks
                                {unseenProcessIds && (() => {
                                    const count = activityCompletedEntries.filter(entry => entryHasUnseen(entry, unseenProcessIds)).length;
                                    return count > 0 ? (
                                        <span className="ml-1 text-[9px] bg-[#0078d4] text-white px-1.5 py-px rounded-full" data-testid="unseen-count-badge">{count}</span>
                                    ) : null;
                                })()}
                            </button>
                            <span className="ml-auto text-[10px] leading-none font-mono tabular-nums text-[#848484] dark:text-[#a0a0a0]">{activityCompletedEntries.length}</span>
                            {onMarkAllRead && unseenProcessIds && activityCompletedEntries.some(entry => entryHasUnseen(entry, unseenProcessIds)) && (
                                <button
                                    className="text-[10px] text-[#0078d4] dark:text-[#3794ff] hover:underline transition-colors"
                                    onClick={() => onMarkAllRead(activityCompletedMarkReadTasks)}
                                    data-testid="mark-all-read-btn"
                                >
                                    Mark all read
                                </button>
                            )}
                            {selectedHistoryIds.size >= 2 && (
                                <span className="inline-flex items-center gap-1 text-[10px] bg-[#0078d4]/15 text-[#0078d4] dark:bg-[#3794ff]/15 dark:text-[#3794ff] px-2 py-0.5 rounded-full" data-testid="selection-count-pill">
                                    {selectedHistoryIds.size} selected
                                    <button className="leading-none hover:text-red-500" onClick={() => { setSelectedHistoryIds(new Set()); setAnchorHistoryId(null); }} data-testid="selection-clear-btn">✕</button>
                                </span>
                            )}
                        </div>
                        {showHistory && (
                            <div className="flex flex-col">
                                {(() => {
                                    const renderEntry = (entry: any) => {
                                        if (entry.kind === 'for-each-run') {
                                            return renderForEachRunGroup(entry, activityRangeRows);
                                        }
                                        if (entry.kind === 'map-reduce-run') {
                                            return renderMapReduceRunGroup(entry, activityRangeRows);
                                        }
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
                                                        isDense={isDense}
                                                    />
                                                    {expanded && (
                                                        <div
                                                            className="flex flex-col ml-3 pl-2 border-l border-[#e0e0e0] dark:border-[#3c3c3c]"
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
                                        { id: 'today' as const, label: 'Today', items: dateBucketedHistory.today },
                                        { id: 'week' as const, label: 'This week', items: dateBucketedHistory.week },
                                        { id: 'older' as const, label: 'Older', items: dateBucketedHistory.older },
                                    ].filter(s => s.items.length > 0);
                                    return dateSections.map(section => (
                                        <div key={section.id} data-section={`completed-${section.id}`}>
                                            <div className="px-3 pt-1 pb-0.5 flex items-center justify-between text-[10px] leading-none font-mono uppercase tracking-[0.1em] text-[#848484] dark:text-[#a0a0a0]">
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
            {(visibleFilteredArchived.length > 0 || archivedSpawnedTreeGroups.length > 0) && (
                <div data-section="archived" className="-mx-2 md:-mx-4">
                    <div className="sticky top-0 z-[2] flex flex-wrap items-center gap-1.5 px-3 py-1 border-b backdrop-blur-md backdrop-saturate-150 bg-white/[0.94] dark:bg-[#1e1e1e]/[0.94] border-[#e0e0e0]/80 dark:border-[#3c3c3c]/80">
                        <button
                            type="button"
                            className="flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-[#848484] dark:text-[#a0a0a0] hover:text-[#0078d4] dark:hover:text-[#3794ff] transition-colors"
                            onClick={() => setShowArchived(!showArchived)}
                            data-testid="archived-chats-section-toggle"
                            aria-expanded={showArchived}
                        >
                            <span className="text-[10px]">{showArchived ? '▼' : '▶'}</span>
                            📦 Archived
                            {unseenProcessIds && (() => {
                                const count = visibleFilteredArchived.filter(t => unseenProcessIds.has(t.id)).length;
                                return count > 0 ? (
                                    <span className="ml-1 text-[9px] bg-[#0078d4] text-white px-1.5 py-px rounded-full" data-testid="unseen-archived-count-badge">{count}</span>
                                ) : null;
                            })()}
                        </button>
                        <span className="ml-auto text-[10px] leading-none font-mono tabular-nums text-[#848484] dark:text-[#a0a0a0]">{visibleFilteredArchived.length + archivedSpawnedTreeGroups.length}</span>
                        {onMarkAllRead && unseenProcessIds && visibleFilteredArchived.some(t => unseenProcessIds.has(t.id)) && (
                            <button
                                className="text-[10px] text-[#0078d4] dark:text-[#3794ff] hover:underline transition-colors"
                            onClick={() => onMarkAllRead(visibleFilteredArchived)}
                                data-testid="mark-all-read-archived-btn"
                            >
                                Mark all read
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
                        className="w-full text-xs text-[#848484] dark:text-[#858585] hover:text-[#3c3c3c] dark:hover:text-[#cccccc] disabled:opacity-50 disabled:cursor-not-allowed py-1"
                        data-testid="activity-load-more-btn"
                    >
                        {loadingMore ? 'Loading…' : 'Load more'}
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
        {nativeCliSessionsEnabled && workspaceId && importCopilotOpen && (
            <ImportCopilotChatDialog
                open={importCopilotOpen}
                onClose={() => setImportCopilotOpen(false)}
                workspaceId={workspaceId}
                onImported={handleCopilotChatImported}
            />
        )}
        <SummarizeChatDialog
            open={summarizeDialogOpen}
            chatCount={summarizeDialogIds.length}
            onClose={() => setSummarizeDialogOpen(false)}
            onConfirm={async (userPrompt) => {
                const data = await cloneClient.queue.summarize({
                    processIds: summarizeDialogIds,
                    workspaceId,
                    userPrompt: userPrompt || undefined,
                    ...(isCommitChatLensEnabled()
                        ? { lensChat: { inherited: true, source: 'features.commitChatLens' } as const }
                        : {}),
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
                aria-label="New chat"
            >
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                    <path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"/>
                </svg>
            </button>
        )}
    </>
    );
}
