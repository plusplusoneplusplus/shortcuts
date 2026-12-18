import { describe, it, expect, vi, afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Code, ConnectError } from '@connectrpc/connect';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { ChatSchema, ChatState, ChatView, DeliveryMode, ChatMode, MessageSchema, RepoSchema, Role } from '@plusplusoneplusplus/coc-api';
import { createChatToolsServer, type ChatToolsClient, type ChatToolsOptions } from '../../../src/server/mcp/chat-tools';

type Fakes = { [K in keyof ChatToolsClient]?: Partial<Record<keyof ChatToolsClient[K], unknown>> };

function makeClient(overrides: Fakes = {}): ChatToolsClient {
    return {
        repos: { listRepos: vi.fn(async () => ({ repos: [repo('ws1', 'Repo', '/repo')] })), ...overrides.repos },
        queue: {
            enqueue: vi.fn(async () => ({ task: { id: 't1', status: 'queued' } })),
            getTask: vi.fn(async () => ({ task: { id: 't1', status: 'queued', displayName: 'Fix' } })),
            cancel: vi.fn(async () => ({})),
            ...overrides.queue,
        },
        chat: {
            listChats: vi.fn(async () => ({ chats: [], nextPageToken: '' })),
            getChat: vi.fn(async () => ({ chat: chat('queue_t1', 'completed') })),
            listMessages: vi.fn(async () => ({ messages: [message(Role.USER, 'hi'), message(Role.ASSISTANT, 'hello')], nextPageToken: '' })),
            sendMessage: vi.fn(async () => ({ message: create(MessageSchema, { id: 't3' }), chat: create(ChatSchema, { queued: [{ id: 't3' }] }) })),
            searchChats: vi.fn(async () => ({ results: [] })),
            stopChat: vi.fn(async () => ({ chat: create(ChatSchema, { state: ChatState.IDLE }) })),
            ...overrides.chat,
        },
    } as unknown as ChatToolsClient;
}

function repo(id: string, name: string, rootPath: string) {
    return create(RepoSchema, { id, name, rootPath });
}

function chat(id: string, status: string, workspaceId = 'ws1') {
    return create(ChatSchema, {
        id, title: '', createdAt: timestampFromDate(new Date('2026-12-08T00:00:00.000Z')),
        detail: { status, promptPreview: 'Fix the bug', workspaceId },
    });
}

