/**
 * StreamingSession — runs one Copilot `session.send` to its result.
 *
 * Every session event goes to the native Copilot turn
 * (`@plusplusoneplusplus/coc-native` `createCopilotTurn`, Rust), which
 * decides what it means: reply text, usage, compaction events, tool calls
 * and when the run settles or fails. This class runs those decisions: the
 * timers (`TurnEngine`), the session calls, tool-call records
 * (`SessionTelemetry`), todo reads and the result promise.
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
import { createCopilotTurn, type CopilotTurnOutput, type NativeCopilotTurn } from '@plusplusoneplusplus/coc-native';
import { TurnEngine } from './turn-engine';
import { SessionTelemetry } from './session-telemetry';
import type { CapturedToolExecutionResult } from './tool-result-images';

/** How long the background task list may take before the run keeps waiting. */
const BACKGROUND_TASKS_READ_MS = 2000;

/** A run's lifecycle: Idle until `run()`, Streaming until it settles or fails. */
export const enum StreamingState {
    Idle      = 'Idle',
    Streaming = 'Streaming',
    Settled   = 'Settled',
    Cancelled = 'Cancelled',
}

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
    /** The run's decisions, in Rust. Set by `run()`. */
    private turn?: NativeCopilotTurn;
    private timers!: TurnEngine;
    private telemetry!: SessionTelemetry;

    // ── Session subscription ─────────────────────────────────────────────────
    private unsubscribe?: () => void;

    // ── Promise control ──────────────────────────────────────────────────────
    private resolve?: (value: StreamingResult) => void;
    private reject?: (error: Error) => void;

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
        if (this.turn) {
            throw new Error('StreamingSession.run() can only be called once per instance');
        }
        this.turn = createCopilotTurn(!!options.onStreamingChunk);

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
        if (!this.turn || !this.session.send || !this.turn.steerStarted()) { return false; }
        try {
            await this.session.send({ prompt, ...(attachments?.length ? { attachments } : {}), mode: 'immediate' });
            return true;
        } catch (error) {
            this.sessionLog.debug({ err: error }, 'Steer send failed');
            this.apply(this.turn.steerFailed());
            return false;
        }
    }

    // ── Accessors for tests ──────────────────────────────────────────────────
    private get state(): StreamingState { return (this.turn?.state ?? StreamingState.Idle) as StreamingState; }
    private get isStreaming(): boolean { return this.turn?.state === StreamingState.Streaming; }
    private get waitingForBackgroundTasks(): boolean { return this.turn?.waitingForBackgroundTasks ?? false; }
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
                isIdleSuppressed: () => this.telemetry.activeToolCalls.size > 0 || !!this.turn?.compactionPending,
                onIdleSuppressed: (elapsedMs: number) => {
                    this.sessionLog.debug(
                        {
                            elapsedMs,
                            activeToolCount: this.telemetry.activeToolCalls.size,
                            activeTools: this.telemetry.getActiveToolDescriptions(),
                            compactionPending: this.turn?.compactionPending,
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
                    if (this.turn) this.apply(this.turn.graceFired());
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

    // ── Settling ─────────────────────────────────────────────────────────────

    private cleanup(): void {
        if (this.unsubscribe) {
            this.unsubscribe();
        }
        this.timers.cleanup();
    }

    /** Fail the run with `error` (a pending compaction fails with it). */
    private settleError(error: Error): void {
        if (this.turn) this.apply(this.turn.fail(error.message), error);
    }

    // ── Event dispatcher ─────────────────────────────────────────────────────

    private handleEvent(event: ISessionEvent): void {
        if (!this.turn) return;
        switch (event.type) {
            case 'assistant.intent':
                this.sessionLog.debug({ intent: event.data?.intent }, 'Assistant intent');
                return;
            case 'session.info':
                this.sessionLog.debug({ infoType: event.data?.infoType, message: event.data?.message }, 'Session info');
                return;
            case 'assistant.turn_start':
                this.sessionLog.debug(
                    { elapsedMs: Date.now() - this.streamingStartTime, activeToolCalls: this.telemetry.activeToolCalls.size },
                    'Turn starting',
                );
                break;
            case 'assistant.message': {
                const requests = event.data?.toolRequests;
                this.sessionLog.debug({ chars: event.data?.content?.length ?? 0 }, 'Received message');
                if (requests?.length) {
                    this.sessionLog.debug(
                        { toolRequestCount: requests.length, toolNames: requests.map(t => t.name) },
                        'Message includes tool requests',
                    );
                }
                break;
            }
            case 'assistant.idle':
            case 'session.background_tasks_changed':
                this.sessionLog.info(
                    { type: event.type, agentId: event.agentId, waiting: this.turn.waitingForBackgroundTasks, state: this.turn.state },
                    'Background work event',
                );
                break;
            case 'abort':
                this.sessionLog.debug({ reason: event.data?.reason }, 'Session aborted — settling with partial result');
                break;
            case 'session.error':
                this.sessionLog.debug({ errorType: event.data?.errorType, errorMessage: event.data?.message }, 'Session error event');
                break;
        }
        let outputs: CopilotTurnOutput[];
        try {
            outputs = this.turn.push(JSON.stringify(event), Date.now());
        } catch (error) {
            this.sessionLog.debug({ err: error, type: event.type }, 'Unreadable session event');
            return;
        }
        this.apply(outputs, undefined, event);
    }

    /**
     * Run the turn's actions in order. `error` is the original error of a
     * failure raised outside the event stream; `event` the event that
     * produced the actions (tool results keep their object form).
     */
    private apply(outputs: CopilotTurnOutput[], error?: Error, event?: ISessionEvent): void {
        for (const output of outputs) {
            switch (output.kind) {
                case 'chunk': this.emitStreamingChunk(output.text ?? ''); break;
                case 'activity': this.timers.resetIdleTimer(); break;
                case 'startGrace': this.timers.startTurnEndGrace(); break;
                case 'cancelGrace': this.timers.cancelTurnEndGrace(); break;
                case 'toolStart': this.handleToolStart(output, event); break;
                case 'toolComplete': this.handleToolComplete(output, event); break;
                case 'toolProgress': this.handleToolProgress(output); break;
                case 'compaction': {
                    const compaction = JSON.parse(output.json!) as ProviderCompactionEvent;
                    this.sessionLog.debug({ compaction }, 'Provider compaction');
                    this.timers.reportCompaction(compaction);
                    break;
                }
                case 'contextUsage':
                    if (this.options.onTokenUsage) {
                        try {
                            this.options.onTokenUsage(JSON.parse(output.json!));
                        } catch (cbError) {
                            this.sessionLog.debug({ err: cbError }, 'onTokenUsage callback error');
                        }
                    }
                    break;
                case 'backgroundTasks':
                    this.sessionLog.debug('Background tasks active — deferring settle to session.idle');
                    this.notifyBackgroundTasksChanged(true);
                    break;
                case 'checkBackgroundTasks': void this.checkBackgroundTasks(); break;
                case 'readTodos': this.handleTodosChanged(); break;
                case 'settle': this.settle(output); break;
                case 'fail': {
                    const failure = error ?? new Error(output.error ?? 'Unknown session error');
                    this.sessionLog.error({ errorMessage: failure.message }, 'Session error');
                    this.cleanup();
                    this.reject!(failure);
                    break;
                }
            }
        }
    }

    private settle(output: CopilotTurnOutput): void {
        const response = output.text ?? '';
        this.sessionLog.info(
            { totalChars: response.length, turns: output.turnCount, elapsedMs: Date.now() - this.streamingStartTime },
            'Streaming completed',
        );
        if (this.telemetry.activeToolCalls.size > 0) {
            this.sessionLog.debug(
                { activeToolCount: this.telemetry.activeToolCalls.size, staleTools: this.telemetry.getActiveToolDescriptions() },
                'WARNING: tool call(s) still active at settle',
            );
        }
        this.cleanup();
        this.resolve!({
            response,
            tokenUsage: output.json ? JSON.parse(output.json) as TokenUsage : undefined,
            turnCount: output.turnCount ?? 0,
            toolCalls: this.telemetry.getCapturedToolCalls(),
            userMessageEventId: output.id ?? undefined,
        });
    }

    private emitStreamingChunk(chunk: string): void {
        if (this.options.onStreamingChunk) {
            try {
                this.options.onStreamingChunk(chunk);
            } catch (cbError) {
                this.sessionLog.debug({ err: cbError }, 'onStreamingChunk callback error');
            }
        }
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

    // ── Tool calls ───────────────────────────────────────────────────────────

    private handleToolStart(output: CopilotTurnOutput, event?: ISessionEvent): void {
        // The event's own arguments object; the JSON copy only without one.
        const args = event?.data?.arguments
            ?? (output.json === undefined || output.json === null ? undefined : JSON.parse(output.json) as unknown);
        this.sessionLog.debug(
            { toolName: output.name, toolCallId: output.id, args: output.json?.substring(0, 200) },
            'Tool execution started',
        );
        const { event: toolEvent } = this.telemetry.recordToolStart({
            toolCallId:       output.id ?? undefined,
            toolName:         output.name ?? undefined,
            parentToolCallId: output.parentId ?? undefined,
            arguments:        args,
        });
        if (this.options.onToolEvent) {
            try { this.options.onToolEvent(toolEvent); } catch { /* non-fatal */ }
        }
    }

    private handleToolComplete(output: CopilotTurnOutput, event?: ISessionEvent): void {
        // The event's own result object, so captured images keep their shape.
        const result = event?.data?.result
            ?? (output.json === undefined || output.json === null ? undefined : JSON.parse(output.json) as CapturedToolExecutionResult);
        const success = output.success === true;
        const { event: toolEvent, tracked, durationMs } = this.telemetry.recordToolComplete({
            toolCallId:       output.id ?? undefined,
            success,
            result,
            error:            event?.data?.error ?? (output.error ? { message: output.error } : undefined),
            parentToolCallId: output.parentId ?? undefined,
        });

        if (success) {
            this.sessionLog.debug(
                { toolName: tracked?.toolName, toolCallId: output.id, durationMs, resultChars: result?.content?.length ?? 0, success: true },
                'Tool execution completed',
            );
        } else {
            this.sessionLog.debug(
                { toolName: tracked?.toolName, toolCallId: output.id, durationMs, success: false, errorMsg: output.error || '(no error message)' },
                'Tool execution failed',
            );
        }

        if (this.options.onToolEvent) {
            try { this.options.onToolEvent(toolEvent); } catch { /* non-fatal */ }
        }

        const interceptors = this.options.toolResultInterceptors;
        if (interceptors && toolEvent.toolName && success) {
            const fn = interceptors[toolEvent.toolName];
            if (fn) {
                try {
                    const resultStr = typeof result?.content === 'string'
                        ? result.content
                        : (typeof result === 'string' ? result : undefined);
                    fn(toolEvent.parameters ?? {}, resultStr, toolEvent.toolCallId);
                } catch { /* non-fatal */ }
            }
        }
    }

    private handleToolProgress(output: CopilotTurnOutput): void {
        const toolCallId = output.id ?? '(unknown)';
        const tracked    = this.telemetry.activeToolCalls.get(toolCallId);
        this.sessionLog.debug(
            { toolName: tracked?.toolName, toolCallId, progressMessage: output.text },
            'Tool progress',
        );
        const { event: toolEvent } = this.telemetry.recordToolProgress(toolCallId, output.text ?? undefined);
        if (toolEvent && this.options.onToolEvent) {
            try { this.options.onToolEvent(toolEvent); } catch { /* non-fatal */ }
        }
    }

    /**
     * The agent went idle while background tasks hold `session.idle` back.
     * When only detached shells still run (they outlive the session, and
     * `RequestRunner` tracks them after the turn), the reply is final: settle
     * now instead of waiting for the command to end. Background agents and
     * attached shells keep the run open, as does a list that cannot be read.
     */
    private async checkBackgroundTasks(): Promise<void> {
        const list = (this.session?.rpc as { tasks?: { list?: () => Promise<{ tasks?: unknown[] }> } } | undefined)?.tasks?.list;
        if (typeof list !== 'function') return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const result = await Promise.race([
                list.call((this.session.rpc as { tasks: unknown }).tasks),
                new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), BACKGROUND_TASKS_READ_MS); }),
            ]);
            if (!result || !Array.isArray(result.tasks)) {
                this.sessionLog.info({ timedOut: !result }, 'Agent idle while waiting for background tasks: no task list');
                return;
            }
            const running = result.tasks.filter(task => (task as { status?: unknown }).status === 'running');
            const onlyDetachedShells = running.every(task => {
                const t = task as { type?: unknown; attachmentMode?: unknown };
                return t.type === 'shell' && t.attachmentMode === 'detached';
            });
            this.sessionLog.info({
                running: running.map(task => {
                    const t = task as { type?: unknown; attachmentMode?: unknown };
                    return `${String(t.type)}:${String(t.attachmentMode ?? '')}`;
                }),
            }, 'Agent idle while waiting for background tasks');
            if (!onlyDetachedShells || !this.turn) return;
            this.apply(this.turn.onlyDetachedShellsLeft());
        } catch (error) {
            this.sessionLog.info({ err: error instanceof Error ? error.message : String(error) }, 'Could not list background tasks');
        } finally {
            if (timer) clearTimeout(timer);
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
            if (snapshot === this.lastTodos || !this.isStreaming) return;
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
}
