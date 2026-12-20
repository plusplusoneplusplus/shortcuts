import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeTeamsError } from '@plusplusoneplusplus/coc-native';
const native = vi.hoisted(() => ({ sendMessage: vi.fn(), setReaction: vi.fn() }));
const acquireAzureCliToken = vi.hoisted(() => vi.fn());
import { overrideTeamsNatives } from '@plusplusoneplusplus/coc-native';
import { mockIc3Session } from './mock-ic3-session';
const tenantId = '00000000-0000-0000-0000-000000000010';
const objectId = '00000000-0000-0000-0000-000000000001';
const recipientId = '00000000-0000-0000-0000-000000000002';
function token(patch: Record<string, unknown> = {}): string {
    return `header.${Buffer.from(JSON.stringify({ aud: 'https://ic3.teams.office.com',
        exp: Math.floor(Date.now() / 1000) + 3600, oid: objectId, tid: tenantId, name: 'Fixture', ...patch,
    })).toString('base64url')}.signature`;
}
beforeEach(() => {
    native.sendMessage.mockReset().mockResolvedValue('123');
    native.setReaction.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected TypeScript HTTP request'); }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

import { Ic3Operations, type Ic3OperationsOptions } from '@plusplusoneplusplus/coc-native';
const chatId = '19:direct@thread.v2';
const connectionId = 'connection-one';
const destination = { kind: 'chat' as const, chatId, recipientId, connectionId };
const metadata = { chatId, connectionId, chatType: 'oneOnOne', memberIds: [objectId, recipientId] };
function setup(patch: Partial<Ic3OperationsOptions> = {}) {
    const acquireToken = vi.fn(async () => token());
    const verifyChat = vi.fn(async () => metadata);
    const operations = new Ic3Operations({ region: 'emea', connectionId,
        expectedAccount: { tenantId, objectId }, acquireToken, verifyChat, ...patch });
    return { operations, acquireToken, verifyChat };
}
const body = { content: 'a < b & c\nnext', contentType: 'text' as const };
describe('IC3 recipient policy', () => {
    it('verifies membership before invoking the primitive', async () => {
        const { operations, verifyChat } = setup();
        const receipt = await operations.send(destination, body);
        expect(verifyChat).toHaveBeenCalledExactlyOnceWith(chatId, expect.any(AbortSignal));
        expect(verifyChat.mock.invocationCallOrder[0]).toBeLessThan(native.sendMessage.mock.invocationCallOrder[0]);
        expect(receipt).toEqual({ outcome: 'accepted', message: { backend: 'ic3', connectionId, destination, messageId: '123' } });
        expect(native.sendMessage.mock.calls[0][1]).toMatchObject({ conversationId: chatId,
            content: { type: 'text', value: body.content } });
    });
    it('preserves explicit HTML content', async () => {
        const { operations } = setup();
        await operations.send(destination, { content: '<b>hello</b>', contentType: 'html' });
        expect(native.sendMessage.mock.calls[0][1].content.value).toBe('<b>hello</b>');
    });
    it('self sends do not invoke recipient verification', async () => {
        const { operations, verifyChat } = setup();
        await operations.send({ kind: 'self' }, body);
        expect(verifyChat).not.toHaveBeenCalled();
        expect(native.sendMessage.mock.calls[0][1].conversationId).toBe('48:notes');
    });
    it.each([{ chatId: '' }, { chatId: '48:notes' }, { chatId: '19:group@unq.gbl.spaces' },
        { chatId: '19:channel@thread.tacv2' }, { chatId: '19:bad/path@thread.v2' },
        { connectionId: 'stale' }, { recipientId: objectId }, { recipientId: 'invalid' }])(
        'rejects invalid intended destination %j', async patch => {
            const { operations, verifyChat } = setup();
            await expect(operations.send({ ...destination, ...patch }, body)).rejects.toMatchObject({ outcome: 'not-attempted' });
            expect(native.sendMessage).not.toHaveBeenCalled();
            if (patch.recipientId !== objectId) expect(verifyChat).not.toHaveBeenCalled();
        });
    it.each([{ chatType: 'group' }, { chatType: 'meeting' }, { chatId: 'other' }, { connectionId: 'stale' },
        { memberIds: [objectId] }, { memberIds: [objectId, objectId] }, { memberIds: [objectId, tenantId] },
        { memberIds: [objectId, recipientId, tenantId] }])('rejects unproven membership %j', async patch => {
            const { operations } = setup({ verifyChat: async () => ({ ...metadata, ...patch }) });
            await expect(operations.send(destination, body)).rejects.toMatchObject({ code: 'invalid-target' });
            expect(native.sendMessage).not.toHaveBeenCalled();
        });
    it('requires a verifier and pinned identity for ordinary sends', async () => {
        for (const patch of [{ verifyChat: undefined }, { expectedAccount: undefined }]) {
            const { operations } = setup(patch);
            await expect(operations.send(destination, body)).rejects.toMatchObject({ outcome: 'not-attempted' });
        }
        expect(native.sendMessage).not.toHaveBeenCalled();
    });
    it('does not fail over after uncertain native delivery', async () => {
        native.sendMessage.mockRejectedValue(new NativeTeamsError('Network', 'Unknown'));
        const { operations } = setup();
        await expect(operations.send(destination, body)).rejects.toMatchObject({ outcome: 'unknown' });
        expect(native.sendMessage).toHaveBeenCalledOnce();
        expect(fetch).not.toHaveBeenCalled();
    });
    it('invalidates disposed operations', async () => {
        const { operations } = setup();
        await operations.dispose();
        await expect(operations.send(destination, body)).rejects.toMatchObject({ outcome: 'not-attempted' });
        expect(native.sendMessage).not.toHaveBeenCalled();
    });
});

import { TeamsBot, createTransport } from '../../src/teams/bot';
const { FakeAzureCliCredential } = vi.hoisted(() => ({
    FakeAzureCliCredential: class {
        constructor(private readonly resource: string) {}
        get(signal: AbortSignal) { return acquireAzureCliToken(this.resource, signal); }
        clear() {}
        dispose() {}
    },
}));
vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>(),
    TeamsAzureCliCredential: FakeAzureCliCredential,
}));
overrideTeamsNatives({ Ic3Session: mockIc3Session(native), AzureCliCredential: FakeAzureCliCredential });
const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
    fetchMock.mockReset();
    acquireAzureCliToken.mockReset().mockImplementation(async () => token());
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'log').mockImplementation(() => {});
});
function mockMcp(chat: unknown = { id: chatId, chatType: 'oneOnOne' },
    members: unknown = { members: [{ userId: objectId }, { userId: recipientId }] },
    tools = ['GetChat', 'ListChatMembers', 'SendMessageToSelf', 'SendMessageToChannel', 'ReplyToChannelMessage']) {
    fetchMock.mockImplementation(async (url, init) => {
        const request = JSON.parse(String(init?.body));
        if (request.method === 'initialize') return Response.json({ result: { protocolVersion: '2025-03-26' } });
        if (request.method === 'notifications/initialized') return new Response(null, { status: 202 });
        if (request.method === 'tools/list') return Response.json({ result: { tools: tools.map(name => ({ name })) } });
        const result = request.params.name === 'GetChat' ? chat
            : request.params.name === 'ListChatMembers' ? members : { id: 'sent', chatId: '19:self@thread.v2' };
        return Response.json({ result: { content: [{ type: 'text', text: JSON.stringify(result) }] } });
    });
}

