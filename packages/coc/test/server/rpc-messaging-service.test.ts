import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { Code } from '@connectrpc/connect';
import {
    ConversationKind, EventService, GroupAlerts, MessagingProvider, MessagingService, MessagingState, WatchRequestSchema, createCocClient, createCocTransport,
    createEventService,
} from '@plusplusoneplusplus/coc-api';
import { TeamsOperationError } from '@plusplusoneplusplus/coc-native';
import type {
    StoreAccount, StoredConversation, StoredMessage, StoredMessagesQuery, StoredSearchHit, TeamsIc3LiveEvent, TeamsIc3Message,
    TeamsIc3NotifyPolicy,
} from '@plusplusoneplusplus/coc-native';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { createMessagingWatchHandler, registerMessagingService } from '../../src/server/rpc/messaging-service';
import { TeamsChatsRuntime, type TeamsChatClient, type TeamsChatsStore } from '../../src/server/messaging/teams-chats-runtime';
import { chatIdFromStore, storeConversationId } from '@plusplusoneplusplus/coc-native';

const ME = 'me-oid';

function msg(chatId: string, messageId: string, authorId: string, text: string, extra: Partial<TeamsIc3Message> = {}): TeamsIc3Message {
    return {
        chatId, messageId, createdAt: '2026-12-13T07:00:00Z', modifiedAt: '2026-12-13T07:00:00Z', deleted: false,
        authorKind: 'user', authorId, text, textTruncated: false, htmlTruncated: false, attachments: [], ...extra,
    };
}

const STORE_USER = `8:orgid:${ME}`;
const CHAT = '19:a@unq.gbl.spaces';

function stored(id: string, sentAtMs: number, text: string, extra: Partial<StoredMessage> = {}): StoredMessage {
    return { id, conversationId: storeConversationId(CHAT), fromSelf: false, sentAtMs, deleted: false, text, attachments: [], ...extra };
}

/** The local store as the runtime sees it: fixed rows per account. */
class FakeStore {
    conversationRows: StoredConversation[] = [];
    messageRows: StoredMessage[] = [];
    queries: StoredMessagesQuery[] = [];
    searches: unknown[] = [];
    closed = false;
    async conversations(account: StoreAccount) { return account.userId === STORE_USER ? this.conversationRows : []; }
    async messages(account: StoreAccount, conversationId: string, query: StoredMessagesQuery) {
        this.queries.push(query);
        if (account.userId !== STORE_USER) {return [];}
        return this.messageRows
            .filter(m => m.conversationId === conversationId)
            .filter(m => query.beforeMs === undefined || m.sentAtMs < query.beforeMs)
            .sort((a, b) => b.sentAtMs - a.sentAtMs)
            .slice(0, query.limit);
    }
    async search(_account: StoreAccount, text: string, options: { conversationId?: string; limit?: number }): Promise<StoredSearchHit[]> {
        this.searches.push([text, options]);
        return [{ conversationId: storeConversationId(CHAT), messageId: '1', sentAtMs: 1_000, snippet: 'say hello there', highlights: [[4, 9]] },
            { conversationId: 'channel/x/y', messageId: '9', sentAtMs: 900, snippet: 'hello', highlights: [[0, 5]] }];
    }
    enforceRetention() { return 0; }
    close() { this.closed = true; }
}

class FakeClient {
    sent: unknown[] = [];
    calls: string[] = [];
    listener?: (event: TeamsIc3LiveEvent) => void;
    policy?: TeamsIc3NotifyPolicy;
    muted: string[] = [];
    watches = 0;
    isWatching = false;
    failWith?: Error;
    disposed = false;

