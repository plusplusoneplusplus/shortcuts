/**
 * `RemoteClaudeRun`: one whole Claude chat turn in `coc-server`
 * (`COC_TURN_OWNER_CLAUDE=server`). coc-server starts the Claude Code CLI (or
 * goes on with the chat's live session), sends the prompt and follows the turn
 * to its result (`rust/server/src/claude_run.rs`, ops `store/claude_turns/*`);
 * this side passes its lines on and answers its questions.
 *
 * No fallback: a turn that coc-server cannot run fails with an error that
 * names the switch; it never runs in this process.
 */

import { randomUUID } from 'crypto';
import { CLAUDE_TURNS_AREA as AREA, claudeChannelError, type RemoteClaudeLaunch } from './claude-remote-query';
import type { ClaudeTurnOutput } from './claude-turn';
import { internalChannel, type InternalChannelClient } from './internal-channel';

/** Steering and stop wait for the turn's current step, at most a context usage read. */
const RUN_CALL_TIMEOUT_MS = 60_000;

/** The turn's fields, all plain (see `rust/server/src/claude_run.rs`). */
export interface ClaudeRunRequest {
    launch: RemoteClaudeLaunch;
    /** The `initialize` request's fields (hooks, system prompt). */
    initialize: Record<string, unknown>;
    /** The CLI may call back: its input stays open until the run ends. */
    bidirectional: boolean;
    /** The user message's content. */
    content: unknown;
    /** The session's id until the CLI names it. */
    sessionId: string;
    /** Ask {@link ClaudeRunHandlers.onQuestion} about `can_use_tool`. */
    permissions: boolean;
    /** Hand it the tool inventory. */
    inventory: boolean;
    /** Report the context usage during the turn. */
    usage: boolean;
    textOnly: boolean;
    idleTimeoutMs: number;
    drainCapMs: number;
    contextUsageTimeoutMs: number;
    /** Go on with, and leave open, the session kept under `key` (at most `max` in all). */
    live?: { key: string; fingerprint: string; resume?: string; max: number };
    /**
     * The chat whose reply coc-server writes itself (`turn-writes.ts`): its
     * live turn stores the reply's row and publishes its events.
     */
    writesTurnOf?: string;
}

/** A question the turn asks; the handler's result (or error) answers it. */
export type ClaudeRunQuestion = 'permission' | 'inventory';

/** What a turn tells its caller, in order. A throw fails the turn. */
export interface ClaudeRunHandlers {
    /** Reply text, tool events, the session id and the rest of the turn's actions. */
    onOutput(output: ClaudeTurnOutput): void;
    /** The CLI's `result` frame (JSON) that reported a failure. */
    onResultFailed(frame: string): void;
    onUsage(usage: Record<string, number>): void;
    onAccount(info: Record<string, unknown>): void;
    /** `signal` aborts when the CLI takes the question back or the turn ends. */
    onQuestion(type: ClaudeRunQuestion, payload: Record<string, unknown>, signal: AbortSignal): unknown;
    onLog(level: 'debug' | 'info' | 'warn' | 'error', message: string, fields: Record<string, unknown>): void;
}

export interface ClaudeRunDone {
    result: {
        success: boolean;
        error?: string;
        response?: string;
        sessionId: string;
        /** `TokenUsage` as JSON. */
        tokenUsage?: string | null;
        userMessageEventId?: string | null;
    };
    /** The error is not the CLI's own failed result. */
    thrown: boolean;
    /** The CLI never took the prompt: sending it again cannot deliver it twice. */
    retry: boolean;
    /** The CLI was stopped, not left to finish. */
    killed: boolean;
    /** The session stays open under its key. */
    live: boolean;
    /** Keys of idle sessions closed to make room. */
    closed: string[];
}

/** Close the live sessions coc-server keeps for pinned chats: all, or a key's or session's. Resolves the keys closed now; one in use closes after its turn. */
export async function closeRemoteClaudeSessions(
    match: { key?: string; sessionId?: string } = {},
    channel: () => InternalChannelClient = internalChannel,
): Promise<string[]> {
    const { closed } = await channel().call<{ closed: string[] }>(AREA, 'closeLive', match)
        .catch(error => { throw claudeChannelError(error); });
    return closed;
}

