import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import { internalChannel } from '@plusplusoneplusplus/coc-native';
import { FRONT_HEADER, clientAddress, isLoopbackAddress, setFrontSecret, takeFrontConfig } from '../../src/server/front';
import { createFrontEventHandler } from '../../src/server/front-events';
import { ServerChangeFeed } from '../../src/server/rpc/change-feed';
import { changesFrontRegistration } from '../../src/server/rpc/changes-front';
import { fromTailnet, installTailnetGate } from '../../src/server/phone-gate';
import { isLoopbackRequest } from '../../src/server/mcp/mcp-routes';

const SECRET = 'a'.repeat(64);

function req(remoteAddress: string | undefined, headers: http.IncomingHttpHeaders = {}): http.IncomingMessage {
    return { socket: { remoteAddress }, headers } as unknown as http.IncomingMessage;
}

/** A request as the front sends it: its secret, and the client last in X-Forwarded-For. */
function viaFront(client: string, headers: http.IncomingHttpHeaders = {}): http.IncomingMessage {
    return req('127.0.0.1', { host: '127.0.0.1:4000', [FRONT_HEADER]: SECRET, 'x-forwarded-for': client, ...headers });
}

afterEach(() => setFrontSecret(undefined));

describe('takeFrontConfig', () => {
    it('answers the public address and removes every front variable from the environment', () => {
        const env: NodeJS.ProcessEnv = { COC_FRONT_SECRET: SECRET, COC_FRONT_HOST: '0.0.0.0', COC_FRONT_PORT: '4000', OTHER: 'x' };
        expect(takeFrontConfig(env)).toEqual({ host: '0.0.0.0', port: 4000 });
        expect(env).toEqual({ OTHER: 'x' });
        expect(clientAddress(viaFront('192.168.1.9'))).toBe('192.168.1.9');
    });

    it('is undefined, and trusts nothing, without a front', () => {
        expect(takeFrontConfig({ COC_FRONT_HOST: '0.0.0.0', COC_FRONT_PORT: '4000' })).toBeUndefined();
        expect(clientAddress(viaFront('192.168.1.9'))).toBe('127.0.0.1');
    });

    it('ignores an unusable port', () => {
        expect(takeFrontConfig({ COC_FRONT_SECRET: SECRET, COC_FRONT_HOST: 'h', COC_FRONT_PORT: 'x' })).toBeUndefined();
    });

    it('points the internal channel at the front and removes its port from the environment', async () => {
        const env: NodeJS.ProcessEnv = { COC_FRONT_SECRET: SECRET, COC_FRONT_HOST: 'h', COC_FRONT_PORT: '4000', COC_FRONT_INTERNAL_PORT: '4999' };
        takeFrontConfig(env);
        expect(env).toEqual({});
        expect(internalChannel().configured).toBe(true);

        takeFrontConfig({ COC_FRONT_INTERNAL_PORT: '4999' });
        expect(internalChannel().configured).toBe(false);
        await expect(internalChannel().ping()).rejects.toMatchObject({ code: 'unavailable' });
        takeFrontConfig({ COC_FRONT_SECRET: SECRET, COC_FRONT_INTERNAL_PORT: 'x' });
        expect(internalChannel().configured).toBe(false);
    });
});

