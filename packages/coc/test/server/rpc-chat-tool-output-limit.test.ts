/**
 * A chat with a 1 MB tool output: a capped history read answers small and leaves the whole output out of both
 * `Message.turn` and the message parts; reading one turn without the cap gives the whole output back.
 */
import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChatService, MessageView, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import type { AIProcess, ConversationTurn, ProcessStore } from '@plusplusoneplusplus/forge';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerChatService } from '../../src/server/rpc/chat-service';
import { createChatReadOps } from '../../src/server/processes/chat-read-ops';

const MB = 1024 * 1024;
const CAP = 16 * 1024;
const at = (minute: number) => new Date(Date.UTC(2026, 11, 14, 10, minute));
const BIG = 'line of shell output\n'.repeat(Math.ceil(MB / 21));

function turns(): ConversationTurn[] {
    const call = (id: string, name: string, result: string) => ({
        id, name, status: 'completed' as const, startTime: at(1), endTime: at(2), args: { command: 'cat big.log' }, result,
    });
    const shell = call('c1', 'bash', BIG);
    const done = call('c2', 'task_complete', BIG);
    return [
        { turnIndex: 0, role: 'user', content: 'run it', timestamp: at(0), timeline: [], images: ['data:image/png;base64,AAAA'] },
        {
            turnIndex: 1, role: 'assistant', content: 'done', timestamp: at(1),
            timeline: [{ type: 'tool-complete', timestamp: at(2), toolCall: shell }, { type: 'tool-complete', timestamp: at(2), toolCall: done }],
            toolCalls: [shell, done],
        },
    ] as ConversationTurn[];
}

describe('ChatService history reads with a tool output limit', () => {
    let server: http.Server;
    let chat: ReturnType<typeof createCocClient<typeof ChatService>>;
    let historyReads = 0;

    beforeAll(async () => {
        const row = { id: 'p1', type: 'chat', promptPreview: 'run it', status: 'completed', startTime: at(0), metadata: { workspaceId: 'ws' } } as unknown as AIProcess;
        const all = turns();
        const store = {
            getProcess: async () => ({ ...row, conversationTurns: all }),
            getProcessInfo: async () => row,
            getProcessHistory: async (_id: string, _ws: string | undefined, options: { limit?: number; beforeTurnIndex?: number } = {}) => {
                historyReads++;
                const before = all.filter(t => options.beforeTurnIndex === undefined || t.turnIndex < options.beforeTurnIndex);
                const page = options.limit ? before.slice(-options.limit) : before;
                return { process: { ...row, conversationTurns: page }, page: { turns: page, oldestTurnIndex: page[0]?.turnIndex ?? null, hasMore: page.length < before.length, totalTurns: all.length, historyRevision: 1 } };
            },
        } as unknown as ProcessStore;
        const reads = createChatReadOps({ store });
        const handler = createRpcHandler(router => { registerChatService(router, { dataDir: '/nonexistent', store, searchWarmupMs: -1, reads }); });
        server = http.createServer((req, res) => { if (!handler(req, res)) {res.writeHead(404).end();} });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        chat = createCocClient(ChatService, createCocTransport({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
    });

    afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

    const limits = { toolOutputMaxBytes: CAP, keepToolNames: ['task_complete'], omitAttachmentData: true };
    const bytesOf = (page: unknown) => JSON.stringify(page, (_k, v) => typeof v === 'bigint' ? Number(v) : v).length;

    it('answers a 1 MB output with a small page, cut in the turn and in the parts', async () => {
        const full = await chat.listMessages({ chatId: 'p1', pageSize: 30, view: MessageView.FULL });
        const capped = await chat.listMessages({ chatId: 'p1', pageSize: 30, view: MessageView.FULL, ...limits });
        expect(bytesOf(full)).toBeGreaterThan(2 * MB);
        // The shell output's three copies (turn, timeline, part) are cut; only the kept tool's copies of 1 MB remain.
        expect(bytesOf(capped)).toBeLessThan(bytesOf(full) - 2.5 * MB);
        const assistant = capped.messages.find(m => m.turn?.turnIndex === 1)!;
        const [shell, kept] = assistant.turn!.toolCalls;
        expect(shell.result).toHaveLength(CAP);
        expect(assistant.turn!.timeline.map(e => e.kind.case === 'tool' ? e.kind.value.call?.result?.length : 0)).toEqual([CAP, BIG.length]);
        expect(shell.args).toBeDefined();
        // A kept tool stays whole.
        expect(kept.result).toBe(BIG);
        const partOutputs = assistant.parts.flatMap(p => p.kind.case === 'toolCall' ? [p.kind.value.name, p.kind.value.output.length] : []);
        expect(partOutputs).toEqual(['bash', CAP, 'task_complete', BIG.length]);
    });

    it('leaves attachment bytes out when asked', async () => {
        const capped = await chat.listMessages({ chatId: 'p1', pageSize: 30, view: MessageView.FULL, ...limits });
        const user = capped.messages.find(m => m.turn?.turnIndex === 0)!;
        // The bytes stay in turn.images, which is what the dashboard reads; the attachment copy is dropped.
        expect(user.attachments).toHaveLength(1);
        expect(user.attachments[0].data).toHaveLength(0);
        expect(user.turn!.images).toEqual(['data:image/png;base64,AAAA']);
    });

    it('reads one turn whole with the page token, once per call', async () => {
        const before = historyReads;
        const page = await chat.listMessages({ chatId: 'p1', pageSize: 1, pageToken: '2', view: MessageView.FULL, omitAttachmentData: true });
        expect(historyReads - before).toBe(1);
        expect(page.messages).toHaveLength(1);
        expect(page.messages[0].turn!.turnIndex).toBe(1);
        expect(page.messages[0].turn!.toolCalls[0].result).toBe(BIG);
    });
});
