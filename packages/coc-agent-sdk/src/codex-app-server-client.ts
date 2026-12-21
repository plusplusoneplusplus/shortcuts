/**
 * CodexAppServerClient — runs Codex turns on a long-lived `codex app-server`
 * process (JSON-RPC over stdio) instead of a one-shot `codex exec`.
 *
 * It exposes the same `startThread` / `resumeThread` / `runStreamed` shape the
 * `@openai/codex-sdk` client has, and yields the SDK's exec-style events
 * (`thread.started`, `item.*`, `turn.*`), so `CodexSDKService` keeps one event
 * mapper for both. Which notifications belong to a turn, what each becomes,
 * the summed usage and how the turn ends are decided in coc-native
 * (`CodexTurnTranslator`, `rust/core/src/codex/turn.rs`). What the app-server adds
 * is {@link CodexAppServerClient.steer}: `turn/steer` injects input into the
 * running turn.
 *
 * One client owns one process. Threads are started or resumed on it once and
 * stay loaded, so a warm client (kept between a chat's turns by the warm-client
 * registry) answers the next turn without a cold start. The process restarts
 * when it dies or when the thread config it was loaded with changes.
 *
 * Protocol facts checked against codex-cli 0.170.0 `app-server generate-ts`
 * and a live run: `turn/steer { threadId, input, expectedTurnId }` is accepted
 * as soon as `turn/start` answers, the steered input appears as a `userMessage`
 * item in the same turn, and a wrong `expectedTurnId` is rejected (-32600).
 * `turn/interrupt` ends the turn with `turn/completed` status `interrupted`.
 *
 * The JSON-RPC connection itself (process, framing, request ids, refusing
 * server requests, exit messages, the `initialize` handshake) is coc-native's
 * {@link CodexAppServerConnection}, run in Rust; this file is the thread and
 * turn orchestration on top of it.
 */

import {
    CodexAppServerConnection,
    CodexTurnTranslator,
    codexAppServerInput,
    type CodexAppServerEvent,
    type CodexAppServerSpawnSpec,
} from '@plusplusoneplusplus/coc-native';

export type { CodexAppServerEvent, CodexAppServerSpawnSpec };

/** Thread options, in the SDK's `ThreadOptions` vocabulary. */
export interface CodexAppServerThreadOptions {
    model?: string;
    workingDirectory?: string;
    sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
    approvalPolicy?: 'never' | 'on-request' | 'on-failure' | 'untrusted';
    modelReasoningEffort?: string;
    [key: string]: unknown;
}

type CodexAppServerInput = string | Array<{ type: 'text'; text: string } | { type: 'local_image'; path: string }>;

interface Logger {
    debug(obj: unknown, msg?: string): void;
}

const INTERRUPT_GRACE_MS = 5_000;

interface ActiveTurn {
    threadId: string;
    turnId: string;
}

/**
 * A Codex client backed by one app-server process. Implements the subset of the
 * `@openai/codex-sdk` client that `CodexSDKService` uses, plus steering.
 */
export class CodexAppServerClient {
    private connection: CodexAppServerConnection | null = null;
    private connecting: Promise<CodexAppServerConnection> | null = null;
    /** Threads started or resumed on the current process. */
    private loadedThreads = new Set<string>();
    /** Thread config (e.g. `mcp_servers`) and its fingerprint, applied when a thread loads. */
    private threadConfig: Record<string, unknown> | undefined;
    private threadConfigKey = '';
    private loadedConfigKey = '';
    private readonly activeTurns = new Map<string, ActiveTurn>();
    private closed = false;
    private inFlight = 0;

    /**
     * @param options.idleClose stop the process whenever no turn is running, so a
     *   client that is not kept warm holds no process between turns (one-shot
     *   turns, and the shared client cold turns use).
     */
    constructor(
        private readonly resolveSpawn: () => CodexAppServerSpawnSpec,
        private readonly logger?: Logger,
        private readonly options: { idleClose?: boolean } = {},
    ) {}

