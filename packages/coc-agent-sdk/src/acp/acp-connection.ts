/**
 * Minimal ACP (Agent Client Protocol, v1) client connection: newline-delimited
 * JSON-RPC 2.0 over an agent child process's stdio.
 *
 * Only the client side CoC needs is implemented: outgoing requests and
 * notifications, incoming notifications, and incoming agent→client requests
 * answered by a caller-supplied handler. Kept dependency-free on purpose — the
 * wire format is tiny and the official SDK is ESM-only with a fast-moving API.
 */

import { spawn, type ChildProcess } from 'child_process';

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
    /** Called once when the process exits (or fails to start). */
    onExit?: (detail: string) => void;
}

interface Pending {
    resolve: (value: unknown) => void;
    reject: (err: Error) => void;
}

/** Max stderr kept for error messages. */
const STDERR_TAIL_BYTES = 4096;

export class AcpConnection {
    private readonly child: ChildProcess;
    private readonly pending = new Map<number, Pending>();
    private nextId = 1;
    private buffer = '';
    private stderrTail = '';
    private closedReason: string | undefined;

    constructor(private readonly options: AcpSpawnOptions) {
        this.child = spawn(options.command, options.args, {
            cwd: options.cwd,
            env: options.env ?? process.env,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
        });
        this.child.stdout!.setEncoding('utf8');
        this.child.stdout!.on('data', (chunk: string) => this.onData(chunk));
        this.child.stderr!.setEncoding('utf8');
        this.child.stderr!.on('data', (chunk: string) => {
            this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_BYTES);
        });
        this.child.stdin!.on('error', () => { /* surfaced through 'exit' */ });
        this.child.on('error', err => this.close(`failed to start '${options.command}': ${err.message}`));
        this.child.on('exit', (code, signal) => {
            const how = signal ? `signal ${signal}` : `code ${code}`;
            const stderr = this.stderrTail.trim();
            this.close(`agent process exited (${how})${stderr ? `: ${stderr}` : ''}`);
        });
    }

    /** True once the process exited or {@link dispose} was called. */
    public get closed(): boolean {
        return this.closedReason !== undefined;
    }

    public request<T = Record<string, unknown>>(method: string, params: Record<string, unknown>): Promise<T> {
        if (this.closedReason) {return Promise.reject(new AcpConnectionClosedError(this.closedReason));}
        const id = this.nextId++;
        return new Promise<T>((resolve, reject) => {
            this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
            this.write({ jsonrpc: '2.0', id, method, params });
        });
    }

    public notify(method: string, params: Record<string, unknown>): void {
        if (this.closedReason) {return;}
        this.write({ jsonrpc: '2.0', method, params });
    }

    /** Kill the agent process and fail every pending request. */
    public dispose(): void {
        if (!this.closedReason) {this.close('connection disposed');}
        if (this.child.exitCode === null && this.child.signalCode === null) {
            this.child.kill();
        }
    }

    private write(message: Record<string, unknown>): void {
        this.child.stdin!.write(JSON.stringify(message) + '\n');
    }

    private onData(chunk: string): void {
        this.buffer += chunk;
        let newline: number;
        while ((newline = this.buffer.indexOf('\n')) >= 0) {
            const line = this.buffer.slice(0, newline).trim();
            this.buffer = this.buffer.slice(newline + 1);
            if (line) {this.onLine(line);}
        }
    }

    private onLine(line: string): void {
        let message: Record<string, unknown>;
        try {
            message = JSON.parse(line);
        } catch {
            return; // Not protocol traffic (e.g. a stray log line); ignore.
        }
        if (!message || typeof message !== 'object') {return;}
        const params = (message.params && typeof message.params === 'object' ? message.params : {}) as Record<string, unknown>;

        if (typeof message.method === 'string') {
            if ('id' in message && message.id !== undefined && message.id !== null) {
                void this.answer(message.id as number | string, message.method, params);
            } else {
                this.options.onNotification(message.method, params);
            }
            return;
        }

        if (typeof message.id !== 'number') {return;}
        const pending = this.pending.get(message.id);
        if (!pending) {return;}
        this.pending.delete(message.id);
        const error = message.error as { code?: number; message?: string; data?: unknown } | undefined;
        if (error) {
            pending.reject(new AcpRpcError(error.code ?? -32603, error.message ?? 'Unknown ACP error', error.data));
        } else {
            pending.resolve(message.result ?? {});
        }
    }

    private async answer(id: number | string, method: string, params: Record<string, unknown>): Promise<void> {
        try {
            const result = await this.options.onRequest(method, params);
            if (!this.closedReason) {this.write({ jsonrpc: '2.0', id, result: result ?? {} });}
        } catch (err) {
            const code = err instanceof AcpRpcError ? err.code : -32603;
            const message = err instanceof Error ? err.message : String(err);
            if (!this.closedReason) {this.write({ jsonrpc: '2.0', id, error: { code, message } });}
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
