/**
 * The JSON-RPC connection to one language-server process, run natively
 * (`rust/core/src/language_servers/connection.rs`): the spawn (an argument
 * vector, never a shell), `Content-Length` framing over its stdio, request
 * ids, per-request deadlines that pause during server work, cancellation and
 * the exit. Was coc's `server/language-servers/{jsonrpc,connection}.ts` plus
 * the session's own `child_process.spawn`.
 *
 * This wrapper keeps what has to be JavaScript: the promises, the handlers a
 * session registers, and the errors they reject with.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** The slice of the addon this capability needs. */
export interface NativeLanguageServerConnectionAddon {
    NativeLanguageServerConnection: typeof Bindings.NativeLanguageServerConnection;
}

function isConnectionAddon(addon: unknown): addon is NativeLanguageServerConnectionAddon {
    const candidate = addon as Partial<NativeLanguageServerConnectionAddon> | null;
    return typeof candidate?.NativeLanguageServerConnection === 'function'
        && typeof candidate.NativeLanguageServerConnection.prototype?.setRequestTimeoutsSuspended === 'function';
}

let cached: NativeLanguageServerConnectionAddon | undefined;

/** Required language-server connection capability; a missing or stale addon is a hard error. */
export function loadNativeLanguageServerConnection(): NativeLanguageServerConnectionAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isConnectionAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the language-server connection capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Error codes defined by JSON-RPC 2.0 and reused by LSP. */
export const JSON_RPC_ERROR_CODES = {
    parseError: -32700,
    invalidRequest: -32600,
    methodNotFound: -32601,
    invalidParams: -32602,
    internalError: -32603,
    /** LSP: the server or client cancelled the request. */
    requestCancelled: -32800,
    /** LSP: the request's content became stale. */
    contentModified: -32801,
} as const;

/** Why a pending request settled without a server result. */
export type LanguageServerRequestFailure = 'timeout' | 'cancelled' | 'closed' | 'server-error' | 'write-failed';

/** A JSON-RPC error body as the server sent it. */
export interface JsonRpcErrorBody {
    code: number;
    message: string;
    data?: unknown;
}

export class LanguageServerRequestError extends Error {
    readonly failure: LanguageServerRequestFailure;
    readonly method: string;
    readonly code?: number;
    readonly data?: unknown;

    constructor(failure: LanguageServerRequestFailure, method: string, message: string, body?: JsonRpcErrorBody) {
        super(message);
        this.name = 'LanguageServerRequestError';
        this.failure = failure;
        this.method = method;
        this.code = body?.code;
        this.data = body?.data;
    }
}

/** The server could not be started; `code` is Node's (`ENOENT`, `EACCES`). */
export class LanguageServerSpawnError extends Error {
    readonly code?: string;

    constructor(message: string, code?: string) {
        super(message);
        this.name = 'LanguageServerSpawnError';
        this.code = code;
    }
}

/** Handles a request the server sends to the client. */
export type ServerRequestHandler = (params: unknown) => unknown | Promise<unknown>;

/** Handles a notification the server sends to the client. */
export type ServerNotificationHandler = (params: unknown) => void;

export interface SendRequestOptions {
    /** Aborting sends `$/cancelRequest` and rejects with a `cancelled` failure. */
    signal?: AbortSignal;
    /** Overrides the connection-wide timeout for one call. */
    timeoutMs?: number;
    /** False for lifecycle requests that must remain bounded during server work. */
    suspendable?: boolean;
}

export interface LanguageServerConnectionOptions {
    /** Executable name or path, run without a shell. */
    command: string;
    args: string[];
    cwd?: string;
    /** The whole environment; undefined inherits this process's. */
    env?: NodeJS.ProcessEnv;
    /** Rejects a request that gets no reply. Defaults to 30 seconds. */
    requestTimeoutMs?: number;
    /** Reports framing problems, unroutable messages and handler errors; never throws. */
    onError?: (error: Error) => void;
    /** The process exited: `signal SIGTERM` or `exit code 1`. */
    onExit?: (how: string) => void;
}

interface PendingRequest {
    method: string;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    detachSignal?: () => void;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

function parseJson(text: string | undefined): unknown {
    return text === undefined ? undefined : JSON.parse(text);
}

function toError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

export class LanguageServerConnection {
    private readonly native: Bindings.NativeLanguageServerConnection;
    private readonly onError?: (error: Error) => void;
    private readonly onExit?: (how: string) => void;
    private readonly pending = new Map<number, PendingRequest>();
    private readonly requestHandlers = new Map<string, ServerRequestHandler>();
    private readonly notificationHandlers = new Map<string, Set<ServerNotificationHandler>>();
    private readonly exitWaiters: (() => void)[] = [];
    private closed = false;
    private exitedHow?: string;
    private exitReported = false;

