import { afterEach, describe, expect, it } from 'vitest';
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { proxyHttpRequest, sanitizeHttpHeaders, validateHttpTarget, validateHttpUpstream } from '../src/http-proxy';

describe('HTTP proxy validation', () => {
    it.each(['http://127.0.0.1:80', 'http://127.0.0.1:65535/', 'http://[::1]:4000/'])('accepts operator loopback origin %s', (raw) => {
        expect(validateHttpUpstream(raw)).toBe(raw);
    });
    it.each([
        'https://127.0.0.1:80', 'http://localhost:80', 'http://127.1:80', 'http://2130706433:80',
        'http://127.0.0.2:80', 'http://[::ffff:127.0.0.1]:80', 'http://127.0.0.1',
        'http://user:secret@127.0.0.1:80', 'http://127.0.0.1:0', 'http://127.0.0.1:65536',
        'http://127.0.0.1:080', 'http://127.0.0.1:80/api', 'http://127.0.0.1:80/?a=1',
        'http://127.0.0.1:80/#fragment', 'http://127.0.0.1:80/../', ' http://127.0.0.1:80',
        'http://127.0.0.1:80\r\n', 'http://127.0.0.1:80\\',
    ])('rejects unsafe upstream %j', (raw) => {
        expect(() => validateHttpUpstream(raw)).toThrow('Invalid HTTP upstream');
    });
    it.each(['/', '/arbitrary/custom-operation', '/v1/items?x=a%2Fb&x=c+d&empty=&escaped=%252e&utf=%E2%9C%93', '/literal%20space'])('preserves safe target bytes %s', (raw) => {
        expect(validateHttpTarget(raw)).toBe(raw);
    });
    it.each([
        '', '*', 'http://127.0.0.1:80/', '//another.invalid/path', '127.0.0.1:80',
        '/\\another.invalid', '/x#fragment', '/x y', '/x\t', '/x\r\nheader:yes', '/x\u007f',
        '/x%0a', '/x%1F', '/x%7f', '/x%5C', '/x?query=%00', '/x?query=%5c',
        '/a/../b', '/./a', '/a/%2e%2e/b', '/a/.%2E/b', '/a/%252e%252e/b',
        '/a%2fb', '/%2Fanother.invalid', '/x%', '/x%GG', '/x?bad=%', '/%ff',
    ])('rejects ambiguous target %j', (raw) => {
        expect(() => validateHttpTarget(raw)).toThrow('Invalid HTTP request target');
    });
});

describe('HTTP proxy headers', () => {
    it('strips transport, host, ambient and gateway credentials without inventing a daemon token', () => {
        const headers = {
            connection: 'keep-alive, X-Nominated', 'x-nominated': 'hidden', 'keep-alive': 'timeout=5',
            'proxy-authenticate': 'Basic', 'proxy-authorization': 'secret', 'proxy-connection': 'close',
            te: 'trailers', trailer: 'x-trailer', 'transfer-encoding': 'chunked', upgrade: 'websocket',
            host: 'public.invalid', authorization: 'Bearer host-secret', cookie: 'session=secret', cookie2: 'secret',
            forwarded: 'host=public.invalid', 'x-forwarded-for': '203.0.113.1', 'x-forwarded-secret': 'secret',
            'x-gateway-device': 'secret', 'x-shortcuts-session': 'secret', 'x-coc-device': 'secret',
            'x-tunnel-auth': 'secret', 'x-tunnel-authorization': 'secret', 'x-tunnel-auth-extra': 'secret',
            expect: '100-continue', 'content-type': 'application/custom', 'content-length': '4', 'x-app-header': 'app',
        };
        expect(sanitizeHttpHeaders(headers, 'request')).toEqual({
            'content-type': 'application/custom', 'content-length': '4', 'x-app-header': 'app',
        });
        expect(headers.authorization).toBe('Bearer host-secret');
    });
    it('passes only the explicitly supplied Teapot token, verbatim', () => {
        expect(sanitizeHttpHeaders({ 'x-teapot-token': 'caller-token:exact/value', authorization: 'Bearer different' }, 'request'))
            .toEqual({ 'x-teapot-token': 'caller-token:exact/value' });
        expect(sanitizeHttpHeaders({ connection: 'X-Teapot-Token', 'x-teapot-token': 'secret' }, 'request')).toEqual({});
    });
    it('strips response cookies, locations and Connection-nominated headers, preserving application metadata', () => {
        expect(sanitizeHttpHeaders({
            connection: 'X-Private', 'x-private': 'hidden', 'set-cookie': ['daemon=secret'], 'set-cookie2': 'secret',
            location: 'http://elsewhere.invalid/', 'content-type': 'text/event-stream', 'x-request-id': 'app-id',
        }, 'response')).toEqual({ 'content-type': 'text/event-stream', 'x-request-id': 'app-id' });
    });
});

