import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type UIEvent } from 'react';
import { flushSync } from 'react-dom';
import { getUserTurnReaction } from './conversation/reactions';
import { emptyReplyDisplay } from './conversation/emptyReply';
import { latestChecklist } from './conversation/checklist';
import { ChecklistCard } from './conversation/ChecklistCard';
import { Spinner } from '../../ui';
import { ConversationTurnBubble } from './conversation/ConversationTurnBubble';
import { PROMPT_NOT_DELIVERED_REASON } from '@plusplusoneplusplus/coc-shared/coc';
import { projectSteeringSections } from './conversation/steeringSections';
import { orchestratorRuns, steeredThreadResults } from './conversation/relayMessages';
import { OrchestratorRunRow } from './conversation/RelayRow';
import { CompactionBubble, CompactionErrorNote } from './CompactionBubble';
import { DateDivider, dateDividerFor } from './conversation/DateDivider';
import { UnreadDivider, useUnreadDivider } from './conversation/UnreadDivider';
import { AwaySummaryCard, useAwayWindow } from './conversation/AwaySummaryCard';
import { buildAwaySummary } from './conversation/awaySummary';
import { CompactionDivider, isCompactionResultTurn } from './conversation/CompactionDivider';
import { ChatUnreadTurnProvider } from './conversation/tool-calls/ProjectInstructionsLine';
import { shouldInjectStreamingPlaceholder } from './streaming-placeholder';
import { PreviousMessageButton } from './conversation/PreviousMessageButton';
import { useMessageNavigation } from './hooks/useMessageNavigation';
import { useConversationSearchHighlight } from './hooks/useConversationSearchHighlight';
import { PendingTaskInfoPanel } from '../../queue/PendingTaskInfoPanel';
import { cn } from '../../ui/cn';
import { KustoEmbedGroupProvider } from '../../shared/KustoEmbedGroup';
import { ReportedCanvasOwnersContext, reportedCanvasOwners } from '../../shared/reportedCanvasOwners';
import { scanTurnsForArtifacts } from '../../utils/conversationScan';
import { QueuedFollowUps } from './QueuedBubble';
import { BackgroundTasksIndicator } from './BackgroundTasksIndicator';
import { StreamStallNote } from './StreamStallNote';
import { AskUserInline } from './AskUserInline';
import { BrowserNavigationPrompts } from '../../shared/file-path/BrowserNavigationApprovalCard';
import { McpOAuthPrompts } from './McpOAuthPrompt';
import type { useChatMcpOAuthPrompts } from './hooks/useChatMcpOAuthPrompts';
import type { ClientConversationTurn } from '../../types/dashboard';
import type { QueuedMessage } from '../../utils/chatUtils';
import type { BackgroundTasksState, AskUserBatch } from './hooks/useChatSSE';
import { MODE_ICONS, MODE_TEXT_COLORS, normalizeChatMode } from '../../repos/modeConfig';
import type { ChatMode } from '../../repos/modeConfig';
import { getProviderLabel, type ChatProvider } from './ProviderBadge';
import type { ClientSideNote, QuickAskSelection } from './quick-ask/types';
import { scrollToTurnElement, type useChatHistoryPaging } from './hooks/useChatHistoryPaging';
import { isBottomPinned, releaseBottomPin } from './hooks/useStickToBottom';
import { turnMatchesReference, type TurnReference } from './conversation/turnReference';
import { tr } from '../../../i18n';
import { Tr } from '../../../i18n/Tr';

export const INTERRUPTED_TURN_CONTINUE_MESSAGE = 'Please continue from where the last response was interrupted.';
export const INTERRUPTED_TURN_RETRY_MESSAGE = 'The previous response was interrupted by a temporary authorization/session error. Please retry the prior request and continue.';

const RETRYABLE_INTERRUPTION_REASON_PATTERN = /\b(auth(?:entication|orization)?|authori[sz](?:ation|ed)?|login|session|provider|network|connection|temporar(?:y|ily)|unavailable|econnreset|econnrefused|eai_again|etimedout)\b/i;

export function buildInterruptedTurnFollowUpMessage(reason?: string | null): string {
    if (reason && RETRYABLE_INTERRUPTION_REASON_PATTERN.test(reason)) {
        return INTERRUPTED_TURN_RETRY_MESSAGE;
    }
    return INTERRUPTED_TURN_CONTINUE_MESSAGE;
}

/**
 * The user message a "not delivered" turn answers: the nearest earlier user
 * turn. Retry sends it again as it was, since the agent never received it.
 */
export function undeliveredUserMessage(turns: ClientConversationTurn[], turn: ClientConversationTurn): string | undefined {
    if (turn.interruptionReason !== PROMPT_NOT_DELIVERED_REASON || turn.turnIndex === undefined) return undefined;
    const user = [...turns].reverse().find(candidate => candidate.role === 'user' && !candidate.deletedAt
        && candidate.turnIndex !== undefined && candidate.turnIndex < turn.turnIndex!);
    const content = user?.content?.trim();
    return content || undefined;
}

export function hasProviderSegmentBoundary(
    turns: ClientConversationTurn[],
    assistantIndex: number,
): boolean {
    const current = turns[assistantIndex];
    if (current?.role !== 'assistant' || !current.provider) return false;

    for (let i = assistantIndex - 1; i >= 0; i--) {
        const previous = turns[i];
        if (previous.role !== 'assistant') continue;
        if (current.segmentId && previous.segmentId) {
            return current.segmentId !== previous.segmentId;
        }
        return Boolean(previous.provider && previous.provider !== current.provider);
    }
    return false;
}

