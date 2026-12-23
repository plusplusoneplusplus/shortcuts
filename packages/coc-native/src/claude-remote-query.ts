/**
 * `RemoteClaudeQuery`: a Claude Code CLI query run in `coc-server`, the Rust
 * front, for this Node server (`COC_TURN_OWNER_CLAUDE=server`, see
 * `turn-owner.ts`). Chat turns run whole in coc-server
 * (`claude-remote-run.ts`); this carries the rest: model discovery and
 * `/compact`.
 *
 * It stands where coc's in-process query (`agents/claude-cli/query.ts` on
 * {@link ClaudeCliConnection} and the end-of-run rule of `createClaudeRun`)
 * stands: one query is one CLI process (in coc-server) whose messages arrive
 * in order, whose control requests (`can_use_tool`, `hook_callback`) reach
 * the caller's handler, and whose input stays open until the run ends. The
 * operations are `store/claude_turns/*` on the internal channel
 * (`rust/server/src/claude_turns.rs`).
 *
 * No fallback: when coc-server cannot be reached, or does not run Claude
 * turns, the query fails with an error that says so; it never runs in Node.
 */

import { randomUUID } from 'crypto';
import { internalChannel, type InternalChannelClient } from './internal-channel';

/** The channel area of queries and turns. */
export const CLAUDE_TURNS_AREA = 'claude_turns';
const AREA = CLAUDE_TURNS_AREA;
/** Control requests wait for the CLI as long as it takes, as in Node. */
const CONTROL_TIMEOUT_MS = 24 * 60 * 60_000;

/** How coc-server starts the CLI: `args` before the stream-json flags; `env` the whole environment. */
export interface RemoteClaudeLaunch {
    command: string;
    args: string[];
    cwd?: string;
    env?: Record<string, string>;
}

/** Answers a CLI control request; `signal` aborts when the CLI takes it back. */
export type RemoteClaudeRequestHandler = (subtype: string, request: Record<string, unknown>, signal: AbortSignal) => unknown;

export interface RemoteClaudeQueryOptions {
    launch: RemoteClaudeLaunch;
    /** The `initialize` request's fields (hooks, system prompt). */
    initialize: Record<string, unknown>;
    /** The CLI may call back (permissions, hooks): the input stays open until the run ends. */
    bidirectional: boolean;
    /** The caller's user messages; the input ends with them. */
    prompt: AsyncIterable<unknown>;
    /** Aborting kills the CLI's tree now and fails the query with {@link abortError}'s error. */
    signal?: AbortSignal;
    abortError?: () => Error;
    onProcessSpawned?: (pid: number) => void;
    onRequest: RemoteClaudeRequestHandler;
}

/** A channel failure, named as one: the query could not run in coc-server. */
export function claudeChannelError(error: unknown): Error {
    const message = error instanceof Error ? error.message : String(error);
    return new Error(`Claude turn could not run in coc-server (COC_TURN_OWNER_CLAUDE=server): ${message}`);
}

/** A Claude Code CLI query whose process runs in coc-server. */
export class RemoteClaudeQuery {
    readonly #id = `claude-${randomUUID()}`;
    readonly #channel: InternalChannelClient;
    readonly #options: RemoteClaudeQueryOptions;
    readonly #stream = new AbortController();
    /** Resolves once coc-server took the query (or it failed to start). */
    readonly #opened: Promise<boolean>;
    #markOpened!: (opened: boolean) => void;
    /** Input and end of input, in order. */
    #ops: Promise<unknown>;
    readonly #inFlight = new Map<string, AbortController>();

    readonly initialization: Promise<Record<string, unknown>>;
    #resolveInit!: (value: Record<string, unknown>) => void;
    #rejectInit!: (error: Error) => void;

    readonly #queue: Array<Record<string, unknown>> = [];
    #wake: (() => void) | undefined;
    #finished = false;
    #failure: Error | undefined;
    #closing = false;
    #closed = false;
    readonly #exited: Promise<void>;
    #markExited!: () => void;

