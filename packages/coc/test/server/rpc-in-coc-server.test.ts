/** Calls of a service that only coc-server answers, on a server they reached all the same. */

import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { CommentService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { InternalChannelError } from '@plusplusoneplusplus/coc-native';

const channel = vi.hoisted(() => ({ configured: true, call: vi.fn() }));
vi.mock('@plusplusoneplusplus/coc-native', async original => ({ ...await original<object>(), internalChannel: () => channel }));

import { registerInCocServer } from '../../src/server/rpc/in-coc-server';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';

let server: http.Server;
const client = () => createCocClient(CommentService, createCocTransport({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
const refusal = (call: Promise<unknown>) => call.then(() => { throw new Error('not refused'); }, (error: ConnectError) => error);

beforeEach(async () => {
    channel.configured = true;
    channel.call.mockReset();
    const handle = createRpcHandler(router => registerInCocServer(router, CommentService, 'Comments need'));
    server = http.createServer((req, res) => { if (!handle(req, res)) { res.writeHead(404); res.end(); } });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
});
afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
});

it('passes the request and the answer on', async () => {
    channel.call.mockResolvedValue({ message: '{"comments":[{"id":"c","data":{"z":1,"a":null}}]}' });
    const { comments } = await client().listComments({ target: { repoId: 'ws', kind: 'file', key: 'a.md' } });
    expect(comments).toMatchObject([{ id: 'c', data: { z: 1, a: null } }]);
    const [store, op, { method, message }] = channel.call.mock.calls[0];
    expect([store, op, method]).toEqual(['rpc', 'call', 'coc.v1.CommentService/ListComments']);
    expect(JSON.parse(message)).toEqual({ target: { repoId: 'ws', kind: 'file', key: 'a.md' } });
});

it('passes a refusal on with its code and headers', async () => {
    channel.call.mockResolvedValue({ error: '{"code":"not_found","message":"Comment not found"}', headers: { 'coc-error-code': 'GONE' } });
    const error = await refusal(client().getComment({ id: 'x' }));
    expect(error).toMatchObject({ code: Code.NotFound, rawMessage: 'Comment not found' });
    expect(error.metadata.get('coc-error-code')).toBe('GONE');
});

it('says when coc-server is not there', async () => {
    channel.call.mockRejectedValue(new InternalChannelError('unavailable', 'coc-server is not answering'));
    expect(await refusal(client().getComment({ id: 'x' }))).toMatchObject({ code: Code.Unavailable, rawMessage: 'coc-server is not answering' });
    channel.configured = false;
    expect(await refusal(client().getComment({ id: 'x' }))).toMatchObject({ code: Code.FailedPrecondition, rawMessage: expect.stringMatching(/^Comments need CoC's Rust server/) });
});
