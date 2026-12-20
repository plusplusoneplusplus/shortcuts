/**
 * StreamingSession — thin orchestrator that wires collaborators.
 *
 * Delegates state management to `StreamingStateMachine`, timer management
 * to `TurnEngine`, and telemetry to `SessionTelemetry`.
 * The session itself handles SDK event dispatch, message sending,
 * and cleanup coordination.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * Race conditions addressed
 * ─────────────────────────────────────────────────────────────────────────────
 *   • turn_end grace fires while session.idle is also in flight:
 *     first settle() wins; the second is a no-op (state guard).
 *   • turn_end starts grace timer; immediately turn_start cancels it:
 *     handleTurnStart() clears turnEndGraceTimer before it can fire.
 *   • wall-clock timeout fires concurrently with session.idle:
 *     first settle()/settleError() wins; state is already terminal
 *     for the second call, so it is silently ignored.
 *   • a steer is accepted just before session.idle:
 *     idle does not settle while the steered `user.message` is still
 *     outstanding, so the steered reply lands in this run. If that event
 *     never arrives, the turn-end grace timer settles the run.
 */

import { createSessionLogger } from './logger';
import type { ToolCall } from './tool-call';
import type { Attachment, ProviderCompactionEvent, TokenUsage } from './types';
import type { DeliveryMode } from '@plusplusoneplusplus/coc-shared';
import { StreamingStateMachine, StreamingState } from './streaming-state-machine';
import { TurnEngine } from './turn-engine';
import { SessionTelemetry } from './session-telemetry';
import { createAnswerFallback } from './answer-fallback';
import { separateTextBlock } from './text-blocks';
import { bareCocLlmToolName } from './llm-tools/mcp-config';
import type { CapturedToolExecutionResult } from './tool-result-images';

// Re-export for backward compatibility
export { StreamingState } from './streaming-state-machine';

// ============================================================================
// Types
// ============================================================================

/** Result returned by StreamingSession.run(). */
export interface StreamingResult {
    response: string;
    tokenUsage?: TokenUsage;
    /** Number of assistant turns completed during the session. */
    turnCount: number;
    /** Tool calls captured during the session (if any). */
    toolCalls?: ToolCall[];
    /**
     * Copilot-SDK event id of the `user.message` event that began this turn,
     * captured from the live event stream. Used as the durable anchor for
     * history rewind/truncation. Undefined when no `user.message` event was
     * observed (e.g. providers that do not emit one) — such turns are not
     * rewindable.
     */
    userMessageEventId?: string;
}

/**
 * Minimal interface for a streamable SDK session.
 * The SDK's `CopilotSession` is a strict superset and is structurally
 * compatible with this interface.
 */
export interface IStreamableSession {
    sessionId: string;
    on?: (handler: (event: ISessionEvent) => void) => () => void;
    send?: (options: {
        prompt: string;
        attachments?: Attachment[];
        mode?: DeliveryMode;
    }) => Promise<string | void>;
    /** Soft-abort: signals the SDK to stop in-flight work without disconnecting the session. */
    abort?(): Promise<void>;
    disconnect(): Promise<void>;
    /** Copilot RPC surface; only the session plan's SQL todos are read here. */
    rpc?: unknown;
}

/** SDK event fired by the streaming session. */
export interface ISessionEvent {
    type: string;
    /** Sub-agent instance identifier; absent for main-agent events. */
    agentId?: string;
    /**
     * Unique event identifier (UUID v4) carried on the event itself — not in
     * `data`. Present on persisted session events such as `user.message`; used
     * to anchor history truncation/rewind.
     */
    id?: string;
    data?: {
        content?: string;
        deltaContent?: string;
        reasoningText?: string;
        message?: string;
        stack?: string;
        // Session error category (session.error), e.g. 'query'
        errorType?: string;
        turnId?: string;
        // Token usage (assistant.usage)
        inputTokens?: number;
        outputTokens?: number;
        cacheReadTokens?: number;
        cacheWriteTokens?: number;
        cost?: number;
        duration?: number;
        // Session quota (session.usage_info)
        tokenLimit?: number;
        currentTokens?: number;
        systemTokens?: number;
        toolDefinitionsTokens?: number;
        conversationTokens?: number;
        // Tool execution (tool.execution_start / tool.execution_complete)
        toolCallId?: string;
        toolName?: string;
        mcpServerName?: string;
        mcpToolName?: string;
        arguments?: unknown;
        parentToolCallId?: string;
        success?: boolean;
        result?: CapturedToolExecutionResult;
        error?: { message?: string; code?: string };
        toolTelemetry?: Record<string, unknown>;
        // Tool progress (tool.execution_progress)
        progressMessage?: string;
        // Tool partial result (tool.execution_partial_result)
        partialOutput?: string;
        // Session info (session.info)
        infoType?: string;
        // Assistant intent (assistant.intent)
        intent?: string;
        // Agent mode change (session.agent_mode_change)
        previous_mode?: string;
        new_mode?: string;
        // Assistant message tool requests
        toolRequests?: Array<{ toolCallId: string; name: string; mcpServerName?: string; mcpToolName?: string; arguments?: unknown }>;
        // Abort reason
        reason?: string;
    };
}