    /** Starts the server. Throws {@link LanguageServerSpawnError} when it cannot start. */
    constructor(options: LanguageServerConnectionOptions) {
        this.onError = options.onError;
        this.onExit = options.onExit;
        const { NativeLanguageServerConnection } = loadNativeLanguageServerConnection();
        let env: Record<string, string> | undefined;
        if (options.env) {
            env = {};
            for (const [key, value] of Object.entries(options.env)) {
                if (value !== undefined) env[key] = value;
            }
        }
        try {
            this.native = new NativeLanguageServerConnection(
                {
                    command: options.command,
                    args: options.args,
                    cwd: options.cwd,
                    env,
                    requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
                },
                (events) => this.handleEvents(events),
            );
        } catch (error) {
            const text = toError(error).message;
            const newline = text.indexOf('\n');
            const code = newline > 0 ? text.slice(0, newline) : undefined;
            throw new LanguageServerSpawnError(newline >= 0 ? text.slice(newline + 1) : text, code);
        }
    }

    get pid(): number {
        return this.native.pid;
    }

    /** True once the connection stopped accepting traffic. */
    get isClosed(): boolean {
        return this.closed;
    }

    /** True once the process exited. */
    get hasExited(): boolean {
        return this.exitedHow !== undefined;
    }

    /** Number of requests awaiting a reply. */
    get pendingRequestCount(): number {
        return this.pending.size;
    }

    /** The last 4000 characters the server wrote to stderr. */
    stderrTail(): string {
        return this.native.stderrTail();
    }

    /**
     * Pauses normal request deadlines while the server reports long-running
     * background work. Abort signals and non-suspendable requests stay active.
     */
    setRequestTimeoutsSuspended(suspended: boolean): void {
        if (!this.closed) {
            this.native.setRequestTimeoutsSuspended(suspended);
        }
    }

    /** Sends a request and resolves with the server's result. */
    sendRequest<T = unknown>(method: string, params?: unknown, options: SendRequestOptions = {}): Promise<T> {
        if (this.closed) {
            return Promise.reject(
                new LanguageServerRequestError('closed', method, `Connection is closed; ${method} was not sent`),
            );
        }
        if (options.signal?.aborted) {
            return Promise.reject(new LanguageServerRequestError('cancelled', method, `${method} was cancelled`));
        }
        return new Promise<T>((resolve, reject) => {
            let id: number;
            try {
                const json = params === undefined ? undefined : JSON.stringify(params);
                id = this.native.request(method, json ?? null, options.timeoutMs ?? null, options.suspendable !== false);
            } catch (error) {
                this.report(toError(error));
                reject(new LanguageServerRequestError('write-failed', method, `${method} could not be written`));
                return;
            }
            if (id === 0) {
                reject(new LanguageServerRequestError('closed', method, `Connection is closed; ${method} was not sent`));
                return;
            }
            const entry: PendingRequest = { method, resolve: resolve as (value: unknown) => void, reject };
            if (options.signal) {
                const signal = options.signal;
                const onAbort = () => {
                    this.settle(id, () =>
                        reject(new LanguageServerRequestError('cancelled', method, `${method} was cancelled`)),
                    );
                    this.native.cancel(id);
                };
                signal.addEventListener('abort', onAbort, { once: true });
                entry.detachSignal = () => signal.removeEventListener('abort', onAbort);
            }
            this.pending.set(id, entry);
        });
    }

    /** Sends a notification. Returns false when it could not be sent. */
    sendNotification(method: string, params?: unknown): boolean {
        if (this.closed) {
            return false;
        }
        try {
            const json = params === undefined ? undefined : JSON.stringify(params);
            return this.native.notify(method, json ?? null);
        } catch (error) {
            this.report(toError(error));
            return false;
        }
    }

    /** Registers the single handler for a server-to-client request method. */
    onRequest(method: string, handler: ServerRequestHandler): () => void {
        this.requestHandlers.set(method, handler);
        return () => {
            if (this.requestHandlers.get(method) === handler) {
                this.requestHandlers.delete(method);
            }
        };
    }

    /** Subscribes to a server notification method. */
    onNotification(method: string, handler: ServerNotificationHandler): () => void {
        let handlers = this.notificationHandlers.get(method);
        if (!handlers) {
            handlers = new Set();
            this.notificationHandlers.set(method, handlers);
        }
        handlers.add(handler);
        return () => {
            handlers?.delete(handler);
        };
    }

