/**
 * The internal channel client (`src/internal-channel.ts`): its framing against
 * a stand-in front, failing fast with `unavailable` when no front is there,
 * and the real `coc-server` binary end to end (skipped, with the reason, when
 * the binary is not built).
 */

import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import type { AddressInfo } from 'net';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { findCocServerBinary } from '../src/coc-server';
import {
    configureInternalChannel,
    InternalChannelClient,
    InternalChannelError,
    internalChannel,
    INTERNAL_PROTOCOL_VERSION,
} from '../src/internal-channel';

const SECRET = 'c'.repeat(64);

interface Seen { method?: string; url?: string; secret?: string | string[]; body?: string }

/** A stand-in front answering `reply` for every request, recording the last one. */
async function fakeFront(reply: (seen: Seen, res: http.ServerResponse) => void): Promise<{ port: number; seen: Seen; close(): Promise<void> }> {
    const seen: Seen = {};
    const server = http.createServer((req, res) => {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            Object.assign(seen, { method: req.method, url: req.url, secret: req.headers['x-coc-front'], body });
            reply(seen, res);
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
        port: (server.address() as AddressInfo).port,
        seen,
        close: () => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
    };
}

function json(res: http.ServerResponse, status: number, body: unknown, version: string | null = '1'): void {
    res.writeHead(status, { 'content-type': 'application/json', ...(version ? { 'x-coc-internal-version': version } : {}) });
    res.end(JSON.stringify(body));
}

/** A loopback port nothing listens on. */
async function closedPort(): Promise<number> {
    const server = http.createServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise(resolve => server.close(resolve));
    return port;
}

async function failure(promise: Promise<unknown>): Promise<InternalChannelError> {
    const error = await promise.then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(InternalChannelError);
    return error as InternalChannelError;
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
    configureInternalChannel(undefined);
    while (closers.length) {await closers.pop()!();}
});

describe('InternalChannelClient framing', () => {
    it('POSTs JSON with the secret to the versioned store path and answers the result', async () => {
        const front = await fakeFront((_, res) => json(res, 200, { result: { hits: [1, 2] } }));
        closers.push(front.close);
        const client = new InternalChannelClient({ port: front.port, secret: SECRET });
        await expect(client.call('notes_index', 'search', { query: 'x' })).resolves.toEqual({ hits: [1, 2] });
        expect(front.seen).toEqual({
            method: 'POST', url: '/__coc_internal/v1/store/notes_index/search', secret: SECRET, body: '{"query":"x"}',
        });
        await client.ping();
        expect(front.seen.url).toBe('/__coc_internal/v1/ping');
        expect(front.seen.body).toBe('null');
    });

    it('maps the front\'s errors to codes, never echoing the secret', async () => {
        const cases: Array<[number, unknown, string]> = [
            [401, { error: { code: 'unauthenticated', message: 'not sent by the Node server' } }, 'unauthenticated'],
            [403, { error: { code: 'permission_denied', message: 'loopback peers only' } }, 'permission_denied'],
            [404, { error: { code: 'not_found', message: 'no operation' } }, 'not_found'],
            [400, { error: { code: 'invalid_argument', message: 'bad' } }, 'invalid_argument'],
            [500, { error: { code: 'something_new', message: '?' } }, 'protocol'],
            [200, { nothing: true }, 'protocol'],
        ];
        for (const [status, body, code] of cases) {
            const front = await fakeFront((_, res) => json(res, status, body));
            closers.push(front.close);
            const error = await failure(new InternalChannelClient({ port: front.port, secret: SECRET }).call('comments', 'read'));
            expect(error.code, JSON.stringify(body)).toBe(code);
            expect(error.status).toBe(status);
            expect(error.message).not.toContain(SECRET);
        }
    });

    it('refuses an answer in another framing version', async () => {
        for (const version of [null, '2']) {
            const front = await fakeFront((_, res) => json(res, 200, { result: 1 }, version));
            closers.push(front.close);
            const error = await failure(new InternalChannelClient({ port: front.port, secret: SECRET }).ping());
            expect(error.code).toBe('protocol');
        }
    });

    it('rejects names that are not path segments without calling', async () => {
        const front = await fakeFront((_, res) => json(res, 200, { result: 1 }));
        closers.push(front.close);
        const client = new InternalChannelClient({ port: front.port, secret: SECRET });
        for (const [store, op] of [['../x', 'read'], ['comments', 'a/b'], ['', 'read']]) {
            expect((await failure(client.call(store, op))).code).toBe('invalid_argument');
        }
        expect(front.seen.url).toBeUndefined();
    });

    it('needs a usable port and a secret', () => {
        expect(() => new InternalChannelClient({ port: 0, secret: SECRET })).toThrow(TypeError);
        expect(() => new InternalChannelClient({ port: 70000, secret: SECRET })).toThrow(TypeError);
        expect(() => new InternalChannelClient({ port: 4000, secret: '' })).toThrow(TypeError);
    });
});

