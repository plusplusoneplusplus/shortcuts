/**
 * Chat reads over ChatService answer the same data as the old
 * `/api/processes` read routes: the coc-api facade rebuilds each REST answer
 * from the RPC answer, and these tests compare it with what the shared read
 * ops (which the REST routes still return) give for the same store.
 */

import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Code } from '@connectrpc/connect';
import { ChatService, MessageView, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createChatReadsFacade } from '../helpers/chat-reads-facade';
import type { AIProcess, ConversationTurn, ProcessFilter, ProcessIndexEntry, ProcessStore } from '@plusplusoneplusplus/forge';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerChatService } from '../../src/server/rpc/chat-service';
import { createChatReadOps } from '../../src/server/processes/chat-read-ops';

const REPO = 'ws-repo-1';
const at = (minute: number) => new Date(Date.UTC(2026, 11, 14, 10, minute));

function richTurns(): ConversationTurn[] {
    const call = {
        id: 'call-1', name: 'bash', status: 'running' as const, startTime: at(1), args: { command: 'ls', nested: { a: [1, 2] } },
        permissionRequest: { kind: 'shell', timestamp: at(1), resource: 'ls' },
    };
    const done = { ...call, status: 'completed' as const, endTime: at(2), result: 'a.ts\nb.ts', progressMessage: undefined,
        permissionResult: { approved: true, timestamp: at(1) }, approvalOutcome: 'approve-once' as const };
    return [
        {
            turnIndex: 0, role: 'user', content: '<coc-chat-mode>ask</coc-chat-mode>\nList files', timestamp: at(0), timeline: [],
            images: ['data:image/png;base64,AAAA'], mode: 'ask', model: 'gpt-x', provider: 'copilot', segmentId: 'seg-1',
            chatModeContext: '<coc-chat-mode>ask</coc-chat-mode>', optimisticId: 'opt-1', sdkEventId: 'evt-1',
            turnSource: { source: 'cron', cronId: 'c1' },
        },
        {
            turnIndex: 1, role: 'assistant', content: 'Here they are.', timestamp: at(1),
            timeline: [
                { type: 'content', timestamp: at(1), content: 'Here ' },
                { type: 'tool-start', timestamp: at(1), toolCall: call },
                { type: 'tool-complete', timestamp: at(2), toolCall: done },
                { type: 'steering', timestamp: at(2), steeringId: 's1', contentOffset: 5, timelineIndex: 2, eventOffset: 1 },
                { type: 'compaction', timestamp: at(2), compaction: { id: 'k1', phase: 'completed', trigger: 'threshold', tokensBefore: 1000, tokensAfter: 200 } },
                { type: 'goal-check', timestamp: at(3), goalCheck: { id: 'goal-1', round: 1, phase: 'met', reason: 'done' } },
                { type: 'content', timestamp: at(3), content: 'they are.' },
            ],
            toolCalls: [done],
            suggestions: ['Show more'],
            tokenUsage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 1, cacheWriteTokens: 0, totalTokens: 15, turnCount: 1, duration: 1200, displayedUsdCost: 0.01, displayedUsdCostSource: 'estimated', costBreakdown: { inputUsd: 0.005, cachedInputUsd: 0, cacheWriteUsd: 0, outputUsd: 0.005 } },
            interrupted: true, interruptionReason: 'Stopped by user', pinnedAt: at(5), archived: true,
        },
        { turnIndex: 2, role: 'assistant', content: 'Compacted.', timestamp: at(4), timeline: [], displayOnly: true, compactionSummary: 'summary' },
    ] as ConversationTurn[];
}

