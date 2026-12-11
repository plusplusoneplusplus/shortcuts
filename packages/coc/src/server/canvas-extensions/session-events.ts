import { randomUUID } from 'crypto';
import type { AIProcessStatus, ConversationTurn, ProcessOutputEvent } from '@plusplusoneplusplus/forge';
import type { TokenUsage } from '@plusplusoneplusplus/coc-agent-sdk';

/** One `session.event` payload, in the Copilot SDK's SessionEvent envelope. */
export interface CopilotSessionEvent {
    id: string;
    timestamp: string;
    parentId: string | null;
    ephemeral?: true;
    type: string;
    data: Record<string, unknown>;
}

export interface ConversationSnapshot {
    status?: AIProcessStatus;
    model?: string;
    turns: readonly ConversationTurn[];
    /** CoC chat mode (`ask`, `plan`, `autopilot`, ...). */
    mode?: string;
    title?: string;
    /** The title was set by the user rather than generated. */
    userNamed?: boolean;
    startTime?: Date | string;
    modifiedTime?: Date | string;
    usage?: TokenUsage;
}

export interface SessionEventSource {
    /** Subscribe to the owning conversation's live output; returns an unsubscribe function. */
    subscribe(listener: (event: ProcessOutputEvent) => void): () => void;
    /** Read the owning conversation's turns and status. */
    read(): Promise<ConversationSnapshot | undefined>;
}

export interface SendAndWaitResult {
    response?: CopilotSessionEvent;
    aborted?: boolean;
    completionEventId: string;
}

export interface DeliveredMessage {
    /** Appended user-turn index, or -1 when the message was buffered behind a running turn. */
    turnIndex: number;
    content: string;
}

interface Waiter {
    delivery: Promise<DeliveredMessage>;
    resolve: (result: SendAndWaitResult) => void;
}

/**
 * Translates a CoC conversation's process output into the Copilot CLI's session events
 * (`user.message`, `assistant.*`, `tool.execution_*`, `session.idle`, `session.error`), in the
 * order the CLI emits them, and answers `session.sendAndWait` from the same stream.
 */
export class SessionEventBridge {
    private unsubscribe?: () => void;
    private disposed = false;
    private tail: Promise<void> = Promise.resolve();
    private lastId: string | null = null;
    private turnId?: string;
    private messageId?: string;
    private text = '';
    private streamed = false;
    private announcedTools = false;
    private readonly runningTools = new Set<string>();
    private toolsSettled = false;
    private lastMessage?: CopilotSessionEvent;
    private readonly waiters = new Set<Waiter>();

    private readonly toolArgs = new Map<string, { name: string; args: unknown }>();

    constructor(
        private readonly source: SessionEventSource,
        private readonly emit: (event: CopilotSessionEvent) => void,
        private readonly log: (message: string) => void = () => {},
        /** Lifecycle points where the CLI runs extension hooks; observational in CoC. */
        private readonly onHook: (hookType: string, input: Record<string, unknown>) => void = () => {},
    ) {
        this.listen();
    }

    dispose(): void {
        this.disposed = true;
        this.unsubscribe?.();
        for (const waiter of [...this.waiters]) waiter.resolve({ aborted: true, completionEventId: '' });
    }

    /**
     * Resolves when the turn answering a message settles. Call before sending, so a fast turn
     * cannot settle unobserved, and pass the send's result as `delivery`.
     */
    waitForReply(delivery: Promise<DeliveredMessage>, signal?: AbortSignal): Promise<SendAndWaitResult> {
        if (this.disposed) return Promise.reject(new Error('Canvas extension session has stopped'));
        return new Promise((resolve, reject) => {
            const settle = () => { this.waiters.delete(waiter); signal?.removeEventListener('abort', abort); };
            const waiter: Waiter = { delivery, resolve: result => { settle(); resolve(result); } };
            const abort = () => { settle(); reject(signal?.reason ?? new Error('Cancelled')); };
            delivery.catch(error => { settle(); reject(error); });
            signal?.addEventListener('abort', abort, { once: true });
            if (signal?.aborted) return abort();
            this.waiters.add(waiter);
        });
    }

    private listen(): void {
        if (this.disposed) return;
        this.unsubscribe = this.source.subscribe(event => {
            // Process output is handled in order even when a step has to read the conversation.
            this.tail = this.tail.then(() => this.handle(event)).catch(error => this.log(`Canvas session event failed: ${error}`));
            // A completed turn releases its output channel; the next turn opens a new one.
            if (event.type === 'complete') queueMicrotask(() => { this.unsubscribe?.(); this.listen(); });
        });
    }

