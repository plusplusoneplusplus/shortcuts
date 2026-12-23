/**
 * `RemoteCopilotCliConnection`: the Copilot CLI child runs in `coc-server`,
 * the Rust front, for this Node server (`COC_TURN_OWNER_COPILOT=server`, see
 * `turn-owner.ts`).
 *
 * It stands where {@link CopilotCliConnection} stands for CoC's Copilot
 * client (coc's `agents/copilot-cli/client.ts`): the same methods, handlers
 * and errors, and the same messages in the same order. The process and its
 * framed JSON-RPC run in coc-server (`rust/server/src/copilot_turns.rs`, ops
 * `store/copilot_turns/*` on the internal channel); this side gets the CLI's
 * events as stream lines. A chat turn is one {@link RemoteCopilotCliConnection.run}
 * in coc-server; what is not a turn (compact, fork, rewind, the model list)
 * sends its messages through {@link RemoteCopilotCliConnection.request}.
 *
 * Node's calls on one connection go to coc-server one after another, so the
 * CLI reads them in the order they were made, as with the addon. Each request
 * carries a tag of ours; its response comes back on the stream in order with
 * the CLI's other messages.
 *
 * No fallback: when coc-server cannot be reached, or does not run Copilot
 * CLIs, the connection fails with an error that says so; it never starts the
 * CLI in this process.
 */

import { randomUUID } from 'crypto';
import {
    CopilotCliClosedError,
    CopilotCliRpcError,
    INTERNAL_ERROR,
    METHOD_NOT_FOUND,
    type CopilotCliLaunch,
} from './copilot-cli';
import { RemoteCopilotRun, type CopilotRunHandlers, type CopilotRunRequest } from './copilot-remote-run';
import { internalChannel, type InternalChannelClient } from './internal-channel';

const AREA = 'copilot_turns';
/** The reason a disposed connection closes with, as the addon's. */
const DISPOSED_REASON = 'Copilot CLI connection closed';

/** A channel failure, named as one: the CLI could not run in coc-server. */
function channelError(error: unknown): Error {
    const message = error instanceof Error ? error.message : String(error);
    return new Error(`Copilot CLI could not run in coc-server (COC_TURN_OWNER_COPILOT=server): ${message}`);
}

type NotificationHandler = (params: unknown) => void;
type RequestHandler = (params: unknown) => unknown;

interface Waiter {
    resolve(value: unknown): void;
    reject(error: Error): void;
}

/** One line of the `open` stream. */
interface Line {
    kind: string;
    pid?: number;
    message?: string;
    method?: string;
    params?: string | null;
    requestId?: string;
    tag?: number;
    result?: string | null;
    errorCode?: number | null;
    errorMessage?: string | null;
    errorData?: string | null;
    reason?: string;
}

function parse(text: string | undefined | null): unknown {
    return text === undefined || text === null ? undefined : JSON.parse(text);
}

/** A live CLI child in coc-server. */
export class RemoteCopilotCliConnection {
    readonly #id = `copilot-${randomUUID()}`;
    readonly #channel: InternalChannelClient;
    readonly #stream = new AbortController();
    readonly #waiting = new Map<number, Waiter>();
    readonly #notificationHandlers = new Map<string, NotificationHandler>();
    readonly #requestHandlers = new Map<string, RequestHandler>();
    readonly #closeHandlers: Array<(reason: string) => void> = [];
    #closed: string | undefined;
    #pid = 0;
    #nextTag = 1;
    /** The last call sent; the next one waits for it, so the CLI reads them in order. */
    #sent: Promise<unknown> = Promise.resolve();

    private constructor(channel: InternalChannelClient) {
        this.#channel = channel;
    }

    /**
     * Start the CLI in coc-server. Rejects with the addon's message when the
     * program can't start (`Failed to start CLI server: ...`), or with one
     * that names the switch when coc-server can't run it. `launch.env`
     * omitted is this process's environment, as the addon's child would get.
     */
    static open(launch: CopilotCliLaunch, channel: InternalChannelClient = internalChannel()): Promise<RemoteCopilotCliConnection> {
        const connection = new RemoteCopilotCliConnection(channel);
        return connection.#open(launch);
    }