describe('ChatService full reads match the old process read routes', () => {
    const processes = new Map<string, AIProcess>();
    const turns = new Map<string, ConversationTurn[]>();
    let server: http.Server;
    let facade: ReturnType<typeof createChatReadsFacade>;
    let reads: ReturnType<typeof createChatReadOps>;
    let chatClient: ReturnType<typeof createCocClient<typeof ChatService>>;
    /** Workspaces each read-state load asked for. */
    const seenMapLoads: string[] = [];

    function entryOf(p: AIProcess): ProcessIndexEntry {
        return {
            id: p.id, workspaceId: String(p.metadata?.workspaceId ?? ''), status: p.status, type: p.type, startTime: p.startTime.toISOString(),
            endTime: p.endTime?.toISOString(), promptPreview: p.promptPreview, title: p.title, customTitle: p.customTitle, error: p.error,
            parentProcessId: p.parentProcessId, lastMessagePreview: p.lastMessagePreview, pinnedAt: p.pinnedAt, archived: p.archived,
            lastEventAt: p.lastEventAt?.toISOString(), activityAt: (p.lastEventAt ?? p.startTime).toISOString(),
            lastReplyPreview: 'Here they are.', liveStatus: 'Listing', mode: 'ask', sessionCategory: 'chat', folderId: 'f1', pendingAskUserCount: 1,
            duration: 60_000, resolution: { resolved: true, at: at(9).toISOString() },
            compaction: { state: 'completed', priorStatus: 'completed', startedAt: at(4).toISOString(), completedAt: at(5).toISOString(), tokensRemoved: 800 },
        };
    }

    const matches = (p: AIProcess, f: ProcessFilter = {}) => (!f.workspaceId || p.metadata?.workspaceId === f.workspaceId)
        && (!f.status || (Array.isArray(f.status) ? f.status : [f.status]).includes(p.status))
        && (!f.type || p.type === f.type) && (!f.parentProcessId || p.parentProcessId === f.parentProcessId)
        && (f.archived === undefined || !!p.archived === f.archived);

    const store = {
        getProcess: async (id: string) => processes.get(id),
        getProcessHistory: async (id: string, workspaceId: string | undefined, options: { limit?: number; beforeTurnIndex?: number } = {}) => {
            const process = processes.get(id);
            if (!process || (workspaceId && process.metadata?.workspaceId !== workspaceId)) {return undefined;}
            const all = (turns.get(id) ?? []).filter(t => options.beforeTurnIndex === undefined || t.turnIndex < options.beforeTurnIndex);
            const page = options.limit ? all.slice(-options.limit) : all;
            // The real store returns the process with only the page's turns.
            return { process: { ...process, conversationTurns: page }, page: { turns: page, oldestTurnIndex: page[0]?.turnIndex ?? null, hasMore: page.length < all.length, totalTurns: all.length, historyRevision: 7 } };
        },
        getProcessSummaries: async (filter: ProcessFilter = {}) => {
            const all = [...processes.values()].filter(p => matches(p, filter)).map(entryOf);
            return { entries: filter.limit === 0 ? [] : all.slice(filter.offset ?? 0, (filter.offset ?? 0) + (filter.limit ?? all.length)), total: all.length };
        },
        getAllProcesses: async (filter: ProcessFilter = {}) => [...processes.values()].filter(p => matches(p, filter))
            .slice(filter.offset ?? 0, (filter.offset ?? 0) + (filter.limit ?? 1000)),
        getProcessCount: async () => processes.size,
        searchConversations: async (q: string) => ({
            results: [{ processId: 'p1', turnIndex: 1, role: 'assistant', snippet: `Here <mark>${q}</mark>`, rank: -2.5, processTitle: 'Listing files',
                promptPreview: 'List files', processStatus: 'completed', processType: 'chat', workspaceId: REPO, startTime: at(0).toISOString() }],
            total: 1,
        }),
        getWorkspaces: async () => [{ id: REPO }],
        getSeenMap: (workspaceId: string) => {
            seenMapLoads.push(workspaceId);
            return workspaceId === REPO ? { p1: at(5).toISOString() } : {};
        },
    } as unknown as ProcessStore;

    beforeAll(async () => {
        processes.set('p1', {
            id: 'p1', type: 'chat', promptPreview: 'List files', fullPrompt: 'List files please', status: 'completed', startTime: at(0), endTime: at(5),
            result: 'done', title: 'Listing files', customTitle: 'My chat', lastMessagePreview: 'they are.', lastEventAt: at(5), pinnedAt: at(6).toISOString(),
            sdkSessionId: 'sdk-1', backend: 'copilot-sdk', workingDirectory: '/repo', tokenLimit: 1000, currentTokens: 400,
            cumulativeTokenUsage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 1, cacheWriteTokens: 0, totalTokens: 15, turnCount: 1 },
            activeProviderSession: { provider: 'copilot', sessionId: 'sdk-1', segmentId: 'seg-1', firstTurnIndex: 0, boundAt: at(0).toISOString() },
            pendingMessages: [{ id: 'm1', content: 'later', createdAt: at(4).toISOString() }],
            pendingAskUser: [{ batchId: 'b', questionId: 'q1', question: 'Go?', type: 'yes-no', turnIndex: 1 }],
            groupMetadata: { kind: 'x' }, structuredResult: '{"a":1}',
            metadata: { workspaceId: REPO, mode: 'ask', provider: 'copilot', nested: { deep: [1, 'two', null] } },
            conversationTurns: richTurns(),
        } as unknown as AIProcess);
        turns.set('p1', richTurns());
        processes.set('p2', {
            id: 'p2', type: 'chat', promptPreview: 'Child', fullPrompt: 'Child', status: 'running', startTime: at(2), parentProcessId: 'p1',
            metadata: { workspaceId: REPO },
        } as unknown as AIProcess);
        turns.set('p2', []);

        reads = createChatReadOps({ store });
        const handler = createRpcHandler(router => {
            registerChatService(router, { dataDir: '/nonexistent', store, searchWarmupMs: -1, reads });
        });
        server = http.createServer((req, res) => { if (!handler(req, res)) {res.writeHead(404).end();} });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        chatClient = createCocClient(ChatService, createCocTransport({ baseUrl }));
        facade = createChatReadsFacade(chatClient);
    });

    afterAll(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
    });

    const asJson = (value: unknown) => JSON.parse(JSON.stringify(value));

    it('get with a history page', async () => {
        const expected = asJson(await reads.get('p1', { workspaceId: REPO, history: { limit: 2 } }));
        const actual = await facade.get('p1', { workspace: REPO, turnsLimit: 2 });
        expect(actual).toEqual(expected);
        expect(actual.process.conversationTurns).toHaveLength(2);
        expect(actual.history).toEqual({ oldestTurnIndex: 1, hasMore: true, totalTurns: 3, historyRevision: 7 });
    });

    it('get with every turn', async () => {
        expect(await facade.get('p1')).toEqual(asJson(await reads.get('p1')));
    });

    it('get without the conversation, with children', async () => {
        const expected = asJson(await reads.get('p1', { exclude: ['conversation'], includeChildren: true }));
        const actual = await facade.get('p1', { exclude: 'conversation', include: 'children' });
        expect(actual).toEqual(expected);
        expect(actual.children.map(c => c.id)).toEqual(['p2']);
    });

    it('a missing chat is not found', async () => {
        await expect(facade.get('nope')).rejects.toThrow(/not found/);
    });

    it.each([MessageView.UNSPECIFIED, MessageView.FULL])('scopes message pages to the requested workspace (view %i)', async view => {
        const history = vi.spyOn(store, 'getProcessHistory');
        try {
            const page = await chatClient.listMessages({ chatId: 'p1', workspaceId: REPO, view, pageSize: 2 });
            expect(page.messages.map(message => message.id)).toEqual(view === MessageView.FULL ? ['t1', 't2'] : ['t1']);
            expect(page.nextPageToken).toBe('1');
            const older = await chatClient.listMessages({ chatId: 'p1', workspaceId: REPO, view, pageSize: 1, pageToken: page.nextPageToken });
            expect(older.messages.map(message => message.id)).toEqual(['t0']);
            expect(history.mock.calls.every(([, workspaceId]) => workspaceId === REPO)).toBe(true);
            await expect(chatClient.listMessages({ chatId: 'p1', workspaceId: 'ws-other', view }))
                .rejects.toMatchObject({ code: Code.NotFound });
            expect((await chatClient.listMessages({ chatId: 'p1', view })).messages).toHaveLength(view === MessageView.FULL ? 3 : 2);
        } finally {
            history.mockRestore();
        }
    });

    it('listTurns pages older turns', async () => {
        expect(await facade.listTurns('p1', { beforeTurnIndex: 2, limit: 1 })).toEqual(asJson(await reads.turns('p1', undefined, { beforeTurnIndex: 2, limit: 1 })));
        expect(await facade.listTurns('p1', {})).toEqual(asJson(await reads.turns('p1', undefined, { limit: 200 })));
    });

    it('summaries across every workspace, filtered and paged', async () => {
        expect(await facade.summaries({ limit: 10 })).toEqual(asJson(await reads.summaries({ limit: 10 })));
        expect(await facade.summaries({ status: ['running'], workspace: REPO, limit: 5 }))
            .toEqual(asJson(await reads.summaries({ status: ['running'], workspaceId: REPO, limit: 5 })));
        const paged = await facade.summaries({ limit: 1, offset: 1 });
        expect(paged).toMatchObject({ total: 2, limit: 1, offset: 1 });
        expect(paged.summaries).toHaveLength(1);
    });

    it('an all-workspaces chat list loads each workspace read state once per page', async () => {
        seenMapLoads.length = 0;
        const res = await chatClient.listChats({ allWorkspaces: true, includeDetail: true, workspaceId: REPO, pageSize: 200 });
        expect(res.chats.map(c => c.id).sort()).toEqual(['p1', 'p2']);
        expect(seenMapLoads).toEqual([REPO]);
        // p1 was seen at its end time: read.
        expect(res.chats.find(c => c.id === 'p1')?.unread).toBe(false);
        expect(res.chats.find(c => c.id === 'p1')?.folderId).toBe('f1');
    });

    it('search returns every full-text hit', async () => {
        expect(await facade.search({ q: 'files', limit: 5 })).toEqual(asJson(await reads.search('files', { limit: 5 })));
        expect(await facade.search({ q: '  ' })).toMatchObject({ results: [], total: 0, query: '' });
    });

    it('list returns full processes without the conversation', async () => {
        const res = await facade.list({ workspace: REPO, limit: 10 });
        expect(res.total).toBe(2);
        expect(res.processes.map(p => p.id).sort()).toEqual(['p1', 'p2']);
        expect(res.processes.find(p => p.id === 'p1')).toEqual(asJson((await reads.get('p1', { exclude: ['conversation'] }))!.process));
    });
});

