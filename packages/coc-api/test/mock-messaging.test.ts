import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
    ConversationKind, GroupAlerts, MessagingService, MessagingState, createCocClient, createCocTransport,
    type WatchMessagesResponse,
} from '../src';
import { startMockCocServer, type MockCocServer } from '../src/mock';

describe('mock MessagingService', () => {
    let server: MockCocServer;
    let client: ReturnType<typeof createCocClient<typeof MessagingService>>;
    beforeAll(async () => {
        server = await startMockCocServer({ port: 0, replyDelayMs: 0 });
        client = createCocClient(MessagingService, createCocTransport({ baseUrl: server.url }));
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
                for await (const event of client.watchMessages({}, { signal: controller.signal })) {
                    events.push(event);
                    if (event.event.case === 'notify') {break;}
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
        await client.markRead({ conversationId: '19:alex@unq.gbl.spaces', messageId });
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
        const { notifyPolicy } = await client.updateNotifyPolicy({ notifyPolicy: { groups: GroupAlerts.ALL, doNotDisturb: true } });
        expect(notifyPolicy).toMatchObject({ groups: GroupAlerts.ALL, doNotDisturb: true });
    });
});
