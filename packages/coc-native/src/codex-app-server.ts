/**
 * `codex app-server --listen stdio://` client connection: newline-delimited
 * JSON-RPC 2.0 over the server's stdio, run natively
 * (`rust/core/src/codex`, on the shared `rust/core/src/jsonrpc_stdio`).
 * coc-agent-sdk's `CodexAppServerClient` drives it.
 *
 * Rust owns the process (own process group on Unix, no window on Windows,
 * whole-tree kill on close), `readline`-compatible framing, message
 * classification, request ids, refusing server→client requests, and the exit
 * message. This wrapper keeps the API the TypeScript connection had: the
 * `initialize` handshake in `start()`, request timeouts, notification and
 * exit listeners, and request promises settled from the same ordered event
 * stream, so a turn's notifications are seen before the response after them.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

export type NativeCodexAppServerWireEvent = Bindings.CodexAppServerWireEvent;

/** How to launch `codex` so that `command [...prefixArgs, 'app-server', '--listen', 'stdio://']` works. */
export interface CodexAppServerSpawnSpec {
    command: string;
    prefixArgs: string[];
    /** The whole environment; omitted, the server inherits this process's. */
    env?: NodeJS.ProcessEnv;
}

export interface CodexAppServerLogger {
    debug(obj: unknown, msg?: string): void;
}

/** The slice of the addon this capability needs. */
export interface NativeCodexAppServerAddon {
    NativeCodexAppServerConnection: typeof Bindings.NativeCodexAppServerConnection;
    NativeCodexTurn: typeof Bindings.NativeCodexTurn;
    codexAppServerInput: typeof Bindings.codexAppServerInput;
}

function isCodexAppServerAddon(addon: unknown): addon is NativeCodexAppServerAddon {
    const candidate = addon as Partial<NativeCodexAppServerAddon> | null;
    return typeof candidate?.NativeCodexAppServerConnection === 'function' &&
        typeof candidate.NativeCodexAppServerConnection.prototype?.notify === 'function' &&
        typeof candidate.NativeCodexTurn === 'function' &&
        typeof candidate.codexAppServerInput === 'function';
}

/** Required Codex app-server capability; a missing or stale addon is a hard error. */
export function loadNativeCodexAppServer(): NativeCodexAppServerAddon {
    const addon = loadNativeAddon();
    if (isCodexAppServerAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the Codex app-server capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeCodexAppServerStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isCodexAppServerAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: `${status.binaryPath} does not export the Codex app-server capability` };
}

const CLIENT_INFO = { name: 'coc', title: 'Copilot of Copilot', version: '0.1.0' };
const REQUEST_TIMEOUT_MS = 60_000;
const CLOSED_MESSAGE = 'Codex app-server closed';

interface Pending {
    resolve: (value: any) => void;
    reject: (error: Error) => void;
    timer?: ReturnType<typeof setTimeout>;
}

function definedEnv(env: NodeJS.ProcessEnv): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
        if (value !== undefined) out[key] = value;
    }
    return out;
}

const parseJson = (text: string | undefined): any => (text === undefined ? undefined : JSON.parse(text));
const toJson = (value: unknown): string | undefined => (value === undefined ? undefined : JSON.stringify(value));

/** One `codex app-server --listen stdio://` process and its JSON-RPC channel. */
export class CodexAppServerConnection {
    private native: Bindings.NativeCodexAppServerConnection | null = null;
    private started = false;
    /** Keys for requests that never reached the server. */
    private unsentId = 0;
    private readonly pending = new Map<number, Pending>();
    private readonly listeners = new Set<(method: string, params: any) => void>();
    private readonly exitListeners = new Set<(error: Error) => void>();
    private exitError: Error | null = null;

    constructor(
        private readonly spec: CodexAppServerSpawnSpec,
        private readonly logger?: CodexAppServerLogger,
        private readonly addon?: NativeCodexAppServerAddon,
    ) {}

    get alive(): boolean {
        return this.started && !this.exitError;
    }

    /** Spawn the server and run the `initialize` / `initialized` handshake. */
    async start(): Promise<void> {
        const addon = this.addon ?? loadNativeCodexAppServer();
        this.started = true;
        try {
            this.native = new addon.NativeCodexAppServerConnection(
                { command: this.spec.command, prefixArgs: this.spec.prefixArgs, env: this.spec.env ? definedEnv(this.spec.env) : undefined },
                events => this.onEvents(events),
            );
        } catch (err) {
            // Reported asynchronously, as a failed spawn's 'error' event was,
            // with Node's `code` (`spawn codex ENOENT`).
            const message = err instanceof Error ? err.message : String(err);
            const error = new Error(message) as Error & { code?: string };
            const code = / (E[A-Z0-9]+)$/.exec(message)?.[1];
            if (code) error.code = code;
            setImmediate(() => this.onExit(error));
        }
        await this.request('initialize', { clientInfo: CLIENT_INFO, capabilities: null });
        this.notify('initialized', {});
    }