/** A turn running in coc-server. */
export class RemoteClaudeRun {
    readonly #id = `run-${randomUUID()}`;
    readonly #channel: InternalChannelClient;
    readonly #handlers: ClaudeRunHandlers;
    readonly #stream = new AbortController();
    /** Resolves once coc-server knows the run (or never will). */
    readonly #started: Promise<void>;
    #onStarted!: () => void;
    readonly #questions = new Map<number, AbortController>();
    #failure: unknown;
    #done: ClaudeRunDone | undefined;
    /** How the turn ended. Rejects when coc-server could not run it, or a handler threw. */
    readonly done: Promise<ClaudeRunDone>;

    constructor({ writesTurnOf, ...request }: ClaudeRunRequest, handlers: ClaudeRunHandlers, channel: () => InternalChannelClient = internalChannel) {
        this.#handlers = handlers;
        this.#started = new Promise(resolve => { this.#onStarted = resolve; });
        this.#channel = channel();
        this.done = this.#channel.stream(AREA, 'run', {
            ...request,
            run: this.#id,
            initialize: JSON.stringify(request.initialize),
            content: JSON.stringify(request.content),
            ...(writesTurnOf ? { processId: writesTurnOf, writesTurn: true } : {}),
        }, line => this.#line(line as Record<string, unknown>), this.#stream.signal)
            .catch((error: unknown) => { this.#failure ??= claudeChannelError(error); })
            .then(() => {
                this.#onStarted();
                for (const question of this.#questions.values()) question.abort();
                if (this.#failure !== undefined) throw this.#failure;
                if (!this.#done) throw claudeChannelError(new Error('coc-server ended the turn without a result'));
                return this.#done;
            });
    }

    /** Send a message into the running turn; false when it takes none any more. */
    async steer(content: unknown): Promise<boolean> {
        const { steered } = await this.#call('steer', { content: JSON.stringify(content) }) as { steered: boolean };
        return steered;
    }

    /** End a finished reply's background tasks, which completes the turn; false when there are none. */
    async stopBackgroundTasks(): Promise<boolean> {
        const { stopped } = await this.#call('stopTasks') as { stopped: boolean };
        return stopped;
    }

    /** Stop the turn and everything the CLI started; {@link done} follows once that is gone. */
    stop(): void {
        void this.#call('stop').catch(() => undefined);
    }

    async #call(op: string, body: Record<string, unknown> = {}): Promise<unknown> {
        await this.#started;
        return this.#channel.call(AREA, op, { run: this.#id, ...body }, RUN_CALL_TIMEOUT_MS);
    }

    #line(line: Record<string, unknown>): void {
        if (this.#failure !== undefined) return;
        try {
            this.#handle(line);
        } catch (error) {
            // The caller's own failure ends the turn: closing the stream stops it.
            this.#failure = error;
            this.#stream.abort();
        }
    }

    #handle(line: Record<string, unknown>): void {
        const handlers = this.#handlers;
        switch (line.kind) {
            case 'started': this.#onStarted(); return;
            case 'ping': return;
            case 'account': handlers.onAccount(line.info as Record<string, unknown>); return;
            case 'usage': handlers.onUsage(line.usage as Record<string, number>); return;
            case 'resultFailed': handlers.onResultFailed(line.json as string); return;
            case 'log':
                handlers.onLog(line.level as 'info', line.message as string, line.fields as Record<string, unknown>);
                return;
            case 'ask':
                void this.#answer(line.id as number, line.type as ClaudeRunQuestion, JSON.parse(line.payload as string));
                return;
            case 'cancelAsk': this.#questions.get(line.id as number)?.abort(); return;
            case 'done': this.#done = line as unknown as ClaudeRunDone; return;
            default: handlers.onOutput(line as unknown as ClaudeTurnOutput);
        }
    }

    async #answer(id: number, type: ClaudeRunQuestion, payload: Record<string, unknown>): Promise<void> {
        const controller = new AbortController();
        this.#questions.set(id, controller);
        let answer: { result: string } | { error: string };
        try {
            answer = { result: JSON.stringify(await this.#handlers.onQuestion(type, payload, controller.signal)) ?? 'null' };
        } catch (error) {
            answer = { error: error instanceof Error ? error.message : String(error) };
        }
        this.#questions.delete(id);
        if (controller.signal.aborted) return;
        // Lost with coc-server: the stream then ends the turn.
        await this.#call('answer', { id, ...answer }).catch(() => undefined);
    }
}