/** Snapshot of active background tasks (agents and shells) spawned by the SDK. */
export interface BackgroundTasksInfo {
    backgroundAgents: Array<{ id: string; type?: string; description?: string }>;
    /** `pid` is set when the provider reports the shell's process id. */
    backgroundShells: Array<{ id: string; type?: string; description?: string; pid?: number }>;
    backgroundTotalActive: number;
    /** True when the session has deferred settlement because of active tasks. */
    backgroundWaitingForDrain: boolean;
    /**
     * True when the agent finished its reply and only these tasks keep the
     * turn open: the agent is idle, so a new message is delivered at once
     * (steered) instead of waiting for the tasks to end.
     */
    agentIdle?: boolean;
    /**
     * Sent once as the turn ends, by providers that can tell: the shells that
     * keep running outside the finished turn (each with a `pid`), so the host
     * can track them until their process exits. Copilot reports these (see
     * `listRunningCopilotShells`). Claude holds the turn open while its
     * background shells run and stops them with it, so it never sends this.
     * Codex and ACP agents report no background shells at all.
     */
    afterTurn?: boolean;
}

/** Options passed to StreamingSession.run(). */
export interface StreamingSessionRunOptions {
    prompt: string;
    timeoutMs: number;
    onStreamingChunk?: (chunk: string) => void;
    /** Shared map; mutated in place so callers can read captured calls after run(). */
    toolCallsMap?: Map<string, ToolCall>;
    onToolEvent?: (event: ToolEvent) => void;
    /** Mid-turn usage sink. See SendMessageOptions.onTokenUsage. */
    onTokenUsage?: import('./mid-turn-usage').MidTurnTokenUsageCallback;
    /** Per-tool-name observational callbacks. See SendMessageOptions.toolResultInterceptors. */
    toolResultInterceptors?: Record<string, import('./types').ToolResultInterceptor>;
    /** Callback invoked whenever background task state changes (agents/shells start or stop). */
    onBackgroundTasksChanged?: (tasks: BackgroundTasksInfo) => void;
    /** Provider-run compaction sink. See SendMessageOptions.onCompaction. */
    onCompaction?: (event: import('./types').ProviderCompactionEvent) => void;
    /** Configure turn-scoped resources on the shared engine before events start. */
    onTurnEngine?: (engine: TurnEngine) => void;
    idleTimeoutMs?: number;
    attachments?: Attachment[];
    deliveryMode?: DeliveryMode;
    /** Original caller session ID; used only to suppress the deliveryMode warning. */
    callerSessionId?: string;
}

import type { ToolEvent } from './types';

// ============================================================================
// StreamingSession
// ============================================================================

export class StreamingSession {
    // ── Collaborators ────────────────────────────────────────────────────────
    private readonly stateMachine = new StreamingStateMachine();
    private timers!: TurnEngine;
    private telemetry!: SessionTelemetry;
    private readonly answerFallback = createAnswerFallback();

    // ── Session subscription ─────────────────────────────────────────────────
    private unsubscribe?: () => void;

    // ── Promise control ──────────────────────────────────────────────────────
    private resolve?: (value: StreamingResult) => void;
    private reject?: (error: Error) => void;

    // ── Background task tracking ────────────────────────────────────────────
    private waitingForBackgroundTasks = false;
    /** The main agent's latest assistant.message had no text and no tool calls. */
    private lastAnswerEmpty = false;

    // ── Rewind anchor ────────────────────────────────────────────────────────
    /**
     * Event id of the FIRST `user.message` event observed during this run.
     * A single run() == one send() == one CoC user turn; capturing the earliest
     * user.message ensures truncation later removes the whole turn and
     * everything after it, even if steering/queuing emits more than one.
     */
    private userMessageEventId?: string;
    /** The last text chunk sent, and whether a message ended since (the next delta starts a new one). */
    private lastChunk?: string;
    private messageEnded = false;

    private pendingCompaction?: ProviderCompactionEvent;
    /** A reply boundary arrived, but disconnect would cancel native compaction. */
    private compactionDeferred = false;