    /**
     * Stops the connection and rejects everything still in flight, so a result
     * from a dead session can never resolve a caller. The process keeps
     * running until it exits or is killed.
     */
    dispose(reason = 'Connection disposed'): void {
        if (this.closed) {
            return;
        }
        this.closed = true;
        this.native.close();
        this.requestHandlers.clear();
        this.notificationHandlers.clear();
        const pending = [...this.pending.values()];
        this.pending.clear();
        for (const entry of pending) {
            entry.detachSignal?.();
            entry.reject(new LanguageServerRequestError('closed', entry.method, reason));
        }
    }

    /**
     * Signals the process tree (`SIGTERM`, or `SIGKILL`). False once it exited.
     * On Windows both end the tree at once.
     */
    kill(signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM'): boolean {
        if (this.hasExited) {
            return false;
        }
        this.native.kill(signal === 'SIGKILL');
        return true;
    }

    /** Resolves once the process exited and `onExit` heard of it. */
    waitForExit(): Promise<void> {
        if (this.exitReported) {
            return Promise.resolve();
        }
        return new Promise((resolve) => this.exitWaiters.push(resolve));
    }

    private handleEvents(events: Bindings.LanguageServerEvent[]): void {
        for (const event of events) {
            switch (event.kind) {
                case 'notification':
                    this.handleNotification(event.method!, event.params);
                    break;
                case 'request':
                    void this.handleServerRequest(event.requestId!, event.method!, event.params);
                    break;
                case 'result':
                    this.handleResult(event.id!, event.result);
                    break;
                case 'failure':
                    this.handleFailure(event);
                    break;
                case 'report':
                    this.report(new Error(event.message));
                    break;
                case 'exit':
                    this.handleExit(event.how!);
                    break;
            }
        }
    }

    private handleNotification(method: string, params: string | undefined): void {
        if (this.closed) {
            return;
        }
        const handlers = this.notificationHandlers.get(method);
        if (!handlers) {
            return;
        }
        const value = parseJson(params);
        for (const handler of [...handlers]) {
            try {
                handler(value);
            } catch (error) {
                this.report(toError(error));
            }
        }
    }

    private async handleServerRequest(requestId: string, method: string, params: string | undefined): Promise<void> {
        const handler = this.requestHandlers.get(method);
        if (!handler) {
            this.native.respondError(requestId, JSON_RPC_ERROR_CODES.methodNotFound, `Unhandled request: ${method}`);
            return;
        }
        try {
            const result = await handler(parseJson(params));
            try {
                this.native.respond(requestId, JSON.stringify(result ?? null) ?? 'null');
            } catch (error) {
                this.report(toError(error));
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.native.respondError(requestId, JSON_RPC_ERROR_CODES.internalError, message);
        }
    }

    private handleResult(id: number, result: string | undefined): void {
        const entry = this.take(id);
        entry?.resolve(parseJson(result));
    }

    private handleFailure(event: Bindings.LanguageServerEvent): void {
        const entry = this.take(event.id!);
        if (!entry) {
            return;
        }
        const failure = event.failure as LanguageServerRequestFailure;
        const message = event.message ?? '';
        const body = failure === 'server-error'
            ? { code: parseJson(event.code) as number, message, data: parseJson(event.data) }
            : undefined;
        entry.reject(new LanguageServerRequestError(failure, entry.method, message, body));
    }

    /**
     * The output closing fails what is still in flight first; the exit itself
     * is reported a turn later, as Node reported a child's stdout `end`
     * before its `exit`, so a caller awaiting a request settles before it
     * hears of the exit.
     */
    private handleExit(how: string): void {
        this.exitedHow = how;
        this.dispose('Language server closed the connection');
        setImmediate(() => {
            try {
                this.onExit?.(how);
            } catch (error) {
                this.report(toError(error));
            }
            this.exitReported = true;
            for (const resolve of this.exitWaiters.splice(0)) {
                resolve();
            }
        });
    }

    private take(id: number): PendingRequest | undefined {
        const entry = this.pending.get(id);
        if (!entry) {
            // A late reply to a cancelled or timed-out request.
            return undefined;
        }
        this.pending.delete(id);
        entry.detachSignal?.();
        return entry;
    }

    /** Removes a pending entry and runs `settled` only if it was still there. */
    private settle(id: number, settled: () => void): void {
        if (this.take(id)) {
            settled();
        }
    }

    private report(error: Error): void {
        this.onError?.(error);
    }
}
