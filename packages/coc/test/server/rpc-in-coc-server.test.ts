/** Calls and live updates that only coc-server answers, on a server they reached all the same. */

import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Code, ConnectError, createClient, createRouterTransport } from '@connectrpc/connect';
import { create } from '@bufbuild/protobuf';
import { CommentService, ServerService, WatchRequestSchema, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { InternalChannelError } from '@plusplusoneplusplus/coc-native';

const channel = vi.hoisted(() => ({ configured: true, call: vi.fn(), stream: vi.fn() }));
vi.mock('@plusplusoneplusplus/coc-native', async original => ({ ...await original<object>(), internalChannel: () => channel }));

import { registerInCocServer, watchInCocServer } from '../../src/server/rpc/in-coc-server';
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

it('answers kept methods and streams here', async () => {
    channel.call.mockResolvedValue({ message: '{"server":{"name":"box"}}' });
    const transport = createRouterTransport(router => registerInCocServer(router, ServerService, 'The server page needs', {
        listDevices: async () => ({ devices: [{ id: 'phone' }] }),
        async *batchReads() { yield { index: 7 }; },
        async *watchLogs() { yield {}; },
    }));
    const api = createClient(ServerService, transport);
    expect((await api.listDevices({})).devices).toMatchObject([{ id: 'phone' }]);
    for await (const { index } of api.batchReads({})) {expect(index).toBe(7);}
    expect(channel.call).not.toHaveBeenCalled();
    expect((await api.getServer({})).server?.name).toBe('box');
    expect(() => createRouterTransport(router => registerInCocServer(router, ServerService, 'The server page needs'))).toThrow('is a stream, which cannot be passed on');
});

describe('live updates', () => {
    const request = create(WatchRequestSchema, { subscriptions: [{ id: 'c', target: { case: 'chats', value: {} } }] });
    type Line = { message: string } | { end: string };
    /** coc-server sends `lines`, then ends the stream as `ends` does. */
    const answers = (lines: Line[], ends: (signal: AbortSignal) => Promise<void> = async () => {}) => {
        channel.stream.mockImplementation(async (_store: string, _op: string, _body: unknown, onLine: (line: Line) => void, signal: AbortSignal) => {
            lines.forEach(onLine);
            await ends(signal);
        });
    };
    async function read(signal = new AbortController().signal, each: () => void = () => {}): Promise<{ got: unknown[]; error?: ConnectError }> {
        const got: unknown[] = [];
        try {
            for await (const { subscriptionId, event } of watchInCocServer(request, signal)) {
                got.push([subscriptionId, event.case, event.value]);
                each();
            }
            return { got };
        } catch (error) {
            return { got, error: ConnectError.from(error) };
        }
    }
    const heartbeat = { message: '{"heartbeat":true}' };
    beforeEach(() => { channel.stream.mockReset(); });

    it('passes the request and each update on, up to the end', async () => {
        answers([heartbeat, { message: '{"subscriptionId":"c","removedChatId":"x"}' }, { end: '{}' }, heartbeat]);
        expect(await read()).toEqual({ got: [['', 'heartbeat', true], ['c', 'removedChatId', 'x']] });
        const [store, op, { method, message }] = channel.stream.mock.calls[0];
        expect([store, op, method]).toEqual(['rpc', 'watch', 'coc.v1.EventService/Watch']);
        expect(JSON.parse(message)).toEqual({ subscriptions: [{ id: 'c', chats: {} }] });
    });

    it('passes a refusal on, and says when coc-server goes away', async () => {
        answers([heartbeat, { end: '{"error":{"code":"invalid_argument","message":"Too many"}}' }]);
        expect(await read()).toMatchObject({ got: [['', 'heartbeat', true]], error: { code: Code.InvalidArgument, rawMessage: 'Too many' } });
        answers([heartbeat]);
        expect(await read()).toMatchObject({ got: [['', 'heartbeat', true]], error: { code: Code.Unavailable } });
        answers([], async () => { throw new InternalChannelError('unavailable', 'coc-server is not answering'); });
        expect(await read()).toMatchObject({ got: [], error: { code: Code.Unavailable, rawMessage: 'coc-server is not answering' } });
    });

    it('stops reading once the client has gone', async () => {
        let stopped = false;
        answers([heartbeat], signal => new Promise(resolve => signal.addEventListener('abort', () => { stopped = true; resolve(); })));
        const client = new AbortController();
        expect(await read(client.signal, () => client.abort())).toEqual({ got: [['', 'heartbeat', true]] });
        expect(stopped).toBe(true);
    });

    it('needs coc-server', async () => {
        channel.configured = false;
        expect(await read()).toMatchObject({ got: [], error: { code: Code.FailedPrecondition, rawMessage: expect.stringMatching(/^Live updates need CoC's Rust server/) } });
        expect(channel.stream).not.toHaveBeenCalled();
    });
});
