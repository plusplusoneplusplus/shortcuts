import { describe, it, expect, vi, afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Code, ConnectError } from '@connectrpc/connect';
import { CocApiError, CocNetworkError } from '@plusplusoneplusplus/coc-client';
import { createChatToolsServer, type ChatToolsClient, type ChatToolsOptions } from '../../../src/server/mcp/chat-tools';

function apiError(status: number, message = `HTTP ${status}`): CocApiError {
    return new CocApiError({ message, status, statusText: '', url: 'http://127.0.0.1:4000/api/x' });
}

type ClientFakes = Omit<ChatToolsClient, 'processes'> & { processes: ChatToolsClient['processes'] & NonNullable<ChatToolsClient['chatReads']> };

/** Chat reads (`chatReads`) are faked next to sendMessage under `processes`, as one object. */
function makeClient(overrides: Partial<{ [K in keyof ClientFakes]: Partial<NonNullable<ClientFakes[K]>> }> = {}): ClientFakes {
    const client = {
        workspaces: { list: vi.fn(async () => ({ workspaces: [{ id: 'ws1', name: 'Repo', rootPath: '/repo', extra: 1 }] })), ...overrides.workspaces },
        queue: {
            enqueue: vi.fn(async () => ({ task: { id: 't1', status: 'queued' } })),
            ...overrides.queue,
        },
        queueRpc: {
            getTask: vi.fn(async () => ({ task: { id: 't1', status: 'queued', displayName: 'Fix' } })),
            cancel: vi.fn(async () => ({})),
            ...overrides.queueRpc,
        },
        processes: {
            list: vi.fn(async () => ({ processes: [], total: 0, limit: 20, offset: 0 })),
            get: vi.fn(async () => ({ process: proc('queue_t1', 'completed'), children: [], total: 1 })),
            listTurns: vi.fn(async () => ({ turns: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }], oldestTurnIndex: 0, hasMore: false, totalTurns: 2, historyRevision: 1 })),
            sendMessage: vi.fn(async () => ({ delivery: 'queued' })),
            search: vi.fn(async () => ({ results: [], total: 0, query: '', limit: 20, offset: 0 })),
            ...overrides.processes,
        },
        stopChat: vi.fn(async () => ({ state: 'idle' })),
    } as unknown as ClientFakes;
    client.chatReads = client.processes;
    return client;
}

function proc(id: string, status: string): any {
    return { id, status, promptPreview: 'Fix the bug', startTime: '2026-12-08T00:00:00.000Z', metadata: { workspaceId: 'ws1' } };
}

let client: Client | undefined;
afterEach(async () => { await client?.close(); client = undefined; });

async function connect(api: ChatToolsClient, options: ChatToolsOptions = {}): Promise<Client> {
    const server = createChatToolsServer(api, { pollIntervalMs: 1, ...options });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(clientTransport);
    return client;
}

async function call(api: ChatToolsClient, name: string, args: Record<string, unknown> = {}, options: ChatToolsOptions = {}) {
    const c = await connect(api, options);
    const result = await c.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
    const text = result.content[0].text;
    return { isError: result.isError === true, text, json: result.isError ? undefined : JSON.parse(text) };
}

