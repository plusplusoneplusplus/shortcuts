/**
 * ChatService.WatchChat with `activity` (and Events.Watch on top of it) sends
 * the same events, with the same data, as the old SSE stream
 * `GET /api/processes/:id/stream`, because both run streamChatActivity.
 */

import * as http from 'http';
import type { AddressInfo } from 'net';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { create } from '@bufbuild/protobuf';
import { createCocClient, createCocTransport, EventService, WatchChatRequestSchema } from '@plusplusoneplusplus/coc-api';
import type { WatchChatResponse } from '@plusplusoneplusplus/coc-api';
import type { ConversationTurn, ProcessOutputEvent } from '@plusplusoneplusplus/forge';
import { handleProcessStream } from '../../src/server/streaming/sse-handler';
import { createChatActivityWatch } from '../../src/server/rpc/chat-activity';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerChatService } from '../../src/server/rpc/chat-service';
import { createEventService } from '@plusplusoneplusplus/coc-api';
import { createMockProcessStore, createProcessFixture, type MockProcessStore } from '../helpers/mock-process-store';
import { parseSSEFrames } from '../helpers/sse-test-utils';

const turn = (role: 'user' | 'assistant', content: string, turnIndex: number, streaming?: boolean): ConversationTurn => ({
    role, content, turnIndex, timestamp: new Date('2026-12-14T10:00:00Z'), timeline: [], ...(streaming !== undefined ? { streaming } : {}),
});

function sse(store: MockProcessStore, id: string, query = '') {
    const req = new PassThrough();
    (req as unknown as { url: string }).url = `/api/processes/${id}/stream${query}`;
    const chunks: string[] = [];
    const res = { writeHead: vi.fn(), flushHeaders: vi.fn(), write: (c: string) => { chunks.push(c); return true; }, end: vi.fn(), setHeader: vi.fn() };
    void handleProcessStream(req as never, res as never, id, store);
    return { frames: () => parseSSEFrames(chunks).map(f => ({ kind: f.event, data: f.data })), close: () => req.emit('close') };
}

async function collect(gen: AsyncGenerator<WatchChatResponse>, count = Infinity): Promise<{ kind: string; data: unknown }[]> {
    const out: { kind: string; data: unknown }[] = [];
    for await (const res of gen) {
        if (res.event.case === 'activity') {out.push({ kind: res.event.value.kind, data: res.event.value.data });}
        if (out.length >= count) {break;}
    }
    return out;
}

