/**
 * EventService.Watch over a WebSocket (`/ws/rpc`), with the HTTP stream as
 * the fallback.
 *
 * A browser sends at most 6 HTTP/1.1 requests at a time to one server, shared
 * by every tab and window of the app. Each page keeps its Watch streams open
 * for good, so with a few tabs open they took every connection and all other
 * calls queued in the browser. WebSockets have their own, much larger pool.
 *
 * A server that has no `/ws/rpc` (older builds, relays that don't pass it)
 * refuses the upgrade before it opens; the stream then runs over HTTP, and
 * this page stops trying sockets for that server.
 *
 * `globalThis.__COC_RPC_WS__ = false` keeps every Watch on HTTP: end-to-end
 * tests that fake Watch with request routes set it.
 */

import { create, fromJsonString, toJsonString, type MessageInitShape } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { EventService, WatchRequestSchema, WatchResponseSchema, type WatchResponse } from '@plusplusoneplusplus/coc-api';
import { createRpcClient, rpcBaseFromApiBase } from './rpc';

type Target = NonNullable<Parameters<typeof createRpcClient>[1]>;

const WATCH_METHOD = 'coc.v1.EventService/Watch';
/** Socket URLs that refused an upgrade, this page. */
const refused = new Set<string>();

/** The `/ws/rpc` URL of the server behind `target`, or undefined where sockets can't be used. */
export function watchSocketUrl(target: Target): string | undefined {
    if ((globalThis as { __COC_RPC_WS__?: boolean }).__COC_RPC_WS__ === false) {return undefined;}
    if (typeof WebSocket === 'undefined') {return undefined;}
    const origin = globalThis.location?.origin;
    let url: URL;
    try {
        url = new URL(`${rpcBaseFromApiBase(target.apiBase)}/ws/rpc`, origin && origin !== 'null' ? origin : undefined);
    } catch {
        return undefined;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {return undefined;}
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const text = url.toString();
    return refused.has(text) ? undefined : text;
}

/** Forgets refused sockets (tests). */
export function resetWatchSockets(): void {
    refused.clear();
}

const CODES: Record<string, Code> = Object.fromEntries(
    Object.entries(Code).filter(([, v]) => typeof v === 'number').map(([name, v]) => [name.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase(), v as Code]),
);

const FALLBACK = Symbol('fallback');

async function* overSocket(url: string, request: string, signal: AbortSignal): AsyncGenerator<WatchResponse, typeof FALLBACK | void> {
    const ws = new WebSocket(url);
    const frames: string[] = [];
    let opened = false;
    let closed = false;
    let wake: (() => void) | undefined;
    const notify = () => { const w = wake; wake = undefined; w?.(); };
    ws.onopen = () => {
        opened = true;
        ws.send(request);
    };
    ws.onmessage = event => {
        if (typeof event.data === 'string') {frames.push(event.data);}
        notify();
    };
    ws.onerror = () => notify();
    ws.onclose = () => { closed = true; notify(); };
    const abort = () => { try { ws.close(); } catch { /* already closed */ } notify(); };
    signal.addEventListener('abort', abort, { once: true });
    try {
        for (;;) {
            if (signal.aborted) {return;}
            const frame = frames.shift();
            if (frame === undefined) {
                if (closed) {
                    if (!opened) {
                        refused.add(url);
                        return FALLBACK;
                    }
                    throw new ConnectError('Watch socket closed', Code.Unavailable);
                }
                await new Promise<void>(resolve => { wake = resolve; });
                continue;
            }
            if (frame.startsWith('m')) {
                yield fromJsonString(WatchResponseSchema, frame.slice(1), { ignoreUnknownFields: true });
            } else if (frame.startsWith('e')) {
                const end = JSON.parse(frame.slice(1)) as { error?: { code?: string; message?: string } };
                if (end.error) {
                    throw new ConnectError(end.error.message ?? '', CODES[end.error.code ?? ''] ?? Code.Unknown);
                }
                return;
            }
        }
    } finally {
        signal.removeEventListener('abort', abort);
        if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) {
            try { ws.close(); } catch { /* already closed */ }
        }
    }
}

/** EventService.Watch on `target`: over `/ws/rpc` where the server takes it, else the HTTP stream. */
export async function* watchEvents(
    target: Target,
    request: MessageInitShape<typeof WatchRequestSchema>,
    signal: AbortSignal,
): AsyncGenerator<WatchResponse> {
    const url = watchSocketUrl(target);
    if (url) {
        const body = JSON.stringify({ method: WATCH_METHOD, request: JSON.parse(toJsonString(WatchRequestSchema, create(WatchRequestSchema, request))) });
        const result = yield* overSocket(url, body, signal);
        if (result !== FALLBACK) {return;}
        if (signal.aborted) {return;}
    }
    yield* createRpcClient(EventService, target).watch(request, { signal });
}
