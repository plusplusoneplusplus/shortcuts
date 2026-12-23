/**
 * The Node side of the internal channel to `coc-server`, the Rust front
 * (`rust/server/src/internal.rs`).
 *
 * A store owned by `coc-server` (see `store-owner.ts`) is never opened in
 * Node: Node calls the front instead, with `POST
 * /__coc_internal/v1/store/<store>/<op>` and a JSON body, on the loopback port
 * the front passes in `COC_FRONT_INTERNAL_PORT`, authenticated with the
 * front's per-launch secret (`X-Coc-Front`). When the front is not there (no
 * channel configured, connection refused, no answer in time) a call fails at
 * once with code `unavailable`; it never falls back to opening the store here.
 *
 * coc's `server/front.ts` configures the channel at start-up
 * ({@link configureInternalChannel}); code calls {@link internalChannel}.
 */

import * as http from 'http';
import type { Duplex } from 'stream';

export const INTERNAL_PORT_ENV = 'COC_FRONT_INTERNAL_PORT';
/** The framing version this client speaks. */
export const INTERNAL_PROTOCOL_VERSION = 1;
const PATH_PREFIX = `/__coc_internal/v${INTERNAL_PROTOCOL_VERSION}/`;
const VERSION_HEADER = 'x-coc-internal-version';
const FRONT_HEADER = 'x-coc-front';
const DEFAULT_TIMEOUT_MS = 30_000;
/** Pause before a held call that broke is opened again. */
const HOLD_AGAIN_MS = 1_000;
/** Largest answer the client reads. */
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

/**
 * Why a call failed: the front's error codes, plus `unavailable` (the front is
 * not reachable) and `protocol` (it answered something this client does not
 * understand).
 */
export type InternalChannelErrorCode =
    | 'unavailable'
    | 'unauthenticated'
    | 'permission_denied'
    | 'not_found'
    | 'method_not_allowed'
    | 'invalid_argument'
    | 'too_large'
    | 'internal'
    | 'protocol';

const SERVER_CODES: ReadonlySet<string> = new Set([
    'unavailable', 'unauthenticated', 'permission_denied', 'not_found', 'method_not_allowed',
    'invalid_argument', 'too_large', 'internal',
]);

export class InternalChannelError extends Error {
    constructor(
        readonly code: InternalChannelErrorCode,
        message: string,
        /** The HTTP status, when the front answered. */
        readonly status?: number,
    ) {
        super(message);
        this.name = 'InternalChannelError';
    }
}

/** Where the front's internal channel is and the secret it wants. */
export interface InternalChannelOptions {
    port: number;
    secret: string;
    /** Per call; a call with no answer by then fails with `unavailable`. */
    timeoutMs?: number;
}

/** `ping`'s answer. */
export interface InternalChannelPing {
    protocol: number;
    server: string;
    version: string;
}

const NAME = /^[A-Za-z0-9_-]+$/;

/** A client for one front. Calls go to 127.0.0.1 only. */
export class InternalChannelClient {
    readonly #options: InternalChannelOptions | undefined;

    /** `undefined` makes a client whose every call fails with `unavailable`. */
    constructor(options: InternalChannelOptions | undefined) {
        if (options && (!Number.isInteger(options.port) || options.port <= 0 || options.port > 65535 || !options.secret)) {
            throw new TypeError('InternalChannelClient needs a port in 1..65535 and a non-empty secret');
        }
        this.#options = options;
    }

    /** Whether a front was configured (it may still be down). */
    get configured(): boolean {
        return this.#options !== undefined;
    }

    ping(): Promise<InternalChannelPing> {
        return this.#post('ping', null) as Promise<InternalChannelPing>;
    }

    /** Tell the front which loopback port this server listens on, so it proxies there. */
    async listening(port: number): Promise<void> {
        await this.#post('listening', { port });
    }

    /**
     * Resolves once the front is gone, however it ended. Holds a call open that
     * the front never answers: the system closes its connection with the
     * front's process, a killed one included. A connection lost while the front
     * still answers is opened again. Never keeps this process running. Rejects
     * when the front does not know the call.
     */
    async gone(): Promise<void> {
        await this.#hold();
        while (await this.ping().then(() => true, () => false)) {
            await new Promise(resolve => setTimeout(resolve, HOLD_AGAIN_MS).unref());
            await this.#hold();
        }
    }