describe('clientAddress', () => {
    it('is the peer when no front is configured', () => {
        expect(clientAddress(req('10.0.0.2', { 'x-forwarded-for': '127.0.0.1' }))).toBe('10.0.0.2');
        expect(clientAddress(req('127.0.0.1', { 'x-forwarded-for': '100.64.0.9', [FRONT_HEADER]: SECRET }))).toBe('127.0.0.1');
    });

    it('is the last X-Forwarded-For entry when the secret matches', () => {
        setFrontSecret(SECRET);
        expect(clientAddress(viaFront('100.64.0.9'))).toBe('100.64.0.9');
        // Entries the client claimed sit left of the one the front saw.
        expect(clientAddress(viaFront('127.0.0.1, 192.168.1.9'))).toBe('192.168.1.9');
        expect(clientAddress(viaFront('::1'))).toBe('::1');
    });

    it('is the peer when the secret is missing or wrong', () => {
        setFrontSecret(SECRET);
        expect(clientAddress(req('127.0.0.1', { 'x-forwarded-for': '100.64.0.9' }))).toBe('127.0.0.1');
        expect(clientAddress(req('127.0.0.1', { 'x-forwarded-for': '100.64.0.9', [FRONT_HEADER]: 'b'.repeat(64) }))).toBe('127.0.0.1');
        expect(clientAddress(req('127.0.0.1', { 'x-forwarded-for': '100.64.0.9', [FRONT_HEADER]: SECRET.slice(1) }))).toBe('127.0.0.1');
        expect(clientAddress(req('127.0.0.1', { 'x-forwarded-for': '100.64.0.9', [FRONT_HEADER]: [SECRET, SECRET] }))).toBe('127.0.0.1');
    });

    it('never believes a header on a connection that is not loopback, even with the secret', () => {
        // The tailnet listener: a phone that somehow learned the secret.
        setFrontSecret(SECRET);
        expect(clientAddress(req('100.64.0.9', { 'x-forwarded-for': '127.0.0.1', [FRONT_HEADER]: SECRET }))).toBe('100.64.0.9');
    });

    it('falls back to the peer when the front sent no address', () => {
        setFrontSecret(SECRET);
        expect(clientAddress(req('127.0.0.1', { [FRONT_HEADER]: SECRET }))).toBe('127.0.0.1');
    });
});

describe('isLoopbackAddress', () => {
    it.each([
        ['127.0.0.1', true], ['127.9.8.7', true], ['::1', true], ['::ffff:127.0.0.1', true], ['::FFFF:127.0.0.1', true],
        ['192.168.1.5', false], ['100.64.0.1', false], ['::ffff:10.0.0.1', false], [undefined, false], ['', false],
    ])('%s → %s', (address, expected) => {
        expect(isLoopbackAddress(address)).toBe(expected);
    });
});