describe('InternalChannelClient.upgrade', () => {
    /** Opens a WebSocket on a server that hands every one to `client`; what the browser's side gets until it closes. */
    async function handOver(client: InternalChannelClient): Promise<string> {
        const server = http.createServer();
        server.on('upgrade', (req, socket, head) => client.upgrade('terminal', req, socket, head));
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        closers.push(() => new Promise(resolve => { server.close(() => resolve()); }));
        const browser = net.connect((server.address() as AddressInfo).port, '127.0.0.1');
        browser.write('GET /ws/terminal?workspaceId=a%26b HTTP/1.1\r\nHost: x\r\nOrigin: http://localhost\r\nX-Forwarded-For: 10.0.0.1\r\n'
            + 'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: key\r\n\r\nearly');
        let got = '';
        browser.on('data', chunk => {
            got += chunk;
            if (got.endsWith('hello')) {browser.write(' bye');}
        });
        await new Promise(resolve => { browser.on('close', resolve); browser.on('error', () => {}); });
        return got;
    }

    it('joins the browser\'s socket to the front\'s, both ways', async () => {
        const front = http.createServer();
        let asked: http.IncomingMessage | undefined;
        let sent = '';
        front.on('upgrade', (req, socket, head) => {
            asked = req;
            sent += head;
            socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: yes\r\n\r\nhello');
            socket.on('data', chunk => {
                sent += chunk;
                if (sent.endsWith('bye')) {socket.end();}
            });
        });
        await new Promise<void>(resolve => front.listen(0, '127.0.0.1', resolve));
        closers.push(() => new Promise(resolve => { front.close(() => resolve()); }));
        const got = await handOver(new InternalChannelClient({ port: (front.address() as AddressInfo).port, secret: SECRET }));
        expect(got).toMatch(/^HTTP\/1\.1 101 .*sec-websocket-accept: yes\r\n\r\nhello$/s);
        expect(sent).toBe('early bye');
        expect(asked?.url).toBe('/__coc_internal/v1/terminal?workspaceId=a%26b');
        expect(asked?.headers).toMatchObject({ 'x-coc-front': SECRET, 'sec-websocket-key': 'key' });
        // The front refuses what was forwarded, and Node has checked the origin.
        expect(asked?.headers).not.toHaveProperty('x-forwarded-for');
        expect(asked?.headers).not.toHaveProperty('origin');
    });

    it('ends the browser\'s socket when the front refuses or is not there', async () => {
        const front = await fakeFront((_, res) => json(res, 401, {}));
        closers.push(front.close);
        expect(await handOver(new InternalChannelClient({ port: front.port, secret: SECRET }))).toBe('');
        expect(await handOver(new InternalChannelClient({ port: await closedPort(), secret: SECRET }))).toBe('');
        expect(await handOver(new InternalChannelClient(undefined))).toBe('');
    });
});

describe('InternalChannelClient when the front is not there', () => {
    it('fails with unavailable when no channel is configured', async () => {
        expect(internalChannel().configured).toBe(false);
        const error = await failure(internalChannel().call('comments', 'read'));
        expect(error.code).toBe('unavailable');
        expect(error.status).toBeUndefined();
    });

    it('fails fast with unavailable when nothing listens', async () => {
        configureInternalChannel({ port: await closedPort(), secret: SECRET });
        const started = Date.now();
        const error = await failure(internalChannel().ping());
        expect(error.code).toBe('unavailable');
        expect(error.message).not.toContain(SECRET);
        expect(Date.now() - started).toBeLessThan(5_000);
    });

    it('fails with unavailable when the front does not answer in time', async () => {
        const front = await fakeFront(() => undefined);
        closers.push(front.close);
        const error = await failure(new InternalChannelClient({ port: front.port, secret: SECRET, timeoutMs: 200 }).ping());
        expect(error.code).toBe('unavailable');
        expect(error.message).toMatch(/did not answer within 200 ms/);
    });
});