/**
 * The model a user turn switched to, or undefined when it kept the selection.
 *
 * An assistant turn's `model` is what the provider reported running, which is often a resolved name for an alias or
 * `auto`. So compare with the previous user turn's selection, not the last reply's reported model. Only when the
 * previous user turn ran on the default (no selection) does the nearest reported model stand in for it.
 */
export function modelSwitchTarget(
    turns: ClientConversationTurn[],
    index: number,
): string | undefined {
    const current = turns[index];
    if (current?.role !== 'user' || !current.model || index === 0) return undefined;

    const previousUser = turns.slice(0, index).reverse().find(turn => turn.role === 'user');
    // Previous message used the default: fall back to the nearest recorded model.
    const previous = previousUser?.model
        ?? turns.slice(0, index).reverse().find(turn => turn.model)?.model;
    return previous === current.model ? undefined : current.model;
}

function compareConversationTurns(a: ClientConversationTurn, b: ClientConversationTurn): number {
    const ai = a.turnIndex;
    const bi = b.turnIndex;
    if (ai == null && bi == null) return 0;
    if (ai == null) return 1;
    if (bi == null) return -1;
    return ai - bi;
}

export interface ConversationAreaProps {
    loading: boolean;
    error: string | null;
    turns: ClientConversationTurn[];
    pendingQueue: QueuedMessage[];
    backgroundTasks?: BackgroundTasksState | null;
    /** Stops the chat, ending its background tasks (shown while only they run). */
    onStopBackgroundTasks?: () => void;
    /** Minutes a running reply has had no new output (null/undefined while it is moving). */
    streamStallMinutes?: number | null;
    /** Pending ask-user question batch from the AI, if any. */
    pendingAskUserBatch?: AskUserBatch | null;
    /** Called when the user answers or skips the pending question batch. */
    onAskUserAnswered?: () => void;
    /** Owning workspace, so an ask_user reply routes to the chat's clone. */
    workspaceId?: string;
    sourceSelectionId?: string;
    sourceBaseUrl?: string;
    /** Resolved server/workspace owner, including remote endpoint identity. */
    conversationOwnerKey?: string;
    isScrolledUp: boolean;
    scrollRef: React.RefObject<HTMLDivElement>;
    /** Ref attached to the inner turns container (for minimap navigation) */
    turnsContainerRef?: React.RefObject<HTMLDivElement>;
    onScrollToBottom: () => void;
    isPending: boolean;
    task: any;
    fullTask: any;
    onCancel: () => void;
    onMoveToTop: () => void;
    variant: 'inline' | 'floating';
    taskId: string;
    wsId?: string;
    /** Whether selection mode is active. */
    isSelecting?: boolean;
    /** Set of selected turn indices (used when isSelecting is true). */
    selectedTurns?: Set<number>;
    /** Click handler for turn selection (Ctrl/Shift+Click). */
    onTurnClick?: (index: number, event: React.MouseEvent) => void;
    /** Called to copy the selected turns as HTML snapshot. */
    onCopySelected?: () => void;
    /** Called to exit selection mode. */
    onCancelSelection?: () => void;
    /** Called when user selects "Attach as context" from a bubble's context menu. */
    onAttachContext?: (turnIndex: number, role: 'user' | 'assistant', snippet: string) => void;
    /** Send a reply to selected assistant text as a normal message in this chat; omit when the chat can't send. */
    onReplyToSelection?: (selectedText: string, reply: string) => void;
    /** Called when user pins/unpins a turn via context menu. */
    onPinTurn?: (turnIndex: number, pinned: boolean) => void;
    /** Called when user archives/unarchives a turn via context menu. */
    onArchiveTurn?: (turnIndex: number, archived: boolean) => void;
    /** Called when user rewinds the conversation to a user turn via context menu. */
    onRewindTurn?: (turnIndex: number) => void;
    /** Called when user clicks the "Edit message" pencil on a user turn. */
    onEditTurn?: (turnIndex: number) => void;
    /** When set, the "Edit message" pencil is rendered disabled with this tooltip. */
    editTurnDisabledReason?: string;
    /**
     * Renders the in-bubble edit editor for a turn, or returns nothing when that turn is not being edited. Kept as a
     * render prop so the composer-grade editor's dependencies (skills, mention sources, send settings) stay in
     * ChatDetail instead of leaking into every bubble.
     */
    renderInlineTurnEditor?: (turnIndex: number) => React.ReactNode;
    /** Process ID — needed for NoteEditCard undo API call. */
    processId?: string;
    /** Path of the note currently open in the editor. */
    openNotePath?: string;
    /**
     * Process type (e.g. `'run-script'`, `'chat'`) — propagated to ConversationTurnBubble so it can render script
     * output as a styled terminal block instead of plain markdown.
     */
    processType?: string;
    /** Called when the user cancels a queued/pending follow-up message. */
    onCancelPendingMessage?: (messageId: string) => void;
    /** Process-level failure reason (from `processDetails.error`). */
    processError?: string | null;
    unavailableModel?: string;
    /** Optional handle to the chat follow-up input. */
    inputRef?: React.RefObject<{ focus: () => void } | null> | null;
    /** Sends a generated raw follow-up for interrupted assistant turns. Falls back to focusing input when omitted. */
    onSendInterruptedTurnFollowUp?: (message: string) => void;
    /** Authentication requests owned by this exact chat/server. */
    mcpOAuth?: ReturnType<typeof useChatMcpOAuthPrompts>;
    /** AI provider that owns this conversation. */
    provider?: ChatProvider;
    /**
     * Real provider of this conversation, forwarded to {@link ConversationTurnBubble} purely to shape the "Rewind to
     * here" action. Separate from `provider` because that value is a display / model-picker provider the caller may
     * have collapsed onto the user's default. Falls back to `provider` in the bubble when omitted.
     */
    rewindProvider?: ChatProvider;
    /** Authoritative provider segment that may be rewound natively. */
    activeProviderSegment?: {
        provider: ChatProvider;
        segmentId: string;
        firstTurnIndex: number;
    };
    /**
     * Quick Ask side-notes for this process (persisted + optimistic). Forwarded
     * to {@link ConversationTurnBubble}; only rendered on assistant turns.
     */
    sidenotes?: ClientSideNote[];
    /** Run a Quick Ask lookup for a captured selection. */
    onCreateSidenote?: (selection: QuickAskSelection, question?: string) => void;
    /** Retry a failed Quick Ask lookup. */
    onRetrySidenote?: (id: string) => void;
    /** Delete a Quick Ask side-note. */
    onDeleteSidenote?: (id: string) => void;
    /** Copy a side-note's answer to the clipboard. */
    onCopySidenote?: (note: ClientSideNote, text?: string) => void;
    onFollowUpSidenote?: (id: string, question: string) => void;
    onRetrySidenoteTurn?: (id: string, turnIndex: number) => void;
    /** Additional cards that should remain reachable via the main conversation scroll area. */
    postConversationContent?: ReactNode;
    /** "Restart with…" control shown on the failure card and interrupted-turn banner. */
    restartAction?: ReactNode;
    /** The chat waits out a provider usage limit: its banner replaces the error text, the partial notice and the red box. */
    waitingOnUsageLimit?: boolean;
    /**
     * True while a `/compact` action is running for this conversation. Renders a synthetic, user-message-style
     * "Compacting context…" bubble near the bottom and suppresses the normal empty assistant streaming placeholder
     * that a `running` status would otherwise trigger. The bubble is a pure client render — never persisted as a
     * turn, never replayed into model history.
     */
    isCompacting?: boolean;
    compactionQueued?: boolean;
    onCancelCompaction?: () => void;
    compactionError?: string;
    /** Hides the failed-compaction note. */
    onDismissCompactionError?: () => void;
    /** Custom instructions typed after the `/compact` token, surfaced in the compacting bubble. */
    compactInstructions?: string;
    /**
     * Active chat-list search query. While non-empty, every occurrence across the rendered turns is highlighted and
     * the first is scrolled into view; clearing it (empty/undefined) tears the highlight down.
     */
    searchHighlightQuery?: string;
    historyPaging?: ReturnType<typeof useChatHistoryPaging>;
}