function message(role: Role, text: string) {
    return create(MessageSchema, { role, parts: [{ kind: { case: 'text', value: text } }] });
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

    it('offers update_remote_server only when wired', async () => {
        expect((await (await connect(makeClient())).listTools()).tools.some(t => t.name === 'update_remote_server')).toBe(false);
        const updateServer = vi.fn(async () => ({ id: 'box', name: 'Devbox', kind: 'ssh', action: 'reconnect', connection: 'online' }) as any);
        const c = await connect(makeClient(), { updateServer });
        const result = await c.callTool({ name: 'update_remote_server', arguments: { server: 'box', action: 'reconnect' } }) as { content: Array<{ text: string }> };
        expect(JSON.parse(result.content[0].text)).toMatchObject({ id: 'box', connection: 'online' });
        expect(updateServer).toHaveBeenCalledWith('box', 'reconnect');
    });

    it('offers manage_sandbox only when wired, defaulting server to local', async () => {
        expect((await (await connect(makeClient())).listTools()).tools.some(t => t.name === 'manage_sandbox')).toBe(false);
        const manageSandbox = vi.fn(async () => ({ server: 'local', action: 'list', sandboxes: [] }) as any);
        const c = await connect(makeClient(), { manageSandbox });
        const result = await c.callTool({ name: 'manage_sandbox', arguments: { action: 'list' } }) as { content: Array<{ text: string }> };
        expect(JSON.parse(result.content[0].text)).toEqual({ server: 'local', action: 'list', sandboxes: [] });
        expect(manageSandbox).toHaveBeenCalledWith({ server: 'local', action: 'list', sandbox: undefined, force: undefined });
    });

    it('send_message with repos alone starts a sandbox thread on this server', async () => {
        const noHost = await call(makeClient(), 'send_message', { content: 'x', repos: [{ url: 'https://github.com/acme/app' }] });
        expect(noHost.text).toContain('does not host sandboxes');
        const startSandboxThread = vi.fn(async () => ({ id: 'sb1', status: 'preparing' }) as any);
        const c = await connect(makeClient(), { startSandboxThread });
        const result = await c.callTool({ name: 'send_message', arguments: {
            content: 'Fix it', repos: [{ url: 'https://github.com/acme/app', setupCommand: 'npm ci' }], title: 'Fix',
            requestId: 'rc1', origin: { server: 'laptop', project: 'group-p' }, provider: 'claude', mode: 'ask',
            autoCompact: { enabled: true, thresholdTokens: 345_678 },
        } }) as { content: Array<{ text: string }> };
        expect(JSON.parse(result.content[0].text)).toEqual({ sandbox: { id: 'sb1', status: 'preparing' } });
        expect(startSandboxThread).toHaveBeenCalledWith({
            repos: [{ url: 'https://github.com/acme/app', setupCommand: 'npm ci' }], title: 'Fix', requestId: 'rc1',
            origin: { server: 'laptop', project: 'group-p' },
            firstChat: { content: 'Fix it', mode: 'ask', provider: 'claude', autoCompact: { enabled: true, thresholdTokens: 345_678 } },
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
        expect(api.repos.listRepos).not.toHaveBeenCalled();
    });

    it('send_message refuses a new thread without exactly one place', async () => {
        const c = await connect(makeClient());
        for (const args of [{ content: 'x' }, { content: 'x', workspaceId: 'ws1', project: 'group-p' }, { content: 'x', workspaceId: 'ws1', server: 'local' }]) {
            const result = await c.callTool({ name: 'send_message', arguments: args }) as { isError?: boolean };
            expect(result.isError).toBe(true);
        }
    });

    it('list_chats maps chats to chat summaries', async () => {
        const api = makeClient({ chat: { listChats: vi.fn(async () => ({ chats: [chat('queue_t1', 'running')] })) } });
        const { json } = await call(api, 'list_chats', { workspaceId: 'ws1', status: 'running', limit: 5 });
        expect(json).toEqual([{ chatId: 'queue_t1', title: 'Fix the bug', status: 'running', workspaceId: 'ws1', startTime: '2026-12-08T00:00:00.000Z' }]);
        expect(api.chat.listChats).toHaveBeenCalledWith({ allWorkspaces: true, includeDetail: true, workspaceId: 'ws1', statusIn: ['running'], pageSize: 5 });
    });

    it('get_chat returns status and the latest messages', async () => {
        const api = makeClient();
        const { json } = await call(api, 'get_chat', { chatId: 'queue_t1' });
        expect(json).toMatchObject({ chatId: 'queue_t1', status: 'completed', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }] });
        expect(api.chat.getChat).toHaveBeenCalledWith({ id: 'queue_t1', view: ChatView.RECORD });
        expect(api.chat.listMessages).toHaveBeenCalledWith({ chatId: 'queue_t1', pageSize: 2, toolOutputMaxBytes: 0, omitAttachmentData: true });
    });

    it('get_chat falls back to the queue task before the conversation exists', async () => {
        const api = makeClient({ chat: { getChat: vi.fn(async () => { throw new ConnectError('chat queue_t1 not found', Code.NotFound); }) } });
        const { json } = await call(api, 'get_chat', { chatId: 'queue_t1' });
        expect(json).toEqual({ chatId: 'queue_t1', title: 'Fix', status: 'queued', messages: [] });
        expect(api.queue.getTask).toHaveBeenCalledWith('t1');
        expect(api.chat.listMessages).not.toHaveBeenCalled();
    });

    it('get_chat waits until the chat stops working', async () => {
        const get = vi.fn()
            .mockResolvedValueOnce({ chat: chat('queue_t1', 'running') })
            .mockResolvedValueOnce({ chat: chat('queue_t1', 'running') })
            .mockResolvedValue({ chat: chat('queue_t1', 'completed') });
        const { json } = await call(makeClient({ chat: { getChat: get } }), 'get_chat', { chatId: 'queue_t1', waitSeconds: 5 });
        expect(json.status).toBe('completed');
        expect(get).toHaveBeenCalledTimes(3);
    });

    it('get_chat without waitSeconds does not poll', async () => {
        const get = vi.fn(async () => ({ chat: chat('queue_t1', 'running') }));
        const { json } = await call(makeClient({ chat: { getChat: get } }), 'get_chat', { chatId: 'queue_t1' });
        expect(json.status).toBe('running');
        expect(get).toHaveBeenCalledTimes(1);
    });

    it('send_message with an explicit mode requests a new turn', async () => {
        const api = makeClient();
        const { json } = await call(api, 'send_message', { thread: 'queue_t1', content: 'more', mode: 'autopilot' });
        expect(json).toEqual({ thread: 'queue_t1', delivery: 'queued' });
        expect(api.chat.sendMessage).toHaveBeenCalledWith({ chatId: 'queue_t1', text: 'more', delivery: DeliveryMode.STEER, mode: ChatMode.AUTOPILOT, options: { modeBoundary: true } });
        const wrong = await call(api, 'send_message', { thread: 'queue_t1', content: 'more', workspaceId: 'ws1' });
        expect(wrong).toMatchObject({ isError: true });
        expect(wrong.text).toContain('only apply to a new thread');
    });

    it('marks explicit modes while ordinary follow-ups can steer', async () => {
        const api = makeClient();
        await call(api, 'send_message', { thread: 'queue_t1', content: 'more' });
        expect(api.chat.sendMessage).toHaveBeenLastCalledWith({ chatId: 'queue_t1', text: 'more', delivery: DeliveryMode.STEER });
        await call(api, 'send_message', { thread: 'queue_t1', content: 'more', model: 'gpt-x' });
        expect(api.chat.sendMessage).toHaveBeenLastCalledWith({ chatId: 'queue_t1', text: 'more', delivery: DeliveryMode.STEER, model: { model: 'gpt-x', effort: '' } });
        await call(api, 'send_message', { thread: 'queue_t1', content: 'more', mode: 'ask', delivery: 'queue' });
        expect(api.chat.sendMessage).toHaveBeenLastCalledWith({ chatId: 'queue_t1', text: 'more', delivery: DeliveryMode.STEER, mode: ChatMode.ASK, options: { modeBoundary: true } });
    });

    it('send_message reports a follow-up that joined the running turn as steered', async () => {
        const api = makeClient({ chat: { sendMessage: vi.fn(async () => ({ message: create(MessageSchema, { id: 't4' }), chat: create(ChatSchema, {}) })) } });
        const { json } = await call(api, 'send_message', { thread: 'queue_t1', content: 'more' });
        expect(json).toEqual({ thread: 'queue_t1', delivery: 'steered' });
    });

    it('search_chats maps results to chat ids', async () => {
        const found = create(ChatSchema, { id: 'queue_t1', title: 'Bug', detail: { status: 'completed', workspaceId: 'ws1', promptPreview: 'p' } });
        const api = makeClient({ chat: { searchChats: vi.fn(async () => ({ results: [{ chat: found, snippet: 's' }] })) } });
        const { json } = await call(api, 'search_chats', { query: 'bug' });
        expect(json).toEqual([{ chatId: 'queue_t1', title: 'Bug', status: 'completed', workspaceId: 'ws1', snippet: 's' }]);
        expect(api.chat.searchChats).toHaveBeenCalledWith({ query: 'bug', messagesOnly: true, workspaceId: '', limit: 20 });
    });

    it('cancel_thread cancels the queue task', async () => {
        const api = makeClient();
        const { json } = await call(api, 'cancel_thread', { thread: 'queue_t1', reason: 'stop' });
        expect(json).toEqual({ thread: 'queue_t1', cancelled: true });
        expect(api.queue.cancel).toHaveBeenCalledWith('t1', { reason: 'stop' });
        expect(api.chat.stopChat).not.toHaveBeenCalled();
    });

    it('cancel_thread falls back to the conversation when the queue task is done', async () => {
        const api = makeClient({ queue: { cancel: vi.fn(async () => { throw new ConnectError('done', Code.FailedPrecondition); }) } });
        const { json } = await call(api, 'cancel_thread', { thread: 'queue_t1' });
        expect(json).toEqual({ thread: 'queue_t1', cancelled: true, status: 'idle' });
        expect(api.chat.stopChat).toHaveBeenCalledWith({ id: 'queue_t1' });
    });

    it('cancel_thread cancels a non-queue chat directly', async () => {
        const api = makeClient();
        await call(api, 'cancel_thread', { thread: 'p1' });
        expect(api.queue.cancel).not.toHaveBeenCalled();
        expect(api.chat.stopChat).toHaveBeenCalledWith({ id: 'p1' });
    });

    it('returns API failures as tool errors', async () => {
        const api = makeClient({ repos: { listRepos: vi.fn(async () => { throw new ConnectError('boom', Code.Internal); }) } });
        const result = await call(api, 'list_workspaces');
        expect(result).toMatchObject({ isError: true, text: 'boom' });
    });

    it('explains network failures', async () => {
        const api = makeClient({ repos: { listRepos: vi.fn(async () => { throw new ConnectError('fetch failed', Code.Unknown); }) } });
        const result = await call(api, 'list_workspaces');
        expect(result.isError).toBe(true);
        expect(result.text).toContain('Is the CoC server running');
    });
});

