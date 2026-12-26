/** One row of the chat list. */

import React, { useCallback, useContext } from 'react';
import { cn } from '../../../ui';
import { formatRelativeTime, statusLabel } from '../../../utils/format';
import { BotManagementBadge } from '../BotManagementBadge';
import type { BotControlPresentation, ChatFolder } from '@plusplusoneplusplus/coc-shared/coc';
import { getDraft } from './useDraftStore';
import { useChatPrefs } from '../../../contexts/ChatPreferencesContext';
import { usePopOut } from '../../../contexts/PopOutContext';
import { ToastContext } from '../../../contexts/ToastContext';
import { isDesktopShell } from '../../../hooks/ui/useDesktopShell';
import { openChatPopOut } from './useChatWindowActions';
import { SwipeableHistoryItem } from '../SwipeableHistoryItem';
import { ChatFolderChip } from '../ChatFolderSection';
import { resolveEntryFolderId, type GroupFolderIndex } from '../chat-folder-tree';
import type { GroupFolderTarget } from '../group-folder-key';
import { useAllCrons } from './useAllCrons';
import { CronIcon } from '../icons/CronIcon';
import { getTaskChatProvider } from '../ProviderBadge';
import { CHAT_ROW_LAYOUT_CLASSES, CHAT_ROW_SELECTED_CLASSES, getChatRowDotClasses, getChatRowModeBadgeClasses } from '../chat-row-style';
import { normalizeChatMode } from '../../../repos/modeConfig';
import { getSessionCategory } from '../task-type-filter';
import { getChatRowTitle } from '../chatRowHelpers';
import { createSessionContextDragPayload } from '../sessionContextDrag';
import { CHAT_MODE_LABELS, SESSION_CATEGORY_LABELS, formatFrozenRemaining, getTaskModeKey, getTaskModeLabel, isRalphTask } from '../chat-list-task-utils';
import type { HistoryRangeInput } from '../chat-list-history-range';
import { tr } from '../../../../i18n';
import type { ChatListPaneProps } from '../ChatListPane';
import type { ChatListRowDrag } from './useChatListRowDrag';
import type { ChatListSelection } from './useChatListSelection';

interface UseChatListRowOptions extends Pick<ChatListPaneProps,
    'running' | 'unseenProcessIds' | 'awaitingInputProcessIds' | 'isAutopilotPaused' | 'workspaceId' | 'quotaRoutingTarget' | 'isMobile' | 'onSelectTask'> {
    drag: ChatListRowDrag;
    selection: ChatListSelection;
    prefs: ReturnType<typeof useChatPrefs>;
    selectedHistoryIds: Set<string>;
    isSelected: (taskId: string) => boolean;
    folderSearchQuery: string;
    foldersById: ReadonlyMap<string, ChatFolder>;
    folderIdByProcess: ReadonlyMap<string, string>;
    groupFolderIndex: GroupFolderIndex;
    botControlSnapshots: { scope: string; controls: Map<string, { original: unknown; current?: BotControlPresentation }> };
    botControlScope: string;
    showFullBotBadge: boolean;
    cronEnabled: boolean;
    cronStateByProcess: ReturnType<typeof useAllCrons>['cronStateByProcess'];
    setRenameTarget: (target: { taskId: string; title: string }) => void;
}

