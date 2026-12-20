import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { ConnectError } from '@connectrpc/connect';
import { API_VERSION, ServerService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerServerService } from '../../src/server/rpc/server-service';
import { backgroundCommandsTracker } from '../../src/server/streaming/background-tasks-registry';

describe('Connect RPC: ServerService', () => {
    let server: http.Server | undefined;

    afterEach(async () => {
        await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve());
        server = undefined;
    });

    async function start(name = 'devbox') {
        const startedAt = new Date('2026-12-12T20:00:00Z');
        const handleRpc = createRpcHandler(router => registerServerService(router, {
            getName: () => name, version: '9.9.9', identity: 'id-123', startedAt,
        }));
        server = http.createServer((req, res) => {
            if (!handleRpc(req, res)) {
                res.writeHead(418);
                res.end('rest');
            }
        });
        await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
        const baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
        return { baseUrl, startedAt };
    }

    it('returns the server name, version, identity and start time', async () => {
        const { baseUrl, startedAt } = await start();
        const client = createCocClient(ServerService, createCocTransport({ baseUrl }));
        const { server: info } = await client.getServer({});
        expect(info?.name).toBe('devbox');
        expect(info?.version).toBe('9.9.9');
        expect(info?.identity).toBe('id-123');
        expect(timestampDate(info!.startedAt!).toISOString()).toBe(startedAt.toISOString());
        expect(info?.apiVersion).toBe(API_VERSION);
        expect(info?.usageLimitAutoRetry).toBe(true);
        expect(info?.runningBackgroundCommands).toBe(0);
    });

    it('counts the commands chats left running after their turns', async () => {
        backgroundCommandsTracker.set('chat-a', [{ id: 'sh1', pid: process.pid }, { id: 'sh2', pid: process.pid }]);
        try {
            const { baseUrl } = await start();
            const client = createCocClient(ServerService, createCocTransport({ baseUrl }));
            expect((await client.getServer({})).server?.runningBackgroundCommands).toBe(2);
        } finally {
            backgroundCommandsTracker.dispose();
        }
    });

    it('runs batched reads through the real handlers and refuses writes', async () => {
        const { baseUrl } = await start('batchbox');
        const client = createCocClient(ServerService, createCocTransport({ baseUrl }));
        const results = [];
        for await (const res of client.batchReads({ reads: [
            { method: 'coc.v1.ServerService/GetServer', requestJson: '{}' },
            { method: 'coc.v1.ServerService/RestartServer', requestJson: '{}' },
        ] })) {results.push(res);}
        results.sort((a, b) => a.index - b.index);
        expect(JSON.parse(results[0].responseJson).server.name).toBe('batchbox');
        expect(results[0].errorCode).toBe('');
        expect(results[1]).toMatchObject({ errorCode: 'invalid_argument', responseJson: '' });
        const { server: info } = await client.getServer({});
        expect(info?.methods).toContain('coc.v1.ServerService/BatchReads');
    });

    it('answers the dashboard feature flags, config revision and bind address', async () => {
        const handleRpc = createRpcHandler(router => registerServerService(router, {
            getName: () => 'devbox', version: '9.9.9', identity: 'id-123', startedAt: new Date(),
            runtime: () => ({ features: { serversEnabled: true, prewarmDebounceMs: 300 }, revision: 7 }),
            bindAddress: '0.0.0.0',
        }));
        server = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
        const client = createCocClient(ServerService, createCocTransport({ baseUrl: `http://127.0.0.1:${(server!.address() as AddressInfo).port}` }));
        const { server: info } = await client.getServer({});
        expect(info?.features).toEqual({ serversEnabled: true, prewarmDebounceMs: 300, batchReadsGzip: true });
        expect(info?.configRevision).toBe(7n);
        expect(info?.bindAddress).toBe('0.0.0.0');
    });

    it('lists only server capabilities as features without a runtime config', async () => {
        const { baseUrl } = await start();
        const { server: info } = await createCocClient(ServerService, createCocTransport({ baseUrl })).getServer({});
        // batchReadsGzip: CORS allows Connect-Accept-Encoding, so other origins may ask for gzip.
        expect(info?.features).toEqual({ batchReadsGzip: true });
        expect(info?.bindAddress).toBe('');
    });

    it('lists the RPC methods it serves, sorted', async () => {
        const { baseUrl } = await start();
        const client = createCocClient(ServerService, createCocTransport({ baseUrl }));
        const { server: info } = await client.getServer({});
        expect(info?.methods).toContain('coc.v1.ServerService/GetServer');
        expect(info?.methods).toEqual([...(info?.methods ?? [])].sort());
    });

    it('speaks plain Connect JSON over HTTP POST', async () => {
        const { baseUrl } = await start();
        const res = await fetch(`${baseUrl}/rpc/coc.v1.ServerService/GetServer`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
        });
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        const body = await res.json();
        expect(body.server).toMatchObject({ name: 'devbox', version: '9.9.9', identity: 'id-123' });
        expect(body.server.startedAt).toBe('2026-12-12T20:00:00Z');
    });

    it('leaves non-RPC paths to the REST router', async () => {
        const { baseUrl } = await start();
        const res = await fetch(`${baseUrl}/api/health`);
        expect(res.status).toBe(418);
        expect(await res.text()).toBe('rest');
        const rpcLookalike = await fetch(`${baseUrl}/rpcx/coc.v1.ServerService/GetServer`, { method: 'POST' });
        expect(rpcLookalike.status).toBe(418);
    });

    it('answers CORS preflight for loopback origins and allows the Connect headers', async () => {
        const { baseUrl } = await start();
        const res = await fetch(`${baseUrl}/rpc/coc.v1.ServerService/GetServer`, {
            method: 'OPTIONS',
            headers: { origin: 'http://127.0.0.1:5173', 'access-control-request-method': 'POST' },
        });
        expect(res.status).toBe(204);
        expect(res.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:5173');
        expect(res.headers.get('access-control-allow-headers')).toContain('Connect-Protocol-Version');
        // A batched read asks for gzipped answers; a page on another server must be allowed to.
        expect(res.headers.get('access-control-allow-headers')).toContain('Connect-Accept-Encoding');
    });

    it('does not reflect non-loopback origins', async () => {
        const { baseUrl } = await start();
        const res = await fetch(`${baseUrl}/rpc/coc.v1.ServerService/GetServer`, {
            method: 'POST', headers: { origin: 'http://evil.example', 'content-type': 'application/json' }, body: '{}',
        });
        expect(res.headers.get('access-control-allow-origin')).toBeNull();
    });

    it('answers unknown methods with a Connect error', async () => {
        const { baseUrl } = await start();
        const res = await fetch(`${baseUrl}/rpc/coc.v1.ServerService/Nope`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
        });
        expect(res.status).toBe(404);
    });

    it('surfaces transport failures as ConnectError', async () => {
        const client = createCocClient(ServerService, createCocTransport({ baseUrl: 'http://127.0.0.1:1' }));
        const err = await client.getServer({}).catch(e => e);
        expect(err).toBeInstanceOf(ConnectError);
    });

});