const binary = findCocServerBinary();
const fixture = path.join(__dirname, 'fixtures', 'internal-channel', 'child.cjs');
const why = binary ? undefined : 'no coc-server binary (npm run build:native -w packages/coc-native)';

/** A plain GET on the front's public port. */
function get(port: number, urlPath: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: urlPath, agent: false }, res => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { body += chunk; });
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        }).on('error', reject);
    });
}

describe('InternalChannelClient.gone', () => {
    it('holds one call open and resolves when the front goes away', async () => {
        const urls: Array<string | undefined> = [];
        const front = await fakeFront(seen => { urls.push(seen.url); });
        let gone = false;
        const watched = new InternalChannelClient({ port: front.port, secret: SECRET }).gone().then(() => { gone = true; });
        await expect.poll(() => urls).toEqual(['/__coc_internal/v1/hold']);
        expect(front.seen.secret).toBe(SECRET);
        expect(gone).toBe(false);
        await front.close();
        await watched;
    });

    it('holds again when only the connection broke', async () => {
        let holds = 0;
        const front = await fakeFront((seen, res) => {
            if (seen.url?.endsWith('/ping')) {
                json(res, 200, { result: {} });
            } else if (++holds === 1) {
                res.destroy();
            }
        });
        let gone = false;
        const watched = new InternalChannelClient({ port: front.port, secret: SECRET }).gone().then(() => { gone = true; });
        await expect.poll(() => holds, { timeout: 10_000 }).toBe(2);
        expect(gone).toBe(false);
        await front.close();
        await watched;
    }, 20_000);

    it('rejects when the front answers instead of holding', async () => {
        const front = await fakeFront((_, res) => json(res, 404, { error: { code: 'not_found', message: 'unknown internal path' } }));
        closers.push(front.close);
        expect((await failure(new InternalChannelClient({ port: front.port, secret: SECRET }).gone())).code).toBe('protocol');
    });
});

describe('InternalChannelClient.stream', () => {
    function ndjson(res: http.ServerResponse, lines: unknown[], end = true): void {
        res.writeHead(200, { 'content-type': 'application/x-ndjson', 'x-coc-internal-version': '1' });
        for (const line of lines) {res.write(JSON.stringify(line) + '\n');}
        if (end) {res.end();}
    }

    it('hands over each line in order and resolves at the end', async () => {
        const front = await fakeFront((_, res) => ndjson(res, [{ n: 1 }, { n: 2, text: 'a\u2028b' }]));
        closers.push(front.close);
        const lines: unknown[] = [];
        await new InternalChannelClient({ port: front.port, secret: SECRET }).stream('codex_turns', 'run', { a: 1 }, line => lines.push(line));
        expect(lines).toEqual([{ n: 1 }, { n: 2, text: 'a\u2028b' }]);
        expect(front.seen).toMatchObject({ method: 'POST', url: '/__coc_internal/v1/store/codex_turns/run', secret: SECRET, body: '{"a":1}' });
    });

    it('maps a refusal before the stream to its code', async () => {
        const front = await fakeFront((_, res) => json(res, 400, { error: { code: 'invalid_argument', message: '`run` is required' } }));
        closers.push(front.close);
        const error = await failure(new InternalChannelClient({ port: front.port, secret: SECRET }).stream('codex_turns', 'run', {}, () => undefined));
        expect(error.code).toBe('invalid_argument');
        expect(error.message).toBe('coc-server: `run` is required');
    });

    it('fails with unavailable when the front goes away mid-stream, and closes the call on abort', async () => {
        let open: http.ServerResponse | undefined;
        let closed = false;
        const front = await fakeFront((_, res) => { open = res; res.on('close', () => { closed = true; }); ndjson(res, [{ n: 1 }], false); });
        closers.push(front.close);
        const client = new InternalChannelClient({ port: front.port, secret: SECRET });
        const lines: unknown[] = [];
        const going = client.stream('codex_turns', 'run', {}, line => lines.push(line));
        while (lines.length === 0) {await new Promise(resolve => setTimeout(resolve, 5));}
        open!.destroy();
        expect((await failure(going)).code).toBe('unavailable');

        const stop = new AbortController();
        const stopped = client.stream('codex_turns', 'run', {}, () => stop.abort(), stop.signal);
        expect((await failure(stopped)).code).toBe('unavailable');
        while (!closed) {await new Promise(resolve => setTimeout(resolve, 5));}
    });

    it('sends nothing for a call that is already aborted, and leaves no error behind', async () => {
        const front = await fakeFront((_, res) => ndjson(res, [{ n: 1 }], false));
        closers.push(front.close);
        const client = new InternalChannelClient({ port: front.port, secret: SECRET });
        const lines: unknown[] = [];
        const error = await failure(client.stream('codex_turns', 'run', {}, line => lines.push(line), AbortSignal.abort()));
        expect(error.code).toBe('unavailable');
        // An error of the request without a listener would end the process here.
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(lines).toEqual([]);
    });

    it('fails with unavailable when no channel is configured', async () => {
        expect((await failure(internalChannel().stream('codex_turns', 'run', {}, () => undefined))).code).toBe('unavailable');
    });
});

