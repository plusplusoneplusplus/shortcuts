import { describe, it, expect, vi, afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CocApiError, CocNetworkError } from '@plusplusoneplusplus/coc-client';
import { createChatToolsServer, type ChatToolsClient } from '../../../src/server/mcp/chat-tools';

function apiError(status: number, message = `HTTP ${status}`): CocApiError {
    return new CocApiError({ message, status, statusText: '', url: 'http://127.0.0.1:4000/api/x' });
}

function makeClient(overrides: Partial<{ [K in keyof ChatToolsClient]: Partial<ChatToolsClient[K]> }> = {}): ChatToolsClient {
    return {
        workspaces: { list: vi.fn(async () => ({ workspaces: [{ id: 'ws1', name: 'Repo', rootPath: '/repo', extra: 1 }] })), ...overrides.workspaces },
        queue: {
            enqueue: vi.fn(async () => ({ task: { id: 't1', status: 'queued' } })),
            getTask: vi.fn(async () => ({ task: { id: 't1', status: 'queued', displayName: 'Fix' } })),
            cancel: vi.fn(async () => ({})),
            ...overrides.queue,
        },
        processes: {
            list: vi.fn(async () => ({ processes: [], total: 0, limit: 20, offset: 0 })),
            get: vi.fn(async () => ({ process: proc('queue_t1', 'completed'), children: [], total: 1 })),
            listTurns: vi.fn(async () => ({ turns: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }], oldestTurnIndex: 0, hasMore: false, totalTurns: 2, historyRevision: 1 })),
            sendMessage: vi.fn(async () => ({ delivery: 'queued' })),
            search: vi.fn(async () => ({ results: [], total: 0, query: '', limit: 20, offset: 0 })),
            cancel: vi.fn(async () => ({ process: proc('p1', 'cancelled') })),
            ...overrides.processes,
        },
    } as unknown as ChatToolsClient;
}

function proc(id: string, status: string): any {
    return { id, status, promptPreview: 'Fix the bug', startTime: '2026-12-08T00:00:00.000Z', metadata: { workspaceId: 'ws1' } };
}

let client: Client | undefined;
afterEach(async () => { await client?.close(); client = undefined; });

async function connect(api: ChatToolsClient): Promise<Client> {
    const server = createChatToolsServer(api, { pollIntervalMs: 1 });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(clientTransport);
    return client;
}

async function call(api: ChatToolsClient, name: string, args: Record<string, unknown> = {}) {
    const c = await connect(api);
    const result = await c.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
    const text = result.content[0].text;
    return { isError: result.isError === true, text, json: result.isError ? undefined : JSON.parse(text) };
}