/**
 * The conversation scroller never scrolls sideways: wide content (tables, code) scrolls inside its own box, and the
 * column stays at scrollLeft 0 even if focus or a text-selection drag nudges it (pinScrollLeft).
 */
export function conversationScrollClass(variant?: string): string {
    // `relative` makes the scroller the containing block of absolutely positioned content inside it (sr-only labels
    // in the checklist card, popovers). Without it they anchored to the outer region and made it scrollable, so the
    // chat could be scrolled past its end into blank space.
    return cn('relative flex-1 min-h-0 overflow-y-auto overflow-x-hidden h-full space-y-3 min-w-0', variant === 'floating' ? 'p-2' : 'p-4');
}

/** Keeps the conversation column from ever scrolling horizontally. */
export function pinScrollLeft(event: UIEvent<HTMLElement>): void {
    if (event.currentTarget.scrollLeft !== 0) event.currentTarget.scrollLeft = 0;
}

export function ConversationArea({
    loading,
    error,
    turns,
    pendingQueue,
    backgroundTasks,
    onStopBackgroundTasks,
    streamStallMinutes,
    pendingAskUserBatch,
    onAskUserAnswered,
    workspaceId,
    sourceSelectionId,
    sourceBaseUrl,
    conversationOwnerKey,
    isScrolledUp,
    scrollRef,
    turnsContainerRef,
    onScrollToBottom,
    isPending,
    task,
    fullTask,
    onCancel,
    onMoveToTop,
    variant,
    taskId,
    wsId,
    isSelecting,
    selectedTurns,
    onTurnClick,
    onCopySelected,
    onCancelSelection,
    onAttachContext,
    onReplyToSelection,
    onPinTurn,
    onArchiveTurn,
    onRewindTurn,
    onEditTurn,
    editTurnDisabledReason,
    renderInlineTurnEditor,
    processId,
    openNotePath,
    processType,
    onCancelPendingMessage,
    inputRef,
    onSendInterruptedTurnFollowUp,
    mcpOAuth,
    processError,
    unavailableModel,
    provider,
    rewindProvider,
    activeProviderSegment,
    sidenotes,
    onCreateSidenote,
    onRetrySidenote,
    onDeleteSidenote,
    onCopySidenote,
    onFollowUpSidenote,
    onRetrySidenoteTurn,
    postConversationContent,
    restartAction,
    waitingOnUsageLimit,
    isCompacting,
    compactionQueued,
    onCancelCompaction,
    compactionError,
    onDismissCompactionError,
    compactInstructions,
    searchHighlightQuery,
    historyPaging,
}: ConversationAreaProps) {
    const [showArchived, setShowArchived] = useState(false);
    const turnsInOrder = useMemo(() => [...turns].sort(compareConversationTurns), [turns]);
    const recordOwners = useMemo(() => reportedCanvasOwners(turnsInOrder, scanTurnsForArtifacts(turnsInOrder).map(ref => ref.artifactId)), [turnsInOrder]);
    // The AI's progress checklist (update_checklist): the latest list, shown once after the turns.
    const checklist = useMemo(() => latestChecklist(turnsInOrder), [turnsInOrder]);
    const awayWindow = useAwayWindow(taskId ? `${sourceBaseUrl ?? ''}|${taskId}` : undefined);
    const unreadTurnIndex = useUnreadDivider(taskId ? `${sourceBaseUrl ?? ''}|${taskId}` : undefined, turnsInOrder, !loading);
    const [awayExpandedKey, setAwayExpandedKey] = useState<string | null>(null);
    const awayExpanded = !!awayWindow && awayExpandedKey === awayWindow.key;
    // Opened "N messages from orchestrator" rows, by chat and the keys of their messages: a run can grow at both ends.
    const [openRunKeys, setOpenRunKeys] = useState<ReadonlySet<string>>(new Set());
    const containerRef = useRef<HTMLDivElement>(null);
    // Opening a chat with unread messages that start above the viewport lands on the "New" divider instead of the
    // bottom. An explicit target (turnIndex link, search hit) that already took over the scroll wins.
    useEffect(() => {
        const sc = scrollRef.current;
        if (unreadTurnIndex == null || !sc || !isBottomPinned(sc)) return;
        const divider = sc.querySelector<HTMLElement>('[data-testid="unread-divider"]');
        if (!divider) return;
        const offset = divider.getBoundingClientRect().top - sc.getBoundingClientRect().top;
        if (offset >= 0) return;
        releaseBottomPin(sc);
        sc.scrollTop = Math.max(0, sc.scrollTop + offset - 8);
    }, [unreadTurnIndex, scrollRef]);
    const latestTurns = useRef(turns);
    latestTurns.current = turns;
    const navigateToTurn = historyPaging?.navigateToTurn;
    // Quoted references resolve only inside this conversation, by canonical
    // turnIndex, to an earlier turn whose role and text match the quote.
    const goToTurnReference = useCallback(async (reference: TurnReference, fromTurnIndex?: number): Promise<boolean> => {
        if (fromTurnIndex != null && reference.turnIndex >= fromTurnIndex) return false;
        const accept = (turn: ClientConversationTurn) => !turn.deletedAt && turnMatchesReference(turn, reference);
        if (navigateToTurn) return navigateToTurn(reference.turnIndex, accept);
        const turn = latestTurns.current.find(t => t.turnIndex === reference.turnIndex);
        const sc = scrollRef.current;
        return !!turn && accept(turn) && !!sc && scrollToTurnElement(sc, reference.turnIndex);
    }, [navigateToTurn, scrollRef]);
    const { currentTurnIndex, navHintVisible } = useMessageNavigation({
        scrollRef,
        containerRef,
        inputRef,
        hasMore: historyPaging?.history?.hasMore,
        onNavigateToTurn: historyPaging?.navigateToTurn,
    });
    // Highlight the chat-list search query across rendered turns.
    useConversationSearchHighlight({
        query: searchHighlightQuery,
        containerRef: turnsContainerRef,
        turns,
    });
    // Escape key exits selection mode
    useEffect(() => {
        if (!isSelecting) return;
        const handler = (e: KeyboardEvent) => {
            if (e.key === 'Escape') onCancelSelection?.();
        };
        window.addEventListener('keydown', handler);
        return () => window.removeEventListener('keydown', handler);
    }, [isSelecting, onCancelSelection]);

    const toggleRun = (run: { keys: string[]; open: boolean }, row: HTMLElement) => {
        const sc = scrollRef.current;
        // Opened at the end of the chat, following the end would scroll the run's start away.
        if (!run.open && sc) releaseBottomPin(sc);
        flushSync(() => setOpenRunKeys(prev => run.open ? new Set([...prev].filter(k => !run.keys.includes(k))) : new Set(prev).add(run.keys[0])));
        // A row low in the view moves up, so its messages open in view.
        if (!run.open && sc) sc.scrollTop += Math.max(0, row.getBoundingClientRect().top - sc.getBoundingClientRect().top - sc.clientHeight / 3);
    };

    const selectedCount = selectedTurns?.size ?? 0;
    const continueInterruptedTurn = (turn: ClientConversationTurn) => {
        if (onSendInterruptedTurnFollowUp) {
            onSendInterruptedTurnFollowUp(undeliveredUserMessage(turns, turn)
                ?? buildInterruptedTurnFollowUpMessage(turn.interruptionReason));
            return;
        }
        inputRef?.current?.focus();
    };

    return (
        <ChatUnreadTurnProvider value={unreadTurnIndex}>
        <ReportedCanvasOwnersContext.Provider value={recordOwners}>
        {/* overflow-clip, not overflow-x-hidden: hiding one axis turns the other
            into `auto`, which made this wrapper a second scroller around the chat. */}
        <div
            ref={containerRef}
            className="relative flex-1 min-h-0 overflow-clip min-w-0 focus:outline-none"
            tabIndex={-1}
            role="region"
            aria-label={tr('chat.chatConversation')}
            data-current-turn={currentTurnIndex ?? undefined}
        >
            <div
                ref={scrollRef}
                data-testid="activity-chat-conversation"
                className={conversationScrollClass(variant)}
                style={historyPaging ? { overflowAnchor: 'none' } : undefined}
                onScroll={pinScrollLeft}
            >
            {!loading && !isPending && historyPaging?.history && (
                <>
                    <div ref={historyPaging.sentinelRef} data-testid="history-sentinel" style={{ overflowAnchor: 'none' }} />
                    <div role="status" aria-live="polite" data-testid="history-status"
                        className="flex items-center justify-center gap-2 text-xs text-[#848484] dark:text-[#999]"
                        style={{ height: 32, overflowAnchor: 'none' }}>
                        {historyPaging.loading ? <><Spinner size="sm" className="!h-[14px] !w-[14px]" />{tr('chat.loadingEarlierMessages')}</>
                            : historyPaging.error ? <>{tr('chat.couldntLoadEarlierMessages')}</>
                                : null}
                    </div>
                    {historyPaging.target != null && (
                        <div role="status" aria-live="polite" className="animate-pulse text-xs text-[#848484]"
                            data-testid="history-jump-placeholder">{tr('chat.loadingTurnTarget', { target: historyPaging.target })}</div>
                    )}
                    {historyPaging.pinsError && (
                        <div role="status" aria-live="polite" className="flex items-center gap-2 text-xs text-[#848484] dark:text-[#999]">
                            {tr('chat.couldntLoadPinnedMessages')}
                            <button type="button" className="underline hover:text-[#0078d4]" onClick={historyPaging.refreshPins}>{tr('common.retry')}</button>
                        </div>
                    )}
                </>
            )}
                {isPending ? (
                    <PendingTaskInfoPanel key={`${sourceSelectionId}:${sourceBaseUrl}:${workspaceId}:${taskId}`} workspaceId={workspaceId} sourceSelectionId={sourceSelectionId} sourceBaseUrl={sourceBaseUrl} task={fullTask || task} onCancel={onCancel} onMoveToTop={onMoveToTop} />
                ) : loading ? (
                    <div className="flex items-center gap-2 text-[#848484] text-sm">
                        <Spinner size="sm" />{' '}{tr('chat.loadingConversation')}
                    </div>
                ) : turns.length === 0 ? (
                    processError && !waitingOnUsageLimit ? (
                        <div
                            className="flex items-start gap-3 p-3 rounded-lg bg-[#fdf3f3] dark:bg-[#3a1a1a] border border-[#f1707050] dark:border-[#f1707040]"
                            data-testid="process-error-banner"
                            role="alert"
                        >
                            <span className="text-[#d32f2f] dark:text-[#f48771] flex-shrink-0 text-base leading-5">⚠</span>
                            <div className="min-w-0">
                                <div className="text-sm font-semibold text-[#d32f2f] dark:text-[#f48771] mb-1">{tr('chat.taskFailed')}</div>
                                {unavailableModel && <div className="text-sm mb-1">{tr('chat.modelNoLongerAvailableOnCopilot', { model: unavailableModel })}</div>}
                                <pre className="text-xs text-[#1f2328] dark:text-[#cccccc] whitespace-pre-wrap break-words font-mono">{processError}</pre>
{restartAction && <div className="mt-2" data-testid="process-error-restart">{restartAction}</div>}
                            </div>
                        </div>
                    ) : (
                        <div className="text-[#848484] text-sm">{tr('chat.noConversationDataAvailable')}</div>
                    )
                ) : (
                    <KustoEmbedGroupProvider>
                    <div className="space-y-3" ref={turnsContainerRef}>
                        {/* Pinned messages section */}
                        {onPinTurn && (() => {
                            const pinnedTurns = historyPaging ? [
                                ...historyPaging.pins.filter(pin => !turns.some(t => t.turnIndex === pin.turnIndex)),
                                ...turns.filter(t => t.pinnedAt),
                            ].filter(t => !t.deletedAt) : turns.filter(t => t.pinnedAt && !t.deletedAt);
                            if (pinnedTurns.length === 0) return null;
                            return (
                                <details data-pinned-section className="border border-amber-300/30 dark:border-amber-500/20 rounded-lg p-2 mb-2">
                                    <summary className="cursor-pointer text-xs font-semibold text-[#848484] dark:text-[#999] select-none">
                                        {tr('chat.pinnedMessagesCount', { count: pinnedTurns.length })}
                                    </summary>
                                    <div className="mt-2 space-y-2">
                                        {pinnedTurns.sort((a, b) => (b.pinnedAt ?? '').localeCompare(a.pinnedAt ?? '')).map((turn, i) => (
                                            <div key={`pinned-${turn.turnIndex ?? i}`}>
                                            {historyPaging && <button type="button" className="text-xs text-[#848484]"
                                                onClick={() => void historyPaging.navigateToTurn(turn.turnIndex ?? i)}>{tr('chat.goToTurnTurnIndex', { turnIndex: turn.turnIndex ?? i })}</button>}
                                            <ConversationTurnBubble
                                                sourceSelectionId={sourceSelectionId}
                                                sourceBaseUrl={sourceBaseUrl}
                                                conversationOwnerKey={conversationOwnerKey}
                                                key={`pinned-${turn.turnIndex ?? i}`}
                                                turn={turn}
                                                taskId={taskId}
                                                wsId={wsId}
                                                turnIndex={turn.turnIndex}
                                                onGoToTurnReference={goToTurnReference}
                                                onPinTurn={onPinTurn}
                                                onArchiveTurn={onArchiveTurn}
                                                onRewindTurn={turns.some(t => t.turnIndex === turn.turnIndex) ? onRewindTurn : undefined}
                                                onEditTurn={turns.some(t => t.turnIndex === turn.turnIndex) ? onEditTurn : undefined}
                                                editTurnDisabledReason={editTurnDisabledReason}
                                                inlineEditor={turn.turnIndex != null ? renderInlineTurnEditor?.(turn.turnIndex) : undefined}
                                                onContinueInterrupted={() => continueInterruptedTurn(turn)}
                                                interruptedAction={restartAction}
                                                waitingOnUsageLimit={waitingOnUsageLimit}
                                                                                                processId={processId}
                                                openNotePath={openNotePath}
                                                processType={processType}
                                                provider={provider}
                                                rewindProvider={rewindProvider}
                                                activeProviderSegment={activeProviderSegment}
                                            />
                                            </div>
                                        ))}
                                    </div>
                                </details>
                            );
                        })()}
                        {/* Archived toggle */}
                        {onArchiveTurn && turns.some(t => t.archived && !t.deletedAt) && (
                            <button
                                onClick={() => setShowArchived(v => !v)}
                                className="text-xs text-[#848484] hover:text-[#666] dark:hover:text-[#bbb] transition-colors"
                            >
                                {showArchived ? tr('chat.hideArchivedMessages') : tr('chat.showArchivedMessagesCount', { count: turns.filter(t => t.archived && !t.deletedAt).length })}
                            </button>
                        )}
                        {(() => {
                            const hasStreaming = turns.some(t => t.streaming);
                            const nextTurnIndex = Math.max(0, ...turns.map(t => t.turnIndex ?? -1)) + 1;
                            const latestTurn = [...turns].sort(compareConversationTurns).at(-1);
                            // While compacting, the process is marked `running` but there is no live assistant
                            // generation — suppress the empty streaming placeholder so the synthetic compaction
                            // bubble is the only in-progress indicator.
                            const renderTurns =
                                shouldInjectStreamingPlaceholder({ status: task?.status, hasStreaming, turnCount: turns.length, isCompacting: !!isCompacting })
                                    ? [...turns, {
                                        role: 'assistant' as const,
                                        content: '',
                                        streaming: true,
                                        timeline: [],
                                        turnIndex: nextTurnIndex,
                                        provider: latestTurn?.provider ?? provider,
                                    }]
                                    : turns;
                            const sections = projectSteeringSections([...renderTurns]
                                .filter(t => !t.deletedAt && (!t.archived || showArchived || !onArchiveTurn))
                                .sort(compareConversationTurns));
                            const sortedTurns = sections.map(section => section.turn);
                            const steeredResults = steeredThreadResults(sortedTurns);
                            // "While you were away": thread results that came while the user was gone, as one card.
                            const awaySummary = awayWindow && !loading && !isSelecting ? buildAwaySummary(sortedTurns, awayWindow.left, awayWindow.back) : null;
                            const awayFolded = new Set(awaySummary?.turnIndices.slice(1) ?? []);
                            const awayHidden = awayExpanded ? new Set<number>() : awayFolded;
                            const runs = new Map((isSelecting ? [] : orchestratorRuns(sortedTurns, unreadTurnIndex)).flatMap(indexes => {
                                const keys = indexes.map(index => `${taskId}|${sections[index].key}`);
                                const run = { first: indexes[0], keys, open: keys.some(k => openRunKeys.has(k)) };
                                return indexes.map(index => [index, run] as const);
                            }));
                            return sections.map(({ turn, key, logicalTurn }, i) => {
                                const emptyReply = emptyReplyDisplay(sortedTurns, i);
                                if (emptyReply === 'hide') return null;
                                const run = runs.get(i);
                                if (run && !run.open && i !== run.first) return null;
                                if (turn.turnIndex != null && awayHidden.has(turn.turnIndex)) return null;
                                const awayCardHere = !!awaySummary && turn.turnIndex === awaySummary.turnIndices[0];
                                const idx = turn.turnIndex ?? i;
                                const isSelected = isSelecting && selectedTurns?.has(idx);
                                const turnProvider = turn.provider ?? provider;
                                const providerBoundary = hasProviderSegmentBoundary(sortedTurns, i) ? (
                                    <div
                                        className="provider-segment-divider flex items-center gap-3 mt-3.5 mb-2"
                                        data-testid="provider-segment-divider"
                                        role="separator"
                                        aria-label={tr('chat.continuedWithProvider', { provider: getProviderLabel(turn.provider) })}
                                        title={tr('chat.contextWasReconstructedAndMayNot')}
                                    >
                                        <span className="provider-segment-divider-label font-mono text-[10.5px] uppercase tracking-[0.1em] text-[#6b7280] dark:text-[#9aa0a6] whitespace-nowrap"><Tr k="chat.continuedWithProvider2" vars={{ provider: getProviderLabel(turn.provider) }} tags={{ b: <strong className="font-semibold text-[#1f2328] dark:text-[#cccccc]" /> }} />
                                        </span>
                                        <div className="provider-segment-divider-rule flex-1 h-px bg-[#e5e7eb] dark:bg-[#3c3c3c]" />
                                    </div>
                                ) : null;

                                // Show a divider only when a user turn changes the model selection.
                                const switchedModel = modelSwitchTarget(sortedTurns, i);
                                const modelDivider = switchedModel ? (
                                    <div
                                        className="model-divider flex items-center gap-3 mt-3.5 mb-2"
                                        data-testid="model-change-divider"
                                    >
                                        <span className="model-divider-label font-mono text-[10.5px] uppercase tracking-[0.1em] text-[#6b7280] dark:text-[#9aa0a6] whitespace-nowrap"><Tr k="chat.switchedToSwitchedModel" vars={{ switchedModel }} tags={{ b: <strong className="font-semibold text-[#1f2328] dark:text-[#cccccc]" /> }} />
                                        </span>
                                        <div className="model-divider-rule flex-1 h-px bg-[#e5e7eb] dark:bg-[#3c3c3c]" />
                                    </div>
                                ) : null;

                                // Detect mode change: a user turn whose mode differs from the previous mode-bearing turn.
                                let modeDivider: React.ReactNode = null;
                                if (turn.role === 'user' && turn.mode) {
                                    let prevMode: string | undefined;
                                    let hasPriorTurns = false;
                                    for (let j = i - 1; j >= 0; j--) {
                                        hasPriorTurns = true;
                                        if (sortedTurns[j].mode) { prevMode = sortedTurns[j].mode; break; }
                                    }
                                    const mode = normalizeChatMode(turn.mode);
                                    const prev = normalizeChatMode(prevMode);
                                    if (mode && hasPriorTurns && prev !== mode) {
                                        const modeKey = mode as ChatMode;
                                        const icon = MODE_ICONS[modeKey] ?? '';
                                        const accent = MODE_TEXT_COLORS[modeKey] ?? 'text-[#1f2328] dark:text-[#cccccc]';
                                        modeDivider = (
                                            <div
                                                className="mode-divider flex items-center gap-3 mt-3.5 mb-2"
                                                data-testid="mode-change-divider"
                                            >
                                                <span className="mode-divider-label font-mono text-[10.5px] uppercase tracking-[0.1em] text-[#6b7280] dark:text-[#9aa0a6] whitespace-nowrap"><Tr k="chat.switchedToValueMode" vars={{ value: icon ? `${icon} ` : '', mode }} tags={{ b: <strong className={cn('font-semibold', accent)} /> }} />
                                                </span>
                                                <div className="mode-divider-rule flex-1 h-px bg-[#e5e7eb] dark:bg-[#3c3c3c]" />
                                            </div>
                                        );
                                    }
                                }

                                const isFirstUnread = unreadTurnIndex != null
                                    && (turn.turnIndex === unreadTurnIndex || (awayCardHere && !awayExpanded && awayFolded.has(unreadTurnIndex)));
                                const dividerDate = isFirstUnread ? null : dateDividerFor(turn, sortedTurns[i - 1]);
                                return (
                                    <div key={key} data-conversation-section={key}>
                                        {dividerDate && <DateDivider date={dividerDate} />}
                                        {isFirstUnread && <UnreadDivider />}
                                        {providerBoundary}
                                        {modelDivider}
                                        {modeDivider}
                                        {awayCardHere && awaySummary && (
                                            <AwaySummaryCard summary={awaySummary} expanded={awayExpanded}
                                                onToggle={() => setAwayExpandedKey(awayExpanded ? null : awayWindow?.key ?? null)} />
                                        )}
                                        {run?.first === i && (
                                            <OrchestratorRunRow count={run.keys.length} open={run.open} onToggle={row => toggleRun(run, row)} />
                                        )}
                                        {(!awayCardHere || awayExpanded) && (!run || run.open) && (isCompactionResultTurn(turn) && !isSelecting ? (
                                            <CompactionDivider title={turn.content} summary={turn.compactionSummary} wsId={wsId} />
                                        ) : (
                                        <div
                                            className={cn(
                                                'flex items-start gap-2',
                                                isSelecting && 'cursor-pointer',
                                                run && 'pl-4',
                                                isSelected && 'ring-2 ring-[#5b4bdb] ring-offset-1 rounded-lg',
                                            )}
                                            onClick={isSelecting ? (e: React.MouseEvent) => onTurnClick?.(idx, e) : undefined}
                                        >
                                            {isSelecting && (
                                                <div className="flex-shrink-0 pt-3 pl-1">
                                                    <input
                                                        type="checkbox"
                                                        checked={isSelected ?? false}
                                                        readOnly
                                                        className="w-4 h-4 accent-[#5b4bdb] pointer-events-none"
                                                        aria-label={tr('chat.selectTurnIdx', { idx })}
                                                    />
                                                </div>
                                            )}
                                            <div className="flex-1 min-w-0">
                                                {emptyReply === 'note' ? (
                                                    <div className="text-xs text-[#848484] dark:text-[#999]" data-testid="empty-reply-note">{tr('chat.finishedWithoutWrittenAnswer')}</div>
                                                ) : <ConversationTurnBubble
                                                    steeredResults={steeredResults[i]}
                                                    sourceSelectionId={sourceSelectionId}
                                                    sourceBaseUrl={sourceBaseUrl}
                                                    conversationOwnerKey={conversationOwnerKey}
                                                    turn={turn}
                                                    logicalTurn={logicalTurn}
                                                    taskId={taskId}
                                                    wsId={wsId}
                                                    turnIndex={idx}
                                                    onGoToTurnReference={goToTurnReference}
                                                    onAttachContext={onAttachContext}
                                                    onReplyToSelection={onReplyToSelection}
                                                    onPinTurn={onPinTurn}
                                                    onArchiveTurn={onArchiveTurn}
                                                    onRewindTurn={onRewindTurn}
                                                    onEditTurn={onEditTurn}
                                                    editTurnDisabledReason={editTurnDisabledReason}
                                                    inlineEditor={renderInlineTurnEditor?.(idx)}
                                                    onContinueInterrupted={() => continueInterruptedTurn(turn)}
                                                interruptedAction={restartAction}
                                                waitingOnUsageLimit={waitingOnUsageLimit}
                                                                                                        processId={processId}
                                                    openNotePath={openNotePath}
                                                    processType={processType}
                                                    provider={turnProvider}
                                                    rewindProvider={rewindProvider}
                                                    activeProviderSegment={activeProviderSegment}
                                                    sidenotes={sidenotes}
                                                    onCreateSidenote={onCreateSidenote}
                                                    onRetrySidenote={onRetrySidenote}
                                                    onDeleteSidenote={onDeleteSidenote}
                                                    onCopySidenote={onCopySidenote}
                                                    onFollowUpSidenote={onFollowUpSidenote}
                                                    onRetrySidenoteTurn={onRetrySidenoteTurn}
                                                    reaction={getUserTurnReaction(sortedTurns, i)}
                                                />}
                                            </div>
                                        </div>
                                        ))}
                                    </div>
                                );
                            });
                        })()}
                        {checklist && <ChecklistCard checklist={checklist} />}
                        {(isCompacting || compactionQueued) && (
                            <CompactionBubble instructions={compactInstructions} queued={compactionQueued} onCancel={onCancelCompaction} />
                        )}
                        {compactionError && <CompactionErrorNote error={compactionError} onDismiss={onDismissCompactionError} />}
                        {pendingAskUserBatch && (
                            <AskUserInline
                                key={pendingAskUserBatch.batchId}
                                batch={pendingAskUserBatch}
                                processId={processId ?? taskId}
                                onAnswered={onAskUserAnswered ?? (() => {})}
                                workspaceId={workspaceId}
                            />
                        )}
                        <BrowserNavigationPrompts workspaceId={workspaceId} processId={processId ?? taskId} sourceBaseUrl={sourceBaseUrl} />
                        {mcpOAuth && <McpOAuthPrompts controls={mcpOAuth} />}
                        {pendingQueue.length > 0 && (
                            <QueuedFollowUps queue={pendingQueue} onCancel={onCancelPendingMessage} />
                        )}
                        {streamStallMinutes != null && (
                            <StreamStallNote minutes={streamStallMinutes} onStop={onStopBackgroundTasks} />
                        )}
                        {backgroundTasks && backgroundTasks.backgroundTotalActive > 0 && (
                            <BackgroundTasksIndicator backgroundTasks={backgroundTasks} onStop={onStopBackgroundTasks} />
                        )}
                        {processError && !waitingOnUsageLimit && task?.status === 'failed' && (
                            <div
                                className="flex items-start gap-3 p-3 rounded-lg bg-[#fdf3f3] dark:bg-[#3a1a1a] border border-[#f1707050] dark:border-[#f1707040]"
                                data-testid="process-error-banner"
                                role="alert"
                            >
                                <span className="text-[#d32f2f] dark:text-[#f48771] flex-shrink-0 text-base leading-5">⚠</span>
                                <div className="min-w-0">
                                    <div className="text-sm font-semibold text-[#d32f2f] dark:text-[#f48771] mb-1">{tr('chat.taskFailed')}</div>
                                    {unavailableModel && <div className="text-sm mb-1">{tr('chat.modelNoLongerAvailableOnCopilot', { model: unavailableModel })}</div>}
                                    <pre className="text-xs text-[#1f2328] dark:text-[#cccccc] whitespace-pre-wrap break-words font-mono">{processError}</pre>
{restartAction && <div className="mt-2" data-testid="process-error-restart">{restartAction}</div>}
                                </div>
                            </div>
                        )}
                    </div>
                    </KustoEmbedGroupProvider>
                )}
                {postConversationContent}
            </div>
            {/* Nav-mode hint pill (vim-style j/k navigation). */}
            {navHintVisible && (
                <div
                    data-testid="nav-mode-hint"
                    className="absolute bottom-16 left-1/2 -translate-x-1/2 z-20 px-3 py-1.5 rounded-full bg-black/75 text-white text-[11px] shadow-lg pointer-events-none select-none"
                    role="status"
                    aria-live="polite"
                >
                    {tr('chat.navModeJKMoveI')}
                </div>
            )}
            <PreviousMessageButton scrollRef={scrollRef} scrolledUp={isScrolledUp && !isSelecting} firstTurnIndex={turnsInOrder[0]?.turnIndex} />
            <button
                data-testid="scroll-to-bottom-btn"
                className={cn(
                    'absolute bottom-4 right-4 z-10 flex items-center justify-center w-11 h-11 sm:w-8 sm:h-8 rounded-full bg-[#5b4bdb] text-white shadow-md hover:bg-[#4a3bcc] text-sm pointer-events-none opacity-0 transition-opacity',
                    isScrolledUp && 'visible pointer-events-auto opacity-100',
                )}
                onClick={onScrollToBottom}
                title={tr('chat.scrollToBottom')}
            >
                ↓
            </button>
            {/* Floating action bar for selection mode */}
            {isSelecting && selectedCount > 0 && (
                <div
                    data-testid="selection-action-bar"
                    className="absolute bottom-4 left-1/2 -translate-x-1/2 z-20 flex items-center gap-2 px-4 py-2 rounded-full bg-[#5b4bdb] text-white shadow-lg text-sm"
                >
                    <span className="font-medium">{tr('chat.countTurnsSelected', { count: selectedCount })}</span>
                    <button
                        data-testid="copy-selected-html-btn"
                        onClick={onCopySelected}
                        className="px-3 py-1 rounded-full bg-white text-[#5b4bdb] font-medium hover:bg-[#f2f1fd] transition-colors"
                    >
                        {tr('chat.copyHtml')}
                    </button>
                    <button
                        data-testid="cancel-selection-btn"
                        onClick={onCancelSelection}
                        className="px-2 py-1 rounded-full hover:bg-[#4a3bcc] transition-colors"
                    >
                        ✕
                    </button>
                </div>
            )}
        </div>
        </ReportedCanvasOwnersContext.Provider>
        </ChatUnreadTurnProvider>
    );
}
