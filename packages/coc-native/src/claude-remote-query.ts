/**
 * `RemoteClaudeQuery`: Claude Code CLI queries, and the turns they carry, run
 * in `coc-server`, the Rust front, for this Node server
 * (`COC_TURN_OWNER_CLAUDE=server`, see `turn-owner.ts`).
 *
 * It stands where coc's in-process query (`agents/claude-cli/query.ts` on
 * {@link ClaudeCliConnection} and the end-of-run rule of `createClaudeRun`)
 * stands: one query is one CLI process (in coc-server) whose messages arrive
 * in order, whose control requests (`can_use_tool`, `hook_callback`) reach
 * the caller's handler, and whose input stays open until the run ends. The
 * difference is the turn: coc-server also runs the frame translation
 * (`ClaudeTurn`), so {@link RemoteClaudeQuery.beginTurn} gives a
 * {@link RemoteClaudeTurn} that answers `push` / `process` with the actions
 * coc-server computed for each frame the caller read, and keeps the turn's
 * counters as of the frames the caller ran. The operations are
 * `store/claude_turns/*` on the internal channel (`rust/server/src/claude_turns.rs`).
 *
 * No fallback: when coc-server cannot be reached, or does not run Claude
 * turns, the query fails with an error that says so; it never runs in Node.
 */

import { randomUUID } from 'crypto';
import { internalChannel, type InternalChannelClient } from './internal-channel';
import type { ClaudeTurnOutput } from './claude-turn';

const AREA = 'claude_turns';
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
    /** Frames belong to turns ({@link RemoteClaudeQuery.beginTurn}). */
    translate?: boolean;
}

/** A turn's counters as coc-server last reported them. */
interface TurnState {
    seq: number;
    activeToolCount: number;
    backgroundTaskCount: number;
    startedToolCount: number;
    steerAllowed: boolean;
    accepted: boolean;
    userMessageEventId: string | null;
    sessionId: string;
    tokenUsage: string | null;
}

interface Translation {
    turn: string;
    first: ClaudeTurnOutput[];
    second: ClaudeTurnOutput[];
    states: [TurnState, TurnState];
}

/** A channel failure, named as one: the query could not run in coc-server. */
export function claudeChannelError(error: unknown): Error {
    const message = error instanceof Error ? error.message : String(error);
    return new Error(`Claude turn could not run in coc-server (COC_TURN_OWNER_CLAUDE=server): ${message}`);
}

/**
 * One Claude turn whose translation runs in coc-server: the shape of the
 * addon's `NativeClaudeTurn`, but the operations that change the turn
 * outside a frame answer asynchronously.
 */
export class RemoteClaudeTurn {
    readonly #id = `turn-${randomUUID()}`;
    readonly #channel: InternalChannelClient;
    readonly #pending: Translation[] = [];
    #current: Translation | undefined;
    #chunks: string[] = [];
    #state: TurnState;

