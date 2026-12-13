import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import {
    GetServerResponseSchema, RPC_PATH_PREFIX, ServerService, createCocClient, createCocTransport,
} from '../src';

describe('createCocTransport', () => {
    let server: http.Server;
    let origin: string;
    const seen: string[] = [];

    beforeAll(async () => {
        const adapter = connectNodeAdapter({
            requestPathPrefix: RPC_PATH_PREFIX,
            routes: router => router.service(ServerService, {
                getServer: () => create(GetServerResponseSchema, { server: { name: 'box', version: '1.0.0', identity: 'x' } }),
            }),
        });
        server = http.createServer((req, res) => {
            seen.push(`${req.method} ${req.url} ${req.headers['content-type']}`);
            adapter(req, res);
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

    it('calls /rpc/<service>/<method> with the JSON format', async () => {
        seen.length = 0;
        const client = createCocClient(ServerService, createCocTransport({ baseUrl: origin }));
        const res = await client.getServer({});
        expect(res.server?.name).toBe('box');
        expect(seen).toEqual(['POST /rpc/coc.v1.ServerService/GetServer application/json']);
    });

    it('tolerates a trailing slash on the base URL', async () => {
        const client = createCocClient(ServerService, createCocTransport({ baseUrl: `${origin}/` }));
        expect((await client.getServer({})).server?.version).toBe('1.0.0');
    });

    it('uses a custom fetch when given', async () => {
        const calls: string[] = [];
        const fetchSpy: typeof fetch = (input, init) => {
            calls.push(String(input));
            return fetch(input, init);
        };
        const client = createCocClient(ServerService, createCocTransport({ baseUrl: origin, fetch: fetchSpy }));
        await client.getServer({});
        expect(calls).toEqual([`${origin}/rpc/coc.v1.ServerService/GetServer`]);
    });
});
