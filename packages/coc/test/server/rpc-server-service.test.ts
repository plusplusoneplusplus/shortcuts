import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { ConnectError } from '@connectrpc/connect';
import { ServerService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { createBatchReads } from '../../src/server/rpc/batch-reads';

describe('Connect RPC over HTTP', () => {
    let server: http.Server | undefined;

    afterEach(async () => {
        await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve());
        server = undefined;
    });

    async function start(name = 'devbox') {
        const handleRpc = createRpcHandler(router => router.service(ServerService, {
            getServer: () => ({ server: { name, startedAt: timestampFromDate(new Date('2026-12-12T20:00:00Z')) } }),
            restartServer: () => { throw new Error('a write'); },
            batchReads: createBatchReads(router),
        }));
        server = http.createServer((req, res) => {
            if (!handleRpc(req, res)) {
                res.writeHead(418);
                res.end('rest');
            }
        });
        await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
        const baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
        return { baseUrl };
    }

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
    });

    it('speaks plain Connect JSON over HTTP POST', async () => {
        const { baseUrl } = await start();
        const res = await fetch(`${baseUrl}/rpc/coc.v1.ServerService/GetServer`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.server).toMatchObject({ name: 'devbox' });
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