describe('MCP verification and CoC connector routing', () => {
    it('uses IC3 direct/self sends and cannot fall back to MCP channel tools', async () => {
        mockMcp();
        const bot = new TeamsBot({
            mode: 'mcp', mcpServerUrl: 'https://mcp.example.test', teamId: 'team',
            operationRoutes: { chatSend: 'ic3' }, ic3DirectMessageOptions: { region: 'apac' },
            auth: { bearerToken: token({ aud: 'mcp-resource' }) }, onMessage: async () => {},
        });
        await bot.start();
        try {
            fetchMock.mockClear();
            const target = { ...destination, connectionId: bot.getConnectionId() };
            await expect(bot.sendMessage(target, body)).resolves.toMatchObject({ message: { backend: 'ic3' } });
            const requests = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
            expect(requests.slice(0, 2).map(request => request.params)).toEqual([
                { name: 'GetChat', arguments: { chatId } }, { name: 'ListChatMembers', arguments: { chatId } },
            ]);
            expect(native.sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ region: 'apac' }),
                expect.objectContaining({ conversationId: chatId }));
            await expect(bot.send('channel', 'post')).rejects.toMatchObject({ backend: 'graph', code: 'unavailable' });
            await expect(bot.send('channel', 'reply', { replyToId: 'root' })).rejects.toMatchObject({ backend: 'graph', code: 'unavailable' });
            await bot.sendMessage({ kind: 'self' }, body);
            expect(fetchMock).toHaveBeenCalledTimes(2);
            expect(native.sendMessage).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ conversationId: '48:notes' }));
        } finally { await bot.stop(); }
    });

    it.each([
        [{ id: chatId, chatType: 'group' }, { members: [{ userId: objectId }, { userId: recipientId }] }],
        [{ id: chatId, chatType: 'oneOnOne' }, { members: [{ userId: objectId }, { userId: recipientId }], hasMoreResults: true }],
        [{ id: chatId, chatType: 'oneOnOne' }, { members: [{ userId: objectId }, { id: recipientId }] }],
        [{ id: chatId }, []],
    ])('does not infer type or membership from plausible IDs %#', async (chat, members) => {
        mockMcp(chat, members);
        const transport = createTransport('mcp', {
            mcpServerUrl: 'https://mcp.example.test', operationRoutes: { chatSend: 'ic3' }, ic3DirectMessageOptions: { region: 'amer' },
        });
        await transport.initialize(token({ aud: 'mcp-resource' }), { teamId: 'team' });
        fetchMock.mockClear();
        await expect(transport.operations.send({ ...destination, connectionId: transport.connectionId }, body))
            .rejects.toMatchObject({ outcome: 'not-attempted' });
        expect(fetchMock.mock.calls.every(([url]) => String(url) === 'https://mcp.example.test')).toBe(true);
        transport.stop();
    });

    it('surfaces missing MCP access without requesting Graph scopes or falling back', async () => {
        mockMcp(undefined, undefined, []);
        const transport = createTransport('mcp', {
            mcpServerUrl: 'https://mcp.example.test', operationRoutes: { chatSend: 'ic3' }, ic3DirectMessageOptions: { region: 'amer' },
        });
        await transport.initialize(token({ aud: 'mcp-resource' }), { teamId: 'team' });
        fetchMock.mockClear();
        await expect(transport.operations.send({ ...destination, connectionId: transport.connectionId }, body))
            .rejects.toMatchObject({ outcome: 'not-attempted', message: expect.stringContaining('GetChat and ListChatMembers access') });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(acquireAzureCliToken).toHaveBeenCalledExactlyOnceWith('https://ic3.teams.office.com', expect.any(AbortSignal));
        transport.stop();
    });

    it.each([401, 403, 404])('does not recover/replay denied verification reads (HTTP %s)', async status => {
        mockMcp();
        const refresh = vi.fn(async () => token({ aud: 'mcp-resource' }));
        const transport = createTransport('mcp', {
            mcpServerUrl: 'https://mcp.example.test', operationRoutes: { chatSend: 'ic3' }, onTokenRefresh: refresh,
            ic3DirectMessageOptions: { region: 'amer' },
        });
        await transport.initialize(token({ aud: 'mcp-resource' }), { teamId: 'team' });
        fetchMock.mockClear().mockResolvedValue(new Response('private diagnostic', { status }));
        const pending = transport.operations.send({ ...destination, connectionId: transport.connectionId }, body);
        await expect(pending).rejects.toMatchObject({ code: 'unavailable', outcome: 'not-attempted' });
        await expect(pending).rejects.not.toThrow('private diagnostic');
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(refresh).not.toHaveBeenCalled();
        transport.stop();
    });

    it('never falls back to MCP after an ambiguous IC3 POST', async () => {
        mockMcp();
        native.sendMessage.mockRejectedValue(new NativeTeamsError('Network', 'Unknown'));
        const transport = createTransport('mcp', {
            mcpServerUrl: 'https://mcp.example.test', operationRoutes: { chatSend: 'ic3' },
            ic3DirectMessageOptions: { region: 'amer' },
        });
        await transport.initialize(token({ aud: 'mcp-resource' }), { teamId: 'team' });
        fetchMock.mockClear();
        await expect(transport.operations.send({ ...destination, connectionId: transport.connectionId }, body))
            .rejects.toMatchObject({ code: 'network', outcome: 'unknown' });
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(native.sendMessage).toHaveBeenCalledOnce();
        expect(fetchMock.mock.calls.slice(0, 2).map(([, init]) => JSON.parse(String(init?.body)).params.name))
            .toEqual(['GetChat', 'ListChatMembers']);
        transport.stop();
    });

    it('cancels verification on reinitialize even when the replacement account is rejected', async () => {
        mockMcp();
        const transport = createTransport('mcp', {
            mcpServerUrl: 'https://mcp.example.test', operationRoutes: { chatSend: 'ic3' },
            ic3DirectMessageOptions: { region: 'amer' },
        });
        await transport.initialize(token({ aud: 'mcp-resource' }), { teamId: 'team' });
        const old = transport.operations;
        fetchMock.mockClear().mockImplementation(() => new Promise(() => {}));
        const pending = old.send({ ...destination, connectionId: transport.connectionId }, body);
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
        await expect(transport.initialize(token({ oid: recipientId, aud: 'mcp-resource' }), { teamId: 'team' }))
            .rejects.toThrow('account changed');
        await expect(pending).rejects.toMatchObject({ outcome: 'not-attempted' });
        expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(() => transport.operations).toThrow('not initialized');
        transport.stop();
    });

    it('rejects stale destinations on reconnect and disposed operations on stop', async () => {
        mockMcp();
        const transport = createTransport('mcp', {
            mcpServerUrl: 'https://mcp.example.test', operationRoutes: { chatSend: 'ic3' }, ic3DirectMessageOptions: { region: 'amer' },
        });
        await transport.initialize(token({ aud: 'mcp-resource' }), { teamId: 'team' });
        const old = transport.operations;
        const stale = { ...destination, connectionId: transport.connectionId };
        transport.stop();
        await transport.initialize(token({ aud: 'mcp-resource' }), { teamId: 'team' });
        fetchMock.mockClear();
        await expect(old.send(stale, body)).rejects.toMatchObject({ outcome: 'not-attempted' });
        await expect(transport.operations.send(stale, body)).rejects.toMatchObject({ code: 'invalid-target', outcome: 'not-attempted' });
        expect(fetchMock).not.toHaveBeenCalled();
        await transport.operations.send({ ...destination, connectionId: transport.connectionId }, body);
        transport.stop();
    });

    it('rejects an IC3 ordinary send route in standalone Graph mode', () => {
        expect(() => createTransport('graph', { operationRoutes: { chatSend: 'ic3' } })).toThrow('require MCP mode');
    });
});
