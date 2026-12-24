/**
 * Base Executor
 *
 * Abstract base class that owns the shared streaming/cancellation plumbing
 * used by all execution modes. Concrete executors (e.g. CLITaskExecutor)
 * extend this class and add execution-mode-specific logic on top.
 *
 * Responsibilities:
 * - Streaming lifecycle: chunk accumulation, throttled flush, timeline buffering
 * - Cancellation token management (cancelledTasks set)
 * - Tool-event capture (building the onToolEvent handler)
 * - Output file management (writing streamed output to disk)
 *
 * No execution-mode logic (chat, autopilot, workflows, scripts) lives here.
 */

import type { ConversationTurn, GenericProcessMetadata, ProcessStore, TimelineItem, GoalCheckEvent } from '@plusplusoneplusplus/forge';
import type { ToolEvent, BackgroundTasksInfo, ProviderCompactionEvent } from '../../agents';
import type { MidTurnTokenUsage } from '../../agents';
import type { SteeringBoundary } from '@plusplusoneplusplus/coc-shared/coc';
import { currentChecklistStep, formatResidualTasksStatus, isChecklistToolName, isResidualTasksStatus, toolActivityStatus, turnWrites } from '@plusplusoneplusplus/coc-native';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { mergeConsecutiveContentItems, getProcessInfo, USER_STOP_INTERRUPTION_REASON, type LiveStreamingTurn } from '@plusplusoneplusplus/forge';
import { OutputFileManager } from '../processes/output-file-manager';
import { detachOpenAskUserQuestions, hasLiveAskUser } from '../llm-tools/ask-user-resume';
import type { LlmToolApprovalRecord } from './llm-tool-approval-gate';
import { TurnPerformanceTracker } from './turn-performance-tracker';
import type { TurnPerformanceRecorder, TurnSettlementContext } from './turn-performance-tracker';
import { stoppedReplies, type RunningTurn, type TurnRef } from './stopped-replies';
import {
    ProcessSessionRegistry,
    type InteractiveAskUserHandles,
    type StreamingTurnState,
    type TurnWriteState,
} from './process-session-registry';
import { backgroundCommandsTracker as sharedBackgroundCommandsTracker, backgroundTasksRegistry as sharedBackgroundTasksRegistry, type BackgroundCommandsTracker, type BackgroundTasksRegistry } from '../streaming/background-tasks-registry';

// ============================================================================
// Types
// ============================================================================

export type { InteractiveAskUserHandles, StreamingTurnState };

/** What a turn had produced at the moment it failed. */
export interface PartialTurnSnapshot {
    /** Streamed assistant text accumulated so far. */
    content: string;
    /** Merged timeline accumulated so far. */
    timeline: TimelineItem[];
    /** Follow-up suggestions captured before the failure, if any. */
    suggestions?: string[];
    /** Whether anything worth persisting was produced. */
    hasPartial: boolean;
}

// ============================================================================
// BaseExecutor
// ============================================================================

export abstract class BaseExecutor {
    protected readonly store: ProcessStore;
    protected readonly dataDir?: string;

    /** Set of task IDs that have been cancelled. */
    protected readonly cancelledTasks: Set<string> = new Set();

    /** Owns per-process executor session state with explicit cleanup policy. */
    protected readonly sessions = new ProcessSessionRegistry();

    /**
     * Per-turn TTFT/TPS timing state. `appendOutputChunk` stamps the first
     * output timestamp through this tracker (O(1), at most once per turn);
     * concrete executors call `begin`/`settle` around each turn.
     */
    protected readonly turnPerformance = new TurnPerformanceTracker();

    /**
     * Late-bound sink for settled turn events. Optional: when unset (e.g. in
     * tests or before infrastructure wiring), settled events are dropped.
     */
    protected getTurnPerformanceRecorder?: () => TurnPerformanceRecorder | undefined;

    /** Time-based throttle: flush every N milliseconds. */
    protected static readonly THROTTLE_TIME_MS = 5000;

    /**
     * Count-based throttle: flush every N chunks. Providers stream token-sized
     * deltas (a long reply is hundreds of chunks) and the live text already
     * reaches the dashboard over SSE, so this only bounds the stored partial.
     */
    protected static readonly THROTTLE_CHUNK_COUNT = 400;

    /**
     * Latest background-task snapshot per process, replayed by the SSE handler
     * when a stream connects mid-turn. Injectable so tests never touch the
     * process-wide singleton.
     */
    protected readonly backgroundTasks: BackgroundTasksRegistry;

    /** Shell commands a chat's turn left running, until they exit. Injectable for tests. */
    protected readonly backgroundCommands: BackgroundCommandsTracker;

    constructor(
        store: ProcessStore,
        dataDir?: string,
        backgroundTasks: BackgroundTasksRegistry = sharedBackgroundTasksRegistry,
        backgroundCommands: BackgroundCommandsTracker = sharedBackgroundCommandsTracker,
    ) {
        this.store = store;
        this.dataDir = dataDir;
        this.backgroundTasks = backgroundTasks;
        this.backgroundCommands = backgroundCommands;
    }

    // ========================================================================
    // Session lifecycle
    // ========================================================================

    /** Get or create per-turn streaming state for a process. */
    protected getOrCreateStreamingState(processId: string): StreamingTurnState {
        return this.sessions.getStreaming(processId);
    }

    /** Clear per-turn state, retaining cross-turn Ralph grill state when present. */
    protected cleanupSession(processId: string): void {
        this.sessions.cleanupTurn(processId);
    }

    protected async clearPendingAskUser(processId: string): Promise<void> {
        await this.store.updateProcess(processId, { pendingAskUser: undefined });
    }