describe('CoC MCP chat tools', () => {
    it('lists the six chat tools with read-only and destructive hints', async () => {
        const c = await connect(makeClient());
        const { tools } = await c.listTools();
        expect(tools.map(t => t.name).sort()).toEqual([
            'cancel_thread', 'get_chat', 'list_chats', 'list_workspaces', 'search_chats', 'send_message',
        ]);
        const byName = Object.fromEntries(tools.map(t => [t.name, t]));
        expect(byName.list_chats.annotations?.readOnlyHint).toBe(true);
        expect(byName.cancel_thread.annotations?.destructiveHint).toBe(true);
        expect(byName.send_message.inputSchema.required).toEqual(['content']);
    });

    it('offers list_remote_servers only when the server list is wired', async () => {
        const rows = [{ id: 'local', name: 'laptop', kind: 'local', connection: 'online' }];
        const c = await connect(makeClient(), { listServers: async () => rows as any });
        const tool = (await c.listTools()).tools.find(t => t.name === 'list_remote_servers');
        expect(tool?.annotations?.readOnlyHint).toBe(true);
        const result = await c.callTool({ name: 'list_remote_servers', arguments: {} }) as { content: Array<{ text: string }> };
        expect(JSON.parse(result.content[0].text)).toEqual({ servers: rows });
    });

    it('send_message with repos alone starts a sandbox thread on this server', async () => {
        const noHost = await call(makeClient(), 'send_message', { content: 'x', repos: [{ url: 'https://github.com/acme/app' }] });
        expect(noHost.text).toContain('does not host sandboxes');
        const startSandboxThread = vi.fn(async () => ({ id: 'sb1', status: 'preparing' }) as any);
        const c = await connect(makeClient(), { startSandboxThread });
        const result = await c.callTool({ name: 'send_message', arguments: {
            content: 'Fix it', repos: [{ url: 'https://github.com/acme/app', setupCommand: 'npm ci' }], title: 'Fix',
            requestId: 'rc1', origin: { server: 'laptop', project: 'group-p' }, provider: 'claude', mode: 'ask',
        } }) as { content: Array<{ text: string }> };
        expect(JSON.parse(result.content[0].text)).toEqual({ sandbox: { id: 'sb1', status: 'preparing' } });
        expect(startSandboxThread).toHaveBeenCalledWith({
            repos: [{ url: 'https://github.com/acme/app', setupCommand: 'npm ci' }], title: 'Fix', requestId: 'rc1',
            origin: { server: 'laptop', project: 'group-p' },
            firstChat: { content: 'Fix it', mode: 'ask', provider: 'claude' },
        });
    });

    it('send_message with project starts a project sandbox thread', async () => {
        const startProjectThread = vi.fn(async () => ({ id: 'rc1', state: 'preparing' }) as any);
        const { json } = await call(makeClient(), 'send_message', {
            content: 'Fix it', project: 'group-p', server: 'devbox', repos: [{ url: 'https://github.com/acme/app' }], title: 'Fix',
        }, { startProjectThread });
        expect(json).toEqual({ threadId: 'rc1', state: 'preparing' });
        expect(startProjectThread).toHaveBeenCalledWith({
            projectId: 'group-p', content: 'Fix it', mode: 'autopilot', title: 'Fix', repos: [{ url: 'https://github.com/acme/app' }], serverId: 'devbox',
        });
        const inFolder = await call(makeClient(), 'send_message', { content: 'x', project: 'group-q' }, { startProjectThread: vi.fn(async () => undefined) });
        expect(inFolder.text).toContain('runs its chats in its folder');
    });

    it('list_workspaces returns id, name and root path only', async () => {
        const { json } = await call(makeClient(), 'list_workspaces');
        expect(json).toEqual({
            workspaces: [{ id: 'ws1', name: 'Repo', rootPath: '/repo', server: 'local' }],
            servers: [{ server: 'local', online: true }],
        });
    });

    it('send_message with workspaceId enqueues a chat task and returns its thread', async () => {
        const api = makeClient();
        const { json } = await call(api, 'send_message', { content: 'Fix it', workspaceId: 'ws1', mode: 'ask', title: 'Fix', model: 'm1' });
        expect(json).toEqual({ thread: 'queue_t1', status: 'queued' });
        expect(api.queue.enqueue).toHaveBeenCalledWith({
            type: 'chat',
            priority: 'normal',
            payload: { kind: 'chat', prompt: 'Fix it', mode: 'ask', workspaceId: 'ws1' },
            config: { model: 'm1' },
            displayName: 'Fix',
        });
        expect(api.workspaces.list).not.toHaveBeenCalled();
    });

    it('send_message refuses a new thread without exactly one place', async () => {
        const c = await connect(makeClient());
        for (const args of [{ content: 'x' }, { content: 'x', workspaceId: 'ws1', project: 'group-p' }, { content: 'x', workspaceId: 'ws1', server: 'local' }]) {
            const result = await c.callTool({ name: 'send_message', arguments: args }) as { isError?: boolean };
            expect(result.isError).toBe(true);
        }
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
        expect(api.queueRpc!.getTask).toHaveBeenCalledWith('t1');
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

    it('send_message with thread posts a follow-up, steering when asked', async () => {
        const api = makeClient();
        const { json } = await call(api, 'send_message', { thread: 'queue_t1', content: 'more', mode: 'autopilot', delivery: 'steer' });
        expect(json).toEqual({ thread: 'queue_t1', delivery: 'queued' });
        expect(api.processes.sendMessage).toHaveBeenCalledWith('queue_t1', { content: 'more', deliveryMode: 'immediate', mode: 'autopilot' });
        const wrong = await call(api, 'send_message', { thread: 'queue_t1', content: 'more', workspaceId: 'ws1' });
        expect(wrong).toMatchObject({ isError: true });
        expect(wrong.text).toContain('only apply to a new thread');
    });

    it('send_message follow-ups steer by default, and queue when they change a per-turn setting', async () => {
        const api = makeClient();
        await call(api, 'send_message', { thread: 'queue_t1', content: 'more' });
        expect(api.processes.sendMessage).toHaveBeenLastCalledWith('queue_t1', { content: 'more', deliveryMode: 'immediate' });
        await call(api, 'send_message', { thread: 'queue_t1', content: 'more', model: 'gpt-x' });
        expect(api.processes.sendMessage).toHaveBeenLastCalledWith('queue_t1', { content: 'more', deliveryMode: 'enqueue', model: 'gpt-x' });
        await call(api, 'send_message', { thread: 'queue_t1', content: 'more', mode: 'ask', delivery: 'queue' });
        expect(api.processes.sendMessage).toHaveBeenLastCalledWith('queue_t1', { content: 'more', deliveryMode: 'enqueue', mode: 'ask' });
    });

    it('search_chats maps results to chat ids', async () => {
        const api = makeClient({ processes: { search: vi.fn(async () => ({ results: [{ processId: 'queue_t1', processTitle: 'Bug', promptPreview: 'p', processStatus: 'completed', workspaceId: 'ws1', snippet: 's' }], total: 1, query: 'bug', limit: 20, offset: 0 })) } });
        const { json } = await call(api, 'search_chats', { query: 'bug' });
        expect(json).toEqual([{ chatId: 'queue_t1', title: 'Bug', status: 'completed', workspaceId: 'ws1', snippet: 's' }]);
        expect(api.processes.search).toHaveBeenCalledWith({ q: 'bug', workspace: undefined, limit: 20 });
    });

    it('cancel_thread cancels the queue task', async () => {
        const api = makeClient();
        const { json } = await call(api, 'cancel_thread', { thread: 'queue_t1', reason: 'stop' });
        expect(json).toEqual({ thread: 'queue_t1', cancelled: true });
        expect(api.queueRpc!.cancel).toHaveBeenCalledWith('t1', { reason: 'stop' });
        expect(api.stopChat).not.toHaveBeenCalled();
    });

    it('cancel_thread falls back to the conversation when the queue task is done', async () => {
        const api = makeClient({ queueRpc: { cancel: vi.fn(async () => { throw new ConnectError('done', Code.FailedPrecondition); }) } });
        const { json } = await call(api, 'cancel_thread', { thread: 'queue_t1' });
        expect(json).toEqual({ thread: 'queue_t1', cancelled: true, status: 'idle' });
        expect(api.stopChat).toHaveBeenCalledWith('queue_t1');
    });

    it('cancel_thread cancels a non-queue chat directly', async () => {
        const api = makeClient();
        await call(api, 'cancel_thread', { thread: 'p1' });
        expect(api.queueRpc!.cancel).not.toHaveBeenCalled();
        expect(api.stopChat).toHaveBeenCalledWith('p1');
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

describe('CoC MCP chat tools on remote CoC servers', () => {
    const B = 'remote:srv-b:';

    function remoteClient(): ChatToolsClient {
        const remote = makeClient({
            workspaces: { list: vi.fn(async () => ({ workspaces: [{ id: 'wsB', name: 'B repo', rootPath: '/b' }] })) },
            processes: {
                list: vi.fn(async () => ({ processes: [{ ...proc('queue_t9', 'running'), metadata: { workspaceId: 'wsB' } }], total: 1, limit: 20, offset: 0 })),
                get: vi.fn(async () => ({ process: { ...proc('queue_t9', 'completed'), metadata: { workspaceId: 'wsB' } }, children: [], total: 1 })),
                search: vi.fn(async () => ({ results: [{ processId: 'p9', processTitle: 'Found', processStatus: 'completed', workspaceId: 'wsB', snippet: 's' }], total: 1, query: 'x', limit: 20, offset: 0 })),
            },
            queue: { enqueue: vi.fn(async () => ({ task: { id: 't9', status: 'queued' } })) },
        });
        return remote;
    }

    function setup() {
        const local = makeClient();
        const b = remoteClient();
        const options: ChatToolsOptions = {
            getRemotes: () => [
                { id: 'srv-b', name: 'B', client: b },
                { id: 'srv-c', name: 'C' },
            ],
        };
        return { local, b, options };
    }

    it('list_workspaces adds remote workspaces one level deep and reports offline servers', async () => {
        const { local, b, options } = setup();
        const { json } = await call(local, 'list_workspaces', {}, options);
        expect(json).toEqual({
            workspaces: [
                { id: 'ws1', name: 'Repo', rootPath: '/repo', server: 'local' },
                { id: `${B}wsB`, name: 'B repo', server: 'B' },
            ],
            servers: [
                { server: 'local', online: true },
                { server: 'B', serverId: 'srv-b', online: true },
                { server: 'C', serverId: 'srv-c', online: false },
            ],
        });
        expect(b.workspaces.list).toHaveBeenCalledTimes(1);
    });

    it('list_workspaces marks a remote offline when it fails or times out', async () => {
        const local = makeClient();
        const failing = makeClient({ workspaces: { list: vi.fn(async () => { throw new Error('down'); }) } });
        const hanging = makeClient({ workspaces: { list: vi.fn(() => new Promise<never>(() => {})) } });
        const { json } = await call(local, 'list_workspaces', {}, {
            remoteListTimeoutMs: 20,
            getRemotes: () => [{ id: 'f', name: 'F', client: failing }, { id: 'h', name: 'H', client: hanging }],
        });
        expect(json.workspaces).toEqual([{ id: 'ws1', name: 'Repo', rootPath: '/repo', server: 'local' }]);
        expect(json.servers.slice(1)).toEqual([
            { server: 'F', serverId: 'f', online: false },
            { server: 'H', serverId: 'h', online: false },
        ]);
    });

    it('send_message on a remote workspace enqueues there and returns a remote thread', async () => {
        const { local, b, options } = setup();
        const { json } = await call(local, 'send_message', { content: 'Fix it', workspaceId: `${B}wsB` }, options);
        expect(json).toEqual({ thread: `${B}queue_t9`, status: 'queued' });
        expect(b.queue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({ workspaceId: 'wsB' }) }));
        expect(local.queue.enqueue).not.toHaveBeenCalled();
    });

    it('list_chats on a remote workspace qualifies chat and workspace ids', async () => {
        const { local, b, options } = setup();
        const { json } = await call(local, 'list_chats', { workspaceId: `${B}wsB` }, options);
        expect(json).toEqual([expect.objectContaining({ chatId: `${B}queue_t9`, workspaceId: `${B}wsB`, status: 'running' })]);
        expect(b.processes.list).toHaveBeenCalledWith(expect.objectContaining({ workspace: 'wsB' }));
        expect(local.processes.list).not.toHaveBeenCalled();
    });

    it('list_chats without a workspace stays local', async () => {
        const { local, b, options } = setup();
        await call(local, 'list_chats', {}, options);
        expect(local.processes.list).toHaveBeenCalledWith(expect.objectContaining({ workspace: undefined }));
        expect(b.processes.list).not.toHaveBeenCalled();
    });

    it('get_chat, send_message and cancel_thread route a remote chatId to its server', async () => {
        const { local, b, options } = setup();
        const got = await call(local, 'get_chat', { chatId: `${B}queue_t9` }, options);
        expect(got.json).toMatchObject({ chatId: `${B}queue_t9`, workspaceId: `${B}wsB`, status: 'completed' });
        expect(b.processes.listTurns).toHaveBeenCalledWith('queue_t9', { limit: 2 });

        const sent = await call(local, 'send_message', { thread: `${B}queue_t9`, content: 'more' }, options);
        expect(sent.json).toEqual({ thread: `${B}queue_t9`, delivery: 'queued' });
        expect(b.processes.sendMessage).toHaveBeenCalledWith('queue_t9', { content: 'more', deliveryMode: 'immediate' });

        const cancelled = await call(local, 'cancel_thread', { thread: `${B}queue_t9` }, options);
        expect(cancelled.json).toEqual({ thread: `${B}queue_t9`, cancelled: true });
        expect(b.queueRpc!.cancel).toHaveBeenCalledWith('t9', undefined);

        expect(local.processes.get).not.toHaveBeenCalled();
        expect(local.processes.sendMessage).not.toHaveBeenCalled();
        expect(local.queueRpc!.cancel).not.toHaveBeenCalled();
    });

    it('search_chats on a remote workspace qualifies results', async () => {
        const { local, b, options } = setup();
        const { json } = await call(local, 'search_chats', { query: 'x', workspaceId: `${B}wsB` }, options);
        expect(json).toEqual([{ chatId: `${B}p9`, title: 'Found', status: 'completed', workspaceId: `${B}wsB`, snippet: 's' }]);
        expect(b.processes.search).toHaveBeenCalledWith({ q: 'x', workspace: 'wsB', limit: 20 });
    });

    it('reports unregistered and offline remote servers as tool errors', async () => {
        const { local, options } = setup();
        const unknown = await call(local, 'get_chat', { chatId: 'remote:nope:queue_t1' }, options);
        expect(unknown).toMatchObject({ isError: true });
        expect(unknown.text).toContain("'nope' is not registered");
        const offline = await call(local, 'send_message', { content: 'x', workspaceId: 'remote:srv-c:wsC' }, options);
        expect(offline).toMatchObject({ isError: true });
        expect(offline.text).toContain('"C" is offline');
        expect(local.queue.enqueue).not.toHaveBeenCalled();
    });
});