    /** Start the process now (prewarm). */
    async connect(): Promise<void> {
        await this.ensureConnection();
    }

    /**
     * Set the config new and resumed threads get (`mcp_servers` for CoC's tool
     * bridge). A different config than the process was loaded with restarts the
     * process before the next turn, so no thread keeps a stale tool list.
     */
    setThreadConfig(config: Record<string, unknown> | undefined): void {
        this.threadConfig = config;
        this.threadConfigKey = config ? JSON.stringify(config) : '';
    }

    startThread(options: CodexAppServerThreadOptions = {}) {
        return this.makeThread(null, options);
    }

    resumeThread(threadId: string, options: CodexAppServerThreadOptions = {}) {
        return this.makeThread(threadId, options);
    }

    /** True while a turn of `threadId` is running on this client. */
    hasActiveTurn(threadId: string): boolean {
        return this.activeTurns.has(threadId);
    }

    /**
     * Steer the running turn of `threadId`. Resolves false when no turn is live,
     * or Codex rejects it (the turn just ended), so the caller can queue instead.
     */
    async steer(threadId: string, text: CodexAppServerInput): Promise<boolean> {
        const active = this.activeTurns.get(threadId);
        const connection = this.connection;
        if (!active || !connection?.alive) return false;
        try {
            await connection.request('turn/steer', {
                threadId,
                expectedTurnId: active.turnId,
                input: codexAppServerInput(text),
            }, 15_000);
            return true;
        } catch (error) {
            this.logger?.debug({ threadId, error: error instanceof Error ? error.message : String(error) }, 'Codex turn/steer refused');
            return false;
        }
    }

    close(): void {
        this.closed = true;
        this.stopProcess();
    }

    /** Stop the process but stay usable: the next turn starts a fresh one. */
    private stopProcess(): void {
        this.connection?.close();
        this.connection = null;
        this.loadedThreads = new Set();
        this.activeTurns.clear();
    }

    private async ensureConnection(): Promise<CodexAppServerConnection> {
        if (this.closed) throw new Error('Codex app-server client is closed');
        const reload = this.loadedThreads.size > 0 && this.loadedConfigKey !== this.threadConfigKey;
        if (this.connection?.alive && !reload) return this.connection;
        if (this.connecting) return this.connecting;
        if (this.connection) {
            this.connection.close();
            this.connection = null;
        }
        this.loadedThreads = new Set();
        const connection = new CodexAppServerConnection(this.resolveSpawn(), this.logger);
        this.connecting = connection.start().then(() => {
            this.connection = connection;
            return connection;
        }, error => {
            connection.close();
            throw error;
        }).finally(() => { this.connecting = null; });
        return this.connecting;
    }

    private threadParams(options: CodexAppServerThreadOptions): Record<string, unknown> {
        return {
            ...(options.workingDirectory ? { cwd: options.workingDirectory } : {}),
            ...(options.model ? { model: options.model } : {}),
            approvalPolicy: options.approvalPolicy ?? 'never',
            sandbox: options.sandboxMode ?? 'danger-full-access',
            ...(this.threadConfig ? { config: this.threadConfig } : {}),
        };
    }

    private makeThread(initialId: string | null, options: CodexAppServerThreadOptions) {
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        const client = this;
        const thread = {
            id: initialId as string | null,
            async run(): Promise<never> {
                throw new Error('CodexAppServerClient supports runStreamed only');
            },
            async runStreamed(input: CodexAppServerInput, turnOptions: { signal?: AbortSignal } = {}) {
                return { events: client.streamTurn(thread, options, input, turnOptions.signal) };
            },
        };
        return thread;
    }