    // ── Steering ─────────────────────────────────────────────────────────────
    /** Steers sent into this run; each one adds a `user.message` event. */
    private steersAccepted = 0;
    /** `user.message` events seen; the first one is this run's own prompt. */
    private userMessagesSeen = 0;
    /** session.idle arrived while a steer was outstanding; settle is deferred. */
    private idleDeferred = false;

    // ── Misc ─────────────────────────────────────────────────────────────────
    private streamingStartTime = 0;
    private sessionLog!: ReturnType<typeof createSessionLogger>;
    private session!: IStreamableSession;
    private options!: StreamingSessionRunOptions;

    /**
     * Run the streaming session against `session` with the given options.
     * Can only be called once per instance.
     */
    run(session: IStreamableSession, options: StreamingSessionRunOptions): Promise<StreamingResult> {
        this.stateMachine.start(); // throws if not Idle

        this.session = session;
        this.options = options;
        this.telemetry = new SessionTelemetry(options.toolCallsMap);
        this.sessionLog = createSessionLogger(session.sessionId);
        this.streamingStartTime = Date.now();

        return new Promise<StreamingResult>((resolve, reject) => {
            this.resolve = resolve;
            this.reject = reject;
            try {
                this.startTimers();
                this.subscribeToEvents();
                this.sendMessage();
            } catch (error) {
                this.settleError(error instanceof Error ? error : new Error(String(error)));
            }
        });
    }

    /**
     * Send `prompt` into this live run (`mode: 'immediate'`). Returns false
     * once the run has started to settle, so the caller can queue instead —
     * an accepted steer is always answered inside this run.
     */
    async steer(prompt: string, attachments?: Attachment[]): Promise<boolean> {
        if (!this.stateMachine.isStreaming || !this.session.send) { return false; }
        this.steersAccepted++;
        try {
            await this.session.send({ prompt, ...(attachments?.length ? { attachments } : {}), mode: 'immediate' });
            return true;
        } catch (error) {
            this.steersAccepted--;
            this.sessionLog.debug({ err: error }, 'Steer send failed');
            if ((this.idleDeferred || this.compactionDeferred) && !this.steerPending) { this.settleWithResult(); }
            return false;
        }
    }

    /** True while an accepted steer has not shown up as a `user.message` yet. */
    private get steerPending(): boolean {
        return this.steersAccepted > Math.max(0, this.userMessagesSeen - 1);
    }

    // ── Accessors for tests (backward compat with existing test assertions) ─
    private get state(): StreamingState { return this.stateMachine.state; }
    private get turnEndGraceTimer(): ReturnType<typeof setTimeout> | null {
        return this.timers?.hasTurnEndGraceTimer ? ({} as any) : null;
    }

    // ── Setup ────────────────────────────────────────────────────────────────

    private startTimers(): void {
        this.timers = new TurnEngine(
            {
                timeoutMs: this.options.timeoutMs,
                idleTimeoutMs: this.options.idleTimeoutMs,
            },
            {
                onCompaction: event => this.options.onCompaction?.(event),
                onCompactionError: cbError => this.sessionLog.debug({ err: cbError }, 'onCompaction callback error'),
                onCleanupError: error => this.sessionLog.debug({ err: error }, 'Turn cleanup callback error'),
                onTimeout: () => {
                    if (this.telemetry.activeToolCalls.size > 0) {
                        this.sessionLog.error(
                            { activeToolCount: this.telemetry.activeToolCalls.size, activeTools: this.telemetry.getActiveToolDescriptions() },
                            'Timeout with active tool call(s)',
                        );
                    }
                    this.sessionLog.error(
                        { elapsedMs: this.options.timeoutMs, activeTools: [...this.telemetry.activeToolCalls.keys()] },
                        'Force-disconnecting session due to timeout',
                    );
                    this.session.disconnect().catch(() => {});
                    this.settleError(new Error(`Request timed out after ${this.options.timeoutMs}ms`));
                },
                // Suppress idle timeout while tools or native compaction are in flight.
                // A long-running tool (e.g. ask_user, which blocks on a
                // user widget) emits no SDK events while waiting; the
                // agent is provably not idle, just blocked on a tool.
                // The wall-clock `timeoutMs` still applies as a hard cap.
                isIdleSuppressed: () => this.telemetry.activeToolCalls.size > 0 || !!this.pendingCompaction,
                onIdleSuppressed: (elapsedMs: number) => {
                    this.sessionLog.debug(
                        {
                            elapsedMs,
                            activeToolCount: this.telemetry.activeToolCalls.size,
                            activeTools: this.telemetry.getActiveToolDescriptions(),
                            compactionId: this.pendingCompaction?.id,
                        },
                        'Idle timeout suppressed — tool call(s) or compaction in flight; rescheduling',
                    );
                },
                onIdleTimeout: () => {
                    const effectiveIdleMs = this.options.idleTimeoutMs ?? 0;
                    this.sessionLog.error(
                        { elapsedMs: effectiveIdleMs },
                        'Force-disconnecting session due to idle timeout',
                    );
                    this.session.disconnect().catch(() => {});
                    this.settleError(new Error(`Request idle-timed out after ${effectiveIdleMs}ms with no activity`));
                },
                onTurnEndGrace: () => {
                    if (this.idleDeferred) {
                        this.sessionLog.debug('Steered message never arrived after idle — settling');
                        this.settleWithResult();
                        return;
                    }
                    if (this.steerPending) {
                        this.sessionLog.debug('Turn-end grace fired but a steer is outstanding — skipping');
                        return;
                    }
                    if (this.waitingForBackgroundTasks) {
                        this.sessionLog.debug('Turn-end grace fired but background tasks still active — skipping');
                        return;
                    }
                    if (this.stateMachine.isStreaming && (
                        this.telemetry.allMessages.length > 0
                        || this.telemetry.response
                        || this.answerFallback.hasPending()
                    )) {
                        this.sessionLog.debug({ turn: this.telemetry.turnCount }, 'Settling after turn_end grace period');
                        this.settleWithResult();
                    }
                },
            },
        );
        this.options.onTurnEngine?.(this.timers);
        this.timers.start();
    }

