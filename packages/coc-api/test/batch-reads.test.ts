import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createConnectRouter } from '@connectrpc/connect';
import { create, fromJsonString } from '@bufbuild/protobuf';
import {
    BatchReadSchema, GetServerResponseSchema, ListChatsResponseSchema, MAX_BATCH_READS, ServerService,
    createCocClient, createCocTransport, runBatchReads, type BatchReadsResponse,
} from '../src';
import { startMockCocServer, type MockCocServer } from '../src/mock';
import { ChatService } from '../src/gen/coc/v1/chat_pb';

describe('ServerService.BatchReads', () => {
    let server: MockCocServer;
    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });

    async function batch(reads: Array<{ method: string; requestJson?: string }>): Promise<BatchReadsResponse[]> {
        const client = createCocClient(ServerService, createCocTransport({ baseUrl: server.url }));
        const results: BatchReadsResponse[] = [];
        for await (const res of client.batchReads({ reads })) {results.push(res);}
        return results.sort((a, b) => a.index - b.index);
    }

    it('answers each read as if it had been called alone', async () => {
        const chats = createCocClient(ChatService, createCocTransport({ baseUrl: server.url }));
        const alone = await chats.listChats({ pageSize: 5 });
        const results = await batch([
            { method: 'coc.v1.ServerService/GetServer', requestJson: '{}' },
            { method: 'coc.v1.ChatService/ListChats', requestJson: JSON.stringify({ pageSize: 5 }) },
            { method: 'coc.v1.ServerService/GetServer' },
        ]);
        expect(results.map(r => r.index)).toEqual([0, 1, 2]);
        expect(results.every(r => r.errorCode === '')).toBe(true);
        expect(fromJsonString(GetServerResponseSchema, results[0].responseJson).server?.name).toBe('Mock CoC');
        const listed = fromJsonString(ListChatsResponseSchema, results[1].responseJson);
        expect(listed.chats.map(c => c.id)).toEqual(alone.chats.map(c => c.id));
        expect(fromJsonString(GetServerResponseSchema, results[2].responseJson).server?.name).toBe('Mock CoC');
    });

    it('fails only the bad reads: writes, streams, unknown methods and bad JSON', async () => {
        const results = await batch([
            { method: 'coc.v1.ChatService/DeleteChat', requestJson: '{"id":"x"}' },
            { method: 'coc.v1.ServerService/WatchLogs' },
            { method: 'coc.v1.NopeService/GetNope' },
            { method: 'coc.v1.ServerService/GetServer', requestJson: '{not json' },
            { method: 'coc.v1.ServerService/BatchReads' },
            { method: 'coc.v1.ChatService/GetChat', requestJson: '{"id":"no-such-chat"}' },
            { method: 'coc.v1.ServerService/GetServer' },
        ]);
        expect(results.map(r => r.errorCode)).toEqual([
            'invalid_argument', 'invalid_argument', 'unimplemented', 'invalid_argument', 'invalid_argument', 'not_found', '',
        ]);
        expect(results[5].errorMessage).not.toBe('');
        expect(results[6].responseJson).toContain('Mock CoC');
    });

    it('streams fast reads before slow ones and refuses oversized batches', async () => {
        const router = createConnectRouter();
        let release!: () => void;
        const slow = new Promise<void>(resolve => { release = resolve; });
        router.service(ServerService, {
            async getServer() { await slow; return {}; },
            async listDevices() { return {}; },
        });
        const reads = [
            create(BatchReadSchema, { method: 'coc.v1.ServerService/GetServer' }),
            create(BatchReadSchema, { method: 'coc.v1.ServerService/ListDevices' }),
        ];
        const order: number[] = [];
        const run = (async () => {
            for await (const res of runBatchReads(router, reads, { signal: new AbortController().signal })) {
                order.push(res.index);
                if (res.index === 1) {release();}
            }
        })();
        await run;
        expect(order).toEqual([1, 0]);

        const many = Array.from({ length: MAX_BATCH_READS + 1 }, () => reads[1]);
        await expect((async () => {
            for await (const _ of runBatchReads(router, many, { signal: new AbortController().signal })) { /* drain */ }
        })()).rejects.toMatchObject({ rawMessage: expect.stringContaining('at most') });
    });

    it('passes the batch call\'s headers to each read and reports each read to onRead', async () => {
        const router = createConnectRouter();
        let seen = '';
        router.service(ServerService, {
            async getServer(_req, ctx) { seen = ctx.requestHeader.get('authorization') ?? ''; return {}; },
        });
        const started: string[] = [];
        let ended = 0;
        for await (const _ of runBatchReads(router, [create(BatchReadSchema, { method: 'coc.v1.ServerService/GetServer' })], {
            signal: new AbortController().signal,
            header: new Headers({ authorization: 'Bearer t', 'content-type': 'application/connect+json' }),
            onRead: method => { started.push(method); return () => { ended++; }; },
        })) { /* drain */ }
        expect(seen).toBe('Bearer t');
        expect(started).toEqual(['coc.v1.ServerService/GetServer']);
        expect(ended).toBe(1);
    });
});