    private async *streamTurn(
        thread: { id: string | null },
        options: CodexAppServerThreadOptions,
        input: CodexAppServerInput,
        signal: AbortSignal | undefined,
    ): AsyncGenerator<CodexAppServerEvent> {
        if (signal?.aborted) throw new Error('Request aborted');
        this.inFlight++;
        let connection: CodexAppServerConnection;
        try {
            connection = await this.ensureConnection();
        } catch (error) {
            this.releaseTurn();
            throw error;
        }

        // Buffer notifications from the moment the turn may start, so nothing
        // emitted before `turn/start` answers is lost.
        const queue: Array<{ method: string; params: any }> = [];
        let wake: (() => void) | null = null;
        let failure: Error | null = null;
        const notify = () => { const w = wake; wake = null; w?.(); };
        const offNotification = connection.onNotification((method, params) => {
            queue.push({ method, params });
            notify();
        });
        const offExit = connection.onExit_(error => { failure = error; notify(); });
        const onAbort = () => notify();
        signal?.addEventListener('abort', onAbort);

        let threadId = thread.id;
        let turnId: string | undefined;
        let settled = false;
        try {
            if (!threadId) {
                const started = await connection.request<{ thread: { id: string } }>('thread/start', this.threadParams(options));
                threadId = started.thread.id;
                thread.id = threadId;
                this.loadedThreads.add(threadId);
                this.loadedConfigKey = this.threadConfigKey;
                yield { type: 'thread.started', thread_id: threadId };
            } else if (!this.loadedThreads.has(threadId)) {
                await connection.request('thread/resume', { threadId, ...this.threadParams(options) });
                this.loadedThreads.add(threadId);
                this.loadedConfigKey = this.threadConfigKey;
            }

            const started = await connection.request<{ turn: { id: string } }>('turn/start', {
                threadId,
                input: codexAppServerInput(input),
                ...(options.model ? { model: options.model } : {}),
                ...(options.modelReasoningEffort ? { effort: options.modelReasoningEffort } : {}),
            });
            turnId = started.turn.id;
            this.activeTurns.set(threadId, { threadId, turnId });

            // Rust decides which notifications are this turn's, what each
            // becomes, the summed usage and how the turn ends.
            const translator = new CodexTurnTranslator(threadId, turnId);
            let interruptSent = false;
            let interruptDeadline = 0;

            for (;;) {
                if (signal?.aborted && !interruptSent) {
                    interruptSent = true;
                    interruptDeadline = Date.now() + INTERRUPT_GRACE_MS;
                    connection.request('turn/interrupt', { threadId, turnId }, INTERRUPT_GRACE_MS).catch(() => {});
                }
                if (interruptSent && Date.now() >= interruptDeadline) throw new Error('Request aborted');
                const next = queue.shift();
                if (!next) {
                    if (failure) throw failure;
                    await new Promise<void>(resolve => {
                        wake = resolve;
                        if (interruptSent) setTimeout(resolve, Math.max(0, interruptDeadline - Date.now()));
                    });
                    continue;
                }
                const step = translator.push(next.method, next.params);
                for (const event of step.events) yield event;
                if (!step.end) continue;
                settled = true;
                if (step.end.kind === 'failed') {
                    yield step.end.event;
                    return;
                }
                if (step.end.kind === 'interrupted' || signal?.aborted) throw new Error('Request aborted');
                yield step.end.event;
                return;
            }
        } finally {
            offNotification();
            offExit();
            signal?.removeEventListener('abort', onAbort);
            if (threadId && turnId && this.activeTurns.get(threadId)?.turnId === turnId) this.activeTurns.delete(threadId);
            // A turn that ended without settling (abort, lost process) leaves the
            // thread in an unknown state on this process; reload it next time.
            if (!settled && threadId) this.loadedThreads.delete(threadId);
            this.releaseTurn();
        }
    }

    private releaseTurn(): void {
        this.inFlight = Math.max(0, this.inFlight - 1);
        if (this.options.idleClose && this.inFlight === 0) this.stopProcess();
    }
}
