import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import {
    ConversationKind, EventService, GroupAlerts, networkOf, MessagingProvider, MessagingService, MessagingState, WatchRequestSchema, createCocClient, createCocTransport,
    type WatchMessagesResponse,
} from '../src';
import { startMockCocServer, type MockCocServer } from '../src/mock';

describe('mock MessagingService', () => {
    let server: MockCocServer;
    let client: ReturnType<typeof createCocClient<typeof MessagingService>>;
    let eventClient: ReturnType<typeof createCocClient<typeof EventService>>;
    beforeAll(async () => {
        server = await startMockCocServer({ port: 0, replyDelayMs: 0 });
        client = createCocClient(MessagingService, createCocTransport({ baseUrl: server.url }));
        eventClient = createCocClient(EventService, createCocTransport({ baseUrl: server.url }));
    });
    afterAll(async () => { await server.close(); });

    it('reports a signed-in Teams account with the default notify policy', async () => {
        const status = await client.getMessagingStatus({});
        expect(status.state).toBe(MessagingState.READY);
        expect(status.account?.userId).toBe('user-me');
        expect(status.notifyPolicy?.groups).toBe(GroupAlerts.MENTIONS_AND_REPLIES);
    });

    it('lists chats newest first and reads history newest first', async () => {
        const { conversations } = await client.listConversations({});
        expect(conversations.map(c => c.kind)).toContain(ConversationKind.SELF);
        expect(conversations[0].id).toBe('19:alex@unq.gbl.spaces');
        expect(conversations[0].unread).toBe(true);
        const { messages } = await client.listChatMessages({ conversationId: conversations[0].id });
        expect(messages.map(m => m.id)).toEqual(['1003', '1002', '1001']);
        await expect(client.listChatMessages({ conversationId: 'missing' })).rejects.toThrow(/not found/);
    });

    it('streams a sent message, the reply and its notification, and clears on mark read', async () => {
        const controller = new AbortController();
        const events: WatchMessagesResponse[] = [];
        const done = (async () => {
            try {
                for await (const response of eventClient.watch(create(WatchRequestSchema, {
                    subscriptions: [{ id: 'messages', target: { case: 'messages', value: {} } }],
                }), { signal: controller.signal })) {
                    if (response.event.case !== 'messaging') {continue;}
                    events.push(response.event.value);
                    if (response.event.value.event.case === 'notify') {break;}
                }
            } catch { /* aborted */ }
        })();
        await new Promise(resolve => setTimeout(resolve, 50));
        const { messageId } = await client.sendChatMessage({ conversationId: '19:alex@unq.gbl.spaces', text: 'see you' });
        await done;
        expect(events[0].event.case).toBe('reconcile');
        const cases = events.map(e => e.event.case);
        expect(cases).toContain('messageAdded');
        const notify = events.at(-1)!;
        expect(notify.event.case === 'notify' && notify.event.value.preview).toBe('Got it: see you');
        expect(notify.totalUnread).toBe(1);
        await client.updateConversation({
            conversationId: '19:alex@unq.gbl.spaces', readMessageId: messageId, updateMask: { paths: ['read_message_id'] },
        });
        const { conversations } = await client.listConversations({});
        expect(conversations.find(c => c.id === '19:alex@unq.gbl.spaces')?.unread).toBe(false);
        controller.abort();
    });

    it('edits and deletes only the user\'s own messages', async () => {
        await expect(client.editChatMessage({ conversationId: '19:design@thread.v2', messageId: '2001', text: 'x' })).rejects.toThrow(/own messages/);
        await client.editChatMessage({ conversationId: '19:design@thread.v2', messageId: '2002', text: 'edited' });
        await client.deleteChatMessage({ conversationId: '19:design@thread.v2', messageId: '2002' });
        const { messages } = await client.listChatMessages({ conversationId: '19:design@thread.v2' });
        expect(messages.find(m => m.id === '2002')).toMatchObject({ deleted: true, text: '' });
    });

    it('updates the notify policy', async () => {
        const { notifyPolicy } = await client.updateConversation({
            notifyPolicy: { groups: GroupAlerts.ALL, doNotDisturb: true }, updateMask: { paths: ['notify_policy'] },
        });
        expect(notifyPolicy).toMatchObject({ groups: GroupAlerts.ALL, doNotDisturb: true });
    });

    it('lists teams and channels, posts with latest replies, and posts and replies', async () => {
        const { state, teams } = await client.listTeams({});
        expect(state).toBe(MessagingState.READY);
        const eng = teams.find(t => t.name === 'Engineering')!;
        const general = eng.channels.find(c => c.name === 'General')!;
        const { posts } = await client.listChannelPosts({ teamId: eng.id, channelId: general.id });
        expect(posts[0].message?.text).toMatch(/CI runners/);
        const release = posts.find(p => p.replyCount === 4)!;
        expect(release.latestReplies.map(r => r.id)).toEqual(['c102', 'c103', 'c104']);
        const { replies } = await client.listPostReplies({ teamId: eng.id, channelId: general.id, postId: release.message!.id });
        expect(replies.map(r => r.id)).toEqual(['c101', 'c102', 'c103', 'c104']);

        await client.sendChannelMessage({ teamId: eng.id, channelId: general.id, text: 'New post' });
        await client.sendChannelMessage({ teamId: eng.id, channelId: general.id, replyToId: release.message!.id, text: 'Me too' });
        const after = await client.listChannelPosts({ teamId: eng.id, channelId: general.id });
        expect(after.posts[0].message).toMatchObject({ text: 'New post', fromMe: true });
        expect(after.posts.find(p => p.message?.id === release.message!.id)?.latestReplies.at(-1)?.text).toBe('Me too');
        await expect(client.sendChannelMessage({ teamId: eng.id, channelId: 'nope', text: 'x' })).rejects.toThrow(/not found/);
    });

    it('has a Slack workspace only while a Slack account is connected', async () => {
        const provider = MessagingProvider.SLACK;
        const read = async () => ({
            state: (await client.getMessagingStatus({ provider })).state,
            chats: (await client.listConversations({ provider })).conversations.map(c => c.title),
            teams: (await client.listTeams({ provider })).teams.map(t => t.name),
        });
        const none = { state: MessagingState.NOT_CONFIGURED, chats: [], teams: [] };
        expect(await read()).toEqual(none);
        await expect(client.updateMessagingConnection({ provider, config: { token: 'xoxp-x' } })).rejects.toThrow(/sign-in answer/);
        await client.updateMessagingConnection({ provider, config: { token: 'xoxp-x', appToken: 'xapp-x' } });
        expect(await read()).toEqual({ state: MessagingState.READY, chats: ['Jo Park'], teams: ['Acme'] });
        expect((await client.searchMessages({ provider, query: 'lunch' })).hits).toHaveLength(1);
        expect((await client.listConversations({})).conversations.every(c => networkOf(c.id) === 'teams')).toBe(true);
        await client.updateMessagingConnection({ provider, config: { enabled: false } });
        expect(await read()).toEqual(none);
    });

    it('signs in to Telegram with a phone number, then a code', async () => {
        const provider = MessagingProvider.TELEGRAM;
        const update = async (config: Record<string, string | boolean>) => (await client.updateMessagingConnection({ provider, config })).status;
        await expect(update({ code: '1' })).rejects.toThrow(/sign-in answer/);
        const phone = { apiId: '1', apiHash: 'x', phone: '+15550100' };
        expect(await update(phone)).toMatchObject({ status: 'not-configured', question: { ask: 'code', sentTo: 'app' } });
        expect(await update({ cancel: true })).toMatchObject({ question: null });
        await update(phone);
        expect(await update({ code: '1' })).toMatchObject({ status: 'ready', question: null });
        expect((await client.listConversations({ provider })).conversations.map(c => c.title)).toEqual(['Sam Lee']);
        await update({ enabled: false });
        expect((await client.getMessagingStatus({ provider })).state).toBe(MessagingState.NOT_CONFIGURED);
    });
});
