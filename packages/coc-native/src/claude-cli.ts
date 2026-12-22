/**
 * The Claude Code CLI (`claude --output-format stream-json --verbose
 * --input-format stream-json`) as a child process speaking newline-delimited
 * JSON, run natively (`rust/core/src/claude/connection.rs`): spawn, line
 * framing, `control_request` / `control_response` correlation both ways,
 * close-on-exit with the CLI's stderr, and a whole-tree kill on dispose.
 *
 * This wrapper turns the native event batches into promises and handlers,
 * the way the Claude Agent SDK's transport does. What the messages mean
 * stays with the caller.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

export type ClaudeCliLaunch = Bindings.ClaudeCliLaunch;
export type ClaudeCliEvent = Bindings.ClaudeCliEvent;
export type NativeClaudeRun = Bindings.NativeClaudeRun;

/** The slice of the addon this capability needs. */
export interface NativeClaudeCliAddon {
    NativeClaudeCli: typeof Bindings.NativeClaudeCli;
    NativeClaudeRun: typeof Bindings.NativeClaudeRun;
}

function isClaudeCliAddon(addon: unknown): addon is NativeClaudeCliAddon {
    const candidate = addon as Partial<NativeClaudeCliAddon> | null;
    return typeof candidate?.NativeClaudeCli === 'function'
        && typeof candidate.NativeClaudeCli.prototype?.respondError === 'function'
        && typeof candidate.NativeClaudeRun === 'function';
}

let cached: NativeClaudeCliAddon | undefined;

/** Required Claude CLI capability; a missing or stale addon is a hard error. */
export function loadNativeClaudeCli(): NativeClaudeCliAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isClaudeCliAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the Claude CLI capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/**
 * Follows when a query's run ends (a `result` with the session idle).
 * `bidirectional`: the CLI may call back for permissions or hooks.
 */
export function createClaudeRun(bidirectional: boolean): NativeClaudeRun {
    const addon = loadNativeClaudeCli();
    return new addon.NativeClaudeRun(bidirectional);
}

/** An error the CLI answered a control request with. */
export class ClaudeCliRequestError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ClaudeCliRequestError';
    }
}

/** The connection closed before the control request was answered. */
export class ClaudeCliClosedError extends Error {
    constructor(reason: string) {
        super(reason);
        this.name = 'ClaudeCliClosedError';
    }
}

/** One stream-json message from the CLI (`system`, `assistant`, `result`, …). */
export interface ClaudeCliMessage {
    type: string;
    [key: string]: unknown;
}

/**
 * Answers a CLI control request (`params` is its `request` object, with
 * `subtype`). `signal` aborts when the CLI cancels the request; a cancelled
 * request gets no answer.
 */
export type ClaudeCliRequestHandler = (params: Record<string, unknown>, signal: AbortSignal) => unknown;

interface Waiter {
    resolve(value: Record<string, unknown>): void;
    reject(error: Error): void;
}

/** A live Claude Code CLI child. */
export class ClaudeCliConnection {
    private readonly native: Bindings.NativeClaudeCli;
    private readonly waiting = new Map<number, Waiter>();
    private readonly messageHandlers: Array<(message: ClaudeCliMessage, line: string) => void> = [];
    private readonly requestHandlers = new Map<string, ClaudeCliRequestHandler>();
    private readonly inFlight = new Map<string, AbortController>();
    private readonly closeHandlers: Array<(reason: string) => void> = [];
    private closed: string | undefined;

    /** Start the CLI. Throws when the program can't start. */
    constructor(launch: ClaudeCliLaunch) {
        const addon = loadNativeClaudeCli();
        this.native = new addon.NativeClaudeCli(launch, events => {
            for (const event of events) this.handle(event);
        });
    }

    get pid(): number {
        return this.native.pid;
    }

    /** Why the connection closed, once it has. */
    get closedReason(): string | undefined {
        return this.closed;
    }