describe('chat activity over RPC', () => {
    let store: MockProcessStore;
    let callbacks: ((e: ProcessOutputEvent) => void)[];

    beforeEach(() => {
        store = createMockProcessStore();
        callbacks = [];
        store.onProcessOutput.mockImplementation((_id: string, cb: (e: ProcessOutputEvent) => void) => {
            callbacks.push(cb);
            return () => { callbacks = callbacks.filter(c => c !== cb); };
        });
    });

    it('a finished chat sends the snapshot, status and done, then ends, like the SSE stream', async () => {
        store.processes.set('p1', createProcessFixture({
            id: 'p1', status: 'completed', result: 'ok',
            conversationTurns: [turn('user', 'hi', 0), turn('assistant', 'hello', 1)],
        }));
        const watch = createChatActivityWatch({ store });
        const events = await collect(watch(create(WatchChatRequestSchema, { chatId: 'p1', activity: true }), new AbortController().signal));
        expect(events.map(e => e.kind)).toEqual(['conversation-snapshot', 'status', 'done']);
        const s = sse(store, 'p1');
        await vi.waitFor(() => expect(s.frames().length).toBe(3));
        expect(events).toEqual(s.frames());
    });

    it('a running chat relays live events until it completes', async () => {
        store.processes.set('p2', createProcessFixture({
            id: 'p2', status: 'running', conversationTurns: [turn('user', 'go', 0), turn('assistant', '', 1, true)],
        }));
        const watch = createChatActivityWatch({ store });
        const pending = collect(watch(create(WatchChatRequestSchema, { chatId: 'p2', activity: true }), new AbortController().signal));
        await vi.waitFor(() => expect(callbacks.length).toBe(1));
        callbacks[0]({ type: 'chunk', content: 'tok' } as ProcessOutputEvent);
        callbacks[0]({ type: 'tool-start', turnIndex: 1, toolCallId: 't1', toolName: 'bash', parameters: { command: 'ls' } } as ProcessOutputEvent);
        callbacks[0]({ type: 'complete', status: 'completed', duration: '1s' } as ProcessOutputEvent);
        const events = await pending;
        expect(events.map(e => e.kind)).toEqual(['conversation-snapshot', 'heartbeat', 'chunk', 'tool-start', 'status', 'done']);
        expect(events[2].data).toEqual({ content: 'tok' });
        expect(events[3].data).toEqual({ turnIndex: 1, toolCallId: 't1', toolName: 'bash', parameters: { command: 'ls' } });
        expect(callbacks).toHaveLength(0);
    });

    it('stopping the stream unsubscribes from the chat', async () => {
        store.processes.set('p3', createProcessFixture({ id: 'p3', status: 'running', conversationTurns: [] }));
        const abort = new AbortController();
        const gen = createChatActivityWatch({ store })(create(WatchChatRequestSchema, { chatId: 'p3', activity: true }), abort.signal);
        const first = await gen.next();
        expect(first.value?.event.case).toBe('activity');
        expect(callbacks).toHaveLength(1);
        abort.abort();
        await gen.return(undefined);
        expect(callbacks).toHaveLength(0);
    });

    it('a missing chat is not_found', async () => {
        const gen = createChatActivityWatch({ store })(create(WatchChatRequestSchema, { chatId: 'nope', activity: true }), new AbortController().signal);
        await expect(gen.next()).rejects.toSatisfy((e: unknown) => e instanceof ConnectError && e.code === Code.NotFound);
    });

    it('warm_only sends the warm status of a finished chat', async () => {
        store.processes.set('p4', createProcessFixture({ id: 'p4', status: 'completed', conversationTurns: [] }));
        const events = await collect(createChatActivityWatch({ store })(
            create(WatchChatRequestSchema, { chatId: 'p4', activity: true, warmOnly: true, warmProvider: 'copilot' }), new AbortController().signal), 2);
        expect(events.map(e => e.kind)).toEqual(['warm_status', 'heartbeat']);
    });

    describe('through Events.Watch', () => {
        let server: http.Server;
        afterEach(async () => { await new Promise(r => server.close(r)); });

        it('tags each activity event with the subscription', async () => {
            store.processes.set('p5', createProcessFixture({ id: 'p5', status: 'completed', conversationTurns: [turn('user', 'q', 0)] }));
            const handler = createRpcHandler(router => {
                const chat = registerChatService(router, {
                    dataDir: '/nonexistent', store, getLocalBaseUrl: () => 'http://127.0.0.1:1', searchWarmupMs: -1,
                    activity: createChatActivityWatch({ store }),
                });
                router.service(EventService, createEventService({ watchChat: chat.watchChat }));
            });
            server = http.createServer((req, res) => { if (!handler(req, res)) {res.writeHead(404).end();} });
            await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
            const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
            const client = createCocClient(EventService, createCocTransport({ baseUrl: base }));
            const kinds: string[] = [];
            for await (const res of client.watch({ subscriptions: [{ id: 's1', target: { case: 'chat', value: { chatId: 'p5', activity: true } } }] })) {
                if (res.event.case === 'activity') {
                    expect(res.subscriptionId).toBe('s1');
                    kinds.push(res.event.value.kind);
                }
                if (res.event.case === 'ended') {break;}
            }
            expect(kinds).toEqual(['conversation-snapshot', 'status', 'done']);
        });
    });
});
