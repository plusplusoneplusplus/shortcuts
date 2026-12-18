import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { Code, ConnectError } from '@connectrpc/connect';
import { EventService, ServerService } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { createRpcWebSocketServer } from '../../src/server/rpc/rpc-websocket';

interface Started { url: string; close(): Promise<void>; ended: Promise<void> }

async function start(watch: (req: { subscriptions: Array<{ id: string }> }, signal: AbortSignal) => AsyncIterable<unknown>): Promise<Started> {
    let endWatch!: () => void;
    const ended = new Promise<void>(resolve => { endWatch = resolve; });
    const handleRpc = createRpcHandler(router => {
        router.service(EventService, {
            async *watch(req, ctx) {
                try {
                    yield* watch(req as never, ctx.signal) as AsyncIterable<never>;
                } finally {
                    endWatch();
                }
            },
        });
        router.service(ServerService, { async getServer() { return {}; } });
    });
    const rpcWs = createRpcWebSocketServer(() => handleRpc.router());
    const server = http.createServer((req, res) => { if (!handleRpc(req, res)) {res.writeHead(404).end();} });
    server.on('upgrade', (req, socket, head) => {
        if (req.url === '/ws/rpc') {rpcWs.handleUpgrade(req, socket, head);} else {socket.destroy();}
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    // The router is built on the first HTTP call; make one so it exists.
    await fetch(`http://127.0.0.1:${port}/rpc/coc.v1.ServerService/GetServer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    return {
        url: `ws://127.0.0.1:${port}/ws/rpc`,
        ended,
        close: () => { rpcWs.close(); return new Promise(resolve => server.close(() => resolve())); },
    };
}

/** Opens a socket, sends `first`, and collects frames until the server closes it. */
function call(url: string, first: string, until?: (frames: string[]) => boolean): Promise<{ frames: string[]; ws: WebSocket }> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(url);
        const frames: string[] = [];
        ws.on('open', () => ws.send(first));
        ws.on('message', data => {
            frames.push(String(data));
            if (until?.(frames)) {resolve({ frames, ws });}
        });
        ws.on('close', () => resolve({ frames, ws }));
        ws.on('error', reject);
    });
}

describe('RPC streams over WebSocket', () => {
    let started: Started | undefined;
    afterEach(async () => { await started?.close(); started = undefined; });

    it('streams Watch responses as m-frames and ends with an e-frame', async () => {
        started = await start(async function* (req) {
            yield { subscriptionId: req.subscriptions[0].id, event: { case: 'heartbeat', value: true } };
            yield { subscriptionId: 'two', event: { case: 'synced', value: true } };
        });
        const { frames } = await call(started.url, JSON.stringify({
            method: 'coc.v1.EventService/Watch',
            request: { subscriptions: [{ id: 'changes', changes: { topics: [] } }] },
        }));
        expect(frames.map(f => f[0])).toEqual(['m', 'm', 'e']);
        expect(JSON.parse(frames[0].slice(1))).toMatchObject({ subscriptionId: 'changes', heartbeat: true });
        expect(JSON.parse(frames[1].slice(1))).toMatchObject({ subscriptionId: 'two' });
        expect(JSON.parse(frames[2].slice(1))).toEqual({});
    });

    it('passes a stream error through as the end frame', async () => {
        started = await start(async function* () {
            yield* [];
            throw new ConnectError('no such chat', Code.NotFound);
        });
        const { frames } = await call(started.url, JSON.stringify({ method: 'coc.v1.EventService/Watch', request: {} }));
        expect(frames).toHaveLength(1);
        expect(JSON.parse(frames[0].slice(1))).toMatchObject({ error: { code: 'not_found', message: 'no such chat' } });
    });

    it('ends the server stream when the socket closes', async () => {
        started = await start(async function* (_req, signal) {
            yield { subscriptionId: 'a', event: { case: 'heartbeat', value: true } };
            await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        });
        const { ws } = await call(started.url, JSON.stringify({ method: 'coc.v1.EventService/Watch', request: {} }), frames => frames.length === 1);
        ws.close();
        await started.ended;
    });

    it('refuses unknown methods and unary methods', async () => {
        started = await start(async function* () { /* unused */ });
        const unknown = await call(started.url, JSON.stringify({ method: 'coc.v1.Nope/Watch', request: {} }));
        expect(JSON.parse(unknown.frames[0].slice(1))).toMatchObject({ error: { code: 'unimplemented' } });
        const unary = await call(started.url, JSON.stringify({ method: 'coc.v1.ServerService/GetServer', request: {} }));
        expect(JSON.parse(unary.frames[0].slice(1))).toMatchObject({ error: { code: 'invalid_argument' } });
        const bad = await call(started.url, 'not json');
        expect(JSON.parse(bad.frames[0].slice(1))).toMatchObject({ error: { code: 'invalid_argument' } });
    });
});