    /** @internal Made by {@link RemoteClaudeQuery.beginTurn}. */
    constructor(channel: InternalChannelClient, sessionId: string) {
        this.#channel = channel;
        this.#state = {
            seq: 0, activeToolCount: 0, backgroundTaskCount: 0, startedToolCount: 0, steerAllowed: true,
            accepted: false, userMessageEventId: null, sessionId, tokenUsage: null,
        };
    }

    get id(): string { return this.#id; }
    /** The reply so far: the text of the chunks the caller ran. */
    get response(): string { return this.#chunks.join(''); }
    get hasChunks(): boolean { return this.#chunks.length > 0; }
    get startedToolCount(): number { return this.#state.startedToolCount; }
    get activeToolCount(): number { return this.#state.activeToolCount; }
    get backgroundTaskCount(): number { return this.#state.backgroundTaskCount; }
    get accepted(): boolean { return this.#state.accepted; }
    get userMessageEventId(): string | null { return this.#state.userMessageEventId; }
    get sessionId(): string { return this.#state.sessionId; }
    get tokenUsage(): string | null { return this.#state.tokenUsage; }

    /** @internal A frame of this turn the caller is about to read. */
    queue(translation: Translation): void {
        this.#pending.push(translation);
    }

    /** First half of the frame the caller read last. */
    push(_frameJson: string): ClaudeTurnOutput[] {
        const translation = this.#pending.shift();
        this.#current = translation;
        if (!translation) return [];
        return this.#ran(translation.first, translation.states[0]);
    }

    /** Second half of the frame given to `push`. */
    process(): ClaudeTurnOutput[] {
        const translation = this.#current;
        this.#current = undefined;
        if (!translation) return [];
        return this.#ran(translation.second, translation.states[1]);
    }

    steerAllowed(): boolean {
        return this.#state.steerAllowed;
    }

    async steerPushed(): Promise<ClaudeTurnOutput[]> {
        return (await this.#op('steerPushed')) ?? [];
    }

    async postDrainFired(): Promise<ClaudeTurnOutput[]> {
        return (await this.#op('postDrainFired')) ?? [];
    }

    stopBackgroundTasks(): Promise<ClaudeTurnOutput[] | null> {
        return this.#op('stopBackgroundTasks');
    }

    /** The turn is over; coc-server forgets it. */
    async teardown(): Promise<ClaudeTurnOutput[]> {
        return (await this.#op('teardown')) ?? [];
    }

    async addContextUsage(contextJson: string): Promise<void> {
        await this.#op('addContextUsage', { context: contextJson });
    }

    #ran(outputs: ClaudeTurnOutput[], state: TurnState | undefined): ClaudeTurnOutput[] {
        if (state) this.#apply(state);
        for (const output of outputs) {
            if (output.kind === 'chunk') this.#chunks.push(output.text ?? '');
        }
        return outputs;
    }

    #apply(state: TurnState): void {
        if (state.seq > this.#state.seq) this.#state = state;
    }

    async #op(op: string, extra: Record<string, unknown> = {}): Promise<ClaudeTurnOutput[] | null> {
        const answer = await this.#channel.call<{ outputs: ClaudeTurnOutput[] | null; state: TurnState }>(
            AREA, 'turnOp', { turn: this.#id, op, ...extra },
        ).catch(error => { throw claudeChannelError(error); });
        this.#ran(answer.outputs ?? [], answer.state);
        return answer.outputs;
    }
}

/** A Claude Code CLI query whose process runs in coc-server. */
export class RemoteClaudeQuery {
    /** Marks this query for code that handles both kinds. */
    readonly remote = true;
    readonly #id = `claude-${randomUUID()}`;
    readonly #channel: InternalChannelClient;
    readonly #options: RemoteClaudeQueryOptions;
    readonly #stream = new AbortController();
    /** Resolves once coc-server took the query (or it failed to start). */
    readonly #opened: Promise<boolean>;
    #markOpened!: (opened: boolean) => void;
    /** Input, end of input and turns, in order. */
    #ops: Promise<unknown>;
    readonly #turns = new Map<string, RemoteClaudeTurn>();
    readonly #inFlight = new Map<string, AbortController>();

    readonly initialization: Promise<Record<string, unknown>>;
    #resolveInit!: (value: Record<string, unknown>) => void;
    #rejectInit!: (error: Error) => void;

    readonly #queue: Array<{ message: Record<string, unknown>; translation?: Translation }> = [];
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
            translate: options.translate === true,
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

    /** A new turn: the frames read from now on are its own, translated in coc-server. */
    beginTurn(promptUuid: string, sessionId: string, live: boolean): RemoteClaudeTurn {
        const turn = new RemoteClaudeTurn(this.#channel, sessionId);
        this.#turns.set(turn.id, turn);
        this.#then(() => this.#call('turn', { turn: turn.id, promptUuid, sessionId, live }));
        return turn;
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
            const next = this.#queue.shift();
            if (next) {
                if (next.translation) this.#turns.get(next.translation.turn)?.queue(next.translation);
                return { done: false, value: next.message };
            }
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
            case 'frame': {
                const message = JSON.parse(String(line.line)) as Record<string, unknown>;
                const translation = typeof line.turn === 'string'
                    ? {
                        turn: line.turn,
                        first: (line.first ?? []) as ClaudeTurnOutput[],
                        second: (line.second ?? []) as ClaudeTurnOutput[],
                        states: line.states as [TurnState, TurnState],
                    }
                    : undefined;
                if (this.#finished || this.#failure) return;
                this.#queue.push({ message, ...(translation ? { translation } : {}) });
                this.#wake?.();
                return;
            }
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