    private subscribeToEvents(): void {
        this.unsubscribe = this.session.on!((event: ISessionEvent) => {
            this.handleEvent(event);
        });
    }

    private sendMessage(): void {
        const { prompt, attachments, deliveryMode, callerSessionId } = this.options;

        if (deliveryMode && !callerSessionId) {
            this.sessionLog.warn(
                'deliveryMode is set but this is a one-shot session — ' +
                'delivery mode is only meaningful for resumed sessions ' +
                '(pass sessionId to resume). The option will be forwarded ' +
                'to session.send() but may have no observable effect.',
            );
        }

        this.session.send!({ prompt, attachments, mode: deliveryMode }).catch(error => {
            this.settleError(error instanceof Error ? error : new Error(String(error)));
        });
    }

    // ── State machine ────────────────────────────────────────────────────────

    private cleanup(error = 'Session ended before context compaction completed'): void {
        this.failPendingCompaction(error);
        if (this.unsubscribe) {
            this.unsubscribe();
        }
        this.timers.cleanup();
    }

    private failPendingCompaction(error: string): void {
        if (this.pendingCompaction) {
            this.emitCompaction({ ...this.pendingCompaction, phase: 'failed', error });
            this.pendingCompaction = undefined;
        }
    }

    private settle(value: StreamingResult): void {
        if (this.stateMachine.settle()) {
            this.cleanup();
            this.resolve!(value);
        }
    }

    private settleError(error: Error): void {
        if (this.stateMachine.cancel()) {
            this.cleanup(error.message);
            this.reject!(error);
        }
    }

    private settleWithResult(): void {
        if (this.stateMachine.isStreaming && this.pendingCompaction) {
            this.compactionDeferred = true;
            this.timers.cancelTurnEndGrace();
            this.sessionLog.debug({ compactionId: this.pendingCompaction.id }, 'Draining compaction before session disconnect');
            return;
        }
        if (this.stateMachine.isStreaming) {
            const recovered = this.answerFallback.takePending();
            if (recovered) {
                this.telemetry.allMessages.push(recovered);
                this.emitStreamingChunk(recovered);
            }
        }
        const joinedMessages = this.telemetry.allMessages.length > 0
            ? this.telemetry.allMessages.filter(m => m.trim()).join('\n\n')
            : '';
        const result = joinedMessages || this.telemetry.response;
        const elapsedMs = Date.now() - this.streamingStartTime;
        this.sessionLog.info(
            { totalChars: result.length, turns: this.telemetry.turnCount, messages: this.telemetry.allMessages.length, elapsedMs },
            'Streaming completed',
        );
        if (this.telemetry.activeToolCalls.size > 0) {
            this.sessionLog.debug(
                { activeToolCount: this.telemetry.activeToolCalls.size, staleTools: this.telemetry.getActiveToolDescriptions() },
                'WARNING: tool call(s) still active at settle',
            );
        }
        this.settle({
            response: result,
            tokenUsage: this.telemetry.buildTokenUsage(),
            turnCount: this.telemetry.turnCount,
            toolCalls: this.telemetry.getCapturedToolCalls(),
            userMessageEventId: this.userMessageEventId,
        });
    }

    // ── Event dispatcher ─────────────────────────────────────────────────────

