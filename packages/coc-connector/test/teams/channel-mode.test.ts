import { afterEach, describe, expect, it, vi } from 'vitest';
const native = vi.hoisted(() => ({ sendMessage: vi.fn(), setReaction: vi.fn() }));
vi.mock('@plusplusoneplusplus/coc-native', async original => ({
    ...await original<typeof import('@plusplusoneplusplus/coc-native')>(),
    TeamsIc3Session: (await import('./mock-ic3-session')).mockIc3Session(native),
}));
import { TeamsBot } from '../../src/teams/bot';
import { McpClient } from '../../src/teams/mcp/mcp-client';
import { ChannelTransport } from '../../src/teams/channel-transport';
import { TeamsAzureCliCredential } from '../../src/teams/azure-cli-credential';

const account = { tenantId: '11111111-1111-4111-8111-111111111111', objectId: '22222222-2222-4222-8222-222222222222' };
const recipientId = '33333333-3333-4333-8333-333333333333';
const chatId = '19:direct@thread.v2';
const channelId = '19:channel@thread.tacv2';
const token = (aud = 'https://graph.microsoft.com', oid = account.objectId) => 'header.' + Buffer.from(JSON.stringify({
    aud, oid, name: 'Fixture', tid: account.tenantId, exp: Math.floor(Date.now() / 1000) + 3600,
    scp: 'ChannelMessage.Read.All ChannelMessage.Send Chat.ReadBasic ChatMember.Read',
})).toString('base64url') + '.signature';
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function setup(oid?: string) {
    const initialize = vi.spyOn(McpClient.prototype, 'initialize').mockRejectedValue(new Error('MCP endpoint unavailable'));
    const list = vi.spyOn(McpClient.prototype, 'listTools').mockRejectedValue(new Error('MCP endpoint unavailable'));
    const call = vi.spyOn(McpClient.prototype, 'callTool').mockRejectedValue(new Error('MCP endpoint unavailable'));
    const ambient = vi.spyOn(TeamsAzureCliCredential.prototype, 'get').mockRejectedValue(new Error('Ambient credentials forbidden'));
    const acquireToken = vi.fn(async () => token(undefined, oid));
    return { initialize, list, call, ambient, acquireToken };
}

describe('normal Teams channel mode without MCP', () => {
    it('rejects missing explicit credentials without consulting ambient authentication', () => {
        const s = setup();
        expect(() => new TeamsBot({ mode: 'channel', teamId: 'team', onMessage: async () => {} }))
            .toThrow('explicit messaging credentials');
        expect(s.ambient).not.toHaveBeenCalled();
        expect(s.initialize).not.toHaveBeenCalled();
    });

    it('connects, admits fresh roots and paginated replies, and sends/replies via Graph', async () => {
        const s = setup();
        let fresh = false;
        const fetch = vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
            expect(url.startsWith('https://graph.microsoft.com/')).toBe(true);
            if (init?.method === 'POST') return Response.json({ id: 'sent' });
            const root = { id: fresh ? 'new-root' : 'old-root', body: { content: '/ask question' },
                createdDateTime: fresh ? new Date(Date.now() + 1000).toISOString() : '2025-01-01T00:00:00Z',
                from: { user: { id: recipientId } } };
            if (url.includes('/replies')) return Response.json({ value: !fresh ? [] : [{ ...root, id: url.includes('page=2') ? 'reply-2' : 'reply-1' }],
                ...(!fresh || url.includes('page=2') ? {} : { '@odata.nextLink': `${url.split('?')[0]}?page=2` }) });
            return Response.json({ value: [root] });
        });
        vi.stubGlobal('fetch', fetch);
        const onMessage = vi.fn(async () => {});
        const bot = new TeamsBot({ mode: 'channel', teamId: 'team', onMessage,
            auth: { account, acquireToken: s.acquireToken }, pollChannelReplies: () => true });
        bot.setChannelId(channelId);
        try {
            await bot.start();
            expect(bot.isConnected()).toBe(true);
            await (bot as any).pollMessages();
            expect(onMessage).not.toHaveBeenCalled();
            fresh = true;
            await (bot as any).pollMessages();
            expect(onMessage.mock.calls.map(([m]: any[]) => m.messageId)).toEqual(['new-root', 'reply-1', 'reply-2']);
            expect(await bot.send(channelId, 'post')).toBe('sent');
            expect(await bot.send(channelId, 'reply', { replyToId: 'new-root' })).toBe('sent');
            expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => url)).toEqual([
                `https://graph.microsoft.com/v1.0/teams/team/channels/${encodeURIComponent(channelId)}/messages`,
                `https://graph.microsoft.com/v1.0/teams/team/channels/${encodeURIComponent(channelId)}/messages/new-root/replies`,
            ]);
            for (const spy of [s.initialize, s.list, s.call, s.ambient]) expect(spy).not.toHaveBeenCalled();
        } finally { await bot.stop(); }
    });

    it.each([false, true])('verifies fresh Graph membership before IC3 DMs and preserves IC3 Likes (mismatch=%s)', async mismatch => {
        const s = setup();
        native.sendMessage.mockReset().mockResolvedValue('123');
        native.setReaction.mockReset().mockResolvedValue(undefined);
        const fetch = vi.fn(async (url: string) => {
            expect(url.startsWith('https://graph.microsoft.com/v1.0/chats/')).toBe(true);
            return url.endsWith('/members') ? Response.json({ value: [{ userId: account.objectId }, { userId: recipientId }] })
                : Response.json({ id: chatId, chatType: 'oneOnOne' });
        });
        vi.stubGlobal('fetch', fetch);
        const transport = new ChannelTransport(undefined, undefined, undefined, undefined,
            { region: 'amer', acquireToken: async () => token('https://ic3.teams.office.com', mismatch ? recipientId : account.objectId) },
            { account, channelReadBackend: 'graph', graphReadOptions: { acquireToken: s.acquireToken },
                graphOutboundOptions: { acquireToken: s.acquireToken } });
        try {
            await transport.initialize(token(), { teamId: 'team' });
            const sending = transport.operations.send({ kind: 'chat', chatId, recipientId, connectionId: transport.connectionId },
                { content: 'hello', contentType: 'text' });
            if (mismatch) {
                await expect(sending).rejects.toMatchObject({ outcome: 'not-attempted', code: 'authentication' });
                expect(native.sendMessage).not.toHaveBeenCalled();
            } else {
                await expect(sending).resolves.toMatchObject({ outcome: 'accepted', message: { backend: 'ic3' } });
                expect(fetch).toHaveBeenCalledTimes(2);
                await transport.reactToChannelMessage({ channelId, messageId: '456', text: '' });
                expect(native.setReaction).toHaveBeenCalledOnce();
            }
            for (const spy of [s.initialize, s.list, s.call, s.ambient]) expect(spy).not.toHaveBeenCalled();
        } finally { transport.stop(); }
    });
});