    /** Resolves when the connection of a held call ends. */
    #hold(): Promise<void> {
        const options = this.#options;
        if (!options) {return Promise.resolve();}
        return new Promise((resolve, reject) => {
            const req = http.request({
                host: '127.0.0.1',
                port: options.port,
                method: 'POST',
                path: PATH_PREFIX + 'hold',
                agent: false,
                headers: { 'content-length': 0, [FRONT_HEADER]: options.secret },
            }, res => {
                res.resume();
                reject(new InternalChannelError('protocol', 'coc-server answered a call it should hold open', res.statusCode));
            });
            req.on('socket', socket => { socket.unref(); });
            req.on('error', () => resolve());
            req.on('close', () => resolve());
            req.end();
        });
    }

    /** Run `op` on `store` in the front; resolves its JSON result. `timeoutMs` replaces the client's own. */
    call<T = unknown>(store: string, op: string, body: unknown = null, timeoutMs?: number): Promise<T> {
        if (!NAME.test(store) || !NAME.test(op)) {
            return Promise.reject(new InternalChannelError('invalid_argument', `invalid store or operation name: ${store}/${op}`));
        }
        return this.#post(`store/${store}/${op}`, body, timeoutMs) as Promise<T>;
    }

    /**
     * Hand a browser's WebSocket over to the front's `route`, with its query.
     * The caller has checked who asks. The socket ends when the front is not
     * there or refuses, and with the front's own.
     */
    upgrade(route: string, req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
        const end = (): void => { socket.destroy(); };
        socket.on('error', end);
        const options = this.#options;
        if (!options) {return end();}
        const handshake = Object.entries(req.headers).filter(([name]) => name.startsWith('sec-websocket-'));
        const { search } = new URL(req.url ?? '/', 'http://localhost');
        const front = http.request({
            host: '127.0.0.1',
            port: options.port,
            path: PATH_PREFIX + route + search,
            agent: false,
            headers: { ...Object.fromEntries(handshake), connection: 'Upgrade', upgrade: 'websocket', [FRONT_HEADER]: options.secret },
        });
        front.on('error', end);
        front.on('response', () => { front.destroy(); end(); });
        front.on('upgrade', (res, frontSocket, frontHead) => {
            const headers = Object.entries(res.headers).map(([name, value]) => `${name}: ${value}\r\n`);
            socket.write(`HTTP/1.1 101 Switching Protocols\r\n${headers.join('')}\r\n`);
            socket.write(frontHead);
            frontSocket.write(head);
            frontSocket.on('error', end);
            frontSocket.on('close', end);
            socket.on('close', () => { frontSocket.destroy(); });
            socket.pipe(frontSocket).pipe(socket);
        });
        socket.on('close', () => { front.destroy(); });
        front.end();
    }

    #post(path: string, body: unknown, timeout?: number): Promise<unknown> {
        const options = this.#options;
        if (!options) {
            return Promise.reject(new InternalChannelError('unavailable', 'coc-server internal channel is not configured (not running behind coc-server)'));
        }
        const payload = Buffer.from(JSON.stringify(body ?? null));
        const timeoutMs = timeout ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        return new Promise((resolve, reject) => {
            let settled = false;
            const fail = (error: InternalChannelError): void => {
                if (settled) {return;}
                settled = true;
                reject(error);
            };
            const req = http.request({
                host: '127.0.0.1',
                port: options.port,
                method: 'POST',
                path: PATH_PREFIX + path,
                agent: false,
                headers: {
                    'content-type': 'application/json',
                    'content-length': payload.length,
                    [FRONT_HEADER]: options.secret,
                },
            }, res => {
                const chunks: Buffer[] = [];
                let size = 0;
                res.on('data', (chunk: Buffer) => {
                    size += chunk.length;
                    if (size > MAX_RESPONSE_BYTES) {
                        fail(new InternalChannelError('protocol', 'coc-server answer is too large', res.statusCode));
                        req.destroy();
                        return;
                    }
                    chunks.push(chunk);
                });
                res.on('error', () => fail(new InternalChannelError('unavailable', 'coc-server closed the internal channel mid-answer')));
                res.on('end', () => {
                    if (settled) {return;}
                    try {
                        resolve(decode(res.statusCode ?? 0, res.headers[VERSION_HEADER], Buffer.concat(chunks)));
                        settled = true;
                    } catch (error) {
                        fail(error as InternalChannelError);
                    }
                });
            });
            req.setTimeout(timeoutMs, () => {
                fail(new InternalChannelError('unavailable', `coc-server did not answer within ${timeoutMs} ms`));
                req.destroy();
            });
            // Refused, reset, unreachable: the front is down. The error text
            // names only the address, never the secret.
            req.on('error', (error: NodeJS.ErrnoException) => fail(new InternalChannelError(
                'unavailable', `coc-server internal channel unreachable (${error.code ?? error.message})`,
            )));
            req.end(payload);
        });
    }
}

function decode(status: number, version: string | string[] | undefined, raw: Buffer): unknown {
    if (version !== String(INTERNAL_PROTOCOL_VERSION)) {
        throw new InternalChannelError('protocol', `coc-server internal channel speaks version ${String(version)}, not ${INTERNAL_PROTOCOL_VERSION}`, status);
    }
    let parsed: { result?: unknown; error?: { code?: unknown; message?: unknown } };
    try {
        parsed = JSON.parse(raw.toString('utf8'));
    } catch {
        throw new InternalChannelError('protocol', 'coc-server answered with invalid JSON', status);
    }
    if (status === 200 && parsed && 'result' in parsed) {return parsed.result;}
    const code = typeof parsed?.error?.code === 'string' && SERVER_CODES.has(parsed.error.code)
        ? parsed.error.code as InternalChannelErrorCode
        : 'protocol';
    const message = typeof parsed?.error?.message === 'string' ? parsed.error.message : `HTTP ${status}`;
    throw new InternalChannelError(code, `coc-server: ${message}`, status);
}

let current = new InternalChannelClient(undefined);

/**
 * Point {@link internalChannel} at a front (`undefined`: none, so every call
 * fails with `unavailable`).
 */
export function configureInternalChannel(options: InternalChannelOptions | undefined): void {
    current = new InternalChannelClient(options);
}

/** The channel to this server's front. */
export function internalChannel(): InternalChannelClient {
    return current;
}