    private handleEvent(event: ISessionEvent): void {
        switch (event.type) {
            case 'user.message':              this.handleUserMessage(event);   break;
            case 'assistant.message_delta':   this.handleMessageDelta(event);  break;
            case 'assistant.message':         this.handleMessage(event);       break;
            case 'assistant.turn_start':      this.handleTurnStart();          break;
            case 'assistant.turn_end':        this.handleTurnEnd();            break;
            case 'session.idle':              this.handleSessionIdle();        break;
            case 'session.error':             this.handleSessionError(event);  break;
            case 'assistant.usage':           this.handleUsage(event);         break;
            case 'session.usage_info':        this.handleUsageInfo(event.data); break;
            case 'tool.execution_start':      this.handleToolStart(event);     break;
            case 'tool.execution_complete':   this.handleToolComplete(event);  break;
            case 'tool.execution_progress':   this.handleToolProgress(event);  break;
            case 'session.compaction_start':  this.handleCompactionStart(event);    break;
            case 'session.compaction_complete': this.handleCompactionComplete(event); break;
            case 'session.background_tasks_changed':
                this.handleBackgroundTasksChanged(); break;
            case 'session.todos_changed':     this.handleTodosChanged();       break;
            case 'assistant.intent':
                this.sessionLog.debug({ intent: event.data?.intent }, 'Assistant intent');
                break;
            case 'session.info':
                this.sessionLog.debug({ infoType: event.data?.infoType, message: event.data?.message }, 'Session info');
                break;
            case 'abort':
                this.sessionLog.debug({ reason: event.data?.reason }, 'Session aborted — settling with partial result');
                this.failPendingCompaction('Session ended before context compaction completed');
                this.settleWithResult();
                break;
        }
    }

    // ── Event handlers ───────────────────────────────────────────────────────

    /**
     * Capture the copilot-sdk `user.message` event id as the durable rewind
     * anchor for this turn. Only the first one seen is kept: per the AC-01
     * multi-event-turn rule, steering/queued sends may emit additional
     * user.message events within one run, but truncating at the earliest event
     * drops the whole turn and everything after it. Events without an `id` are
     * ignored, leaving the turn non-rewindable.
     */
    private handleUserMessage(event: ISessionEvent): void {
        this.compactionDeferred = false;
        this.userMessagesSeen++;
        if (this.idleDeferred && !this.steerPending) {
            // The steered message is running now; its own idle settles the run.
            this.idleDeferred = false;
            this.timers.cancelTurnEndGrace();
        }
        if (this.userMessageEventId || !event.id) { return; }
        this.userMessageEventId = event.id;
        this.sessionLog.debug({ userMessageEventId: event.id }, 'Captured user.message event id');
    }

    private handleMessageDelta(event: ISessionEvent): void {
        let delta = event.data?.deltaContent || '';
        if (delta && this.messageEnded) {
            delta = separateTextBlock(this.lastChunk, delta);
        }
        this.telemetry.response += delta;
        if (delta) {
            this.messageEnded = false;
            this.timers.resetIdleTimer();
            if (!event.agentId && !event.data?.parentToolCallId && delta.trim()) {
                this.answerFallback.onText();
            }
            this.emitStreamingChunk(delta);
        }
    }

    private emitStreamingChunk(chunk: string): void {
        this.lastChunk = chunk;
        if (this.options.onStreamingChunk) {
            try {
                this.options.onStreamingChunk(chunk);
            } catch (cbError) {
                this.sessionLog.debug({ err: cbError }, 'onStreamingChunk callback error');
            }
        }
    }

    private handleMessage(event: ISessionEvent): void {
        const messageContent = event.data?.content || '';
        if (messageContent) {
            this.telemetry.allMessages.push(messageContent);
            this.messageEnded = true;
        }
        if (!event.agentId && !event.data?.parentToolCallId) {
            this.lastAnswerEmpty = !messageContent.trim() && !event.data?.toolRequests?.length;
            if (messageContent.trim()) this.answerFallback.onText();
            if (event.data?.reasoningText) this.answerFallback.onThinking(event.data.reasoningText);
            for (const request of event.data?.toolRequests ?? []) {
                const recovered = this.answerFallback.onToolUse(bareCocLlmToolName(request.name, request.mcpServerName, request.mcpToolName));
                if (recovered) {
                    this.timers.resetIdleTimer();
                }
            }
        }
        this.sessionLog.debug(
            { messageNum: this.telemetry.allMessages.length, chars: messageContent.length },
            'Received message',
        );
        if (event.data?.toolRequests?.length) {
            const toolNames = event.data.toolRequests.map(t => t.name);
            this.sessionLog.debug(
                { toolRequestCount: event.data.toolRequests.length, toolNames },
                'Message includes tool requests',
            );
        }
        // If no delta chunks were received but we have a streaming callback,
        // emit the full message as a single chunk so SSE consumers get content.
        if (this.options.onStreamingChunk && messageContent && !this.telemetry.response) {
            this.timers.resetIdleTimer();
            this.emitStreamingChunk(separateTextBlock(this.lastChunk, messageContent));
        }
    }