    #open(launch: CopilotCliLaunch): Promise<RemoteCopilotCliConnection> {
        const env: Record<string, string> = {};
        for (const [key, value] of Object.entries(launch.env ?? process.env)) {
            if (value !== undefined) env[key] = value;
        }
        const body = { conn: this.#id, command: launch.command, args: launch.args, ...(launch.cwd !== undefined && launch.cwd !== null ? { cwd: launch.cwd } : {}), env };
        return new Promise((resolve, reject) => {
            let started = false;
            const streamed = this.#channel.stream(AREA, 'open', body, raw => {
                const line = raw as Line;
                if (!started) {
                    if (line.kind === 'started') {
                        started = true;
                        this.#pid = Number(line.pid ?? 0);
                        resolve(this);
                    } else if (line.kind === 'failed') {
                        started = true;
                        this.#closed = String(line.message ?? 'Copilot CLI failed to start');
                        reject(new Error(this.#closed));
                    }
                    return;
                }
                this.#handle(line);
            }, this.#stream.signal);
            streamed.then(() => {
                if (!started) {
                    started = true;
                    reject(channelError('coc-server ended the connection before the CLI started'));
                    return;
                }
                // The stream ends after `closed`, or once we disposed: anything else lost the CLI.
                this.#close(channelError('coc-server ended the connection').message);
            }, error => {
                if (!started) {
                    started = true;
                    reject(channelError(error));
                    return;
                }
                this.#close(channelError(error).message);
            });
        });
    }

    get pid(): number {
        return this.#pid;
    }

    /** Why the connection closed, once it has. */
    get closedReason(): string | undefined {
        return this.#closed;
    }

    /** Send a request; resolves with the parsed result. */
    request<T = unknown>(method: string, params?: unknown): Promise<T> {
        if (this.#closed !== undefined) return Promise.reject(new CopilotCliClosedError(this.#closed));
        const tag = this.#nextTag++;
        return new Promise<T>((resolve, reject) => {
            this.#waiting.set(tag, { resolve: value => resolve(value as T), reject });
            this.#send('request', { tag, method, ...(params === undefined ? {} : { params: JSON.stringify(params) }) })
                .then(answer => {
                    const error = (answer as { error?: string } | null)?.error;
                    if (error !== undefined && this.#waiting.delete(tag)) reject(new Error(error));
                }, error => {
                    if (this.#waiting.delete(tag)) reject(channelError(error));
                });
        });
    }

    /** Run a whole chat turn on this CLI, in coc-server. */
    run(request: CopilotRunRequest, handlers: CopilotRunHandlers): RemoteCopilotRun {
        return new RemoteCopilotRun(this.#channel, this.#id, request, handlers);
    }

    /** Send a notification. */
    notify(method: string, params?: unknown): void {
        void this.#send('notify', { method, ...(params === undefined ? {} : { params: JSON.stringify(params) }) }).catch(() => undefined);
    }

    /** Handle CLI notifications of `method` (one handler per method). */
    onNotification(method: string, handler: NotificationHandler): void {
        this.#notificationHandlers.set(method, handler);
    }

    /**
     * Answer CLI requests of `method` (one handler per method) with what the
     * handler returns or resolves to; a throw answers with its message.
     */
    onRequest(method: string, handler: RequestHandler): void {
        this.#requestHandlers.set(method, handler);
    }

    /** Called once, when the CLI exits or the connection is disposed. */
    onClose(handler: (reason: string) => void): void {
        if (this.#closed !== undefined) handler(this.#closed);
        else this.#closeHandlers.push(handler);
    }

    /** Close the CLI's stdin (EOF) so it can finish and exit on its own. */
    endInput(): void {
        if (this.#closed === undefined) void this.#send('endInput', {}).catch(() => undefined);
    }

    /** Kill the CLI and its process tree now. */
    dispose(): void {
        if (this.#closed !== undefined) return;
        void this.#send('dispose', {}).catch(() => undefined)
            .finally(() => this.#stream.abort());
        this.#close(DISPOSED_REASON);
    }

    /** One call after the one before it. */
    #send(op: string, body: Record<string, unknown>): Promise<unknown> {
        const call = this.#sent.catch(() => undefined).then(() => this.#channel.call(AREA, op, { conn: this.#id, ...body }));
        this.#sent = call;
        return call;
    }

    #close(reason: string): void {
        if (this.#closed !== undefined) return;
        this.#closed = reason;
        for (const waiter of this.#waiting.values()) waiter.reject(new CopilotCliClosedError(reason));
        this.#waiting.clear();
        for (const handler of this.#closeHandlers.splice(0)) handler(reason);
    }

    #handle(line: Line): void {
        if (this.#closed !== undefined) return;
        switch (line.kind) {
            case 'notification': {
                const handler = this.#notificationHandlers.get(line.method!);
                if (handler) handler(parse(line.params));
                return;
            }
            case 'request':
                void this.#answer(line.requestId!, line.method!, parse(line.params));
                return;
            case 'response': {
                const tag = Number(line.tag);
                const waiter = this.#waiting.get(tag);
                if (!waiter) return;
                this.#waiting.delete(tag);
                if (line.errorMessage !== undefined && line.errorMessage !== null) {
                    waiter.reject(new CopilotCliRpcError(line.errorCode ?? INTERNAL_ERROR, line.errorMessage, parse(line.errorData)));
                } else {
                    waiter.resolve(parse(line.result));
                }
                return;
            }
            case 'closed':
                this.#close(line.reason ?? DISPOSED_REASON);
                return;
            default:
                return;
        }
    }

    async #answer(requestId: string, method: string, params: unknown): Promise<void> {
        const handler = this.#requestHandlers.get(method);
        if (!handler) {
            void this.#send('respondError', { requestId, code: METHOD_NOT_FOUND, message: `Unhandled method ${method}` }).catch(() => undefined);
            return;
        }
        try {
            const result = await handler(params);
            if (this.#closed === undefined) await this.#send('respond', { requestId, result: JSON.stringify(result ?? null) });
        } catch (error) {
            if (this.#closed !== undefined) return;
            const code = typeof (error as { code?: unknown })?.code === 'number' ? (error as { code: number }).code : INTERNAL_ERROR;
            void this.#send('respondError', { requestId, code, message: error instanceof Error ? error.message : String(error) }).catch(() => undefined);
        }
    }
}
