import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CocClient } from '../../../src/react/api/coc-client';
import { chatReads } from '../../../src/react/api/chatReads';

// The real module: these tests check the ChatService calls it makes and the process JSON it answers.
vi.unmock('../../../src/react/api/chatReads');

const parse = (body: unknown) => JSON.parse(typeof body === 'string' ? body : body ? new TextDecoder().decode(body as Uint8Array) : '{}');
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
let fetchMock: ReturnType<typeof vi.fn>;
const urlOf = (u: unknown) => (typeof u === 'string' ? u : u instanceof URL ? u.href : (u as Request).url);
const calls = (method: string) => fetchMock.mock.calls.filter(c => urlOf(c[0]).endsWith(`.ChatService/${method}`)).map(c => parse((c[1] as RequestInit).body));

const chat = { id: 'c1', createdAt: '2026-12-15T10:00:00Z', detail: { workspaceId: 'ws', status: 'completed', type: 'chat', promptPreview: 'Hi', generatedTitle: 'Greeting' } };
const turn = (index: number, role: string, content: string) => ({ turn: { turnIndex: index, role, content, timestamp: '2026-12-15T10:00:00Z' } });

beforeEach(() => {
    fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = urlOf(input);
        const body = parse(init?.body);
        if (url.endsWith('/GetChat')) {
            if (body.id === 'missing') return json({ code: 'not_found', message: 'Chat not found' }, 404);
            return json({ chat });
        }
        if (url.endsWith('/ListMessages')) return json({ messages: [turn(0, 'user', 'Hi'), turn(1, 'assistant', 'Hello')], totalTurns: 2, oldestTurnIndex: 0 });
        if (url.endsWith('/ListChats')) return json({ chats: [chat], total: 1 });
        if (url.endsWith('/SearchChats')) return json({ results: [{ chat, turnIndex: 1, role: 'assistant', rawSnippet: 'Hel<mark>lo</mark>', rank: 1 }], total: 1 });
        return json({ code: 'unimplemented', message: url }, 501);
    });
});

afterEach(() => vi.restoreAllMocks());

const reads = () => chatReads(new CocClient({ baseUrl: 'http://server.test', fetch: fetchMock as unknown as typeof fetch }));