    private handleTurnStart(): void {
        this.compactionDeferred = false;
        const elapsedMs = Date.now() - this.streamingStartTime;
        this.sessionLog.debug({ elapsedMs, activeToolCalls: this.telemetry.activeToolCalls.size }, 'Turn starting');
        if (this.timers.hasTurnEndGraceTimer) {
            this.timers.cancelTurnEndGrace();
            this.sessionLog.debug('Cancelled turn_end grace timer — new turn starting');
        }
    }

    private handleTurnEnd(): void {
        this.telemetry.turnCount++;
        this.sessionLog.debug({ turn: this.telemetry.turnCount, messages: this.telemetry.allMessages.length }, 'Turn ended');
        if (this.stateMachine.isStreaming) {
            this.timers.startTurnEndGrace();
        }
    }

    private handleSessionIdle(): void {
        this.sessionLog.debug({ turns: this.telemetry.turnCount }, 'Session idle');
        this.waitingForBackgroundTasks = false;
        if (this.steerPending) {
            this.idleDeferred = true;
            this.timers.startTurnEndGrace();
            this.sessionLog.debug('Session idle with a steer outstanding — deferring settle');
            return;
        }
        this.settleWithResult();
    }

    /**
     * session.background_tasks_changed signals that background work exists.
     * Set the waiting flag and cancel the grace timer; settlement is deferred
     * to session.idle which only fires once all background tasks drain.
     */
    private handleBackgroundTasksChanged(): void {
        this.compactionDeferred = false;
        if (this.waitingForBackgroundTasks) { return; }
        this.waitingForBackgroundTasks = true;
        this.timers.cancelTurnEndGrace();
        this.sessionLog.debug('Background tasks active — deferring settle to session.idle');
        this.notifyBackgroundTasksChanged(true);
    }

    /** Fire the onBackgroundTasksChanged callback if provided. */
    private notifyBackgroundTasksChanged(waitingForDrain: boolean): void {
        if (!this.options.onBackgroundTasksChanged) return;
        try {
            this.options.onBackgroundTasksChanged({
                backgroundAgents: [],
                backgroundShells: [],
                backgroundTotalActive: 0,
                backgroundWaitingForDrain: waitingForDrain,
            });
        } catch {
            // non-fatal
        }
    }

    /**
     * Infinite-session compaction the SDK runs on its own. `threshold` runs in
     * the background while the turn continues; the others block until done.
     * Sub-agent compactions and manual ones (CoC's `/compact`, which reports
     * through `compactSession`) are not forwarded.
     */
    private handleCompactionStart(event: ISessionEvent): void {
        const data = compactionData(event);
        if (event.agentId || data.trigger === 'manual') { return; }
        this.timers.resetIdleTimer();
        const id = data.compactionAttemptId ?? event.id ?? `copilot-compaction-${Date.now()}`;
        this.pendingCompaction = {
            id,
            phase: 'started',
            ...copilotCompactionTrigger(data.trigger),
            ...(typeof data.currentTokens === 'number' ? { tokensBefore: data.currentTokens } : {}),
        };
        this.emitCompaction(this.pendingCompaction);
    }

    private handleCompactionComplete(event: ISessionEvent): void {
        const data = compactionData(event);
        if (event.agentId || data.trigger === 'manual') { return; }
        this.timers.resetIdleTimer();
        const id = data.compactionAttemptId ?? this.pendingCompaction?.id ?? event.id ?? `copilot-compaction-${Date.now()}`;
        if (id === this.pendingCompaction?.id) { this.pendingCompaction = undefined; }
        const success = data.success === true;
        const error = typeof data.error === 'string' ? data.error : data.outcomeReason ?? data.outcome;
        if (success && typeof data.postCompactionTokens === 'number') {
            this.handleUsageInfo({
                currentTokens: data.postCompactionTokens, tokenLimit: data.tokenLimit,
                systemTokens: data.systemTokens, toolDefinitionsTokens: data.toolDefinitionsTokens,
                conversationTokens: data.conversationTokens,
            });
        }
        this.emitCompaction({
            id,
            phase: success ? 'completed' : 'failed',
            ...copilotCompactionTrigger(data.trigger),
            ...(typeof data.preCompactionTokens === 'number' ? { tokensBefore: data.preCompactionTokens } : {}),
            ...(success && typeof data.postCompactionTokens === 'number' ? { tokensAfter: data.postCompactionTokens } : {}),
            ...(!success && error ? { error } : {}),
        });
        if (!this.pendingCompaction && this.compactionDeferred && !this.steerPending && !this.waitingForBackgroundTasks) {
            this.compactionDeferred = false;
            this.settleWithResult();
        }
    }