describe('local-only checks behind the front', () => {
    it('the MCP loopback check refuses a remote client the front forwarded', () => {
        setFrontSecret(SECRET);
        expect(isLoopbackRequest(viaFront('127.0.0.1'))).toBe(true);
        expect(isLoopbackRequest(viaFront('192.168.1.9'))).toBe(false);
        // A direct local client keeps working, header or not.
        expect(isLoopbackRequest(req('127.0.0.1', { host: '127.0.0.1:4000' }))).toBe(true);
    });

    it('the phone gate sees a tailnet client the front forwarded', () => {
        setFrontSecret(SECRET);
        const isTailnet = (address: string) => address.startsWith('100.');
        expect(fromTailnet(viaFront('100.64.0.9'), isTailnet)).toBe(true);
        expect(fromTailnet(viaFront('127.0.0.1'), isTailnet)).toBe(false);
        // A local process cannot claim a tailnet address without the secret, nor
        // escape the gate by claiming loopback from a tailnet connection.
        expect(fromTailnet(req('127.0.0.1', { 'x-forwarded-for': '100.64.0.9' }), isTailnet)).toBe(false);
        expect(fromTailnet(req('100.64.0.9', { 'x-forwarded-for': '127.0.0.1', [FRONT_HEADER]: SECRET }), isTailnet)).toBe(true);
    });

    it('gates a forwarded tailnet client on a real server, and passes forged headers to the gate only as the peer', async () => {
        setFrontSecret(SECRET);
        const server = http.createServer((_req, res) => { res.writeHead(200); res.end('dashboard'); });
        installTailnetGate(server, () => 'unauthenticated', address => address.startsWith('100.'));
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
        try {
            expect((await fetch(url, { headers: { [FRONT_HEADER]: SECRET, 'x-forwarded-for': '100.64.0.9' } })).status).toBe(401);
            expect((await fetch(url, { headers: { [FRONT_HEADER]: SECRET, 'x-forwarded-for': '192.168.1.9' } })).status).toBe(200);
            expect((await fetch(url, { headers: { [FRONT_HEADER]: 'guess', 'x-forwarded-for': '100.64.0.9' } })).status).toBe(200);
        } finally {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });
});

describe('events and queries from the front', () => {
    it('reach the handler only from the front itself, and only by a known name', async () => {
        setFrontSecret(SECRET);
        const events: unknown[] = [];
        const handle = createFrontEventHandler([
            { events: { 'page-comments-changed': { fields: ['workspaceId', 'processId'], handle: event => { events.push(event); } } } },
            { events: { 'schedule-changed': { fields: ['workspaceId', 'scheduleId'], handle: async event => { await Promise.resolve(); events.push(event); } } } },
            { events: { 'accounts-changed': { fields: [], handle: event => { events.push(event); } } } },
            { events: { 'repo-files-changed': { fields: ['repoId'], handle: async event => { await Promise.resolve(); events.push(event); } } } },
            { events: {
                'teams-chats-event': { fields: ['event'], handle: event => { events.push(event); } },
                'teams-region-found': { fields: ['region'], handle: event => { events.push(event); } },
            } },
            { queries: {
                'account-context': async ({ root }) => typeof root === 'string' ? { of: root } : undefined,
                'github-token-store': async () => ({}),
                'github-repos': async () => [],
            } },
            { queries: { 'schedule-context': async body => body.repoId === 'broken' ? Promise.reject(new Error('no')) : body.repoId ? { asked: body.repoId } : undefined } },
            { queries: { 'project-clones': async () => ({ hostname: 'pc', clones: {} }) } },
            { queries: { 'data-dir': async () => ({ dataDir: '/data' }) } },
            { queries: { 'pull-request-scope': async ({ repoId }) => typeof repoId === 'string' ? { of: repoId } : undefined } },
        ]);
        const server = http.createServer((req, res) => { if (!handle(req, res)) { res.writeHead(418).end(); } });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/__coc_internal/v1/`;
        const event = JSON.stringify({ workspaceId: 'w', processId: 'p' });
        const send = async (name: string, headers: Record<string, string>, init: RequestInit = { method: 'POST', body: event }) => {
            const res = await fetch(`${base}${name.includes('/') ? '' : 'event/'}${name}`, { ...init, headers });
            return [res.status, res.headers.get('x-coc-internal-version'), await res.json()];
        };
        const own = { [FRONT_HEADER]: SECRET };
        const refused = (status: number, code: string) => [status, '1', { error: { code, message: expect.any(String) } }];
        try {
            // A client's request the front proxied has the secret too, and names the client.
            expect(await send('page-comments-changed', { ...own, 'x-forwarded-for': '127.0.0.1' })).toEqual(refused(401, 'unauthenticated'));
            expect(await send('page-comments-changed', {})).toEqual(refused(401, 'unauthenticated'));
            expect(await send('page-comments-changed', { [FRONT_HEADER]: 'b'.repeat(64) })).toEqual(refused(401, 'unauthenticated'));
            expect(await send('toString', own)).toEqual(refused(404, 'not_found'));
            expect(await send('page-comments-changed', own, { method: 'GET' })).toEqual(refused(405, 'method_not_allowed'));
            for (const body of ['', 'null', '{}', '{"workspaceId":"w"}', '{"workspaceId":1,"processId":"x"}', `"${'x'.repeat(1_100_000)}"`]) {
                expect(await send('page-comments-changed', own, { method: 'POST', body })).toEqual(refused(400, 'invalid_argument'));
            }
            expect(events).toEqual([]);
            expect(await send('page-comments-changed', own)).toEqual([200, '1', { result: null }]);
            expect(events).toEqual([{ workspaceId: 'w', processId: 'p' }]);
            // An event is answered once its handler is done.
            expect(await send('schedule-changed', own, { method: 'POST', body: '{"workspaceId":"w","scheduleId":"s"}' })).toEqual([200, '1', { result: null }]);
            expect(events.at(-1)).toEqual({ workspaceId: 'w', scheduleId: 's' });
            expect(await send('accounts-changed', own, { method: 'POST', body: '{}' })).toEqual([200, '1', { result: null }]);
            expect(events.at(-1)).toEqual({});
            expect(await send('repo-files-changed', own, { method: 'POST', body: '{}' })).toEqual(refused(400, 'invalid_argument'));
            expect(await send('repo-files-changed', own, { method: 'POST', body: '{"repoId":"r"}' })).toEqual([200, '1', { result: null }]);
            expect(events.at(-1)).toEqual({ repoId: 'r' });

            const ask = (headers: Record<string, string>, body: string, name = 'schedule-context') => send(`query/${name}`, headers, { method: 'POST', body });
            expect(await ask({}, '{"repoId":"r"}')).toEqual(refused(401, 'unauthenticated'));
            expect(await ask({ ...own, 'x-forwarded-for': '127.0.0.1' }, '{"repoId":"r"}')).toEqual(refused(401, 'unauthenticated'));
            expect(await ask(own, '{}', 'schedule-changed')).toEqual(refused(404, 'not_found'));
            for (const body of ['', 'null', '{}']) {expect(await ask(own, body)).toEqual(refused(400, 'invalid_argument'));}
            expect(await ask(own, '{"repoId":"broken"}')).toEqual(refused(500, 'internal'));
            expect(await ask(own, '{"repoId":"r"}')).toEqual([200, '1', { result: { asked: 'r' } }]);
            expect(await ask(own, '{"root":"/r"}', 'account-context')).toEqual([200, '1', { result: { of: '/r' } }]);
            expect(await ask(own, '{"repoId":"r"}', 'pull-request-scope')).toEqual([200, '1', { result: { of: 'r' } }]);
            expect(await ask(own, '{}', 'data-dir')).toEqual([200, '1', { result: { dataDir: '/data' } }]);
            expect((await fetch(new URL('/other', base))).status).toBe(418);
        } finally {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });

    it('refuses to start with a name registered twice', () => {
        const query = async () => ({});
        const event = { fields: [], handle: () => {} };
        expect(() => createFrontEventHandler([{ queries: { 'data-dir': query } }, { queries: { 'data-dir': query } }]))
            .toThrow('the front query `data-dir` is registered twice');
        expect(() => createFrontEventHandler([{ events: { 'git-changed': event } }, { events: { 'git-changed': event } }]))
            .toThrow('the front event `git-changed` is registered twice');
        // An event and a query are apart.
        expect(() => createFrontEventHandler([{ events: { 'data-dir': event }, queries: { 'data-dir': query } }])).not.toThrow();
    });

    it('streams lines to the front until it hangs up', async () => {
        takeFrontConfig({ COC_FRONT_SECRET: SECRET, COC_FRONT_HOST: '127.0.0.1', COC_FRONT_PORT: '4000' });
        const feed = new ServerChangeFeed();
        const handle = createFrontEventHandler([
            changesFrontRegistration(feed),
            { streams: { picky: () => undefined, broken: () => { throw new Error('no'); } } },
        ]);
        const server = http.createServer((req, res) => { if (!handle(req, res)) { res.writeHead(418).end(); } });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const open = (name: string, headers: Record<string, string> = { [FRONT_HEADER]: SECRET }, signal?: AbortSignal) =>
            fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/__coc_internal/v1/stream/${name}`, { method: 'POST', body: '{}', headers, signal });
        try {
            for (const [name, status] of [['none', 404], ['picky', 400], ['broken', 500]] as const) {expect((await open(name)).status).toBe(status);}
            expect((await open('changes', {})).status).toBe(401);

            const hangUp = new AbortController();
            const res = await open('changes', undefined, hangUp.signal);
            expect([res.status, res.headers.get('content-type'), res.headers.get('x-coc-internal-version')]).toEqual([200, 'application/x-ndjson', '1']);
            const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
            const line = async () => {
                let text = '';
                while (!text.endsWith('\n')) {text += (await reader.read()).value;}
                return JSON.parse(text);
            };
            // The headers mean that it listens; signals of one turn come together.
            feed.notifyItems('chats', 'w', ['c1']);
            feed.notify('projects');
            expect(await line()).toEqual([{ topic: 'chats', workspaceId: 'w', ids: ['c1'] }, { topic: 'projects' }]);
            feed.notifyIn('w', 'git');
            expect(await line()).toEqual([{ topic: 'git', workspaceId: 'w' }]);

            const unlistened = new Promise<void>(resolve => {
                const listeners = (feed as unknown as { listeners: Set<unknown> }).listeners;
                const timer = setInterval(() => { if (listeners.size === 0) {clearInterval(timer); resolve();} }, 5);
            });
            hangUp.abort();
            await unlistened;
        } finally {
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        }
        const stream = () => () => {};
        expect(() => createFrontEventHandler([{ streams: { changes: stream } }, { streams: { changes: stream } }])).toThrow('the front stream `changes` is registered twice');
    });
});