describe('chatReads on ChatService', () => {
    it('get: the process with its turns from GetChat + ListMessages', async () => {
        const res = await reads().get('c1', { workspace: 'ws', turnsLimit: 2 });
        expect(calls('GetChat')[0]).toMatchObject({ id: 'c1', workspaceId: 'ws', turnsLimit: 2 });
        expect(res.process).toMatchObject({ id: 'c1' });
        expect((res.process as { conversationTurns?: unknown[] }).conversationTurns).toHaveLength(2);
        expect(res.history).toMatchObject({ totalTurns: 2, oldestTurnIndex: 0, hasMore: false });
    });

    it("shows the time of a limit notice in the viewer's time zone, and leaves other messages alone", async () => {
        const tz = process.env.TZ;
        process.env.TZ = 'America/Phoenix';
        try {
            const text = 'Thread "Fix" hit its Claude usage limit and retries at 2026-12-21T09:07:00Z.';
            const reply = fetchMock.getMockImplementation()!;
            fetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => (urlOf(input).endsWith('/ListMessages')
                ? json({ messages: [{ turn: { ...turn(0, 'assistant', text).turn, displayOnly: true } }, turn(1, 'assistant', text)], totalTurns: 2, oldestTurnIndex: 0 })
                : reply(input, init)));
            const { process: chat } = await reads().get('c1', { workspace: 'ws', turnsLimit: 2 });
            const [notice, quoted] = (chat as { conversationTurns: { content: string }[] }).conversationTurns.map(t => t.content);
            expect(notice).toMatch(/^Thread "Fix" hit its Claude usage limit and retries at .*2:07\s?AM\.$/);
            expect(quoted).toBe(text);
        } finally {
            process.env.TZ = tz;
        }
    });

    it('get with conversation excluded reads the record view only', async () => {
        await reads().get('c1', { exclude: 'conversation' });
        expect(calls('GetChat')[0]).toMatchObject({ view: 'CHAT_VIEW_RECORD' });
        expect(calls('ListMessages')).toHaveLength(0);
    });

    it('a missing chat throws with status 404', async () => {
        await expect(reads().get('missing')).rejects.toMatchObject({ status: 404, message: 'Chat not found' });
    });

    it('summaries and search answer the summaries-index and search JSON', async () => {
        const page = await reads().summaries({ workspace: 'ws', status: 'running,queued', limit: 10 });
        expect(calls('ListChats')[0]).toMatchObject({ workspaceId: 'ws', statusIn: ['running', 'queued'], pageSize: 10, includeDetail: true });
        expect(page).toMatchObject({ total: 1, limit: 10, offset: 0, summaries: [{ id: 'c1', workspaceId: 'ws', title: 'Greeting', startTime: '2026-12-15T10:00:00.000Z' }] });
        const found = await reads().search({ q: ' hello ' });
        expect(calls('SearchChats')[0]).toMatchObject({ query: ' hello ', messagesOnly: true });
        expect(found).toMatchObject({ total: 1, query: ' hello ', results: [{ processId: 'c1', turnIndex: 1, snippet: 'Hel<mark>lo</mark>', processTitle: 'Greeting' }] });
        expect(await reads().search({ q: '  ' })).toMatchObject({ results: [], total: 0 });
    });

    it('findChats asks for one result a chat in every workspace: titles, then messages, then last messages', async () => {
        const reply = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => (urlOf(input).endsWith('/SearchChats')
            ? json({ results: [
                { chat: { id: 'old', title: 'Quarterly ledger cleanup', repoId: 'repo-1', createdAt: '2024-01-05T00:00:00Z' }, snippet: 'Quarterly ledger cleanup', highlights: [{ start: 10, length: 6 }] },
                { chat: { id: 'm', title: 'Other', projectId: 'group-p' }, messageId: 't1', snippet: 'the ledger', rawSnippet: 'the <mark>ledger</mark>', turnIndex: 1, role: 'assistant', rank: -2, highlights: [{ start: 4, length: 6 }] },
                { chat: { id: 'p', title: 'Elsewhere' }, snippet: '😀 last ledger', highlights: [{ start: 7, length: 6 }] },
            ] })
            : reply(input, init)));
        const found = await reads().findChats({ q: 'ledger', limit: 60 });
        expect(calls('SearchChats')[0]).toEqual({ query: 'ledger', limit: 60 });
        expect(found.results).toMatchObject([
            { processId: 'old', snippet: '', processTitle: 'Quarterly ledger cleanup', workspaceId: 'repo-1', startTime: '2024-01-05T00:00:00.000Z' },
            { processId: 'm', snippet: 'the <mark>ledger</mark>', turnIndex: 1, role: 'assistant', workspaceId: 'group-p' },
            { processId: 'p', snippet: '😀 last <mark>ledger</mark>', workspaceId: 'global-workspace-00', startTime: '' },
        ]);
        expect(await reads().findChats({ q: ' ' })).toEqual({ results: [] });
        expect(calls('SearchChats')).toHaveLength(1);
    });

    it('searchTitles asks the per-chat search inside one workspace and keeps only the chats whose title matched', async () => {
        fetchMock.mockImplementation(async (input: unknown) => (urlOf(input).endsWith('/SearchChats')
            ? json({ results: [
                { chat: { id: 't', title: 'Fix Unique3 export', state: 'CHAT_STATE_FAILED', createdAt: '2026-12-15T10:00:00Z' }, snippet: 'Fix Unique3 export' },
                { chat: { id: 'm', title: 'Other' }, messageId: 't1', snippet: 'about unique3', rawSnippet: 'about <mark>unique3</mark>', turnIndex: 1 },
                { chat: { id: 'p', title: 'Elsewhere' }, snippet: 'last Unique3' },
            ] })
            : json({}, 501)));
        const found = await reads().searchTitles({ q: 'Unique3', workspace: 'ws' });
        const asked = calls('SearchChats')[0];
        // The per-chat search's most: it has no offset to page the rest.
        expect(asked).toMatchObject({ query: 'Unique3', projectId: 'ws', limit: 100 });
        expect(asked.messagesOnly).toBeUndefined();
        expect(found).toEqual([{
            processId: 't', role: '', snippet: '', rank: 0, processTitle: 'Fix Unique3 export', promptPreview: '',
            processStatus: 'failed', processType: '', workspaceId: 'ws', startTime: '2026-12-15T10:00:00.000Z',
        }]);
        expect(await reads().searchTitles({ q: ' ', workspace: 'ws' })).toEqual([]);
        expect(calls('SearchChats')).toHaveLength(1);
    });

    it('searchWorkspaceChats asks the default per-chat search inside one workspace and answers summary rows', async () => {
        fetchMock.mockImplementation(async (input: unknown) => (urlOf(input).endsWith('/SearchChats')
            ? json({ results: [{ chat: { id: 'old1', title: 'Rename the widget', preview: 'p', state: 'CHAT_STATE_WORKING', createdAt: '2026-12-15T10:00:00Z' } }] })
            : json({}, 501)));
        const found = await reads().searchWorkspaceChats({ q: 'rename the widget', workspace: 'ws' });
        const asked = calls('SearchChats')[0];
        expect(asked).toMatchObject({ query: 'rename the widget', projectId: 'ws' });
        expect(asked.messagesOnly).toBeUndefined();
        expect(found.summaries).toMatchObject([{ id: 'old1', title: 'Rename the widget', workspaceId: 'ws', status: 'running' }]);
        expect(await reads().searchWorkspaceChats({ q: ' ', workspace: 'ws' })).toEqual({ summaries: [] });
    });

    it('listTurns pages older turns by turn index', async () => {
        const page = await reads().listTurns('c1', { beforeTurnIndex: 5, limit: 2 });
        expect(calls('ListMessages')[0]).toMatchObject({ chatId: 'c1', pageToken: '5', pageSize: 2 });
        expect(page.turns).toHaveLength(2);
    });

    it('history reads cut tool output and leave attachment bytes out; the full-history read does not', async () => {
        const limits = { toolOutputMaxBytes: 16384, omitAttachmentData: true };
        await reads().get('c1', { workspace: 'ws', turnsLimit: 2 });
        await reads().listTurns('c1', { beforeTurnIndex: 5, limit: 2 });
        await reads().pinnedTurns('c1');
        for (const call of calls('ListMessages')) {
            expect(call).toMatchObject(limits);
            expect(call.keepToolNames).toEqual(expect.arrayContaining(['ask_user', 'task_complete', 'write_artifact']));
        }
        fetchMock.mockClear();
        await reads().get('c1');
        expect(calls('ListMessages')[0]).not.toHaveProperty('toolOutputMaxBytes');
    });

    it('turn reads one turn whole: the token is the index plus one, with no cap', async () => {
        const res = await reads().turn('c1', 1);
        expect(calls('ListMessages')[0]).toMatchObject({ chatId: 'c1', pageSize: 1, pageToken: '2', omitAttachmentData: true });
        expect(calls('ListMessages')[0]).not.toHaveProperty('toolOutputMaxBytes');
        expect(res).toMatchObject({ turnIndex: 1, role: 'assistant' });
    });
});
