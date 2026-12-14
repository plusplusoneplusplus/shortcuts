/**
 * CodexAppServerClient — runs Codex turns on a long-lived `codex app-server`
 * process (JSON-RPC over stdio) instead of a one-shot `codex exec`.
 *
 * It exposes the same `startThread` / `resumeThread` / `runStreamed` shape the
 * `@openai/codex-sdk` client has, and translates app-server notifications into
 * the SDK's exec-style events (`thread.started`, `item.*`, `turn.*`), so
 * `CodexSDKService` keeps one event mapper for both. What the app-server adds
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
 */

import { spawn, type ChildProcess } from 'child_process';
import * as readline from 'readline';

/** How to launch `codex` so that `spawn(command, [...args, 'app-server', ...])` works. */
export interface CodexAppServerSpawnSpec {
    command: string;
    prefixArgs: string[];
    env?: NodeJS.ProcessEnv;
}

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

/**
 * Exec-style events, as `@openai/codex-sdk` streams them, plus
 * `agent_message.delta`: app-server's token-by-token reply text, which exec
 * never reports (it only sends the completed agent_message).
 */
export type CodexAppServerEvent =
    | { type: 'agent_message.delta'; item_id: string; delta: string }
    | { type: 'thread.started'; thread_id: string }
    | { type: 'turn.completed'; usage?: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number; reasoning_output_tokens?: number } }
    | { type: 'turn.failed'; error?: { message?: string } }
    | { type: 'item.started' | 'item.updated' | 'item.completed'; item: Record<string, unknown> & { id?: string; type?: string } };

interface Logger {
    debug(obj: unknown, msg?: string): void;
}

interface RpcMessage {
    id?: number | string;
    method?: string;
    params?: any;
    result?: any;
    error?: { code?: number; message?: string };
}

const CLIENT_INFO = { name: 'coc', title: 'Copilot of Copilot', version: '0.1.0' };
const REQUEST_TIMEOUT_MS = 60_000;
const INTERRUPT_GRACE_MS = 5_000;

/** One `codex app-server --listen stdio://` process and its JSON-RPC channel. */
export class CodexAppServerConnection {
    private child: ChildProcess | null = null;
    private nextId = 1;
    private readonly pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer?: ReturnType<typeof setTimeout> }>();
    private readonly listeners = new Set<(method: string, params: any) => void>();
    private readonly exitListeners = new Set<(error: Error) => void>();
    private stderr = '';
    private exitError: Error | null = null;

    constructor(private readonly spec: CodexAppServerSpawnSpec, private readonly logger?: Logger) {}

    get alive(): boolean {
        return !!this.child && !this.exitError;
    }

    async start(): Promise<void> {
        const child = spawn(this.spec.command, [...this.spec.prefixArgs, 'app-server', '--listen', 'stdio://'], {
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            ...(this.spec.env ? { env: this.spec.env } : {}),
        });
        this.child = child;
        child.stderr?.on('data', (chunk: Buffer | string) => {
            if (this.stderr.length < 8192) this.stderr += chunk.toString();
        });
        const rl = readline.createInterface({ input: child.stdout! });
        rl.on('line', line => this.onLine(line));
        const fail = (error: Error) => this.onExit(error);
        child.on('error', fail);
        child.stdin?.on('error', fail);
        child.on('exit', code => this.onExit(new Error(
            `Codex app-server exited${code != null ? ` (exit code ${code})` : ''}`
            + (this.stderr.trim() ? `: ${this.stderr.trim().slice(-500)}` : ''),
        )));
        await this.request('initialize', { clientInfo: CLIENT_INFO, capabilities: null });
        this.notify('initialized', {});
    }

    request<T = any>(method: string, params: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
        if (this.exitError) return Promise.reject(this.exitError);
        const id = this.nextId++;
        return new Promise<T>((resolve, reject) => {
            const timer = timeoutMs > 0
                ? setTimeout(() => {
                    this.pending.delete(id);
                    reject(new Error(`Codex app-server ${method} timed out`));
                }, timeoutMs)
                : undefined;
            this.pending.set(id, { resolve, reject, timer });
            this.write({ id, method, params });
        });
    }

    notify(method: string, params: unknown): void {
        this.write({ method, params });
    }

    onNotification(listener: (method: string, params: any) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    onExit_(listener: (error: Error) => void): () => void {
        this.exitListeners.add(listener);
        return () => this.exitListeners.delete(listener);
    }

    close(): void {
        const child = this.child;
        this.onExit(new Error('Codex app-server closed'));
        if (child && child.exitCode === null) child.kill('SIGTERM');
    }

    private write(message: Record<string, unknown>): void {
        if (!this.child?.stdin || this.exitError) return;
        this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    }

    private onLine(line: string): void {
        let message: RpcMessage;
        try {
            message = JSON.parse(line) as RpcMessage;
        } catch {
            return;
        }
        if (message.method && message.id !== undefined) {
            // A server-to-client request (approval, user input, dynamic tool).
            // CoC runs Codex with approvals off and registers no dynamic tools,
            // so none should arrive; refuse rather than leave the turn waiting.
            this.logger?.debug({ method: message.method }, 'Codex app-server request refused');
            this.write({ id: message.id, error: { code: -32601, message: `CoC does not handle ${message.method}` } });
            return;
        }
        if (message.method) {
            for (const listener of [...this.listeners]) {
                try { listener(message.method, message.params); } catch { /* observers never break the channel */ }
            }
            return;
        }
        if (typeof message.id !== 'number') return;
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (pending.timer) clearTimeout(pending.timer);
        if (message.error) {
            const error = new Error(message.error.message ?? 'Codex app-server error') as Error & { code?: number };
            error.code = message.error.code;
            pending.reject(error);
        } else {
            pending.resolve(message.result);
        }
    }

    private onExit(error: Error): void {
        if (this.exitError) return;
        this.exitError = error;
        for (const [, pending] of this.pending) {
            if (pending.timer) clearTimeout(pending.timer);
            pending.reject(error);
        }
        this.pending.clear();
        for (const listener of [...this.exitListeners]) listener(error);
        this.exitListeners.clear();
        this.listeners.clear();
    }
}