    private emitCompaction(event: import('./types').ProviderCompactionEvent): void {
        this.sessionLog.debug({ compaction: event }, 'Provider compaction');
        this.timers.reportCompaction(event);
    }

    private handleSessionError(event: ISessionEvent): void {
        const errorMessage = event.data?.message || 'Unknown session error';
        if (this.lastAnswerEmpty && isEmptyAnswerError(event)) {
            // The model chose to say nothing (e.g. a repeat thread result it was
            // told not to announce); the Copilot runtime reports that as an error.
            this.sessionLog.info({ errorMessage }, 'Empty final answer — settling as a silent turn');
            this.settleWithResult();
            return;
        }
        this.sessionLog.error({ errorMessage }, 'Session error');
        this.settleError(new Error(`Copilot session error: ${errorMessage}`));
    }

    private handleUsage(event: ISessionEvent): void {
        this.telemetry.recordUsage({
            inputTokens:      event.data?.inputTokens,
            outputTokens:     event.data?.outputTokens,
            cacheReadTokens:  event.data?.cacheReadTokens,
            cacheWriteTokens: event.data?.cacheWriteTokens,
            cost:             event.data?.cost,
            duration:         event.data?.duration,
        });
        this.sessionLog.debug(
            { turn: this.telemetry.buildTokenUsage()?.turnCount, inputTokens: event.data?.inputTokens ?? 0, outputTokens: event.data?.outputTokens ?? 0 },
            'Token usage',
        );
    }

    private handleUsageInfo(data: ISessionEvent['data']): void {
        this.telemetry.recordUsageInfo({
            tokenLimit:            data?.tokenLimit,
            currentTokens:         data?.currentTokens,
            systemTokens:          data?.systemTokens,
            toolDefinitionsTokens: data?.toolDefinitionsTokens,
            conversationTokens:    data?.conversationTokens,
        });
        const usage = this.telemetry.buildTokenUsage();
        this.sessionLog.debug(
            { tokenLimit: usage?.tokenLimit, currentTokens: usage?.currentTokens },
            'Session usage info',
        );
        // Copilot is the one provider that already streams context-window data
        // mid-turn, so it needs no poll — just forward each event on. Telemetry
        // recording above is untouched, keeping the turn-end result identical.
        if (this.options.onTokenUsage) {
            try {
                this.options.onTokenUsage(this.telemetry.buildContextUsageSnapshot());
            } catch (cbError) {
                this.sessionLog.debug({ err: cbError }, 'onTokenUsage callback error');
            }
        }
    }

    private handleToolStart(event: ISessionEvent): void {
        this.timers.resetIdleTimer();
        const truncatedArgs = event.data?.arguments
            ? JSON.stringify(event.data.arguments).substring(0, 200)
            : undefined;
        const toolName = event.data?.toolName
            ? bareCocLlmToolName(event.data.toolName, event.data.mcpServerName, event.data.mcpToolName)
            : undefined;
        this.sessionLog.debug({ toolName, toolCallId: event.data?.toolCallId, args: truncatedArgs }, 'Tool execution started');

        const { event: toolEvent } = this.telemetry.recordToolStart({
            toolCallId:       event.data?.toolCallId,
            toolName,
            parentToolCallId: event.data?.parentToolCallId,
            arguments:        event.data?.arguments,
        });

        if (this.options.onToolEvent) {
            try { this.options.onToolEvent(toolEvent); } catch { /* non-fatal */ }
        }
    }

    private handleToolComplete(event: ISessionEvent): void {
        this.timers.resetIdleTimer();

        const { event: toolEvent, tracked, durationMs } = this.telemetry.recordToolComplete({
            toolCallId:       event.data?.toolCallId,
            success:          event.data?.success,
            result:           event.data?.result,
            error:            event.data?.error,
            parentToolCallId: event.data?.parentToolCallId,
        });

        if (event.data?.success) {
            this.sessionLog.debug(
                { toolName: tracked?.toolName, toolCallId: event.data?.toolCallId, durationMs, resultChars: event.data?.result?.content?.length ?? 0, success: true },
                'Tool execution completed',
            );
        } else {
            this.sessionLog.debug(
                { toolName: tracked?.toolName, toolCallId: event.data?.toolCallId, durationMs, success: false, errorMsg: event.data?.error?.message || '(no error message)' },
                'Tool execution failed',
            );
        }

        if (this.options.onToolEvent) {
            try { this.options.onToolEvent(toolEvent); } catch { /* non-fatal */ }
        }

        const interceptors = this.options.toolResultInterceptors;
        if (interceptors && toolEvent.toolName && event.data?.success) {
            const fn = interceptors[toolEvent.toolName];
            if (fn) {
                try {
                    const resultStr = typeof event.data?.result?.content === 'string'
                        ? event.data.result.content
                        : (typeof event.data?.result === 'string' ? event.data.result : undefined);
                    fn(toolEvent.parameters ?? {}, resultStr, toolEvent.toolCallId);
                } catch { /* non-fatal */ }
            }
        }
    }