describe('CoC MCP chat tools', () => {
    it('lists the seven chat tools with read-only and destructive hints', async () => {
        const c = await connect(makeClient());
        const { tools } = await c.listTools();
        expect(tools.map(t => t.name).sort()).toEqual([
            'cancel_chat', 'get_chat', 'list_chats', 'list_workspaces', 'search_chats', 'send_chat_message', 'start_chat',
        ]);
        const byName = Object.fromEntries(tools.map(t => [t.name, t]));
        expect(byName.list_chats.annotations?.readOnlyHint).toBe(true);
        expect(byName.cancel_chat.annotations?.destructiveHint).toBe(true);
        expect(byName.start_chat.inputSchema.required).toEqual(expect.arrayContaining(['prompt', 'workspaceId']));
    });

    it('list_workspaces returns id, name and root path only', async () => {
        const { json } = await call(makeClient(), 'list_workspaces');
        expect(json).toEqual([{ id: 'ws1', name: 'Repo', rootPath: '/repo' }]);
    });

    it('start_chat enqueues a chat task and returns its chatId', async () => {
        const api = makeClient();
        const { json } = await call(api, 'start_chat', { prompt: 'Fix it', workspaceId: 'ws1', mode: 'ask', title: 'Fix', model: 'm1' });
        expect(json).toEqual({ chatId: 'queue_t1', status: 'queued' });
        expect(api.queue.enqueue).toHaveBeenCalledWith({
            type: 'chat',
            priority: 'normal',
            payload: { kind: 'chat', prompt: 'Fix it', mode: 'ask', workspaceId: 'ws1' },
            config: { model: 'm1' },
            displayName: 'Fix',
        });
        expect(api.workspaces.list).not.toHaveBeenCalled();
    });

    it('start_chat rejects a missing workspaceId', async () => {
        const c = await connect(makeClient());
        const result = await c.callTool({ name: 'start_chat', arguments: { prompt: 'x' } }) as { isError?: boolean };
        expect(result.isError).toBe(true);
    });

    it('list_chats maps processes to chat summaries', async () => {
        const api = makeClient({ processes: { list: vi.fn(async () => ({ processes: [proc('queue_t1', 'running')], total: 1, limit: 5, offset: 0 })) } });
        const { json } = await call(api, 'list_chats', { workspaceId: 'ws1', status: 'running', limit: 5 });
        expect(json).toEqual([{ chatId: 'queue_t1', title: 'Fix the bug', status: 'running', workspaceId: 'ws1', startTime: '2026-12-08T00:00:00.000Z' }]);
        expect(api.processes.list).toHaveBeenCalledWith({ workspace: 'ws1', status: 'running', limit: 5, exclude: ['conversation', 'toolCalls'] });
    });

    it('get_chat returns status and the latest messages', async () => {
        const api = makeClient();
        const { json } = await call(api, 'get_chat', { chatId: 'queue_t1' });
        expect(json).toMatchObject({ chatId: 'queue_t1', status: 'completed', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }] });
        expect(api.processes.listTurns).toHaveBeenCalledWith('queue_t1', { limit: 2 });
    });

    it('get_chat falls back to the queue task before the conversation exists', async () => {
        const api = makeClient({ processes: { get: vi.fn(async () => { throw apiError(404); }) } });
        const { json } = await call(api, 'get_chat', { chatId: 'queue_t1' });
        expect(json).toEqual({ chatId: 'queue_t1', title: 'Fix', status: 'queued', messages: [] });
        expect(api.queue.getTask).toHaveBeenCalledWith('t1');
        expect(api.processes.listTurns).not.toHaveBeenCalled();
    });

    it('get_chat waits until the chat stops working', async () => {
        const get = vi.fn()
            .mockResolvedValueOnce({ process: proc('queue_t1', 'running') })
            .mockResolvedValueOnce({ process: proc('queue_t1', 'running') })
            .mockResolvedValue({ process: proc('queue_t1', 'completed') });
        const { json } = await call(makeClient({ processes: { get } }), 'get_chat', { chatId: 'queue_t1', waitSeconds: 5 });
        expect(json.status).toBe('completed');
        expect(get).toHaveBeenCalledTimes(3);
    });

    it('get_chat without waitSeconds does not poll', async () => {
        const get = vi.fn(async () => ({ process: proc('queue_t1', 'running') }));
        const { json } = await call(makeClient({ processes: { get } }), 'get_chat', { chatId: 'queue_t1' });
        expect(json.status).toBe('running');
        expect(get).toHaveBeenCalledTimes(1);
    });

    it('send_chat_message posts a follow-up', async () => {
        const api = makeClient();
        const { json } = await call(api, 'send_chat_message', { chatId: 'queue_t1', message: 'more', mode: 'autopilot' });
        expect(json).toEqual({ chatId: 'queue_t1', delivery: 'queued' });
        expect(api.processes.sendMessage).toHaveBeenCalledWith('queue_t1', { content: 'more', mode: 'autopilot' });
    });

    it('search_chats maps results to chat ids', async () => {
        const api = makeClient({ processes: { search: vi.fn(async () => ({ results: [{ processId: 'queue_t1', processTitle: 'Bug', promptPreview: 'p', processStatus: 'completed', workspaceId: 'ws1', snippet: 's' }], total: 1, query: 'bug', limit: 20, offset: 0 })) } });
        const { json } = await call(api, 'search_chats', { query: 'bug' });
        expect(json).toEqual([{ chatId: 'queue_t1', title: 'Bug', status: 'completed', workspaceId: 'ws1', snippet: 's' }]);
        expect(api.processes.search).toHaveBeenCalledWith({ q: 'bug', workspace: undefined, limit: 20 });
    });

    it('cancel_chat cancels the queue task', async () => {
        const api = makeClient();
        const { json } = await call(api, 'cancel_chat', { chatId: 'queue_t1', reason: 'stop' });
        expect(json).toEqual({ chatId: 'queue_t1', cancelled: true });
        expect(api.queue.cancel).toHaveBeenCalledWith('t1', { reason: 'stop' });
        expect(api.processes.cancel).not.toHaveBeenCalled();
    });

    it('cancel_chat falls back to the conversation when the queue task is done', async () => {
        const api = makeClient({ queue: { cancel: vi.fn(async () => { throw apiError(409); }) } });
        const { json } = await call(api, 'cancel_chat', { chatId: 'queue_t1' });
        expect(json).toEqual({ chatId: 'queue_t1', cancelled: true, status: 'cancelled' });
        expect(api.processes.cancel).toHaveBeenCalledWith('queue_t1');
    });

    it('cancel_chat cancels a non-queue chat directly', async () => {
        const api = makeClient();
        await call(api, 'cancel_chat', { chatId: 'p1' });
        expect(api.queue.cancel).not.toHaveBeenCalled();
        expect(api.processes.cancel).toHaveBeenCalledWith('p1');
    });

    it('returns API failures as tool errors', async () => {
        const api = makeClient({ workspaces: { list: vi.fn(async () => { throw apiError(500, 'boom'); }) } });
        const result = await call(api, 'list_workspaces');
        expect(result).toMatchObject({ isError: true, text: 'boom' });
    });

    it('explains network failures', async () => {
        const api = makeClient({ workspaces: { list: vi.fn(async () => { throw new CocNetworkError('fetch failed', { url: 'http://127.0.0.1:4000/api/workspaces' }); }) } });
        const result = await call(api, 'list_workspaces');
        expect(result.isError).toBe(true);
        expect(result.text).toContain('Is the CoC server running');
    });
});