    async account() { return { tenantId: 't', userId: ME, displayName: 'Me' }; }
    async listChats(cursor?: unknown) {
        this.check();
        if (!cursor) {
            return { items: [
                { chatId: '19:a@unq.gbl.spaces', kind: 'oneOnOne', unread: true, lastActivity: '2026-12-13T07:00:00Z',
                    lastMessage: msg('19:a@unq.gbl.spaces', '1', '8:orgid:alex', 'hi', { senderName: 'Alex' }) },
            ], next: { page: 2 } as never, rawCount: 1 };
        }
        return { items: [{ chatId: '48:notes', kind: 'group', title: 'Notes' }], rawCount: 1 };
    }
    async readMessages(chatId: string) {
        this.check();
        return { items: [msg(chatId, '1', `8:orgid:${ME}`, 'mine'), msg(chatId, '2', '8:orgid:alex', 'yours', { modifiedAt: '2026-12-13T07:05:00Z' })], rawCount: 2 };
    }
    extras: unknown[] = [];
    async send(chatId: string, content: unknown, root?: string, _signal?: AbortSignal, extras?: unknown) {
        this.check(); this.sent.push([chatId, content, root]); this.extras.push(extras); return '99';
    }
    async downloadImage(attachmentId: string) { this.calls.push(`image ${attachmentId}`); return Buffer.from([0xff, 0xd8, 0xff, 0xe0]); }
    async edit() { this.calls.push('edit'); }
    async delete() { this.calls.push('delete'); }
    async react() { this.calls.push('react'); }
    async typing() { this.calls.push('typing'); }
    async markRead(chatId: string, id: string) { this.calls.push(`markRead ${chatId} ${id}`); }
    async watch(policy: TeamsIc3NotifyPolicy, onEvent: (event: TeamsIc3LiveEvent) => void) {
        this.watches++;
        this.policy = policy;
        this.listener = event => { if (event.kind === 'stopped') {this.isWatching = false;} onEvent(event); };
        this.isWatching = true;
    }
    unwatch() { this.isWatching = false; this.listener = undefined; }
    setNotifyPolicy(policy: TeamsIc3NotifyPolicy) { this.policy = policy; }
    setChatMuted(chatId: string, muted: boolean) { if (muted) {this.muted.push(chatId);} }
    chatViewed(chatId: string) { this.calls.push(`viewed ${chatId}`); }
    dispose() { this.disposed = true; }
    attached = 0;
    syncs = 0;
    backfills: string[] = [];
    backfillAdds?: () => number;
    async attachStore() { this.attached++; return { provider: 'teams', userId: STORE_USER }; }
    async syncStore() { this.syncs++; return { conversations: 1, messages: 2, pending: 0 }; }
    async backfill(conversationId: string) { this.backfills.push(conversationId); return this.backfillAdds?.() ?? 0; }
    private check() { if (this.failWith) {throw this.failWith;} }
}

