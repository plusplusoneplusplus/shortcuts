import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { installRemoteProxy } from '../../../src/server/servers/remote-proxy';
import { installTailnetGate } from '../../../src/server/phone-gate';

describe('registered remote relay', () => {
    let remote: http.Server;
    let local: http.Server;
    let endpoint: string;
    let base: string;
    let headers: http.IncomingHttpHeaders;
    let paths: string[];
    let registered: boolean;
    let paired: boolean;
    let sockets: WebSocketServer;
    const listen = async (server: http.Server) => {
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };

    beforeEach(async () => {
        paths = [];
        registered = true;
        paired = true;
        remote = http.createServer((req, res) => {
            headers = req.headers;
            paths.push(req.url!);
            if (req.url === '/rpc/coc.v1.EventService/Watch') {
                res.writeHead(200, { 'content-type': 'application/connect+json' });
                res.write('heartbeat\n');
                return;
            }
            let body = '';
            req.on('data', chunk => body += chunk);
            req.on('end', () => {
                res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'upstream=secret' });
                res.end(JSON.stringify({ path: req.url, body }));
            });
        });
        sockets = new WebSocketServer({ server: remote });
        sockets.on('connection', socket => socket.on('message', data => socket.send(data)));
        endpoint = await listen(remote);
        local = http.createServer((_req, res) => { res.end('local'); });
        installRemoteProxy(local, () => registered ? [{ effectiveUrl: endpoint }] : []);
        installTailnetGate(local, (_door, req) => !paired ? 'unauthenticated' : req.url?.includes('ListDevices') ? 'forbidden' : 'allow', () => true);
        base = await listen(local);
    });

    afterEach(async () => {
        for (const socket of sockets.clients) socket.terminate();
        await Promise.all([local, remote].map(server => new Promise<void>(resolve => {
            server.closeAllConnections();
            server.close(() => resolve());
        })));
        sockets.close();
    });

    const route = () => `${base}/remote/${encodeURIComponent(endpoint)}`;

    it('forwards RPC bodies and raw queries without forwarding local credentials', async () => {
        const response = await fetch(`${route()}/rpc/coc.v1.ChatService/GetChat?read=1`, {
            method: 'POST', headers: {
                'content-type': 'application/json', 'x-coc-device': 'local-device local-secret',
                cookie: 'local=secret', authorization: 'Bearer local-secret', origin: base,
            }, body: '{"id":"chat"}',
        });
        expect(await response.json()).toEqual({ path: '/rpc/coc.v1.ChatService/GetChat?read=1', body: '{"id":"chat"}' });
        expect(response.headers.has('set-cookie')).toBe(false);
        expect(headers).toMatchObject({ 'content-type': 'application/json', 'x-coc-phone': '1' });
        for (const name of ['x-coc-device', 'cookie', 'authorization', 'origin']) expect(headers[name]).toBeUndefined();
    });

    it('says a phone is asking only when one is, across several relays', async () => {
        const call = (extra: Record<string, string>) => fetch(`${route()}/api/health`, { headers: extra });
        await call({});
        expect(headers['x-coc-phone']).toBeUndefined();
        await call({ 'x-coc-phone': '1' });
        expect(headers['x-coc-phone']).toBe('1');
    });

    it('streams the first frame without waiting for EOF and cancels upstream on disconnect', async () => {
        const disconnected = new Promise<void>(resolve => remote.once('request', (_req, res) => res.once('close', resolve)));
        const controller = new AbortController();
        const response = await fetch(`${route()}/rpc/coc.v1.EventService/Watch`, { method: 'POST', body: '{}', signal: controller.signal });
        const reader = response.body!.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toBe('heartbeat\n');
        controller.abort();
        await disconnected;
    });

    it('relays WebSockets on the same origin and keeps their query', async () => {
        const client = new WebSocket(`${route().replace('http:', 'ws:')}/ws?workspace=remote`, { origin: base });
        await new Promise<void>((resolve, reject) => { client.once('open', resolve); client.once('error', reject); });
        const reply = new Promise<string>(resolve => client.once('message', data => resolve(data.toString())));
        client.send('hello');
        expect(await reply).toBe('hello');
        client.close();
        await new Promise<void>(resolve => client.once('close', () => resolve()));
    });

    it('rejects unregistered and removed endpoints instead of falling through locally', async () => {
        registered = false;
        expect((await fetch(`${route()}/api/health`)).status).toBe(404);
        expect(paths).toEqual([]);
    });

    it('rejects an unrelated web origin without adding CORS permission', async () => {
        const response = await fetch(`${route()}/api/health`, { headers: { origin: 'https://untrusted.example' } });
        expect(response.status).toBe(403);
        expect(response.headers.has('access-control-allow-origin')).toBe(false);
        expect(paths).toEqual([]);
    });

    it('retains the phone gate before remote HTTP and upgrade dispatch', async () => {
        paired = false;
        expect((await fetch(`${route()}/api/health`)).status).toBe(401);
        const client = new WebSocket(`${route().replace('http:', 'ws:')}/ws`);
        const status = await new Promise<number>(resolve => {
            client.on('error', () => {});
            client.once('unexpected-response', (_req, res) => { resolve(res.statusCode!); res.resume(); client.terminate(); });
        });
        expect(status).toBe(401);
        paired = true;
        expect((await fetch(`${route()}/rpc/coc.v1.ServerService/ListDevices`, { method: 'POST', body: '{}' })).status).toBe(403);
        expect(paths).toEqual([]);
    });

    it('reports an upstream connection failure as an error', async () => {
        await new Promise<void>(resolve => remote.close(() => resolve()));
        const response = await fetch(`${route()}/api/health`);
        expect(response.status).toBe(502);
    });
});