    private async handle(event: ProcessOutputEvent): Promise<void> {
        if (this.disposed) return;
        switch (event.type) {
            case 'message-queued': {
                const snapshot = typeof event.turnIndex === 'number' ? await this.source.read() : undefined;
                const turn = snapshot?.turns.find(item => item.role === 'user' && item.turnIndex === event.turnIndex);
                this.onHook('userPromptSubmitted', { prompt: turn?.content ?? '' });
                this.send('user.message', {
                    content: turn?.content ?? '',
                    delivery: event.delivered === 'steered' ? 'steering' : this.turnId ? 'queued' : 'idle',
                });
                return;
            }
            case 'chunk': {
                if (!event.content) return;
                this.beginSegment(event.content);
                this.streamed = true;
                this.text += event.content;
                this.send('assistant.message_delta', { messageId: this.messageId!, deltaContent: event.content }, true);
                return;
            }
            case 'tool-start': {
                if (!event.toolCallId || !event.toolName) return;
                this.beginSegment();
                const request = { toolCallId: event.toolCallId, name: event.toolName, arguments: event.parameters ?? {} };
                if (!event.parentToolCallId && !this.announcedTools) {
                    this.announcedTools = true;
                    this.message({ toolRequests: [request] });
                }
                this.runningTools.add(event.toolCallId);
                if (!event.parentToolCallId) {
                    this.toolArgs.set(event.toolCallId, { name: event.toolName, args: event.parameters ?? {} });
                    this.onHook('preToolUse', { toolCallId: event.toolCallId, toolName: event.toolName, toolArgs: event.parameters ?? {} });
                }
                this.send('tool.execution_start', {
                    toolCallId: event.toolCallId, toolName: event.toolName, arguments: event.parameters ?? {},
                    turnId: this.turnId,
                    ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
                });
                return;
            }
            case 'tool-complete':
            case 'tool-failed': {
                if (!event.toolCallId) return;
                const success = event.type === 'tool-complete';
                this.runningTools.delete(event.toolCallId);
                if (!event.parentToolCallId) this.toolsSettled = true;
                const call = this.toolArgs.get(event.toolCallId);
                this.toolArgs.delete(event.toolCallId);
                if (call) {
                    const base = { toolCallId: event.toolCallId, toolName: call.name, toolArgs: call.args };
                    if (success) this.onHook('postToolUse', { ...base, toolResult: { resultType: 'success', textResultForLlm: event.result ?? '' } });
                    else this.onHook('postToolUseFailure', { ...base, error: event.error ?? 'Tool failed' });
                }
                this.send('tool.execution_complete', {
                    toolCallId: event.toolCallId, success, turnId: this.turnId,
                    ...(success ? { result: { content: event.result ?? '' } } : { error: { message: event.error ?? 'Tool failed' } }),
                    ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
                });
                return;
            }
            case 'token-usage': {
                const usage = event.tokenUsage;
                if (!usage) return;
                this.send('assistant.usage', {
                    model: (await this.source.read())?.model ?? 'unknown',
                    inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
                    cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens,
                }, true);
                return;
            }
            case 'complete':
                return this.complete(event.status);
        }
    }

    /** Model output after tool results belongs to a new assistant turn, as in the CLI. */
    private beginSegment(content?: string): void {
        if (this.turnId && this.toolsSettled && this.runningTools.size === 0) this.endTurn();
        if (!this.turnId) {
            this.turnId = randomUUID();
            this.send('assistant.turn_start', { turnId: this.turnId });
        }
        if (content !== undefined) this.messageId ??= randomUUID();
    }

    private message(extra: Record<string, unknown> = {}): void {
        this.lastMessage = this.send('assistant.message', {
            messageId: this.messageId ?? randomUUID(), content: this.text, turnId: this.turnId, ...extra,
        });
        this.messageId = undefined;
        this.text = '';
    }

    private endTurn(): void {
        if (!this.turnId) return;
        this.send('assistant.turn_end', { turnId: this.turnId });
        this.turnId = undefined;
        this.messageId = undefined;
        this.text = '';
        this.announcedTools = false;
        this.toolsSettled = false;
        this.runningTools.clear();
    }

    private async complete(status: AIProcessStatus | undefined): Promise<void> {
        const snapshot = await this.source.read();
        // Providers that do not stream still finish with the assistant turn's stored text.
        if (!this.streamed && !this.announcedTools) {
            const last = [...snapshot?.turns ?? []].reverse().find(turn => turn.role === 'assistant');
            this.text = last?.content ?? '';
        }
        if (this.turnId || this.text) {
            this.beginSegment();
            this.message();
            this.endTurn();
        }
        const failed = status === 'failed';
        const aborted = status === 'cancelled';
        if (failed) this.send('session.error', { errorType: 'turn', message: 'The conversation turn failed' });
        this.onHook('agentStop', { stopReason: aborted ? 'aborted' : failed ? 'error' : 'end_turn' });
        this.send('assistant.idle', aborted ? { aborted } : {}, true);
        const idle = this.send('session.idle', aborted ? { aborted } : {}, true);
        const response = this.lastMessage;
        this.lastMessage = undefined;
        this.streamed = false;
        if (snapshot?.status === 'running') return;
        for (const waiter of [...this.waiters]) {
            const delivery = await waiter.delivery.catch(() => undefined);
            if (!delivery || !answered(delivery, snapshot)) continue;
            waiter.resolve({ ...(response ? { response } : {}), ...(aborted ? { aborted } : {}), completionEventId: idle.id });
        }
    }

    /** Emit a host event (tool and command requests) in this session's event chain. */
    publish(type: string, data: Record<string, unknown>, ephemeral = false): CopilotSessionEvent {
        return this.send(type, data, ephemeral);
    }

    private send(type: string, data: Record<string, unknown>, ephemeral = false): CopilotSessionEvent {
        const event: CopilotSessionEvent = {
            id: randomUUID(), timestamp: new Date().toISOString(), parentId: this.lastId,
            ...(ephemeral ? { ephemeral: true as const } : {}), type,
            data: Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)),
        };
        if (!ephemeral) this.lastId = event.id;
        this.emit(event);
        return event;
    }
}

/** A delivered message is answered once an assistant turn follows its user turn. */
function answered(waiter: DeliveredMessage, snapshot: ConversationSnapshot | undefined): boolean {
    const turns = snapshot?.turns ?? [];
    let userIndex = waiter.turnIndex;
    if (userIndex < 0) {
        const user = [...turns].reverse().find(turn => turn.role === 'user' && turn.content === waiter.content);
        if (!user) return false;
        userIndex = user.turnIndex;
    }
    return turns.some(turn => turn.role === 'assistant' && turn.turnIndex > userIndex && !turn.streaming);
}