    /** Reads run one after another so todo snapshots are reported in order. */
    private todosRead: Promise<void> = Promise.resolve();
    private lastTodos = '';
    private todoSnapshots = 0;

    /**
     * Copilot keeps the agent's todos in its session SQL database and only
     * signals that they changed. Read them and report the whole list as a
     * completed `update_todos` call, which the dashboard shows as the chat's
     * checklist card.
     */
    private handleTodosChanged(): void {
        const plan = (this.session?.rpc as { plan?: { readSqlTodos?: () => Promise<{ rows?: Array<Record<string, unknown>> }> } } | undefined)?.plan;
        if (!plan?.readSqlTodos) return;
        this.todosRead = this.todosRead.then(async () => {
            const result = await plan.readSqlTodos!();
            const todos = (result?.rows ?? [])
                .map(row => ({
                    ...(typeof row.id === 'string' ? { id: row.id } : {}),
                    title: typeof row.title === 'string' ? row.title : '',
                    ...(typeof row.description === 'string' ? { description: row.description } : {}),
                    status: typeof row.status === 'string' ? row.status : 'pending',
                }))
                .filter(todo => todo.title.trim() || todo.description?.trim());
            const snapshot = JSON.stringify(todos);
            if (snapshot === this.lastTodos || !this.stateMachine.isStreaming) return;
            this.lastTodos = snapshot;
            const toolCallId = `${this.session!.sessionId}:todos:${++this.todoSnapshots}:${Date.now()}`;
            const started = this.telemetry.recordToolStart({ toolCallId, toolName: 'update_todos', arguments: { todos } });
            const completed = this.telemetry.recordToolComplete({ toolCallId, success: true, result: { content: '' } as CapturedToolExecutionResult });
            for (const { event } of [started, completed]) {
                try { this.options.onToolEvent?.(event); } catch { /* non-fatal */ }
            }
        }).catch(error => {
            this.sessionLog.debug({ err: error instanceof Error ? error.message : String(error) }, 'Could not read session todos');
        });
    }

    private handleToolProgress(event: ISessionEvent): void {
        const toolCallId = event.data?.toolCallId || '(unknown)';
        const tracked    = this.telemetry.activeToolCalls.get(toolCallId);
        this.sessionLog.debug(
            { toolName: tracked?.toolName, toolCallId, progressMessage: event.data?.progressMessage },
            'Tool progress',
        );
        const { event: toolEvent } = this.telemetry.recordToolProgress(toolCallId, event.data?.progressMessage);
        if (toolEvent && this.options.onToolEvent) {
            try { this.options.onToolEvent(toolEvent); } catch { /* non-fatal */ }
        }
    }
}

/** Fields of `session.compaction_start` / `session.compaction_complete` read here. */
interface CopilotCompactionData {
    compactionAttemptId?: string;
    trigger?: string;
    currentTokens?: number;
    preCompactionTokens?: number;
    postCompactionTokens?: number;
    tokenLimit?: number;
    systemTokens?: number;
    toolDefinitionsTokens?: number;
    conversationTokens?: number;
    success?: boolean;
    error?: unknown;
    outcome?: string;
    outcomeReason?: string;
}

/** Copilot's error for a turn whose final answer came back empty. */
function isEmptyAnswerError(event: ISessionEvent): boolean {
    return event.data?.errorType === 'query' && /^No response was returned\b/.test(event.data?.message ?? '');
}

function compactionData(event: ISessionEvent): CopilotCompactionData {
    return (event.data ?? {}) as CopilotCompactionData;
}

/** Map the SDK's `CompactionTrigger` onto the provider-neutral trigger. */
function copilotCompactionTrigger(trigger: string | undefined): Pick<import('./types').ProviderCompactionEvent, 'trigger' | 'execution'> {
    if (trigger === 'threshold') { return { trigger: 'threshold', execution: 'background' }; }
    if (trigger === 'context_limit_retry') { return { trigger: 'overflow', execution: 'blocking' }; }
    return { trigger: 'other' };
}