    request<T = any>(method: string, params: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
        if (this.exitError) return Promise.reject(this.exitError);
        // Closed natively but not yet reported: the `closed` event fails it.
        const id = this.native?.request(method, toJson(params)) ?? --this.unsentId;
        return new Promise<T>((resolve, reject) => {
            const timer = timeoutMs > 0
                ? setTimeout(() => {
                    this.pending.delete(id);
                    reject(new Error(`Codex app-server ${method} timed out`));
                }, timeoutMs)
                : undefined;
            this.pending.set(id, { resolve, reject, timer });
        });
    }

    notify(method: string, params: unknown): void {
        if (this.exitError) return;
        this.native?.notify(method, toJson(params));
    }

    onNotification(listener: (method: string, params: any) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    onExit_(listener: (error: Error) => void): () => void {
        this.exitListeners.add(listener);
        return () => this.exitListeners.delete(listener);
    }

    /** Fail everything with `Codex app-server closed` and kill the server's process tree. */
    close(): void {
        const native = this.native;
        this.onExit(new Error(CLOSED_MESSAGE));
        native?.dispose();
    }

    private onEvents(events: NativeCodexAppServerWireEvent[]): void {
        for (const event of events) {
            if (this.exitError) return;
            switch (event.kind) {
                case 'notification':
                    for (const listener of [...this.listeners]) {
                        try { listener(event.method!, parseJson(event.params)); } catch { /* observers never break the channel */ }
                    }
                    break;
                case 'request':
                    // Already refused natively (-32601): CoC runs Codex with
                    // approvals off and registers no dynamic tools.
                    this.logger?.debug({ method: parseJson(event.method) }, 'Codex app-server request refused');
                    break;
                case 'response': {
                    const pending = this.pending.get(event.requestId!);
                    if (!pending) break;
                    this.pending.delete(event.requestId!);
                    if (pending.timer) clearTimeout(pending.timer);
                    if (event.error) {
                        const error = new Error(event.error.message) as Error & { code?: unknown };
                        error.code = parseJson(event.error.code);
                        pending.reject(error);
                    } else {
                        pending.resolve(parseJson(event.result));
                    }
                    break;
                }
                case 'closed':
                    this.onExit(new Error(event.reason!));
                    break;
            }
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

/** Exec-style events, as `@openai/codex-sdk` streams them, plus `agent_message.delta`. */
export type CodexAppServerEvent =
    | { type: 'agent_message.delta'; item_id: string; delta: string }
    | { type: 'thread.started'; thread_id: string }
    | { type: 'turn.completed'; usage?: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number; reasoning_output_tokens?: number } }
    | { type: 'turn.failed'; error?: { message?: string } }
    | { type: 'item.started' | 'item.updated' | 'item.completed'; item: Record<string, unknown> & { id?: string; type?: string } };

/** What one notification produced for a {@link CodexTurnTranslator}. */
export interface CodexTurnStep {
    events: CodexAppServerEvent[];
    /** Set once, by the turn's own `turn/completed`. */
    end?: { kind: 'completed' | 'failed'; event: CodexAppServerEvent } | { kind: 'interrupted' };
}

/**
 * One app-server turn's notifications as exec-style events, decided natively
 * (`rust/core/src/codex/turn.rs`): which notifications belong to the turn,
 * what each becomes, the summed token usage and how the turn ended.
 */
export class CodexTurnTranslator {
    private readonly native: Bindings.NativeCodexTurn;

    constructor(threadId: string, turnId: string, addon?: NativeCodexAppServerAddon) {
        this.native = new (addon ?? loadNativeCodexAppServer()).NativeCodexTurn(threadId, turnId);
    }

    get ended(): boolean {
        return this.native.ended;
    }

    /** Translate one notification (`params` as the connection parsed it). */
    push(method: string, params: unknown): CodexTurnStep {
        const step = this.native.push(method, toJson(params));
        const events = step.events.map(event => JSON.parse(event) as CodexAppServerEvent);
        if (step.end === 'interrupted') return { events, end: { kind: 'interrupted' } };
        if (step.end === 'completed' || step.end === 'failed') {
            return { events, end: { kind: step.end, event: JSON.parse(step.endEvent!) as CodexAppServerEvent } };
        }
        return { events };
    }
}

/** SDK-style input (a string, or `text` / `local_image` parts) as app-server `UserInput` items. */
export function codexAppServerInput(
    input: string | Array<{ type: 'text'; text: string } | { type: 'local_image'; path: string }>,
    addon?: NativeCodexAppServerAddon,
): Array<Record<string, unknown>> {
    const items = (addon ?? loadNativeCodexAppServer()).codexAppServerInput(JSON.stringify(input));
    if (items === null) throw new TypeError('Codex input must be a string or an array of parts');
    return JSON.parse(items) as Array<Record<string, unknown>>;
}