// Explicit loopback-only transport contracts; no Teapot, tunnel, credentials or external network.
const contract = process.env.SHORTCUTS_HTTP_PROXY_CONTRACT === '1' ? describe : describe.skip;
contract('HTTP proxy socket contract', () => {
    const servers: Server[] = [];
    const pending: Promise<void>[] = [];
    afterEach(async () => {
        await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
        })));
        await Promise.all(pending.splice(0));
    });
    async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
        const server = createServer(handler);
        servers.push(server);
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    }
    async function gateway(upstream: string, extra: { signal?: AbortSignal; headerTimeoutMs?: number } = {}): Promise<string> {
        return listen((req, res) => {
            pending.push(proxyHttpRequest(req, res, { upstream, path: req.url!, ...extra }));
        });
    }
    function call(origin: string, method = 'GET', path = '/', body?: Buffer, headers = {}) {
        return new Promise<{ status: number; headers: IncomingMessage['headers']; body: Buffer }>((resolve, reject) => {
            const client = request(origin, { method, path, headers }, (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk) => chunks.push(chunk));
                res.once('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
                res.once('error', reject);
            });
            client.once('error', reject);
            client.end(body);
        });
    }

    it.each(['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS', 'PROPFIND'])('proxies unrestricted %s with raw query, binary body and selected token', async (method) => {
        const body = Buffer.from([0, 255, 13, 10, 128]);
        let observed: { method?: string; url?: string; headers: IncomingMessage['headers']; body: Buffer } | undefined;
        const upstream = await listen((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', (chunk) => chunks.push(chunk));
            req.on('end', () => {
                observed = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) };
                res.writeHead(201, { 'content-type': 'application/octet-stream', 'set-cookie': 'daemon=secret', 'x-app': 'yes' });
                res.end(body);
            });
        });
        const result = await call(await gateway(upstream), method, '/custom/path?z=a%2Fb&z=c+d&empty=', body, {
            'content-length': String(body.length), authorization: 'Bearer host-secret', cookie: 'host=secret',
            'x-teapot-token': 'caller-exact-token', 'x-coc-device': 'device-secret', 'x-forwarded-host': 'public.invalid',
            'x-tunnel-authorization': 'transport-secret',
            connection: 'X-Remove', 'x-remove': 'hidden',
        });
        expect(observed).toMatchObject({ method, url: '/custom/path?z=a%2Fb&z=c+d&empty=', body });
        expect(observed!.headers.host).toBe(new URL(upstream).host);
        expect(observed!.headers['x-teapot-token']).toBe('caller-exact-token');
        for (const name of ['authorization', 'cookie', 'x-coc-device', 'x-forwarded-host', 'x-tunnel-authorization', 'x-remove']) {
            expect(observed!.headers[name]).toBeUndefined();
        }
        expect(result).toMatchObject({ status: 201, body, headers: { 'x-app': 'yes' } });
        expect(result.headers['set-cookie']).toBeUndefined();
    });
    it('preserves HEAD and daemon authorization failures without adding ambient credentials', async () => {
        const upstream = await listen((req, res) => {
            expect(req.method).toBe('HEAD');
            expect(req.headers['x-teapot-token']).toBeUndefined();
            res.writeHead(403, { 'content-length': '10' });
            res.end();
        });
        const result = await call(await gateway(upstream), 'HEAD');
        expect(result.status).toBe(403);
        expect(result.body.length).toBe(0);
        expect(result.headers['content-length']).toBe('10');
    });
    it('streams both directions and does not treat normal request close or a long body as cancellation', async () => {
        let release!: () => void;
        const released = new Promise<void>((resolve) => { release = resolve; });
        const upstream = await listen((req, res) => {
            req.once('data', (chunk) => {
                expect(chunk.toString()).toBe('first');
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                res.write('data: first\n\n');
                req.once('end', () => { void released.then(() => res.end('data: last\n\n')); });
            });
        });
        const origin = await gateway(upstream, { headerTimeoutMs: 200 });
        const client = request(origin, { method: 'POST' });
        const responseReady = once(client, 'response');
        client.write('first');
        const [response] = await responseReady as [IncomingMessage];
        const first = once(response, 'data');
        expect((await first)[0].toString()).toBe('data: first\n\n');
        client.end();
        const last = once(response, 'data');
        const ended = once(response, 'end');
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(response.destroyed).toBe(false);
        release();
        expect((await last)[0].toString()).toBe('data: last\n\n');
        await ended;
    });
    it('preserves a raw chunked GET request body after replacing transport framing', async () => {
        const body = Buffer.from([0, 255, 13, 10, 128]);
        const upstream = await listen((req, res) => {
            expect(req.method).toBe('GET');
            expect(req.headers['transfer-encoding']).toBe('chunked');
            const chunks: Buffer[] = [];
            req.on('data', (chunk) => chunks.push(chunk));
            req.once('end', () => res.end(Buffer.concat(chunks)));
        });
        const result = await call(await gateway(upstream), 'GET', '/chunked', body, { 'transfer-encoding': 'chunked' });
        expect(result.status).toBe(200);
        expect(result.body).toEqual(body);
    });
    it('preserves 304 cache validation status and headers without a response body', async () => {
        const upstream = await listen((_req, res) => {
            res.writeHead(304, { etag: '"version-1"', 'cache-control': 'max-age=60' });
            res.end();
        });
        const result = await call(await gateway(upstream));
        expect(result.status).toBe(304);
        expect(result.headers.etag).toBe('"version-1"');
        expect(result.headers['cache-control']).toBe('max-age=60');
        expect(result.body.length).toBe(0);
    });
    it.each([300, 301, 302, 303, 305, 307, 308, 399])('fails closed on redirect/status %i without forwarding location or cookies', async (status) => {
        const upstream = await listen((_req, res) => {
            res.writeHead(status, { location: '/other-instance', 'set-cookie': 'secret=yes' });
            res.end('do not expose');
        });
        const result = await call(await gateway(upstream));
        expect(result.status).toBe(502);
        expect(result.body.toString()).toBe('Bad Gateway');
        expect(result.headers.location).toBeUndefined();
        expect(result.headers['set-cookie']).toBeUndefined();
    });
    it('bounds time to final headers but never exposes upstream error details', async () => {
        const upstream = await listen(() => {});
        const result = await call(await gateway(upstream, { headerTimeoutMs: 20 }));
        expect(result.status).toBe(504);
        expect(result.body.toString()).toBe('Gateway Timeout');
    });
    it('contains connection failures and midstream upstream errors without leaking details', async () => {
        const unavailable = await listen((_req, res) => res.end());
        const stopped = servers.pop()!;
        await new Promise<void>((resolve) => stopped.close(() => resolve()));
        const failure = await call(await gateway(unavailable));
        expect(failure.status).toBe(502);
        expect(failure.body.toString()).toBe('Bad Gateway');

        let breakStream!: () => void;
        const upstream = await listen((_req, res) => {
            res.writeHead(200);
            res.write('partial');
            breakStream = () => res.destroy(new Error('private upstream failure'));
        });
        const origin = await gateway(upstream);
        await new Promise<void>((resolve, reject) => {
            const client = request(origin, (res) => {
                res.once('data', () => breakStream());
                res.once('aborted', resolve);
                res.on('error', () => {});
            });
            client.once('error', reject);
            client.end();
        });
        await Promise.all(pending);
    });
    it.each(['parent', 'downstream', 'upload'] as const)('cancels upstream and resolves cleanup after %s cancellation', async (mode) => {
        const controller = new AbortController();
        let upstreamClosed!: () => void;
        const closed = new Promise<void>((resolve) => { upstreamClosed = resolve; });
        let upstreamReady!: () => void;
        const ready = new Promise<void>((resolve) => { upstreamReady = resolve; });
        const upstream = await listen((req, res) => {
            res.once('close', upstreamClosed);
            req.resume();
            if (mode !== 'upload') { res.writeHead(200); res.write('first'); }
            upstreamReady();
        });
        const origin = await gateway(upstream, { signal: controller.signal });
        const client = request(origin, { method: 'POST' });
        client.on('error', () => {});
        client.on('response', (res) => { res.on('error', () => {}); res.resume(); });
        if (mode === 'upload') client.write('partial'); else client.end();
        await ready;
        if (mode === 'parent') controller.abort(); else client.destroy();
        await closed;
        await Promise.all(pending);
    });
    it('never connects for invalid paths, origins, already aborted signals or upgrade requests', async () => {
        let calls = 0;
        const upstream = await listen((_req, res) => { calls++; res.end(); });
        expect((await call(await gateway(upstream), 'GET', '/%2e%2e/secret')).status).toBe(400);
        expect((await call(await gateway('http://localhost:80'))).status).toBe(502);
        expect((await call(await gateway(upstream), 'GET', '/', undefined, { upgrade: 'websocket' })).status).toBe(400);
        const controller = new AbortController();
        controller.abort();
        await expect(call(await gateway(upstream, { signal: controller.signal }))).rejects.toThrow();
        expect(calls).toBe(0);
    });
});