    /**
     * Settle the persisted questions when a turn ends: keep this turn's
     * still-open ask_user questions as detached when `keepOpen`, otherwise
     * clear them. Questions an earlier turn left detached stay until answered.
     * Tells open pages when the card should go away.
     */
    protected async settlePendingAskUserAtTurnEnd(processId: string, keepOpen: boolean): Promise<void> {
        const pending = (await getProcessInfo(this.store, processId))?.pendingAskUser;
        if (!hasLiveAskUser(pending)) return;
        const kept = keepOpen ? detachOpenAskUserQuestions(pending) : [];
        await this.store.updateProcess(processId, { pendingAskUser: kept.length > 0 ? kept : undefined });
        if (kept.length === 0) this.store.emitProcessEvent(processId, { type: 'ask-user-cleared' });
    }

    /**
     * Reset streaming state for a process so a retry starts with a clean slate.
     * Clears the output buffer, timeline, suggestions, and throttle counters
     * without deleting the session entry itself.
     */
    protected resetSessionStreamingState(processId: string): void {
        this.sessions.resetStreaming(processId);
    }

    /** Look up the pending ask-user handles for a process (if any). */
    getAskUserHandles(processId: string): InteractiveAskUserHandles | undefined {
        return this.sessions.getAskUserHandles(processId);
    }

    protected setAskUserHandles(processId: string, handles: InteractiveAskUserHandles): void {
        this.sessions.setAskUserHandles(processId, handles);
    }

    protected clearAskUserHandles(processId: string): void {
        this.sessions.clearAskUserHandles(processId);
    }

    protected cancelAskUserHandles(processId: string): void {
        this.sessions.cancelAskUserHandles(processId);
    }

    protected getOutputBuffer(processId: string): string {
        return this.sessions.getStreamingIfPresent(processId)?.outputBuffer ?? '';
    }

    protected appendOutputChunk(processId: string, chunk: string): void {
        // O(1) first-output stamp for TTFT; assigns at most once per turn.
        this.turnPerformance.markFirstOutput(processId);
        this.sessions.getStreaming(processId).outputBuffer += chunk;
    }