describe.skipIf(why !== undefined)(`the real coc-server${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: ChildProcess | undefined;
    let publicPort = 0;
    let exited: Promise<number | null>;

    beforeEach(async () => {
        expect(fs.existsSync(fixture)).toBe(true);
        front = spawn(binary!, ['--port', '0', '--node', process.execPath, '--entry', fixture], {
            stdio: ['ignore', 'ignore', 'pipe'],
            // The tests ask the stand-in child on paths that are web pages here.
            env: { ...process.env, COC_STORE_OWNER_WEB_PAGES: 'node' },
        });
        exited = new Promise(resolve => front!.on('exit', code => resolve(code)));
        let stderr = '';
        publicPort = await new Promise<number>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`coc-server did not get ready:\n${stderr}`)), 30_000);
            front!.stderr!.setEncoding('utf8');
            front!.stderr!.on('data', (chunk: string) => {
                stderr += chunk;
                const port = /listening on http:\/\/[^\s]+:(\d+)/.exec(stderr)?.[1];
                if (port && stderr.includes('[coc-server] ready')) {
                    clearTimeout(timer);
                    resolve(Number(port));
                }
            });
        });
    }, 60_000);

    afterEach(() => {
        if (front && front.exitCode === null) {front.kill('SIGKILL');}
    });

    it('answers ping with the secret, refuses without it, serves no store yet, and is unavailable once gone', async () => {
        const { body } = await get(publicPort, '/front');
        const { secret, internalPort } = JSON.parse(body) as { secret: string; internalPort: number };
        expect(internalPort).toBeGreaterThan(0);
        expect(internalPort).not.toBe(publicPort);

        configureInternalChannel({ port: internalPort, secret });
        await expect(internalChannel().ping()).resolves.toMatchObject({ protocol: INTERNAL_PROTOCOL_VERSION, server: 'coc-server' });
        expect((await failure(internalChannel().call('notes_index', 'search', {}))).code).toBe('not_found');

        const wrong = new InternalChannelClient({ port: internalPort, secret: 'f'.repeat(secret.length) });
        const refused = await failure(wrong.ping());
        expect(refused.code).toBe('unauthenticated');
        expect(refused.status).toBe(401);

        // The child exits, coc-server with it; the channel goes away.
        expect((await get(publicPort, '/exit')).status).toBe(200);
        expect(await exited).toBe(0);
        expect((await failure(internalChannel().ping())).code).toBe('unavailable');
    }, 60_000);

    it('is seen to be gone when it is killed', async () => {
        const { pid, secret, internalPort } = JSON.parse((await get(publicPort, '/front')).body) as { pid: number; secret: string; internalPort: number };
        let gone = false;
        const watched = new InternalChannelClient({ port: internalPort, secret }).gone().then(() => { gone = true; });
        try {
            await new Promise(resolve => setTimeout(resolve, 500));
            expect(gone).toBe(false);
            front!.kill('SIGKILL');
            await watched;
        } finally {
            // The stand-in child does not watch the front; only Linux stops it.
            try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
        }
    }, 30_000);
});
