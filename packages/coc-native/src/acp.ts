/**
 * ACP (Agent Client Protocol, v1) client connection: newline-delimited
 * JSON-RPC 2.0 over an agent child process's stdio, run natively
 * (`rust/core/src/acp`). `AcpSDKService` in coc-agent-sdk drives it.
 *
 * Rust owns the process (own process group on Unix, no window on Windows,
 * whole-tree kill on dispose), framing, message classification, request ids
 * and the exit message. This wrapper keeps the callback API: notifications
 * and agent→client requests go to the caller's handlers, request promises
 * settle from the same ordered event stream, so a turn's last update is seen
 * before the response that ends it.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

export type NativeAcpWireEvent = Bindings.AcpWireEvent;

/** JSON-RPC error carried back from the agent. */
export class AcpRpcError extends Error {
    constructor(public readonly code: number, message: string, public readonly data?: unknown) {
        super(message);
        this.name = 'AcpRpcError';
    }
}

/** Thrown for pending requests when the agent process exits or is closed. */
export class AcpConnectionClosedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'AcpConnectionClosedError';
    }
}

export type AcpNotificationHandler = (method: string, params: Record<string, unknown>) => void;
/** Answers an agent→client request. Throw an {@link AcpRpcError} to reply with an error. */
export type AcpRequestHandler = (method: string, params: Record<string, unknown>) => Promise<unknown> | unknown;

export interface AcpSpawnOptions {
    command: string;
    args: string[];
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    onNotification: AcpNotificationHandler;
    onRequest: AcpRequestHandler;
    /** Called once when the process exits (or fails to start), or on dispose. */
    onExit?: (detail: string) => void;
}

/** The slice of the addon this capability needs. */
export interface NativeAcpAddon {
    NativeAcpConnection: typeof Bindings.NativeAcpConnection;
}

function isAcpAddon(addon: unknown): addon is NativeAcpAddon {
    const candidate = addon as Partial<NativeAcpAddon> | null;
    return typeof candidate?.NativeAcpConnection === 'function' &&
        typeof candidate.NativeAcpConnection.prototype?.respondError === 'function';
}

/** Required ACP capability; a missing or stale addon is a hard error. */
export function loadNativeAcp(): NativeAcpAddon {
    const addon = loadNativeAddon();
    if (isAcpAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the ACP capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeAcpStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isAcpAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: `${status.binaryPath} does not export the ACP capability` };
}

interface Pending {
    resolve: (value: unknown) => void;
    reject: (err: Error) => void;
}

function definedEnv(env: NodeJS.ProcessEnv): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
        if (value !== undefined) out[key] = value;
    }
    return out;
}

const toJson = (value: unknown): string | undefined => (value === undefined ? undefined : JSON.stringify(value));

export class AcpConnection {
    private readonly native: Bindings.NativeAcpConnection | undefined;
    private readonly pending = new Map<number, Pending>();
    /** Keys for requests made before a failed start is reported. */
    private unsentId = 0;
    private closedReason: string | undefined;

    constructor(private readonly options: AcpSpawnOptions, addon: NativeAcpAddon = loadNativeAcp()) {
        try {
            this.native = new addon.NativeAcpConnection(
                { command: options.command, args: options.args, cwd: options.cwd, env: definedEnv(options.env ?? process.env) },
                events => this.onEvents(events),
            );
        } catch (err) {
            // Reported asynchronously, as a failed spawn's 'error' event was.
            const reason = err instanceof Error ? err.message : String(err);
            setImmediate(() => this.close(reason));
        }
    }

    /** True once the process exited or {@link dispose} was called. */
    public get closed(): boolean {
        return this.closedReason !== undefined;
    }

    public request<T = Record<string, unknown>>(method: string, params: Record<string, unknown>): Promise<T> {
        if (this.closedReason) {return Promise.reject(new AcpConnectionClosedError(this.closedReason));}
        return new Promise<T>((resolve, reject) => {
            const pending = { resolve: resolve as (v: unknown) => void, reject };
            if (!this.native) {
                this.pending.set(--this.unsentId, pending);
                return;
            }
            const id = this.native.request(method, toJson(params));
            if (id === null || id === undefined) {
                reject(new AcpConnectionClosedError(this.native.closedReason ?? 'connection closed'));
                return;
            }
            this.pending.set(id, pending);
        });
    }

    public notify(method: string, params: Record<string, unknown>): void {
        if (this.closedReason) {return;}
        this.native?.notify(method, toJson(params));
    }

    /** Kill the agent process tree and fail every pending request. */
    public dispose(): void {
        if (!this.closedReason) {this.close('connection disposed');}
        this.native?.dispose();
    }

    private onEvents(events: NativeAcpWireEvent[]): void {
        for (const event of events) {
            switch (event.kind) {
                case 'notification':
                    this.options.onNotification(event.method!, JSON.parse(event.params!));
                    break;
                case 'request':
                    void this.answer(event.id!, event.method!, JSON.parse(event.params!));
                    break;
                case 'response': {
                    const pending = this.pending.get(event.requestId!);
                    if (!pending) {break;}
                    this.pending.delete(event.requestId!);
                    if (event.error) {
                        const { code, message, data } = event.error;
                        pending.reject(new AcpRpcError(code, message, data === undefined ? undefined : JSON.parse(data)));
                    } else {
                        pending.resolve(JSON.parse(event.result!));
                    }
                    break;
                }
                case 'closed':
                    this.close(event.reason!);
                    break;
            }
        }
    }

    private async answer(id: string, method: string, params: Record<string, unknown>): Promise<void> {
        try {
            const result = await this.options.onRequest(method, params);
            if (!this.closedReason) {this.native?.respond(id, JSON.stringify(result ?? {}));}
        } catch (err) {
            const code = err instanceof AcpRpcError ? err.code : -32603;
            const message = err instanceof Error ? err.message : String(err);
            if (!this.closedReason) {this.native?.respondError(id, code, message);}
        }
    }

    private close(reason: string): void {
        if (this.closedReason) {return;}
        this.closedReason = reason;
        for (const [, pending] of this.pending) {pending.reject(new AcpConnectionClosedError(reason));}
        this.pending.clear();
        this.options.onExit?.(reason);
    }
}
