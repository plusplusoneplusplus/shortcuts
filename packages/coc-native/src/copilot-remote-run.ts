/**
 * `RemoteCopilotRun`: one whole Copilot chat turn in `coc-server`
 * (`COC_TURN_OWNER_COPILOT=server`), on a CLI that
 * {@link RemoteCopilotCliConnection} opened there. coc-server sets up the
 * session, sends the prompt and follows the turn
 * (`rust/server/src/copilot_run.rs`, ops `store/copilot_turns/*`); this side
 * passes its lines on and answers its questions.
 *
 * No fallback: a turn that coc-server cannot run fails with an error that
 * names the switch; it never runs in this process.
 */

import { randomUUID } from 'crypto';
import type { InternalChannelClient } from './internal-channel';

const AREA = 'copilot_turns';
/** Steering and stop wait for the CLI, like a call on a session here. */
const CLI_CALL_TIMEOUT_MS = 60_000;

function runError(error: unknown): Error {
    const message = error instanceof Error ? error.message : String(error);
    return new Error(`Copilot turn could not run in coc-server (COC_TURN_OWNER_COPILOT=server): ${message}`);
}

/** The turn's fields, all plain (see `rust/server/src/copilot_turns.rs`). */
export interface CopilotRunRequest {
    prompt: string;
    timeoutMs: number;
    /** Epoch ms after which no MCP sign-in is answered. */
    deadline: number;
    cwd: string;
    cocHome: string;
    tempDir: string;
    /** Tools whose raw results `onTool` also gets. */
    interceptTools: string[];
    /**
     * The chat whose reply coc-server writes itself (`turn-writes.ts`): its
     * live turn stores the reply's row and publishes its events.
     */
    writesTurnOf?: string;
    [field: string]: unknown;
}

/** A question the turn asks; the handler's result (or error) answers it. */
export type CopilotRunQuestion = 'permission' | 'userInput' | 'mcpAuth' | 'inventory';

/** What a turn tells its caller, in order. A throw fails the turn. */
export interface CopilotRunHandlers {
    onSession(sessionId: string): void;
    /** Steering and stop reach the turn from now on. */
    onRunning(): void;
    onChunk(text: string): void;
    /** `content` is the raw text result, for a tool in `interceptTools` that succeeded. */
    onTool(event: unknown, content: string | undefined): void;
    onUsage(usage: unknown): void;
    onCompaction(event: unknown): void;
    /** Background work started, or (`shells`) commands that outlive the turn. */
    onBackgroundTasks(shells: unknown[] | undefined): void;
    onOauth(event: unknown): void;
    onQuestion(type: CopilotRunQuestion, payload: unknown): unknown;
    onLog(level: 'info' | 'warn' | 'error', message: string, fields: Record<string, unknown>): void;
}

interface Line {
    kind: string;
    id?: number;
    type?: CopilotRunQuestion;
    payload?: string;
    sessionId?: string;
    text?: string;
    event?: string;
    content?: string | null;
    usage?: string;
    shells?: string;
    level?: 'info' | 'warn' | 'error';
    message?: string;
    fields?: Record<string, unknown>;
    result?: string;
}

/** A turn running in coc-server. */
export class RemoteCopilotRun {
    readonly #id = `run-${randomUUID()}`;
    readonly #channel: InternalChannelClient;
    readonly #handlers: CopilotRunHandlers;
    readonly #stream = new AbortController();
    /** Resolves once coc-server knows the run (or never will). */
    readonly #started: Promise<void>;
    #onStarted!: () => void;
    #failure: unknown;
    #result: string | undefined;
    /** The turn's result (`SDKInvocationResult` fields, times in epoch ms). */
    readonly done: Promise<unknown>;

    /** @internal Use `RemoteCopilotCliConnection.run`. */
    constructor(channel: InternalChannelClient, conn: string, request: CopilotRunRequest, handlers: CopilotRunHandlers) {
        this.#channel = channel;
        this.#handlers = handlers;
        this.#started = new Promise(resolve => { this.#onStarted = resolve; });
        const { writesTurnOf, ...fields } = request;
        const body = {
            conn, run: this.#id, request: JSON.stringify(fields),
            ...(writesTurnOf ? { processId: writesTurnOf, writesTurn: true } : {}),
        };
        this.done = channel.stream(AREA, 'run', body, line => this.#line(line as Line), this.#stream.signal)
            .catch((error: unknown) => { this.#failure ??= runError(error); })
            .then(() => {
                this.#onStarted();
                if (this.#failure !== undefined) throw this.#failure;
                if (this.#result === undefined) throw runError('coc-server ended the turn without a result');
                return JSON.parse(this.#result) as unknown;
            });
    }

    /** Send a message into the running turn; false when no turn takes it any more. */
    async steer(message: { prompt: string; attachments?: unknown }): Promise<boolean> {
        const answer = await this.#call('steer', { message: JSON.stringify(message) }) as { steered?: boolean };
        return answer.steered === true;
    }

    /** Stop the work, and the shells it started; the turn ends with what it has. */
    abort(): Promise<void> {
        return this.#stop('abort');
    }

    /** Leave the session now, and end the shells it started; the turn fails. */
    detach(): Promise<void> {
        return this.#stop('detach');
    }

    /** The caller's signal aborted: the turn fails wherever it is. */
    cancel(): void {
        void this.#call('cancel').catch(() => undefined);
    }

    async #stop(op: 'abort' | 'detach'): Promise<void> {
        const answer = await this.#call(op) as { error?: string };
        if (answer.error !== undefined) throw new Error(answer.error);
    }

    async #call(op: string, body: Record<string, unknown> = {}): Promise<unknown> {
        await this.#started;
        return this.#channel.call(AREA, op, { run: this.#id, ...body }, CLI_CALL_TIMEOUT_MS);
    }

    #line(line: Line): void {
        if (this.#failure !== undefined) return;
        try {
            this.#handle(line);
        } catch (error) {
            // The caller's own failure ends the turn: closing the stream cancels it.
            this.#failure = error;
            this.#stream.abort();
        }
    }

    #handle(line: Line): void {
        const handlers = this.#handlers;
        const json = (text: string | undefined): unknown => (text === undefined ? undefined : JSON.parse(text));
        switch (line.kind) {
            case 'started': this.#onStarted(); return;
            case 'session': handlers.onSession(line.sessionId!); return;
            case 'running': handlers.onRunning(); return;
            case 'chunk': handlers.onChunk(line.text ?? ''); return;
            case 'tool': handlers.onTool(json(line.event), line.content ?? undefined); return;
            case 'usage': handlers.onUsage(json(line.usage)); return;
            case 'compaction': handlers.onCompaction(json(line.event)); return;
            case 'backgroundTasks': handlers.onBackgroundTasks(json(line.shells) as unknown[] | undefined); return;
            case 'oauth': handlers.onOauth(json(line.event)); return;
            case 'log': handlers.onLog(line.level!, line.message ?? '', line.fields ?? {}); return;
            case 'ask': void this.#answer(line.id!, line.type!, json(line.payload)); return;
            case 'done': this.#result = line.result; return;
            default: return;
        }
    }

    async #answer(id: number, type: CopilotRunQuestion, payload: unknown): Promise<void> {
        let answer: { result: string } | { error: string };
        try {
            answer = { result: JSON.stringify(await this.#handlers.onQuestion(type, payload)) ?? 'null' };
        } catch (error) {
            answer = { error: error instanceof Error ? error.message : String(error) };
        }
        // Lost with coc-server: the stream then ends the turn.
        await this.#call('answer', { id, ...answer }).catch(() => undefined);
    }
}