export function useChatListRow({
    running, unseenProcessIds, awaitingInputProcessIds, isAutopilotPaused, workspaceId, quotaRoutingTarget, isMobile, onSelectTask,
    drag, selection, prefs, selectedHistoryIds, isSelected, folderSearchQuery, foldersById, folderIdByProcess, groupFolderIndex,
    botControlSnapshots, botControlScope, showFullBotBadge, cronEnabled, cronStateByProcess, setRenameTarget,
}: UseChatListRowOptions) {
    // Desktop-only double-click → pop-out. The per-row useChatWindowActions hook can't be called while rows render,
    // so grab markPoppedOut + addToast once here and call the shared openChatPopOut helper directly.
    const { markPoppedOut } = usePopOut();
    const toastCtx = useContext(ToastContext);
    const { pinnedChatIds, archivedChatIds, pinChat: onPinChat, unpinChat: onUnpinChat, archiveChat: onArchiveChat, unarchiveChat: onUnarchiveChat } = prefs;
    const { handleChatRowDragStart, handleChatRowDragEnd } = drag;
    const { historyLongPress, historyLongPressTaskRef, handleHistoryItemClick, handleTaskContextMenu } = selection;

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
        // A filed row still appears in Running / Queued when it is active — it is never hidden from those sections —
        // so it carries a folder-name chip to say where it lives. Search results carry one for the same reason: the
        // tree flattens while a query is active, so the chip is the only thing left saying where a result lives. Rows
        // rendered *inside* a folder need no chip, and an unfiled row gets none rather than one reading "Unfiled".
        const rowFolder = !options?.isGroupChild && !options?.insideFolder && (isRunning || isQueued || !!folderSearchQuery)
            ? foldersById.get(resolveEntryFolderId(task, folderIdByProcess, groupFolderIndex) ?? '')
            : undefined;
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
            : task.type === 'run-script' ? tr('chat.script') : tr('chat.workflow');

        // Display title for the sidebar row. Priority (per rename feature):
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
        const rowTitle = isAwaitingInput ? tr('chat.titleTextWaitingForYourInput', { titleText }) : titleText;
        const sessionContextPayload = createSessionContextDragPayload(task, {
            activeWorkspaceId: workspaceId,
            idSource: task.processId || (!isRunning && !isQueued) ? 'process' : 'queue-task',
        });
        /** Whether this row may also carry a folder-move payload. */
        const folderFilable = !isQueued && !!workspaceId;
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
                        isHistorySelected && 'bg-accent/10 dark:bg-accent-dark/10 outline outline-1 outline-accent/40 dark:outline-accent-dark/40',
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
                    title={sessionContextPayload ? tr('chat.rowTitleDragToAttachAsSession', { rowTitle }) : rowTitle}
                >
                    {options?.leadingElement ?? (
                        <span className={dotClasses} aria-label={tr('chat.statusValue', { value: isAwaitingInput ? tr('chat.awaitingInput') : isRunning ? tr('chat.running') : isFailed ? tr('chat.failed') : isQueued ? tr('chat.queued') : tr('chat.done') })} />
                    )}
                    <span className={modeBadgeClasses} title={modeTitle}>{modeLabel}</span>
                    <span className="min-w-0 flex items-center gap-1 overflow-hidden">
                        {isHistorySelected && (
                            <span className="shrink-0 text-accent dark:text-accent-dark text-[10px]" data-testid="selection-checkbox">☑</span>
                        )}
                        {isUnseen && (
                            <span className="shrink-0 w-1.5 h-1.5 rounded-full bg-accent dark:bg-accent-dark" data-testid="unseen-dot" />
                        )}
                        {isPinned && !isQueued && (
                            <span className="shrink-0 text-[10px] text-amber-500 dark:text-amber-400" title={tr('chat.pinned')} aria-hidden="true">📌</span>
                        )}
                        {isFrozen && (
                            frozenRemaining
                                ? <span className="shrink-0 text-[10px] text-ink-faint" title={tr('chat.frozenFrozenRemaining', { frozenRemaining })}>❄️ {frozenRemaining}</span>
                                : <span className="shrink-0 text-[10px] text-ink-faint" title={tr('chat.frozen')} aria-hidden="true">❄️</span>
                        )}
                        <span
                            className={cn('chat-title truncate text-ink dark:text-ink-dark cursor-text select-none', isUnseen && 'font-semibold', isFailed && 'text-red-700 dark:text-red-400', isFrozen && 'text-ink-faint')}
                            title={isDesktopShell() ? tr('chat.doubleClickToOpenInA') : tr('chat.doubleClickToRename')}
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
                        {isHeld && (
                            <span className="shrink-0 text-[10px] text-amber-600 dark:text-amber-400 font-medium" data-testid="held-badge">{tr('chat.held')}</span>
                        )}
                        {isAdmitted && (
                            <span className="shrink-0 text-[10px] text-green-600 dark:text-green-400 font-medium" data-testid="admitted-badge">{tr('chat.scheduled')}</span>
                        )}
                        {hasDraft && (
                            <span className="shrink-0 text-[10px] text-ink-faint" title={tr('chat.unsentDraft')} data-testid="draft-badge">✏️</span>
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
                                    title={state === 'active' ? tr('chat.hasActiveCrons') : tr('chat.hasPausedCrons')}
                                    data-testid="cron-indicator"
                                >
                                    <CronIcon className="w-3.5 h-3.5" />
                                </span>
                            );
                        })()}
                    </span>
                    {/* The folder chip and the time/hover-actions share ONE grid child: the row template has exactly
                        four columns, so rendering the chip as a fifth direct child would auto-place the time span onto
                        an implicit second grid row at column 1 — outside the fixed-height row box. */}
                    <span className="flex items-center gap-2">
                        {rowFolder && <ChatFolderChip name={rowFolder.name} color={rowFolder.color} />}
                        <span className={cn('flex items-center gap-1', isAwaitingInput ? 'text-amber-700 dark:text-amber-300 font-medium' : 'text-ink-faint dark:text-ink-dark-faint')}>
                            <span className="chat-row-when text-[10.5px] font-mono tabular-nums whitespace-nowrap group-hover:hidden">
                                {isRunning ? (
                                    isAwaitingInput ? (
                                        <span className="inline-flex items-center gap-1" data-testid="awaiting-input-indicator">
                                            <span className="inline-block w-1.5 h-1.5 rounded-full bg-amber-500 dark:bg-amber-400" />
                                            {tr('chat.needsInput')}
                                        </span>
                                    ) : (
                                        <span className="inline-flex items-center gap-1" data-testid="thinking-indicator">
                                            <span className="inline-block w-1.5 h-1.5 rounded-full bg-accent dark:bg-accent-dark animate-pulse" />
                                            {statusLabel('running', task.type)}
                                        </span>
                                    )
                                ) : timeText}
                            </span>
                            <span className="chat-row-actions hidden group-hover:flex items-center gap-0">
                                {!isQueued && (
                                    <button
                                        type="button"
                                        className="h-5 w-5 grid place-items-center rounded text-ink-faint hover:text-ink dark:hover:text-ink-dark hover:bg-[#ececec] dark:hover:bg-[#2f2f30]"
                                        title={isPinned ? tr('chat.unpin') : tr('chat.pin')}
                                        aria-label={isPinned ? tr('chat.unpinChat') : tr('chat.pinChat')}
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
                                        className="h-5 w-5 grid place-items-center rounded text-ink-faint hover:text-ink dark:hover:text-ink-dark hover:bg-[#ececec] dark:hover:bg-[#2f2f30]"
                                        title={isArchived ? tr('chat.unarchive') : tr('common.archive')}
                                        aria-label={isArchived ? tr('chat.unarchiveChat') : tr('chat.archiveChat')}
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
                                    className="h-5 w-5 grid place-items-center rounded text-ink-faint hover:text-ink dark:hover:text-ink-dark hover:bg-[#ececec] dark:hover:bg-[#2f2f30]"
                                    title={tr('common.more')}
                                    aria-label={tr('chat.moreActions')}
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
        handleChatRowDragStart,
        handleChatRowDragEnd,
        onSelectTask,
        historyLongPress,
        workspaceId,
        botControlSnapshots,
        botControlScope,
        showFullBotBadge,
    ]);

    return renderChatListRow;
}

export type RenderChatListRow = ReturnType<typeof useChatListRow>;