describe('chat reads without the conversation', () => {
    it('read only the chat row, never every turn', async () => {
        const info = { id: 'big', type: 'chat', promptPreview: 'p', status: 'completed', startTime: new Date(), metadata: { workspaceId: 'ws' } } as unknown as AIProcess;
        const full: string[] = [];
        const store = {
            getProcessInfo: async (id: string) => id === 'big' ? info : undefined,
            getProcess: async (id: string) => { full.push(id); return { ...info, conversationTurns: [] }; },
        } as unknown as ProcessStore;
        const reads = createChatReadOps({ store });
        expect((await reads.get('big', { exclude: ['conversation'], workspaceId: 'ws' }))?.process.id).toBe('big');
        expect(await reads.get('big', { exclude: ['conversation'], workspaceId: 'other' })).toBeUndefined();
        expect(full).toEqual([]);
        // The whole chat is still read when the conversation is wanted.
        await reads.get('big');
        expect(full).toEqual(['big']);
    });

    it('page history without the stored result unless the chat has no turns', async () => {
        const row = { id: 'c', type: 'chat', promptPreview: 'p', status: 'completed', startTime: new Date(), metadata: { workspaceId: 'ws' } } as unknown as AIProcess;
        const turn = { role: 'user', content: 'hi', timestamp: new Date(), turnIndex: 0, timeline: [] };
        const lights: Array<boolean | undefined> = [];
        const full: string[] = [];
        let turns = [turn];
        const store = {
            getProcessHistory: async (id: string, _ws: string | undefined, options: { light?: boolean } = {}) => {
                lights.push(options.light);
                return { process: { ...row, id }, page: { turns, oldestTurnIndex: turns.length ? 0 : null, hasMore: false, totalTurns: turns.length, historyRevision: 1 } };
            },
            getProcess: async (id: string) => { full.push(id); return { ...row, id, result: 'done', conversationTurns: [] }; },
        } as unknown as ProcessStore;
        const reads = createChatReadOps({ store });
        expect((await reads.get('c', { history: { limit: 20 } }))?.process.id).toBe('c');
        expect((await reads.turns('c', undefined, { limit: 20 }))?.turns.length).toBe(1);
        expect(lights).toEqual([true, true]);
        expect(full).toEqual([]);
        // No turns yet: the view falls back to the prompt and result, so read them.
        turns = [];
        expect((await reads.get('c', { history: { limit: 20 } }))?.process.result).toBe('done');
        expect(full).toEqual(['c']);
    });
});