    constructor(options: RemoteClaudeQueryOptions, channel: () => InternalChannelClient = internalChannel) {
        this.#options = options;
        this.#channel = channel();
        this.#opened = new Promise(resolve => (this.#markOpened = resolve));
        this.#ops = this.#opened;
        this.#exited = new Promise(resolve => (this.#markExited = resolve));
        this.initialization = new Promise((resolve, reject) => { this.#resolveInit = resolve; this.#rejectInit = reject; });
        this.initialization.catch(() => {});
        if (options.signal?.aborted) {
            this.#abort();
            return;
        }
        options.signal?.addEventListener('abort', this.#onAbort, { once: true });
        void this.#channel.stream(AREA, 'open', {
            query: this.#id,
            launch: options.launch,
            initialize: JSON.stringify(options.initialize),
            bidirectional: options.bidirectional,
        }, line => this.#line(line as Record<string, unknown>), this.#stream.signal).then(
            () => this.#ended(),
            error => this.#ended(claudeChannelError(error)),
        );
        void this.#pumpInput(options.prompt);
    }

    /** True once the CLI exited. */
    get closed(): boolean {
        return this.#closed;
    }

    /** Send a control request (`get_context_usage`, `interrupt`) and resolve its response. */
    async control(subtype: string): Promise<Record<string, unknown>> {
        if (this.#closing || this.#closed) throw new Error('Query closed before response received');
        if (!(await this.#opened)) throw this.#failure ?? new Error('Query closed before response received');
        const answer = await this.#channel.call<{ response?: Record<string, unknown>; error?: string }>(
            AREA, 'control', { query: this.#id, subtype }, CONTROL_TIMEOUT_MS,
        ).catch(error => { throw claudeChannelError(error); });
        if (answer.error !== undefined) throw new Error(answer.error);
        return answer.response ?? {};
    }

    [Symbol.asyncIterator](): AsyncIterator<Record<string, unknown>> {
        return { next: () => this.#next(), return: value => this.return(value) };
    }

    /** End the query: close the CLI's input, give it a grace to exit, then kill it. */
    async return(value?: unknown): Promise<{ done: true; value: unknown }> {
        if (!this.#closing) {
            this.#closing = true;
            this.#options.signal?.removeEventListener('abort', this.#onAbort);
            if (await this.#opened && !this.#closed) {
                await this.#channel.call(AREA, 'close', { query: this.#id }).catch(() => undefined);
                await Promise.race([this.#exited, new Promise(resolve => setTimeout(resolve, 1_000).unref?.())]);
            }
            this.#stream.abort();
        }
        this.#queue.length = 0;
        this.#finish();
        return { done: true, value };
    }

    async #next(): Promise<IteratorResult<Record<string, unknown>>> {
        for (;;) {
            const message = this.#queue.shift();
            if (message) return { done: false, value: message };
            if (this.#failure) return Promise.reject(this.#failure);
            if (this.#finished) return { done: true, value: undefined };
            await new Promise<void>(resolve => (this.#wake = resolve));
            this.#wake = undefined;
        }
    }

    readonly #onAbort = (): void => {
        if (this.#closing) return;
        this.#abort();
    };

    #abort(): void {
        this.#closing = true;
        this.#fail(this.#options.abortError?.() ?? new Error('aborted'));
        void this.#opened.then(opened => {
            if (opened && !this.#closed) return this.#channel.call(AREA, 'kill', { query: this.#id }).catch(() => undefined);
            return undefined;
        }).finally(() => this.#stream.abort());
        if (!this.#closed) this.#markOpened(false);
    }

    #line(line: Record<string, unknown>): void {
        switch (line.kind) {
            case 'spawned':
                this.#markOpened(true);
                try {
                    this.#options.onProcessSpawned?.(Number(line.pid));
                } catch {
                    // the caller's bookkeeping must not stop the query
                }
                return;
            case 'spawnFailed': {
                const error = new Error(String(line.message));
                this.#rejectInit(error);
                this.#fail(error);
                this.#closed = true;
                this.#markExited();
                this.#markOpened(false);
                return;
            }
            case 'initialized':
                this.#resolveInit((line.response ?? {}) as Record<string, unknown>);
                return;
            case 'initializeFailed':
                this.#rejectInit(new Error(String(line.message)));
                return;
            case 'request':
                void this.#answer(String(line.requestId), String(line.subtype), (line.request ?? {}) as Record<string, unknown>);
                return;
            case 'cancel':
                this.#inFlight.get(String(line.requestId))?.abort();
                return;
            case 'frame':
                if (this.#finished || this.#failure) return;
                this.#queue.push(JSON.parse(String(line.line)) as Record<string, unknown>);
                this.#wake?.();
                return;
            case 'closed': {
                this.#closed = true;
                this.#rejectInit(new Error(String(line.reason)));
                for (const controller of this.#inFlight.values()) controller.abort();
                this.#inFlight.clear();
                this.#markExited();
                const error = this.#closing ? null : (line.exitError as string | null);
                if (error === null || error === undefined) this.#finish();
                else this.#fail(new Error(error));
                return;
            }
            default:
                return;
        }
    }

    /** The stream ended; without a `closed` line that is a failure of coc-server. */
    #ended(error?: Error): void {
        this.#markOpened(false);
        if (this.#closed || this.#closing) return;
        const failure = error ?? claudeChannelError(new Error('coc-server ended the query without an outcome'));
        this.#rejectInit(failure);
        this.#fail(failure);
        this.#markExited();
    }

    async #answer(requestId: string, subtype: string, request: Record<string, unknown>): Promise<void> {
        const controller = new AbortController();
        this.#inFlight.set(requestId, controller);
        let body: Record<string, unknown>;
        try {
            const result = await this.#options.onRequest(subtype, request, controller.signal);
            body = { result: JSON.stringify(result ?? {}) };
        } catch (error) {
            body = { error: error instanceof Error ? error.message : String(error) };
        } finally {
            this.#inFlight.delete(requestId);
        }
        if (this.#closed || controller.signal.aborted) return;
        await this.#channel.call(AREA, 'respond', { query: this.#id, requestId, ...body }).catch(() => undefined);
    }

    async #pumpInput(prompt: AsyncIterable<unknown>): Promise<void> {
        try {
            for await (const message of prompt) {
                if (this.#closing) return;
                this.#then(() => this.#call('input', { message: JSON.stringify(message) }));
            }
            if (this.#closing) return;
            this.#then(() => this.#call('endInput', {}));
        } catch (error) {
            this.#fail(error instanceof Error ? error : new Error(String(error)));
            await this.return();
        }
    }

    /** Run `op` after the operations before it, once the query is open. */
    #then(op: () => Promise<unknown>): void {
        this.#ops = this.#ops.then(async () => {
            if (!(await this.#opened) || this.#closed) return;
            await op();
        }).catch(error => {
            if (!this.#closing && !this.#closed) this.#fail(claudeChannelError(error));
        });
    }

    #call(op: string, body: Record<string, unknown>): Promise<unknown> {
        return this.#channel.call(AREA, op, { query: this.#id, ...body });
    }

    #finish(): void {
        this.#finished = true;
        this.#wake?.();
    }

    #fail(error: Error): void {
        if (this.#finished || this.#failure) return;
        this.#failure = error;
        this.#wake?.();
    }
}