describe('Connect RPC: MessagingService', () => {
    let tmpDir: string;
    let region: 'amer' | null;
    let regionListeners: (() => void)[];
    let clients: FakeClient[];
    let runtime: TeamsChatsRuntime;
    let server: http.Server;
    let baseUrl: string;
    let store: FakeStore | null;

    async function start(enabled?: boolean) {
        runtime = new TeamsChatsRuntime({
            dataDir: tmpDir,
            enabled,
            retryDelayMs: 10,
            syncDebounceMs: 0,
            openStore: store ? () => store as unknown as TeamsChatsStore : null,
            teams: { getIc3Region: () => region, onIc3RegionChange: l => { regionListeners.push(l); return () => {}; } },
            createClient: () => { const c = new FakeClient(); clients.push(c); return c as unknown as TeamsChatClient; },
        });
        const handleRpc = createRpcHandler(router => {
            registerMessagingService(router, runtime);
            router.service(EventService, createEventService({ watchMessages: createMessagingWatchHandler(runtime) }));
        });
        server = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-rpc-messaging-'));
        region = 'amer';
        regionListeners = [];
        clients = [];
        store = null;
    });

    afterEach(async () => {
        runtime.dispose();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const client = () => createCocClient(MessagingService, createCocTransport({ baseUrl }));
    const events = () => createCocClient(EventService, createCocTransport({ baseUrl }));
    const messagesWatch = create(WatchRequestSchema, {
        subscriptions: [{ id: 'messages', target: { case: 'messages', value: {} } }],
    });

    it('reports not configured without an IC3 region and fails reads cleanly', async () => {
        region = null;
        await start();
        const status = await client().getMessagingStatus({});
        expect(status.state).toBe(MessagingState.NOT_CONFIGURED);
        expect(status.error).toMatch(/region/);
        await expect(client().listConversations({})).rejects.toMatchObject({ code: Code.FailedPrecondition });
    });

    it('signs in for status and lists chats page by page', async () => {
        await start();
        const status = await client().getMessagingStatus({});
        expect(status.state).toBe(MessagingState.READY);
        expect(status.account).toMatchObject({ userId: ME, displayName: 'Me' });
        expect(status.notifyPolicy?.groups).toBe(GroupAlerts.MENTIONS_AND_REPLIES);
        const first = await client().listConversations({});
        expect(first.conversations.map(c => [c.id, c.kind, c.unread])).toEqual([['19:a@unq.gbl.spaces', ConversationKind.DIRECT, true]]);
        expect(first.conversations[0].lastMessage).toMatchObject({ text: 'hi', senderName: 'Alex', fromMe: false });
        expect(first.nextPageToken).not.toBe('');
        const second = await client().listConversations({ pageToken: first.nextPageToken });
        expect(second.conversations.map(c => [c.id, c.kind, c.title])).toEqual([['48:notes', ConversationKind.SELF, 'Notes']]);
        expect(second.nextPageToken).toBe('');
        await expect(client().listConversations({ pageToken: 'bogus' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('reads history, marks own messages and edits, and passes writes through', async () => {
        await start();
        await client().getMessagingStatus({});
        const { messages } = await client().listChatMessages({ conversationId: '19:x@thread.v2' });
        expect(messages.map(m => [m.id, m.fromMe, m.editedAt !== undefined])).toEqual([['1', true, false], ['2', false, true]]);
        const sent = await client().sendChatMessage({ conversationId: '19:x@thread.v2', text: '<b>hi</b>', html: true, threadRootId: '5' });
        expect(sent.messageId).toBe('99');
        expect(clients[0].sent).toEqual([['19:x@thread.v2', { text: '<b>hi</b>', html: true, mentions: [] }, '5']]);
        await client().editChatMessage({ conversationId: 'c', messageId: '1', text: 'x' });
        await client().deleteChatMessage({ conversationId: 'c', messageId: '1' });
        await client().setReaction({ conversationId: 'c', messageId: '1', reaction: 'like' });
        await client().sendTyping({ conversationId: 'c' });
        await client().updateConversation({ conversationId: 'c', readMessageId: '2', updateMask: { paths: ['read_message_id'] } });
        expect(clients[0].calls).toEqual(['edit', 'delete', 'react', 'typing', 'markRead c 2']);
        await expect(client().sendChatMessage({ conversationId: 'c', text: '' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('sends mentions, a quote and images, and reads inline images', async () => {
        await start();
        await client().getMessagingStatus({});
        const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
        await client().sendChatMessage({
            conversationId: 'c', text: '', mentions: [{ userId: 'alex', displayName: 'Alex' }],
            quote: { messageId: '7', senderId: 'alex', senderName: 'Alex', preview: 'the plan' },
            images: [{ data: png, filename: 'chart.png', mimeType: 'image/png' }],
        });
        expect(clients[0].sent[0]).toEqual(['c', { text: '', html: false, mentions: [{ userId: 'alex', displayName: 'Alex' }] }, undefined]);
        expect(clients[0].extras[0]).toEqual({
            quote: { messageId: '7', authorId: 'alex', authorName: 'Alex', preview: 'the plan' },
            images: [{ data: Buffer.from(png), filename: 'chart.png', mimeType: 'image/png' }],
        });
        await expect(client().sendChatMessage({ conversationId: 'c', text: 'x', threadRootId: '5', quote: { messageId: '7' } }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().sendChatMessage({
            conversationId: 'c', text: 'x', images: Array.from({ length: 11 }, () => ({ data: png, mimeType: 'image/png' })),
        })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().sendChatMessage({ conversationId: 'c', text: 'x', mentions: [{ userId: 'alex' }] }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
        const image = await client().getChatImage({ conversationId: 'c', attachmentId: 'ams/x/y' });
        expect(image.mimeType).toBe('image/jpeg');
        expect([...image.data]).toEqual([0xff, 0xd8, 0xff, 0xe0]);
        expect(clients[0].calls).toContain('image ams/x/y');
        expect(clients[0].sent).toHaveLength(1);
    });

    it('refuses networks without chats here, instead of answering with those of Teams', async () => {
        await start();
        const refused = { code: Code.InvalidArgument };
        for (const provider of [MessagingProvider.WHATSAPP, 99 as MessagingProvider]) {
            await expect(client().listConversations({ provider })).rejects.toMatchObject(refused);
            await expect(client().getMessagingStatus({ provider })).rejects.toMatchObject(refused);
        }
        await expect(client().sendChatMessage({ conversationId: 'matrix/x/!room', text: 'hi' })).rejects.toMatchObject(refused);
    });

    it('maps Teams errors, says when a write may have been delivered, and reports signed out', async () => {
        await start();
        clients[0].failWith = new TeamsOperationError('Teams send timed out', 'ic3', 'timeout', 'unknown');
        await expect(client().sendChatMessage({ conversationId: 'c', text: 'x' })).rejects.toMatchObject({
            code: Code.DeadlineExceeded, rawMessage: expect.stringMatching(/may have been delivered/),
        });
        clients[0].failWith = new TeamsOperationError('Sign in', 'ic3', 'authentication', 'not-attempted');
        await expect(client().listConversations({})).rejects.toMatchObject({ code: Code.Unauthenticated });
        clients[0].failWith = new Error('secret provider body');
        await expect(client().listConversations({})).rejects.toMatchObject({ rawMessage: 'Teams request failed' });
    });

    it('streams live events and notifications to watchers over one native watch, and restarts it when it stops', async () => {
        await start();
        const controller = new AbortController();
        const received: { case?: string; totalUnread: number }[] = [];
        const stream = (async () => {
            for await (const res of events().watch(messagesWatch, { signal: controller.signal })) {
                if (res.event.case === 'messaging') {
                    received.push({ case: res.event.value.event.case, totalUnread: res.event.value.totalUnread });
                }
            }
        })().catch(() => undefined);
        await vi.waitFor(() => expect(clients[0].listener).toBeDefined());
        expect(clients[0].policy).toEqual({ groups: 'mentionsAndReplies', doNotDisturb: false });
        const fake = clients[0];
        fake.listener!({ kind: 'messageAdded', message: msg('c', '7', '8:orgid:alex', 'yo') });
        fake.listener!({ kind: 'notify', totalUnread: 3, notification: { chatId: 'c', messageId: '7', preview: 'yo', reason: 'direct', unread: 1 } });
        fake.listener!({ kind: 'clear', chatId: 'c', totalUnread: 2 });
        await vi.waitFor(() => expect(received.length).toBe(5));
        expect(received).toEqual([
            { case: 'statusChanged', totalUnread: 0 }, { case: 'reconcile', totalUnread: 0 },
            { case: 'messageAdded', totalUnread: 0 }, { case: 'notify', totalUnread: 3 }, { case: 'cleared', totalUnread: 2 },
        ]);
        fake.listener!({ kind: 'stopped', reason: 'closed' });
        await vi.waitFor(() => expect(fake.watches).toBe(2));
        controller.abort();
        await stream;
        await vi.waitFor(() => expect(fake.isWatching).toBe(false));
    });

    it('persists mute and notify policy and applies them to the running watch', async () => {
        await start();
        const controller = new AbortController();
        const stream = (async () => { for await (const _ of events().watch(messagesWatch, { signal: controller.signal })) { /* drain */ } })().catch(() => undefined);
        await vi.waitFor(() => expect(clients[0].isWatching).toBe(true));
        const chatId = '19:a@unq.gbl.spaces';
        await client().updateConversation({ conversationId: chatId, muted: true, updateMask: { paths: ['muted'] } });
        expect((await client().listConversations({})).conversations[0].muted).toBe(true);
        const mutedSaved = JSON.parse(fs.readFileSync(path.join(tmpDir, 'messaging', 'teams-chats.json'), 'utf8'));
        expect(mutedSaved.muted).toEqual([chatId]);
        const updated = await client().updateConversation({
            notifyPolicy: { groups: GroupAlerts.OFF, doNotDisturb: true }, updateMask: { paths: ['notify_policy'] },
        });
        expect(updated.notifyPolicy).toMatchObject({ groups: GroupAlerts.OFF, doNotDisturb: true });
        await client().updateConversation({
            conversationId: 'c', readMessageId: '2', viewed: true, updateMask: { paths: ['read_message_id', 'viewed'] },
        });
        await client().updateConversation({ conversationId: chatId, muted: false, updateMask: { paths: ['muted'] } });
        expect((await client().listConversations({})).conversations[0].muted).toBe(false);
        expect(clients[0].muted).toEqual([chatId]);
        expect(clients[0].policy).toEqual({ groups: 'off', doNotDisturb: true });
        expect(clients[0].calls).toEqual(['markRead c 2', 'viewed c']);
        const saved = JSON.parse(fs.readFileSync(path.join(tmpDir, 'messaging', 'teams-chats.json'), 'utf8'));
        expect(saved).toEqual({ groups: 'off', doNotDisturb: true, muted: [] });
        controller.abort();
        await stream;
    });

    it('rebuilds the client when the IC3 region changes', async () => {
        await start();
        region = null;
        regionListeners.forEach(l => l());
        expect(clients[0].disposed).toBe(true);
        expect((await client().getMessagingStatus({})).state).toBe(MessagingState.NOT_CONFIGURED);
        region = 'amer';
        regionListeners.forEach(l => l());
        expect(clients).toHaveLength(2);
        expect((await client().getMessagingStatus({})).state).toBe(MessagingState.READY);
    });

    it('makes no Teams client while Messages is turned off, and stops a running watch when turned off', async () => {
        await start(false);
        expect(clients).toHaveLength(0);
        const off = await client().getMessagingStatus({});
        expect(off.state).toBe(MessagingState.NOT_CONFIGURED);
        expect(off.error).toMatch(/turned off/);
        await expect(client().listConversations({})).rejects.toMatchObject({ code: Code.FailedPrecondition });
        // Region changes while off still make no client.
        regionListeners.forEach(l => l());
        expect(clients).toHaveLength(0);

        const controller = new AbortController();
        const states: string[] = [];
        const stream = (async () => {
            for await (const res of events().watch(messagesWatch, { signal: controller.signal })) {
                if (res.event.case === 'messaging' && res.event.value.event.case === 'statusChanged') {
                    states.push(MessagingState[res.event.value.event.value.state]);
                }
            }
        })().catch(() => undefined);
        await vi.waitFor(() => expect(states).toEqual(['NOT_CONFIGURED']));

        runtime.setEnabled(true);
        await vi.waitFor(() => expect(clients[0]?.isWatching).toBe(true));
        expect((await client().getMessagingStatus({})).state).toBe(MessagingState.READY);
        runtime.setEnabled(true);
        expect(clients).toHaveLength(1);

        runtime.setEnabled(false);
        expect(clients[0].disposed).toBe(true);
        await vi.waitFor(() => expect(states.at(-1)).toBe('NOT_CONFIGURED'));
        expect(clients).toHaveLength(1);
        controller.abort();
        await stream;
    });

    describe('with the local message store', () => {
        beforeEach(() => { store = new FakeStore(); });

        async function watchUntilSynced() {
            const controller = new AbortController();
            const reasons: string[] = [];
            const stream = (async () => {
                for await (const res of events().watch(messagesWatch, { signal: controller.signal })) {
                    if (res.event.case === 'messaging' && res.event.value.event.case === 'reconcile') {
                        reasons.push(res.event.value.event.value.reason);
                    }
                }
            })().catch(() => undefined);
            await vi.waitFor(() => expect(reasons).toContain('synced'));
            return { stop: async () => { controller.abort(); await stream; }, reasons };
        }

        it('maps chat ids to store ids and back', () => {
            expect(storeConversationId('19:a-b_c.d@thread.v2')).toBe('chat/19%3Aa%2Db%5Fc%2Ed%40thread%2Ev2');
            expect(chatIdFromStore(storeConversationId('19:ü@x'))).toBe('19:ü@x');
            expect(chatIdFromStore('channel/a/b')).toBeUndefined();
            expect(chatIdFromStore('chat/%zz')).toBeUndefined();
        });

        it('attaches the store before the live watch, syncs it, and says so with a reconcile', async () => {
            await start();
            const watch = await watchUntilSynced();
            expect(clients[0].attached).toBeGreaterThan(0);
            expect(clients[0].syncs).toBe(1);
            const saved = JSON.parse(fs.readFileSync(path.join(tmpDir, 'messaging', 'teams-chats.json'), 'utf8'));
            expect(saved.storeAccount).toEqual({ provider: 'teams', userId: STORE_USER });
            await watch.stop();
            runtime.dispose();
            expect(store!.closed).toBe(true);
        });

        it('lists chats and history from the store once it holds them, paging with store tokens', async () => {
            await start();
            const watch = await watchUntilSynced();
            store!.conversationRows = [
                { id: storeConversationId(CHAT), kind: 'direct', unread: true, lastActivityMs: 2_000,
                    lastMessage: stored('m60', 2_000, 'latest', { authorName: 'Alex', authorId: '8:orgid:alex' }) },
                { id: 'channel/team/general', kind: 'channel', title: 'General' },
            ];
            store!.messageRows = Array.from({ length: 60 }, (_, i) => stored(`m${i + 1}`, 1_000 + i, `text ${i + 1}`,
                i === 0 ? { fromSelf: true, editedAtMs: 5_000 } : {}));
            const list = await client().listConversations({});
            expect(list.conversations.map(c => [c.id, c.kind, c.unread])).toEqual([[CHAT, ConversationKind.DIRECT, true]]);
            expect(list.conversations[0].lastMessage).toMatchObject({ id: 'm60', conversationId: CHAT, senderName: 'Alex', text: 'latest' });
            expect(list.nextPageToken).toBe('');

            const first = await client().listChatMessages({ conversationId: CHAT });
            expect(first.messages).toHaveLength(50);
            expect(first.messages[0]).toMatchObject({ id: 'm60', conversationId: CHAT });
            expect(first.nextPageToken).toMatch(/^store:/);
            const second = await client().listChatMessages({ conversationId: CHAT, pageToken: first.nextPageToken });
            expect(second.messages.map(m => m.id)).toEqual(['m10', 'm9', 'm8', 'm7', 'm6', 'm5', 'm4', 'm3', 'm2', 'm1']);
            expect(second.messages.at(-1)).toMatchObject({ fromMe: true });
            expect(second.messages.at(-1)!.editedAt).toBeDefined();
            expect(second.nextPageToken).toBe('');
            expect(clients[0].backfills).toEqual([storeConversationId(CHAT)]);
            await expect(client().listChatMessages({ conversationId: CHAT, pageToken: 'store:x' })).rejects.toMatchObject({ code: Code.InvalidArgument });
            await watch.stop();
        });

        it('reads Teams for a chat the store lacks and fills it in the background', async () => {
            await start();
            const watch = await watchUntilSynced();
            const { messages } = await client().listChatMessages({ conversationId: '19:x@thread.v2' });
            expect(messages.map(m => m.text)).toEqual(['mine', 'yours']);
            await vi.waitFor(() => expect(clients[0].backfills).toContain(storeConversationId('19:x@thread.v2')));
            const list = await client().listConversations({});
            expect(list.conversations.map(c => c.id)).toEqual([CHAT]);
            expect(list.nextPageToken).not.toBe('');
            await watch.stop();
        });

        it('searches the store and drops hits outside chats', async () => {
            await start();
            const watch = await watchUntilSynced();
            const { hits } = await client().searchMessages({ query: ' hello ', conversationId: CHAT, limit: 5 });
            expect(store!.searches).toEqual([['hello', { conversationId: storeConversationId(CHAT), limit: 5 }]]);
            expect(hits).toHaveLength(1);
            expect(hits[0]).toMatchObject({ conversationId: CHAT, messageId: '1', snippet: 'say hello there' });
            expect(hits[0].highlights.map(h => [h.start, h.length])).toEqual([[4, 5]]);
            await expect(client().searchMessages({ query: '  ' })).rejects.toMatchObject({ code: Code.InvalidArgument });
            await expect(client().searchMessages({ query: 'x', limit: 500 })).rejects.toMatchObject({ code: Code.InvalidArgument });
            await watch.stop();
        });

        it('reads the saved account\'s chats before Teams answers after a restart, and searches nothing without one', async () => {
            await start();
            expect((await client().searchMessages({ query: 'hello' })).hits).toEqual([]);
            fs.mkdirSync(path.join(tmpDir, 'messaging'), { recursive: true });
            fs.writeFileSync(path.join(tmpDir, 'messaging', 'teams-chats.json'),
                JSON.stringify({ groups: 'all', storeAccount: { provider: 'teams', userId: STORE_USER } }));
            runtime.dispose();
            store = new FakeStore();
            store.conversationRows = [{ id: storeConversationId(CHAT), kind: 'group', title: 'Team' }];
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
            await start();
            clients[0].failWith = new Error('offline');
            const list = await client().listConversations({});
            expect(list.conversations.map(c => [c.id, c.title])).toEqual([[CHAT, 'Team']]);
        });

        it('validates update masks and required update values before applying any changes', async () => {
            await start();
            await expect(client().updateConversation({ conversationId: 'c' })).rejects.toMatchObject({ code: Code.InvalidArgument });
            await expect(client().updateConversation({
                conversationId: 'c', muted: true, updateMask: { paths: ['muted', 'unknown'] },
            })).rejects.toMatchObject({ code: Code.InvalidArgument });
            await expect(client().updateConversation({
                conversationId: 'c', viewed: false, updateMask: { paths: ['viewed'] },
            })).rejects.toMatchObject({ code: Code.InvalidArgument });
            await expect(client().updateConversation({
                conversationId: 'c', updateMask: { paths: ['read_message_id'] },
            })).rejects.toMatchObject({ code: Code.InvalidArgument });
            await expect(client().updateConversation({
                updateMask: { paths: ['notify_policy'] },
            })).rejects.toMatchObject({ code: Code.InvalidArgument });
            expect(clients[0].muted).toEqual([]);
            expect(clients[0].calls).toEqual([]);
        });
    });
});
