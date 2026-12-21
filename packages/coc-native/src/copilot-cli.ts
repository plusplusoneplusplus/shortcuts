/**
 * The Copilot CLI (`copilot --headless --no-auto-update --stdio`) as a child
 * process speaking `Content-Length` framed JSON-RPC, run natively
 * (`rust/core/src/copilot/connection.rs`): spawn, framing, request ids,
 * CLI→client requests, close-on-exit with the CLI's stderr, and a whole-tree
 * kill on dispose.
 *
 * This wrapper turns the native event batches into promises and handlers,
 * the way `vscode-jsonrpc`'s `MessageConnection` does for the Copilot SDK.
 * What the methods mean stays with the caller.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

export type CopilotCliLaunch = Bindings.CopilotCliLaunch;
export type CopilotCliEvent = Bindings.CopilotCliEvent;

/** The slice of the addon this capability needs. */
export interface NativeCopilotCliAddon {
    NativeCopilotCli: typeof Bindings.NativeCopilotCli;
}

function isCopilotCliAddon(addon: unknown): addon is NativeCopilotCliAddon {
    const candidate = addon as Partial<NativeCopilotCliAddon> | null;
    return typeof candidate?.NativeCopilotCli === 'function'
        && typeof candidate.NativeCopilotCli.prototype?.respondError === 'function';
}

let cached: NativeCopilotCliAddon | undefined;

/** Required Copilot CLI capability; a missing or stale addon is a hard error. */
export function loadNativeCopilotCli(): NativeCopilotCliAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isCopilotCliAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the Copilot CLI capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** JSON-RPC "method not found", answered to a CLI request nobody handles. */
export const METHOD_NOT_FOUND = -32601;
/** JSON-RPC "internal error", answered when a request handler throws. */
export const INTERNAL_ERROR = -32603;

/** An error the CLI answered a request with. */
export class CopilotCliRpcError extends Error {
    constructor(readonly code: number, message: string, readonly data?: unknown) {
        super(message);
        this.name = 'CopilotCliRpcError';
    }
}

/** The connection closed before the request was answered. */
export class CopilotCliClosedError extends Error {
    constructor(reason: string) {
        super(reason);
        this.name = 'CopilotCliClosedError';
    }
}

type NotificationHandler = (params: unknown) => void;
type RequestHandler = (params: unknown) => unknown;

interface Waiter {
    resolve(value: unknown): void;
    reject(error: Error): void;
}

/** A live CLI child. */
export class CopilotCliConnection {
    private readonly native: Bindings.NativeCopilotCli;
    private readonly waiting = new Map<number, Waiter>();
    private readonly notificationHandlers = new Map<string, NotificationHandler>();
    private readonly requestHandlers = new Map<string, RequestHandler>();
    private readonly closeHandlers: Array<(reason: string) => void> = [];
    private closed: string | undefined;

    /** Start the CLI. Throws when the program can't start. */
    constructor(launch: CopilotCliLaunch) {
        const addon = loadNativeCopilotCli();
        this.native = new addon.NativeCopilotCli(launch, events => {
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

    /** Send a request; resolves with the parsed result. */
    request<T = unknown>(method: string, params?: unknown): Promise<T> {
        if (this.closed !== undefined) return Promise.reject(new CopilotCliClosedError(this.closed));
        let id: number;
        try {
            id = this.native.request(method, params === undefined ? undefined : JSON.stringify(params));
        } catch (error) {
            return Promise.reject(error instanceof Error ? error : new Error(String(error)));
        }
        return new Promise<T>((resolve, reject) => {
            this.waiting.set(id, { resolve: value => resolve(value as T), reject });
        });
    }

    /** Send a notification. */
    notify(method: string, params?: unknown): void {
        this.native.notify(method, params === undefined ? undefined : JSON.stringify(params));
    }

    /** Handle CLI notifications of `method` (one handler per method). */
    onNotification(method: string, handler: NotificationHandler): void {
        this.notificationHandlers.set(method, handler);
    }

    /**
     * Answer CLI requests of `method` (one handler per method) with what the
     * handler returns or resolves to; a throw answers with its message.
     */
    onRequest(method: string, handler: RequestHandler): void {
        this.requestHandlers.set(method, handler);
    }

    /** Called once, when the CLI exits or the connection is disposed. */
    onClose(handler: (reason: string) => void): void {
        if (this.closed !== undefined) handler(this.closed);
        else this.closeHandlers.push(handler);
    }

    /**
     * Close the CLI's stdin (EOF) so it can finish and exit on its own; the
     * exit runs the close handlers. Requests sent afterwards never reach it.
     */
    endInput(): void {
        if (this.closed === undefined) this.native.endInput();
    }

    /**
     * Kill the CLI and its process tree now: waiting requests fail and close
     * handlers run with `Copilot CLI connection closed`, unless it already
     * closed.
     */
    dispose(): void {
        if (this.closed !== undefined) return;
        this.native.dispose();
        this.handle({ kind: 'closed', reason: this.native.closedReason ?? undefined });
    }

    private handle(event: CopilotCliEvent): void {
        switch (event.kind) {
            case 'notification': {
                const handler = this.notificationHandlers.get(event.method!);
                if (handler) handler(parse(event.params));
                return;
            }
            case 'request':
                void this.answer(event.requestId!, event.method!, parse(event.params));
                return;
            case 'response': {
                const waiter = this.waiting.get(event.id!);
                if (!waiter) return;
                this.waiting.delete(event.id!);
                if (event.errorMessage !== undefined && event.errorMessage !== null) {
                    waiter.reject(new CopilotCliRpcError(event.errorCode ?? INTERNAL_ERROR, event.errorMessage, parse(event.errorData)));
                } else {
                    waiter.resolve(parse(event.result));
                }
                return;
            }
            case 'closed': {
                const reason = event.reason ?? 'Copilot CLI connection closed';
                this.closed = reason;
                for (const waiter of this.waiting.values()) waiter.reject(new CopilotCliClosedError(reason));
                this.waiting.clear();
                for (const handler of this.closeHandlers.splice(0)) handler(reason);
                return;
            }
        }
    }

    private async answer(requestId: string, method: string, params: unknown): Promise<void> {
        const handler = this.requestHandlers.get(method);
        if (!handler) {
            this.native.respondError(requestId, METHOD_NOT_FOUND, `Unhandled method ${method}`);
            return;
        }
        try {
            const result = await handler(params);
            if (this.closed === undefined) this.native.respond(requestId, JSON.stringify(result ?? null));
        } catch (error) {
            if (this.closed !== undefined) return;
            const code = typeof (error as { code?: unknown })?.code === 'number' ? (error as { code: number }).code : INTERNAL_ERROR;
            this.native.respondError(requestId, code, error instanceof Error ? error.message : String(error));
        }
    }
}

function parse(text: string | undefined | null): unknown {
    return text === undefined || text === null ? undefined : JSON.parse(text);
}