    /**
     * Settle the in-flight turn timing and hand the derived event to the
     * turn-performance recorder. Safe no-op when no turn was being timed or
     * no recorder is wired; never throws — a metric failure must never fail
     * an otherwise-successful turn.
     */
    protected settleTurnPerformance(processId: string, context: TurnSettlementContext): void {
        try {
            const event = this.turnPerformance.settle(processId, context);
            if (event) {
                this.getTurnPerformanceRecorder?.()?.record(event);
            }
        } catch (err) {
            getLogger().debug(
                LogCategory.AI,
                `[BaseExecutor] Failed to record turn performance for ${processId}: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
    }

    protected getTimelineBuffer(processId: string): TimelineItem[] | undefined {
        const state = this.sessions.getStreamingIfPresent(processId);
        return state?.timelineBuffer.filter(item => !state.pendingSteeringMarkers.has(item));
    }

    protected async steerRunningTurn(
        processId: string,
        steeringId: string,
        dispatch: () => Promise<boolean>,
    ): Promise<SteeringBoundary | false> {
        const state = this.sessions.getStreamingIfPresent(processId);
        if (!state || state.turnFinalized || state.steeringClosed) return false;
        const marker: TimelineItem = {
            type: 'steering', steeringId, contentOffset: state.outputBuffer.length, timestamp: new Date(),
        };
        // Reserve before dispatch: providers can emit chunks synchronously or while acknowledging.
        state.timelineBuffer.push(marker);
        state.pendingSteeringMarkers.add(marker);
        const operation = (async () => {
            let accepted = false;
            try {
                accepted = await dispatch();
            } catch (error) {
                getLogger().debug(LogCategory.AI, `[Steering] Provider delivery failed for ${processId}: ${error instanceof Error ? error.message : String(error)}`);
                return false as const;
            } finally {
                state.pendingSteeringMarkers.delete(marker);
                if (!accepted) {
                    state.timelineBuffer.splice(state.timelineBuffer.indexOf(marker), 1);
                }
            }
            if (!accepted) return false as const;
            const timeline = mergeConsecutiveContentItems(this.getTimelineBuffer(processId) ?? []);
            const timelineIndex = timeline.indexOf(marker);
            const boundary: SteeringBoundary = {
                steeringId,
                contentOffset: marker.contentOffset!,
                timelineIndex,
                eventOffset: timeline.slice(0, timelineIndex).filter(item =>
                    item.type !== 'content' && item.type !== 'steering').length,
                timestamp: marker.timestamp.toISOString(),
            };
            marker.timelineIndex = boundary.timelineIndex;
            marker.eventOffset = boundary.eventOffset;
            await this.flushConversationTurn(processId, true);
            return boundary;
        })();
        state.pendingSteering.add(operation);
        try {
            return await operation;
        } finally {
            state.pendingSteering.delete(operation);
        }
    }

    /** Stop admitting steers and retain acknowledged boundaries in the final snapshot. */
    protected async settleSteering(processId: string): Promise<void> {
        const state = this.sessions.getStreamingIfPresent(processId);
        if (!state) return;
        state.steeringClosed = true;
        await Promise.all(state.pendingSteering);
    }

    protected getPendingSuggestions(processId: string): string[] | undefined {
        return this.sessions.getPendingSuggestions(processId);
    }

    /**
     * Persist the most recent system prompt on process metadata without
     * blocking execution. Re-reads the process first so concurrent metadata
     * updates are preserved.
     */
    protected persistSystemPromptAsync(processId: string, taskType: string, content: string | undefined): void {
        if (!content) return;
        void (async () => {
            try {
                const proc = await getProcessInfo(this.store, processId);
                if (!proc) return;
                const metadata: GenericProcessMetadata = {
                    type: proc.metadata?.type ?? taskType,
                    ...(proc.metadata ?? {}),
                    systemPrompt: content,
                };
                await this.store.updateProcess(processId, { metadata }, proc.metadata);
            } catch (err) {
                getLogger().debug(
                    LogCategory.AI,
                    `[BaseExecutor] Failed to persist system prompt for ${processId}: ${err instanceof Error ? err.message : String(err)}`,
                );
            }
        })();
    }

    private async readTurnsForChecklist(processId: string): Promise<ConversationTurn[]> {
        if (typeof this.store.getConversationTurns === 'function') return this.store.getConversationTurns(processId);
        return (await this.store.getProcess(processId))?.conversationTurns ?? [];
    }

    /** Live-status writes per process run one after another, newest last. */
    private readonly liveStatusWrites = new Map<string, Promise<void>>();
    /** Processes whose live status currently shows residual background tasks. */
    private readonly residualStatusProcesses = new Set<string>();
    /** Processes this executor wrote a live status for (cleared at turn end). */
    private readonly liveStatusProcesses = new Set<string>();
    /** Newest tool-activity line per process, written by one queued write (coalesced). */
    private readonly pendingActivityStatus = new Map<string, string>();

    /** Queue a live-status write after the earlier ones for the process. */
    private queueLiveStatusWrite(processId: string, write: () => Promise<void>, what: string): void {
        const previous = this.liveStatusWrites.get(processId) ?? Promise.resolve();
        const next = previous.then(async () => {
            try {
                await write();
            } catch (err) {
                getLogger().debug(
                    LogCategory.AI,
                    `[BaseExecutor] Failed to update the ${what} for ${processId}: ${err instanceof Error ? err.message : String(err)}`,
                );
            }
        });
        this.liveStatusWrites.set(processId, next);
        void next.finally(() => { if (this.liveStatusWrites.get(processId) === next) this.liveStatusWrites.delete(processId); });
    }

    /**
     * Keep `metadata.liveStatus` (what a running chat is doing now, shown as
     * its thread row's status line) current from the turn's tool calls: a
     * `report_intent` sets it directly, and a todo update sets it to the
     * current step of the chat's latest checklist. Without either (GPT models
     * on Copilot rarely report an intent), the latest top-level tool call
     * sets a short activity line ("Running: …"); it never replaces an intent
     * or todo step.
     */
    protected noteLiveStatus(processId: string, event: ToolEvent): void {
        const intent = event.type === 'tool-start' && event.toolName === 'report_intent' && typeof event.parameters?.intent === 'string'
            ? event.parameters.intent.trim()
            : undefined;
        const todos = event.type === 'tool-complete' && isChecklistToolName(event.toolName);
        if (!intent && !todos) {
            if (event.type === 'tool-start' && !event.parentToolCallId) this.noteToolActivity(processId, event);
            return;
        }
        this.queueLiveStatusWrite(processId, async () => {
            // Header only: a report_intent needs no turns, and a todo
            // update reads just the turns (task-style checklists build up
            // across the whole transcript).
            const proc = await getProcessInfo(this.store, processId);
            if (!proc) return;
            const text = intent ?? currentChecklistStep([
                ...(await this.readTurnsForChecklist(processId)),
                { role: 'assistant', timeline: this.store.getLiveStreamingTurn?.(processId)?.timeline ?? this.getTimelineBuffer(processId) ?? [] },
            ] as Parameters<typeof currentChecklistStep>[0]);
            const current = (proc.metadata as { liveStatus?: { text?: string; source?: string } } | undefined)?.liveStatus;
            if (!text || (text === current?.text && !current?.source)) return;
            this.liveStatusProcesses.add(processId);
            const metadata: GenericProcessMetadata = {
                type: proc.metadata?.type ?? 'chat',
                ...(proc.metadata ?? {}),
                liveStatus: { text: text.slice(0, 200), at: new Date().toISOString() },
            };
            await this.store.updateProcess(processId, { metadata }, proc.metadata);
        }, 'live status');
    }

    /**
     * Fallback status from tool activity. Bursts of calls coalesce: one queued
     * write stores whatever call is newest when it runs.
     */
    private noteToolActivity(processId: string, event: ToolEvent): void {
        const text = toolActivityStatus(event.toolName, event.parameters);
        if (!text) return;
        const queued = this.pendingActivityStatus.has(processId);
        this.pendingActivityStatus.set(processId, text);
        if (queued) return;
        this.queueLiveStatusWrite(processId, async () => {
            const latest = this.pendingActivityStatus.get(processId);
            this.pendingActivityStatus.delete(processId);
            if (!latest) return;
            const proc = await getProcessInfo(this.store, processId);
            if (!proc) return;
            const current = (proc.metadata as { liveStatus?: { text?: string; source?: string } } | undefined)?.liveStatus;
            // An intent or todo step says more than the tool being run.
            if (current?.text && current.source !== 'activity' && !isResidualTasksStatus(current.text)) return;
            if (current?.text === latest) return;
            this.residualStatusProcesses.delete(processId);
            this.liveStatusProcesses.add(processId);
            const metadata: GenericProcessMetadata = {
                type: proc.metadata?.type ?? 'chat',
                ...(proc.metadata ?? {}),
                liveStatus: { text: latest.slice(0, 200), at: new Date().toISOString(), source: 'activity' },
            };
            await this.store.updateProcess(processId, { metadata }, proc.metadata);
        }, 'tool activity status');
    }

    /**
     * Drop the live status: a turn's intent, todo step or tool activity says
     * nothing about the next turn, and an idle chat is doing nothing. Skips
     * the read unless this executor set a line, or `force` (a turn start,
     * which also covers a line left by a server restart).
     */
    protected clearLiveStatus(processId: string, force = false): void {
        this.pendingActivityStatus.delete(processId);
        if (!force && !this.liveStatusProcesses.has(processId) && !this.residualStatusProcesses.has(processId)) return;
        this.liveStatusProcesses.delete(processId);
        this.residualStatusProcesses.delete(processId);
        this.queueLiveStatusWrite(processId, async () => {
            const proc = await getProcessInfo(this.store, processId);
            if (!proc) return;
            const { liveStatus, ...rest } = (proc.metadata ?? {}) as GenericProcessMetadata & { liveStatus?: unknown };
            if (liveStatus === undefined) return;
            await this.store.updateProcess(processId, { metadata: { ...rest, type: proc.metadata?.type ?? 'chat' } }, proc.metadata);
        }, 'live status');
    }

    // ========================================================================
    // Streaming / throttling
    // ========================================================================

    /**
     * A tool event's arguments. Some providers (Copilot) send them only on
     * `tool-start`, so a finished call keeps the arguments it started with:
     * readers keep a call's latest timeline row, and an empty one would lose
     * them (the to-do checklist and the live status read them).
     */
    private toolCallArgs(processId: string, event: ToolEvent): Record<string, unknown> {
        const given = event.parameters;
        if (event.type === 'tool-start' || (given && Object.keys(given).length > 0)) return given || {};
        const buffer = this.sessions.getStreamingIfPresent(processId)?.timelineBuffer ?? [];
        for (let i = buffer.length - 1; i >= 0; i--) {
            const call = buffer[i].toolCall;
            if (call?.id === event.toolCallId && call.args && Object.keys(call.args).length > 0) return call.args;
        }
        return given || {};
    }

    /** Append a timeline item to the in-memory buffer for a process. */
    protected appendTimelineItem(processId: string, item: TimelineItem): void {
        const streaming = this.sessions.getStreaming(processId);
        const last = streaming.timelineBuffer.length > 0
            ? streaming.timelineBuffer[streaming.timelineBuffer.length - 1]
            : undefined;
        // Merge consecutive content items to avoid word-per-line rendering
        if (last && last.type === 'content' && item.type === 'content') {
            last.content = (last.content ?? '') + (item.content ?? '');
        } else {
            streaming.timelineBuffer.push(item);
        }
    }

    /**
     * Check throttle conditions and flush conversation turn if necessary.
     * Called on every streaming chunk. Flushes when either:
     * - Time since last flush >= THROTTLE_TIME_MS (5 seconds)
     * - Chunks since last flush >= THROTTLE_CHUNK_COUNT (400 chunks)
     */
    protected checkThrottleAndFlush(processId: string): void {
        const streaming = this.sessions.getStreaming(processId);
        streaming.throttleState.chunksSinceLastFlush++;

        const timeSinceFlush = Date.now() - streaming.throttleState.lastFlushTime;
        if (
            streaming.throttleState.chunksSinceLastFlush >= BaseExecutor.THROTTLE_CHUNK_COUNT ||
            timeSinceFlush >= BaseExecutor.THROTTLE_TIME_MS
        ) {
            // Reset counters synchronously to prevent duplicate flushes
            streaming.throttleState.chunksSinceLastFlush = 0;
            streaming.throttleState.lastFlushTime = Date.now();
            this.flushConversationTurn(processId, true).catch(() => {
                // Non-fatal: don't fail the task because of flush
            });
        }
    }

    /**
     * Run a conversation-turn store write through the per-process chain so a
     * streaming flush and the final turn append cannot interleave, regardless
     * of how the underlying store schedules its writes.
     */
    private chainTurnWrite<T>(processId: string, op: () => Promise<T>): Promise<T> {
        const writeState: TurnWriteState = this.sessions.getTurnWrite(processId);
        const result = writeState.chain.then(op, op);
        writeState.chain = result.then(() => undefined, () => undefined);
        return result;
    }

    /**
     * Flush current streaming content to the store as a conversation turn.
     * When `streaming` is true, marks the turn as in-progress so the UI
     * can show a streaming indicator. On completion, call with `streaming: false`.
     *
     * No-ops once the turn has been finalized: an SSE subscriber's
     * `requestFlush` can race turn completion, and an upsert landing after
     * `appendFinalConversationTurn` would re-insert the streamed content as a
     * permanent duplicate streaming turn.
     */
    protected async flushConversationTurn(processId: string, streaming: boolean): Promise<void> {
        const streamingState = this.sessions.getStreamingIfPresent(processId);
        if (!streamingState || streamingState.turnFinalized) return;
        const buffer = streamingState.outputBuffer;
        const hasTimeline = streamingState.timelineBuffer.length > 0;
        if (buffer == null && !hasTimeline) return;

        // Snapshot buffer + timeline synchronously at call time so throttled
        // flushes persist progressively growing content; only the store write
        // itself is serialized through the chain.
        const timelineSnapshot = mergeConsecutiveContentItems(
            (this.getTimelineBuffer(processId) ?? []).map(item => ({ ...item })),
        );

        return this.chainTurnWrite(processId, async () => {
            // Re-validate inside the chain: the turn may have been finalized
            // or the session cleaned up while this flush waited its turn.
            if (streamingState !== this.sessions.getStreamingIfPresent(processId) || streamingState.turnFinalized) return;
            try {
                await this.store.upsertStreamingTurn(processId, buffer ?? '', streaming, timelineSnapshot);
            } catch {
                // Non-fatal: don't fail the task because of flush
            }
        });
    }

    /**
     * The in-progress turn as it stands now, from the same buffers a flush
     * writes, without writing it. Lets live readers (ChatService.WatchChat)
     * follow the reply chunk by chunk instead of waiting for the throttled
     * flush. Undefined once the turn is finalized or before it has output.
     */
    protected liveStreamingTurn(processId: string): LiveStreamingTurn | undefined {
        const streamingState = this.sessions.getStreamingIfPresent(processId);
        if (!streamingState || streamingState.turnFinalized) return undefined;
        const timeline = this.getTimelineBuffer(processId) ?? [];
        if (!streamingState.outputBuffer && timeline.length === 0) return undefined;
        return {
            content: streamingState.outputBuffer ?? '',
            timeline: mergeConsecutiveContentItems(timeline.map(item => ({ ...item }))),
        };
    }

    /**
     * Append the turn's final conversation turn, replacing any persisted
     * streaming turn (`filterStreaming: true` semantics are supplied by the
     * caller via `options`) and blocking subsequent streaming flushes for this
     * turn. Serialized against in-flight flushes via the per-process write
     * chain so a concurrent flush can neither interleave with nor land after
     * the final append.
     */
    protected appendFinalConversationTurn(
        processId: string,
        makeTurn: (turnIndex: number) => ConversationTurn,
        options?: Parameters<ProcessStore['appendConversationTurn']>[2],
        /** The turn this reply belongs to. A newer turn of the chat may run by now. */
        turn?: TurnRef,
    ): Promise<{ turn: ConversationTurn; allTurns: ConversationTurn[] } | undefined> {
        return this.chainTurnWrite(processId, async () => {
            // Stop already stored this turn's reply: it is the only one.
            const stopped = turn && stoppedReplies().result(processId, turn);
            if (stopped) {
                // The reply stays as Stop stored it. The rest of this write
                // (session and token details, the final status) is about the
                // chat itself: it applies only while this is the chat's latest
                // turn. Once a newer turn started, the newer turn's state wins.
                const more = options?.additionalUpdates;
                if (!more || stoppedReplies().superseded(processId, turn!)) {return stopped;}
                const current = typeof more === 'function' ? await getProcessInfo(this.store, processId) : undefined;
                const updates = typeof more === 'function' ? (current ? more(current) : undefined) : more;
                if (updates && Object.keys(updates).length > 0) {
                    if (updates.metadata) {
                        const head = current ?? await getProcessInfo(this.store, processId);
                        await this.store.updateProcess(processId, updates, head?.metadata);
                    } else {
                        await this.store.updateProcess(processId, updates as Parameters<ProcessStore['updateProcess']>[1] & { metadata?: never });
                    }
                }
                return stopped;
            }
            const streaming = this.sessions.getStreaming(processId);
            streaming.turnFinalized = true;
            try {
                return await this.store.appendConversationTurn(processId, makeTurn, options);
            } finally {
                stoppedReplies().done(processId, turn);
            }
        });
    }

    /**
     * The writer Stop uses to store a Node turn's stopped reply at once, in
     * the same write chain and with the same store call as the turn's own
     * final append (which then reuses it). Stores nothing if the turn already
     * stored its reply.
     */
    protected stoppedReplyWriter(
        processId: string,
        attribution?: () => Partial<ConversationTurn>,
    ): (turn: RunningTurn) => Promise<void> {
        return (turn) => this.chainTurnWrite(processId, async () => {
            if (!turn.isOpen()) {return;}
            const partial = this.capturePartialTurn(processId);
            let extra: Partial<ConversationTurn> = {};
            try { extra = attribution?.() ?? {}; } catch { /* not known yet: the turn has not got that far */ }
            this.sessions.getStreaming(processId).turnFinalized = true;
            const stored = await this.store.appendConversationTurn(processId, (turnIndex) => ({
                role: 'assistant' as const,
                content: partial.content,
                timestamp: new Date(),
                turnIndex,
                timeline: partial.timeline,
                interrupted: true,
                interruptionReason: USER_STOP_INTERRUPTION_REASON,
                ...(partial.suggestions ? { suggestions: partial.suggestions } : {}),
                ...extra,
            }), { filterStreaming: true });
            if (stored) {turn.record(stored);}
        });
    }

    /**
     * Builds the onStreamingChunk handler for a given process.
     *
     * Every chat turn treats a streamed chunk the same way: accumulate it into
     * the output buffer, merge it into the timeline, relay it over SSE, and let
     * the throttle decide whether to flush. `logLabel` only affects the debug
     * line written when SSE relay fails.
     */
    protected buildStreamingChunkHandler(
        processId: string,
        logLabel: string,
    ): (chunk: string) => void {
        return (chunk: string) => {
            this.appendOutputChunk(processId, chunk);
            this.appendTimelineItem(processId, { type: 'content', timestamp: new Date(), content: chunk });
            try {
                this.store.emitProcessOutput(processId, chunk);
            } catch (err) {
                // Non-fatal: the store may be a stub, and SSE relay must never
                // interrupt the turn.
                getLogger().debug(
                    LogCategory.AI,
                    `${logLabel} emitProcessOutput failed for ${processId}: ${err instanceof Error ? err.message : String(err)}`,
                );
            }
            this.checkThrottleAndFlush(processId);
        };
    }

    /**
     * Snapshot whatever the turn produced before it failed.
     *
     * Used by the error paths to persist an interrupted assistant turn instead
     * of losing streamed work. `hasPartial` is false when the turn produced no
     * content and no timeline, which is the signal to record an error-only turn.
     */
    protected capturePartialTurn(processId: string): PartialTurnSnapshot {
        const content = this.getOutputBuffer(processId);
        const timelineBuffer = this.getTimelineBuffer(processId);
        const timeline = timelineBuffer ? mergeConsecutiveContentItems([...timelineBuffer]) : [];
        const suggestions = this.getPendingSuggestions(processId);
        return {
            content,
            timeline,
            suggestions,
            hasPartial: content.length > 0 || timeline.length > 0,
        };
    }

    // ========================================================================
    // Tool event handling
    // ========================================================================

    /**
     * Builds the onToolEvent handler for a given process.
     * `computeTurnIndex` is called lazily at event time to determine the current turn index
     * for suggestion events — this allows callers to supply the correct index based on
     * conversation state at the time the event fires.
     */
    protected buildToolEventHandler(
        processId: string,
        computeTurnIndex: () => number,
    ): (event: ToolEvent) => void {
        return (event: ToolEvent) => {
            // Intercept suggestion tool completions — emit as dedicated SSE event
            if (event.type === 'tool-complete' && event.toolName === 'suggest_follow_ups') {
                try {
                    const parsed = JSON.parse(event.result || '{}');
                    const suggestions: string[] = Array.isArray(parsed?.suggestions) ? parsed.suggestions : [];
                    if (suggestions.length > 0) {
                        this.sessions.setPendingSuggestions(processId, suggestions);
                        this.store.emitProcessEvent(processId, {
                            type: 'suggestions',
                            suggestions,
                            turnIndex: computeTurnIndex(),
                        });
                    }
                } catch {
                    // Malformed suggestions — ignore silently
                }
                return;
            }

            // Progress is an in-place update of the running call, never a new
            // timeline row.
            if (event.type === 'tool-progress') {
                this.applyToolProgress(processId, event);
                return;
            }

            this.recordToolEvent(processId, event);
        };
    }

    /**
     * Closes the tool rows a stopped turn left running. A provider that is
     * aborted mid-tool never sends the call's end, so without this the card
     * (and the stored turn) would show it running forever. Each open call gets
     * a failed row and a live event saying it was stopped.
     */
    protected settleStoppedTools(processId: string, signal: AbortSignal): void {
        if (!signal.aborted) return;
        const open = new Map<string, string>();
        for (const item of this.getTimelineBuffer(processId) ?? []) {
            const call = item.toolCall;
            if (!call) continue;
            if (item.type === 'tool-start') open.set(call.id, call.name);
            else if (item.type === 'tool-complete' || item.type === 'tool-failed') open.delete(call.id);
        }
        for (const [toolCallId, toolName] of open) {
            this.recordToolEvent(processId, { type: 'tool-failed', toolCallId, toolName, error: USER_STOP_INTERRUPTION_REASON });
        }
    }

    /** Appends a tool start/end row to the turn's timeline and relays it live. */
    private recordToolEvent(processId: string, event: ToolEvent): void {
        // A gated LLM tool settles its approval before it finishes, so the
        // outcome rides on the terminal row and its event.
        const approvalOutcome = event.type !== 'tool-start'
            ? this.sessions.getStreamingIfPresent(processId)?.toolApprovalOutcomes.get(event.toolCallId)
            : undefined;

        // Append tool timeline item
        const timelineType = event.type === 'tool-start' ? 'tool-start'
            : event.type === 'tool-complete' ? 'tool-complete'
                : 'tool-failed';
        const now = new Date();
        const args = this.toolCallArgs(processId, event);
        this.appendTimelineItem(processId, {
            type: timelineType,
            timestamp: now,
            toolCall: {
                id: event.toolCallId,
                name: event.toolName || 'unknown',
                status: event.type === 'tool-start' ? 'running'
                    : event.type === 'tool-complete' ? 'completed' : 'failed',
                startTime: now,
                ...(event.type !== 'tool-start' ? { endTime: now } : {}),
                args,
                result: event.result,
                error: event.error,
                ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
                ...(approvalOutcome ? { approvalOutcome } : {}),
            },
        });
        try {
            this.store.emitProcessEvent(processId, {
                type: event.type,
                toolCallId: event.toolCallId,
                toolName: event.toolName,
                ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
                parameters: args,
                result: event.result,
                error: event.error,
                ...(approvalOutcome ? { approvalOutcome } : {}),
            });
        } catch {
            // Non-fatal
        }
        this.noteLiveStatus(processId, event);
        // Trigger throttled flush so tool-only sessions persist timeline
        this.checkThrottleAndFlush(processId);
    }

    /**
     * Builds the sink for `run_tool_script` inner-call events, which the tool
     * emits itself rather than the provider stream.
     *
     * Copilot hands the script the provider's tool-call id, so its rows nest
     * directly. Claude and Codex reach the script through the MCP bridge, which
     * mints its own id; an unknown parent id therefore falls back to the newest
     * running `run_tool_script` row, fixed per script so its calls stay together.
     */
    protected buildNestedToolEventHandler(processId: string): (event: ToolEvent) => void {
        // The turn index only matters for `suggest_follow_ups`, which scripts cannot call.
        const handler = this.buildToolEventHandler(processId, () => 0);
        const parentIds = new Map<string, string>();
        return (event: ToolEvent) => {
            const parentId = event.parentToolCallId;
            if (!parentId) return handler(event);
            let resolved = parentIds.get(parentId);
            if (!resolved) {
                const buffer = this.getTimelineBuffer(processId) ?? [];
                resolved = buffer.some(item => item.toolCall?.id === parentId)
                    ? parentId
                    : findLatestToolCall(buffer, tc =>
                        tc.status === 'running'
                        && isSameToolName(tc.name, 'run_tool_script')
                        && !buffer.some(item => item.toolCall?.id === tc.id && item.toolCall.status !== 'running'))?.id ?? parentId;
                parentIds.set(parentId, resolved);
            }
            const nested = { ...event, parentToolCallId: resolved };
            handler(nested);
            // A turn coc-server writes takes the row there; the event above is not its own.
            this.store.noteNestedToolEvent?.(processId, nested);
        };
    }

    /**
     * Where a turn's tools note what they did on its timeline: this process's,
     * or `coc-server`'s for a turn that runs there.
     */
    protected timelineNotes(processId: string, elsewhere: boolean | undefined): {
        onLlmToolApprovalDecision: (record: LlmToolApprovalRecord) => void;
        onNestedToolEvent: (event: ToolEvent) => void;
    } {
        if (elsewhere) {
            const { approval, nested } = turnWrites().noteOn(processId);
            return { onLlmToolApprovalDecision: approval, onNestedToolEvent: nested };
        }
        return {
            onLlmToolApprovalDecision: record => this.recordLlmToolApproval(processId, record),
            onNestedToolEvent: this.buildNestedToolEventHandler(processId),
        };
    }

    /**
     * Records how the approval gate settled a gated LLM tool call. The outcome
     * is stamped onto the call's running row now and onto its terminal row
     * when the call finishes, so the timeline can show the badge.
     *
     * Copilot hands the handler the provider's tool-call id. Claude and Codex
     * reach CoC tools through the MCP bridge, which mints its own id, so the
     * fallback is the newest running row for the same tool not yet stamped.
     */
    protected recordLlmToolApproval(processId: string, record: LlmToolApprovalRecord): void {
        const buffer = this.getTimelineBuffer(processId) ?? [];
        let target = record.toolCallId
            ? findLatestToolCall(buffer, tc => tc.id === record.toolCallId)
            : undefined;
        if (!target) {
            target = findLatestToolCall(buffer, tc =>
                tc.status === 'running'
                && !tc.approvalOutcome
                && isSameToolName(tc.name, record.toolName)
                && !buffer.some(item => item.toolCall?.id === tc.id && item.toolCall.status !== 'running'));
        }
        const toolCallId = target?.id ?? record.toolCallId;
        if (!toolCallId) { return; }
        if (target) { target.approvalOutcome = record.outcome; }
        this.getOrCreateStreamingState(processId).toolApprovalOutcomes.set(toolCallId, record.outcome);
        // A turn coc-server writes keeps its live rows there.
        this.store.noteToolApproval?.(processId, { toolName: record.toolName, toolCallId, outcome: record.outcome });
    }

    /**
     * Applies a `tool-progress` event to the buffered running tool snapshot.
     *
     * Updates the latest timeline entry for the tool call in place — no new
     * timeline item — then emits a live process event for SSE consumers and
     * lets the normal throttled flush persist the message, so a reconnect
     * restores the running row with its latest status. A message for an unknown
     * call, or for one whose latest entry has already settled, is dropped:
     * terminal state wins.
     */
    private applyToolProgress(processId: string, event: ToolEvent): void {
        const progressMessage = event.progressMessage?.trim();
        if (!progressMessage) { return; }

        const buffer = this.getTimelineBuffer(processId);
        if (!buffer) { return; }
        let snapshot: TimelineItem | undefined;
        for (let i = buffer.length - 1; i >= 0; i--) {
            if (buffer[i].toolCall?.id === event.toolCallId) { snapshot = buffer[i]; break; }
        }
        if (!snapshot?.toolCall || snapshot.toolCall.status !== 'running') { return; }
        snapshot.toolCall.progressMessage = progressMessage;

        try {
            this.store.emitProcessEvent(processId, {
                type: 'tool-progress',
                toolCallId: event.toolCallId,
                toolName: event.toolName,
                ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
                progressMessage,
            });
        } catch {
            // Non-fatal
        }
        this.checkThrottleAndFlush(processId);
    }

    /**
     * Builds the onBackgroundTasksChanged handler for a given process.
     * Records the snapshot so a stream that connects later can replay it, then
     * emits a 'background-tasks' ProcessOutputEvent so SSE can relay it live.
     */
    protected buildBackgroundTaskHandler(
        processId: string,
    ): (tasks: BackgroundTasksInfo) => void {
        return (tasks: BackgroundTasksInfo) => {
            if (tasks.afterTurn) {
                // Shells that keep running once the turn ends: tracked until
                // their process exits; the turn's end writes the status line.
                this.backgroundCommands.set(processId, tasks.backgroundShells.flatMap(shell =>
                    typeof shell.pid === 'number'
                        ? [{ id: shell.id, pid: shell.pid, ...(shell.description ? { description: shell.description } : {}) }]
                        : []));
                return;
            }
            const agentIdle = tasks.agentIdle === true && tasks.backgroundTotalActive > 0;
            try {
                this.backgroundTasks.record(processId, tasks);
                this.store.emitProcessEvent(processId, {
                    type: 'background-tasks',
                    backgroundAgents: tasks.backgroundAgents,
                    backgroundShells: tasks.backgroundShells,
                    backgroundTotalActive: tasks.backgroundTotalActive,
                    backgroundWaitingForDrain: tasks.backgroundWaitingForDrain,
                    ...(agentIdle ? { backgroundAgentIdle: true } : {}),
                });
            } catch {
                // Non-fatal
            }
            // Lists show "reply finished, still running" instead of Working.
            this.writeResidualLiveStatus(processId, agentIdle
                ? formatResidualTasksStatus([...tasks.backgroundShells, ...tasks.backgroundAgents])
                : undefined);
            if (agentIdle) {
                // The reply is complete but the turn stays open for the tasks.
                // Throttled flushes may have stopped at the first chunk, and
                // the final write waits for the tasks: store the whole reply
                // now so any read in this window sees all of it.
                void this.flushConversationTurn(processId, true);
                this.onBackgroundAgentIdle(processId);
            }
        };
    }

    /**
     * The agent's reply is done and only background tasks keep the turn open.
     * Chat executors deliver messages queued for the chat now, since the
     * agent is idle (see `ChatBaseExecutor`).
     */
    protected onBackgroundAgentIdle(_processId: string): void { /* no-op by default */ }

    /**
     * Set (`text`) or clear (`undefined`) the residual-tasks live status. A
     * clear only removes a residual line, never a real intent or todo step.
     * A clear skips the read unless this executor set the line, or `force`
     * (a turn start, which also covers a line left by a server restart).
     */
    protected writeResidualLiveStatus(processId: string, text: string | undefined, force = false): void {
        if (text === undefined && !force && !this.residualStatusProcesses.has(processId)) return;
        if (text === undefined) this.residualStatusProcesses.delete(processId);
        else this.residualStatusProcesses.add(processId);
        this.queueLiveStatusWrite(processId, async () => {
            const proc = await getProcessInfo(this.store, processId);
            if (!proc) return;
            const current = (proc.metadata as { liveStatus?: { text?: string } } | undefined)?.liveStatus?.text;
            if (text === undefined ? !isResidualTasksStatus(current) : text === current) return;
            const { liveStatus: _cleared, ...rest } = (proc.metadata ?? {}) as GenericProcessMetadata & { liveStatus?: unknown };
            const metadata: GenericProcessMetadata = {
                ...rest,
                type: proc.metadata?.type ?? 'chat',
                ...(text !== undefined ? { liveStatus: { text, at: new Date().toISOString() } } : {}),
            };
            await this.store.updateProcess(processId, { metadata }, proc.metadata);
        }, 'residual-tasks status');
    }

    /**
     * Builds the onCompaction handler for a given process.
     * Keeps one 'compaction' timeline item per provider compaction in the
     * streaming turn, updated in place as it settles, and relays each change
     * as a 'compaction' process event. Observational: never fails the turn.
     */
    protected buildCompactionHandler(
        processId: string,
    ): (event: ProviderCompactionEvent) => void {
        return (event: ProviderCompactionEvent) => {
            try {
                const streaming = this.sessions.getStreaming(processId);
                const existing = streaming.timelineBuffer.find(item =>
                    item.type === 'compaction' && item.compaction?.id === event.id);
                const compaction: ProviderCompactionEvent = existing?.compaction
                    ? { ...existing.compaction, ...event }
                    : event;
                if (existing) {
                    existing.compaction = compaction;
                } else {
                    this.appendTimelineItem(processId, { type: 'compaction', timestamp: new Date(), compaction });
                }
                this.store.emitProcessEvent(processId, { type: 'compaction', compaction });
            } catch (err) {
                getLogger().debug(
                    LogCategory.AI,
                    `[BaseExecutor] Failed to record provider compaction for ${processId}: ${err instanceof Error ? err.message : String(err)}`,
                );
                return;
            }
            this.checkThrottleAndFlush(processId);
        };
    }

    /**
     * Records `/goal` checks between rounds of a goal turn: one 'goal-check'
     * timeline item per check id, updated in place as it settles, streamed as a
     * 'goal-check' process event.
     */
    protected buildGoalCheckHandler(processId: string): (event: GoalCheckEvent) => void {
        return (event: GoalCheckEvent) => {
            try {
                const streaming = this.sessions.getStreaming(processId);
                const existing = streaming.timelineBuffer.find(item =>
                    item.type === 'goal-check' && item.goalCheck?.id === event.id);
                if (existing) {
                    existing.goalCheck = event;
                } else {
                    this.appendTimelineItem(processId, { type: 'goal-check', timestamp: new Date(), goalCheck: event });
                }
                this.store.emitProcessEvent(processId, { type: 'goal-check', goalCheck: event });
            } catch (err) {
                getLogger().debug(
                    LogCategory.AI,
                    `[BaseExecutor] Failed to record goal check for ${processId}: ${err instanceof Error ? err.message : String(err)}`,
                );
                return;
            }
            this.checkThrottleAndFlush(processId);
        };
    }

    /**
     * Builds the onTokenUsage handler for a given process.
     *
     * Relays mid-turn usage over the *existing* `token-usage` process event, using
     * the same `session*` payload fields the turn-end emission uses — the client
     * already applies them idempotently, so the meter moves with no client change.
     *
     * Mid-turn values are streamed only: nothing is written to the process store
     * here. The store keeps its one write per turn at turn end, so a crashed
     * process can never leave a half-turn value for `conversation-snapshot` to
     * replay as if it were final.
     */
    protected buildMidTurnTokenUsageHandler(
        processId: string,
    ): (usage: MidTurnTokenUsage) => void {
        return (usage: MidTurnTokenUsage) => {
            if (!usage) { return; }
            // Nothing worth rendering — the meter needs at least one of the two.
            if (usage.tokenLimit == null && usage.currentTokens == null) { return; }
            try {
                this.store.emitProcessEvent(processId, {
                    type: 'token-usage',
                    ...(usage.tokenLimit          != null ? { sessionTokenLimit:         usage.tokenLimit }          : {}),
                    ...(usage.currentTokens       != null ? { sessionCurrentTokens:      usage.currentTokens }       : {}),
                    ...(usage.systemTokens        != null ? { sessionSystemTokens:       usage.systemTokens }        : {}),
                    ...(usage.toolDefinitionsTokens != null ? { sessionToolTokens:       usage.toolDefinitionsTokens } : {}),
                    ...(usage.conversationTokens  != null ? { sessionConversationTokens: usage.conversationTokens }  : {}),
                });
            } catch (err) {
                // Non-fatal by contract: mid-turn usage must never fail a turn.
                getLogger().debug(
                    LogCategory.AI,
                    `[BaseExecutor] Failed to emit mid-turn token usage for ${processId}: ${err instanceof Error ? err.message : String(err)}`,
                );
            }
        };
    }

    // ========================================================================
    // Output file management
    // ========================================================================

    /**
     * Persist accumulated conversation output to disk.
     * Non-fatal: errors are silently ignored.
     */
    protected async persistOutput(processId: string, content: string, workspaceId?: string): Promise<void> {
        if (!content || !this.dataDir) { return; }
        try {
            const outputPath = await OutputFileManager.saveOutput(processId, content, this.dataDir, workspaceId);
            if (outputPath) {
                await this.store.updateProcess(processId, { rawStdoutFilePath: outputPath });
            }
        } catch {
            // Non-fatal: don't fail the task because of output persistence
        }
    }
}

function findLatestToolCall(
    buffer: readonly TimelineItem[],
    match: (toolCall: NonNullable<TimelineItem['toolCall']>) => boolean,
): TimelineItem['toolCall'] {
    for (let i = buffer.length - 1; i >= 0; i--) {
        const toolCall = buffer[i].toolCall;
        if (toolCall && match(toolCall)) { return toolCall; }
    }
    return undefined;
}

/** `ask_user` matches `ask_user` and an MCP-qualified `mcp__coc_llm_tools__ask_user`. */
function isSameToolName(eventName: string, toolName: string): boolean {
    return eventName === toolName || eventName.endsWith(`__${toolName}`) || eventName.endsWith(`.${toolName}`);
}
