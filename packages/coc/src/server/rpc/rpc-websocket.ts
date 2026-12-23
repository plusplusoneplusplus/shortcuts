/**
 * Server-streaming RPCs over a WebSocket (`/ws/rpc`).
 *
 * A browser allows only 6 HTTP/1.1 connections per server, shared by every tab
 * and window. Each dashboard page keeps its EventService.Watch streams open for
 * good, so with a few tabs open the streams take every connection and all
 * other calls queue in the browser. WebSockets have their own, much larger
 * pool, so the page carries its streams here instead.
 *
 * Protocol, one stream per socket:
 *   client → server, once: `{"method":"coc.v1.EventService/Watch","request":{…}}`
 *   server → client: `m<response JSON>` per message, then `e<end JSON>` and close.
 * The end JSON is Connect's end-stream body (`{}` on success, `{"error":{code,message}}`).
 * The call runs through the router's own handler, exactly as an HTTP stream would.
 */

import type * as http from 'http';
import type { Duplex } from 'stream';
import type { ConnectRouter } from '@connectrpc/connect';
import type { UniversalHandler } from '@connectrpc/connect/protocol';
import { WebSocketServer, type WebSocket } from 'ws';
import { getServerLogger } from '../logging/server-logger';
import { protectWebSocketMessage } from '../shared/websocket-message';

export const RPC_WEBSOCKET_PATH = '/ws/rpc';

/** Upgrade request headers a call must not see as its own. */
const SKIPPED_HEADERS = new Set([
    'connection', 'upgrade', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions',
    'sec-websocket-protocol', 'content-type', 'content-length', 'content-encoding', 'accept-encoding', 'host',
]);

/** How long a socket may stay open without naming its call. */
const FIRST_MESSAGE_TIMEOUT_MS = 10_000;

const END_STREAM = 0b0000_0010;

function envelope(json: string): Uint8Array {
    const payload = new TextEncoder().encode(json);
    const out = new Uint8Array(5 + payload.length);
    new DataView(out.buffer).setUint32(1, payload.length);
    out.set(payload, 5);
    return out;
}

/** Splits a Connect streaming body into its envelopes as they arrive. */
async function* envelopes(body: AsyncIterable<Uint8Array>): AsyncGenerator<{ flags: number; json: string }> {
    const decoder = new TextDecoder();
    let buffer = new Uint8Array(0);
    for await (const chunk of body) {
        const next = new Uint8Array(buffer.length + chunk.length);
        next.set(buffer);
        next.set(chunk, buffer.length);
        buffer = next;
        while (buffer.length >= 5) {
            const length = new DataView(buffer.buffer, buffer.byteOffset).getUint32(1);
            if (buffer.length < 5 + length) {break;}
            yield { flags: buffer[0], json: decoder.decode(buffer.subarray(5, 5 + length)) };
            buffer = buffer.slice(5 + length);
        }
    }
}

function endJson(code: string, message: string): string {
    return JSON.stringify({ error: { code, message } });
}

async function serve(ws: WebSocket, req: http.IncomingMessage, handlers: Map<string, UniversalHandler>, first: string): Promise<void> {
    const abort = new AbortController();
    ws.once('close', () => abort.abort());
    const end = (json: string) => {
        if (ws.readyState === ws.OPEN) {
            ws.send(`e${json}`);
            ws.close(1000);
        }
    };
    let call: { method?: unknown; request?: unknown };
    try {
        call = JSON.parse(first) as typeof call;
    } catch {
        end(endJson('invalid_argument', 'the first message must be JSON'));
        return;
    }
    const method = typeof call.method === 'string' ? call.method.replace(/^\/+/, '') : '';
    const handler = handlers.get(method);
    if (!handler) {
        end(endJson('unimplemented', `${method || 'the method'} is not served here`));
        return;
    }
    if (handler.method.methodKind !== 'server_streaming') {
        end(endJson('invalid_argument', `${method} is not a server stream`));
        return;
    }
    const header = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
        if (SKIPPED_HEADERS.has(name) || value === undefined) {continue;}
        header.set(name, Array.isArray(value) ? value.join(', ') : value);
    }
    header.set('content-type', 'application/connect+json');
    header.set('connect-protocol-version', '1');
    const body = (async function* () { yield envelope(JSON.stringify(call.request ?? {})); })();
    try {
        const res = await handler({
            httpVersion: '1.1',
            method: 'POST',
            url: `http://ws${handler.requestPath}`,
            header,
            body,
            signal: abort.signal,
        });
        if (res.status !== 200) {
            end(endJson(res.status === 401 ? 'unauthenticated' : res.status === 403 ? 'permission_denied' : 'unknown', `HTTP ${res.status}`));
            return;
        }
        if (!res.body || res.body instanceof Uint8Array) {
            end('{}');
            return;
        }
        for await (const { flags, json } of envelopes(res.body)) {
            if (abort.signal.aborted) {return;}
            if (flags & END_STREAM) {
                end(json);
                return;
            }
            ws.send(`m${json}`);
        }
        end('{}');
    } catch (error) {
        if (abort.signal.aborted) {return;}
        getServerLogger().error({ err: error }, 'RPC WebSocket stream failed');
        end(endJson('internal', error instanceof Error ? error.message : String(error)));
    }
}

/**
 * Serves server-streaming methods of `getRouter()`'s services over
 * WebSocket upgrades on {@link RPC_WEBSOCKET_PATH}. The router is read on the
 * first upgrade, after the services are registered.
 */
export function createRpcWebSocketServer(getRouter: () => ConnectRouter | undefined): { handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void; close(): void } {
    const wss = new WebSocketServer({ noServer: true });
    let handlers: Map<string, UniversalHandler> | undefined;
    const handlersOf = () => {
        if (!handlers) {
            const router = getRouter();
            if (!router) {return undefined;}
            handlers = new Map(router.handlers.map(handler => [handler.requestPath.replace(/^\/+/, ''), handler]));
        }
        return handlers;
    };
    wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
        const timer = setTimeout(() => ws.close(1008, 'no call named'), FIRST_MESSAGE_TIMEOUT_MS);
        ws.once('message', protectWebSocketMessage(ws, data => {
            clearTimeout(timer);
            const routes = handlersOf();
            const text = Buffer.isBuffer(data) ? data.toString('utf-8') : String(data);
            if (!routes) {
                ws.send(`e${endJson('unavailable', 'the server is still starting')}`);
                ws.close(1000);
                return;
            }
            return serve(ws, req, routes, text).catch(err => {
                getServerLogger().warn({ err }, 'RPC WebSocket stream failed');
            });
        }));
        ws.once('close', () => clearTimeout(timer));
        ws.on('error', () => { /* the close handler ends the call */ });
    });
    return {
        handleUpgrade(req, socket, head) {
            wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
        },
        close() {
            for (const client of wss.clients) {client.terminate();}
            wss.close();
        },
    };
}