    /**
     * Send a `control_request` with `subtype` and the fields of `params`;
     * resolves with the CLI's `response` object.
     */
    request<T = Record<string, unknown>>(subtype: string, params?: Record<string, unknown>): Promise<T> {
        if (this.closed !== undefined) return Promise.reject(new ClaudeCliClosedError(this.closed));
        let id: number;
        try {
            id = this.native.request(subtype, params === undefined ? undefined : JSON.stringify(params));
        } catch (error) {
            return Promise.reject(error instanceof Error ? error : new Error(String(error)));
        }
        return new Promise<T>((resolve, reject) => {
            this.waiting.set(id, { resolve: value => resolve(value as T), reject });
        });
    }

    /** Write one stream-json message (a `user` message, for one). Dropped once closed. */
    send(message: ClaudeCliMessage): void {
        if (this.closed === undefined) this.native.send(JSON.stringify(message));
    }

    /** Called with every message the CLI writes that isn't a control request or answer, in order, and its text. */
    onMessage(handler: (message: ClaudeCliMessage, line: string) => void): void {
        this.messageHandlers.push(handler);
    }

    /**
     * Answer CLI control requests of `subtype` (one handler per subtype) with
     * the object the handler returns or resolves to; a throw answers with an
     * error carrying its message.
     */
    onRequest(subtype: string, handler: ClaudeCliRequestHandler): void {
        this.requestHandlers.set(subtype, handler);
    }

    /** Called once, when the CLI exits or the connection is disposed. */
    onClose(handler: (reason: string) => void): void {
        if (this.closed !== undefined) handler(this.closed);
        else this.closeHandlers.push(handler);
    }

    /**
     * Close the CLI's stdin (EOF) so it can finish and exit on its own; the
     * exit runs the close handlers. Messages sent afterwards never reach it.
     */
    endInput(): void {
        if (this.closed === undefined) this.native.endInput();
    }

    /**
     * Kill the CLI and its process tree now: waiting requests fail and close
     * handlers run with `Claude Code process closed`, unless it already
     * closed.
     */
    dispose(): void {
        if (this.closed !== undefined) return;
        this.native.dispose();
        this.handle({ kind: 'closed', reason: this.native.closedReason ?? undefined });
    }

    private handle(event: ClaudeCliEvent): void {
        switch (event.kind) {
            case 'message': {
                const message = JSON.parse(event.params!) as ClaudeCliMessage;
                if (message.type === 'control_cancel_request') {
                    const id = message.request_id;
                    const key = typeof id === 'string' || typeof id === 'number' ? JSON.stringify(id) : undefined;
                    if (key !== undefined) this.inFlight.get(key)?.abort();
                }
                for (const handler of this.messageHandlers) handler(message, event.params!);
                return;
            }
            case 'request':
                void this.answer(event.requestId!, event.method!, JSON.parse(event.params!) as Record<string, unknown>);
                return;
            case 'response': {
                const waiter = this.waiting.get(event.id!);
                if (!waiter) return;
                this.waiting.delete(event.id!);
                if (event.errorMessage !== undefined && event.errorMessage !== null) {
                    waiter.reject(new ClaudeCliRequestError(event.errorMessage));
                } else {
                    waiter.resolve(JSON.parse(event.result ?? '{}') as Record<string, unknown>);
                }
                return;
            }
            case 'closed': {
                const reason = event.reason ?? 'Claude Code process closed';
                this.closed = reason;
                for (const waiter of this.waiting.values()) waiter.reject(new ClaudeCliClosedError(reason));
                this.waiting.clear();
                for (const controller of this.inFlight.values()) controller.abort();
                this.inFlight.clear();
                for (const handler of this.closeHandlers.splice(0)) handler(reason);
                return;
            }
        }
    }

    private async answer(requestId: string, subtype: string, params: Record<string, unknown>): Promise<void> {
        const handler = this.requestHandlers.get(subtype);
        if (!handler) {
            this.native.respondError(requestId, `Unsupported control request subtype: ${subtype}`);
            return;
        }
        const controller = new AbortController();
        this.inFlight.set(requestId, controller);
        try {
            const result = await handler(params, controller.signal);
            if (this.closed === undefined && !controller.signal.aborted) {
                this.native.respond(requestId, JSON.stringify(result ?? {}));
            }
        } catch (error) {
            if (this.closed !== undefined || controller.signal.aborted) return;
            this.native.respondError(requestId, error instanceof Error ? error.message : String(error));
        } finally {
            this.inFlight.delete(requestId);
        }
    }
}