describe('CoC MCP chat tools on remote CoC servers', () => {
    const B = 'remote:srv-b:';

    function remoteClient(): ChatToolsClient {
        const remote = makeClient({
            repos: { listRepos: vi.fn(async () => ({ repos: [repo('wsB', 'B repo', '/b')] })) },
            chat: {
                listChats: vi.fn(async () => ({ chats: [chat('queue_t9', 'running', 'wsB')] })),
                getChat: vi.fn(async () => ({ chat: chat('queue_t9', 'completed', 'wsB') })),
                searchChats: vi.fn(async () => ({ results: [{ chat: create(ChatSchema, { id: 'p9', title: 'Found', detail: { status: 'completed', workspaceId: 'wsB' } }), snippet: 's' }] })),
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
        expect(b.repos.listRepos).toHaveBeenCalledTimes(1);
    });

    it('list_workspaces marks a remote offline when it fails or times out', async () => {
        const local = makeClient();
        const failing = makeClient({ repos: { listRepos: vi.fn(async () => { throw new Error('down'); }) } });
        const hanging = makeClient({ repos: { listRepos: vi.fn(() => new Promise<never>(() => {})) } });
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
        expect(b.chat.listChats).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'wsB' }));
        expect(local.chat.listChats).not.toHaveBeenCalled();
    });

    it('list_chats without a workspace stays local', async () => {
        const { local, b, options } = setup();
        await call(local, 'list_chats', {}, options);
        expect(local.chat.listChats).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: '' }));
        expect(b.chat.listChats).not.toHaveBeenCalled();
    });

    it('get_chat, send_message and cancel_thread route a remote chatId to its server', async () => {
        const { local, b, options } = setup();
        const got = await call(local, 'get_chat', { chatId: `${B}queue_t9` }, options);
        expect(got.json).toMatchObject({ chatId: `${B}queue_t9`, workspaceId: `${B}wsB`, status: 'completed' });
        expect(b.chat.listMessages).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'queue_t9', pageSize: 2 }));

        const sent = await call(local, 'send_message', { thread: `${B}queue_t9`, content: 'more' }, options);
        expect(sent.json).toEqual({ thread: `${B}queue_t9`, delivery: 'queued' });
        expect(b.chat.sendMessage).toHaveBeenCalledWith({ chatId: 'queue_t9', text: 'more', delivery: DeliveryMode.STEER });

        const cancelled = await call(local, 'cancel_thread', { thread: `${B}queue_t9` }, options);
        expect(cancelled.json).toEqual({ thread: `${B}queue_t9`, cancelled: true });
        expect(b.queue.cancel).toHaveBeenCalledWith('t9', undefined);

        expect(local.chat.getChat).not.toHaveBeenCalled();
        expect(local.chat.sendMessage).not.toHaveBeenCalled();
        expect(local.queue.cancel).not.toHaveBeenCalled();
    });

    it('requires safe mode-boundary support before posting an explicit mode remotely', async () => {
        const { local, b, options } = setup();
        const refused = await call(local, 'send_message', { thread: `${B}queue_t9`, content: 'fix', mode: 'autopilot' }, options);
        expect(refused.isError).toBe(true);
        expect(b.chat.sendMessage).not.toHaveBeenCalled();
        b.supportsFollowUpModeBoundary = vi.fn().mockResolvedValue(true);
        const sent = await call(local, 'send_message', { thread: `${B}queue_t9`, content: 'fix', mode: 'autopilot' }, options);
        expect(sent.isError).not.toBe(true);
        expect(b.chat.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ options: { modeBoundary: true }, mode: ChatMode.AUTOPILOT }));
    });

    it('search_chats on a remote workspace qualifies results', async () => {
        const { local, b, options } = setup();
        const { json } = await call(local, 'search_chats', { query: 'x', workspaceId: `${B}wsB` }, options);
        expect(json).toEqual([{ chatId: `${B}p9`, title: 'Found', status: 'completed', workspaceId: `${B}wsB`, snippet: 's' }]);
        expect(b.chat.searchChats).toHaveBeenCalledWith({ query: 'x', messagesOnly: true, workspaceId: 'wsB', limit: 20 });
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