/** Map SDK-style input onto app-server `UserInput` items. */
export function toAppServerInput(input: CodexAppServerInput): Array<Record<string, unknown>> {
    if (typeof input === 'string') return [{ type: 'text', text: input, text_elements: [] }];
    return input.map(part => part.type === 'text'
        ? { type: 'text', text: part.text, text_elements: [] }
        : { type: 'localImage', path: part.path });
}

/** App-server items carry `kind: { type }` for file changes; the mapper reads the flat SDK `kind`. */
function toExecItem(item: Record<string, any>): Record<string, any> {
    if (item?.type === 'fileChange' && Array.isArray(item.changes)) {
        return {
            ...item,
            changes: item.changes.map((change: any) => ({
                ...change,
                kind: typeof change?.kind === 'string' ? change.kind : change?.kind?.type ?? 'update',
            })),
        };
    }
    return item;
}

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
    async steer(threadId: string, text: string): Promise<boolean> {
        const active = this.activeTurns.get(threadId);
        const connection = this.connection;
        if (!active || !connection?.alive) return false;
        try {
            await connection.request('turn/steer', {
                threadId,
                expectedTurnId: active.turnId,
                input: toAppServerInput(text),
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
                input: toAppServerInput(input),
                ...(options.model ? { model: options.model } : {}),
                ...(options.modelReasoningEffort ? { effort: options.modelReasoningEffort } : {}),
            });
            turnId = started.turn.id;
            this.activeTurns.set(threadId, { threadId, turnId });

            // Per-request usage; summed into the exec-style turn total.
            const usage = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 };
            let sawUsage = false;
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
                const { method, params } = next;
                if (params?.threadId !== threadId) continue;
                if (params?.turnId !== undefined && params.turnId !== turnId) continue;
                switch (method) {
                    case 'item/started':
                        yield { type: 'item.started', item: toExecItem(params.item) };
                        break;
                    case 'item/completed':
                        yield { type: 'item.completed', item: toExecItem(params.item) };
                        break;
                    case 'item/agentMessage/delta':
                        if (typeof params.delta === 'string' && params.delta && typeof params.itemId === 'string') {
                            yield { type: 'agent_message.delta', item_id: params.itemId, delta: params.delta };
                        }
                        break;
                    case 'turn/plan/updated': {
                        const items = (Array.isArray(params.plan) ? params.plan : [])
                            .map((step: any) => ({ text: String(step?.step ?? ''), completed: step?.status === 'completed' }));
                        yield { type: 'item.updated', item: { id: `plan-${turnId}`, type: 'todo_list', items } };
                        break;
                    }
                    case 'thread/tokenUsage/updated': {
                        const last = params.tokenUsage?.last;
                        if (last) {
                            sawUsage = true;
                            usage.input_tokens += last.inputTokens ?? 0;
                            usage.cached_input_tokens += last.cachedInputTokens ?? 0;
                            usage.output_tokens += last.outputTokens ?? 0;
                            usage.reasoning_output_tokens += last.reasoningOutputTokens ?? 0;
                        }
                        break;
                    }
                    case 'turn/completed': {
                        if (params.turn?.id !== turnId) break;
                        const status = params.turn?.status;
                        settled = true;
                        if (status === 'failed') {
                            yield { type: 'turn.failed', error: { message: params.turn?.error?.message ?? 'Codex turn failed' } };
                            return;
                        }
                        if (status === 'interrupted' || signal?.aborted) throw new Error('Request aborted');
                        yield { type: 'turn.completed', ...(sawUsage ? { usage } : {}) };
                        return;
                    }
                    default:
                        break;
                }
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
