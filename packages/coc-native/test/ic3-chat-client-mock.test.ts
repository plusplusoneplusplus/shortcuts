import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockTeamsServer, TeamsIc3Session } from '../src/sdks';
import type { TeamsIc3LiveEvent, TeamsIc3SessionOptions } from '../src/sdks';
import { overrideTeamsNatives } from '../src/teams/seams';
import { Ic3ChatClient } from '../src/teams/ic3/ic3-chat-client';

// The real native IC3 session, sending every request to messaging-sdk's
// in-memory Teams chat service instead of Teams.
const tenantId = '00000000-0000-0000-0000-000000000010';
const me = '00000000-0000-0000-0000-000000000001';
const ann = '00000000-0000-0000-0000-0000000000aa';
const PNG = Buffer.from('\x89PNG\r\n\x1a\nsynthetic', 'latin1');
const token = () => `header.${Buffer.from(JSON.stringify({ aud: 'https://ic3.teams.office.com',
    exp: Math.floor(Date.now() / 1000) + 3600, oid: me, tid: tenantId, name: 'Fixture' })).toString('base64url')}.signature`;

let server: MockTeamsServer;
let restore: () => void;
const clients: Ic3ChatClient[] = [];
beforeEach(() => {
    server = new MockTeamsServer(me, 'Fixture');
    server.addUser(ann, 'Ann Lee');
    const mock = server;
    restore = overrideTeamsNatives({
        Ic3Session: class extends TeamsIc3Session {
            constructor(options: TeamsIc3SessionOptions) { super({ ...options, mockServer: mock }); }
        },
    });
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected TypeScript HTTP request'); }));
});
afterEach(() => { clients.splice(0).forEach(c => c.dispose()); restore(); vi.unstubAllGlobals(); });

const client = () => {
    const value = new Ic3ChatClient({ region: 'amer', acquireToken: async () => token() });
    clients.push(value);
    return value;
};

describe('Ic3ChatClient against the mock Teams server', () => {
    it('reads the chats and history the service holds', async () => {
        const chat = server.createChat('group', 'Plans', [ann]);
        const asked = server.postAs(ann, chat, '<p>lunch?</p>');
        const chats = client();
        const page = await chats.listChats();
        expect(page.items).toHaveLength(1);
        expect(page.items[0]).toMatchObject({ chatId: chat, kind: 'group', title: 'Plans' });
        expect(page.items[0].lastMessage).toMatchObject({ messageId: asked, senderName: 'Ann Lee' });
        const history = await chats.readMessages(chat);
        expect(history.items.map(m => [m.messageId, m.authorId, m.text.trim()])).toEqual([[asked, ann, 'lunch?']]);
        expect(await chats.account()).toMatchObject({ tenantId, userId: me });
    });

    it('writes mentions, quoted replies and images that the service stores', async () => {
        const chat = server.createChat('oneOnOne', undefined, [ann]);
        const asked = server.postAs(ann, chat, '<p>ready?</p>');
        const chats = client();
        const sent = await chats.send(chat, { text: 'yes @Ann Lee', mentions: [{ userId: ann, displayName: 'Ann Lee' }] }, undefined, undefined, {
            quote: { messageId: asked, authorId: ann, authorName: 'Ann Lee', preview: 'ready?' },
            images: [{ data: PNG, filename: 'chart.png', mimeType: 'image/png' }],
        });
        const stored = server.messages(chat).find(m => m.id === sent)!;
        expect(stored).toMatchObject({ fromUserId: me, messageType: 'RichText/Html' });
        expect(JSON.parse(stored.mentionsJson!)).toMatchObject([{ mri: `8:orgid:${ann}`, displayName: 'Ann Lee' }]);
        expect(server.image(stored.imageIds[0])).toEqual(PNG);

        const mine = (await chats.readMessages(chat)).items.find(m => m.messageId === sent)!;
        expect(mine.quotedMessageId).toBe(asked);
        expect(mine.mentionedUserIds).toEqual([ann]);
        expect(await chats.downloadImage(mine.attachments[0].attachmentId!)).toEqual(PNG);
    });

    it('edits, reacts, marks read, types and deletes', async () => {
        const chat = server.createChat('group', undefined, [ann]);
        const asked = server.postAs(ann, chat, '<p>hi</p>');
        const chats = client();
        const sent = await chats.send(chat, { text: 'hello' });
        await chats.edit(chat, sent, { text: 'hello <b>all</b>', html: true });
        await chats.react(chat, asked, 'like');
        await chats.markRead(chat, asked);
        await chats.typing(chat);
        expect(server.messages(chat).find(m => m.id === sent)).toMatchObject({ edited: true, content: 'hello <b>all</b>' });
        expect((await chats.readMessages(chat)).items.find(m => m.messageId === asked)!.reactions)
            .toEqual([{ key: 'like', userIds: [me] }]);
        await chats.unreact(chat, asked, 'like');
        await chats.delete(chat, sent);
        expect(server.messages(chat).find(m => m.id === sent)).toMatchObject({ deleted: true });
        expect(server.readPosition(chat)).toMatch(new RegExp(`^${asked};`));
        expect(server.typingCount(chat)).toBe(1);
        // Only the account's own messages can be changed: the service refuses (403).
        await expect(chats.delete(chat, asked)).rejects.toMatchObject({ outcome: 'rejected' });
        expect(server.messages(chat).find(m => m.id === asked)).toMatchObject({ deleted: false });
    });

    it('reports service failures with what happened to the write', async () => {
        const chat = server.createChat('group', undefined, [ann]);
        const chats = client();
        server.failNext(429, 5);
        await expect(chats.send(chat, { text: 'hi' })).rejects.toMatchObject({ code: 'rate-limited', outcome: 'rejected' });
        expect(server.messages(chat)).toEqual([]);
        await expect(chats.readMessages('19:missing@thread.v2')).rejects.toMatchObject({ code: 'rejected' });
        server.signOut();
        await expect(chats.listChats()).rejects.toMatchObject({ code: 'authentication' });
    });

    it('streams live events, notifies, and resyncs after a dropped connection', async () => {
        const chat = server.createChat('oneOnOne', undefined, [ann]);
        const chats = client();
        const events: TeamsIc3LiveEvent[] = [];
        const until = async (test: (event: TeamsIc3LiveEvent) => boolean) => {
            await expect.poll(() => events.some(test), { timeout: 10_000 }).toBe(true);
            return events.find(test)!;
        };
        await chats.watch({}, event => events.push(event));
        // As the Messages view does: the chat list tells notifications which chats are direct.
        await chats.listChats();
        await until(e => e.kind === 'reconcile' && e.reason === 'reconnected');
        expect(chats.isWatching).toBe(true);

        const hello = server.postAs(ann, chat, '<p>hello</p>');
        expect(await until(e => e.kind === 'messageAdded')).toMatchObject({ message: { messageId: hello, senderName: 'Ann Lee' } });
        expect(await until(e => e.kind === 'notify')).toMatchObject({ notification: { chatId: chat, reason: 'direct' }, totalUnread: 1 });
        server.editAs(ann, chat, hello, '<p>hello again</p>');
        await until(e => e.kind === 'messageEdited');
        server.typingAs(ann, chat);
        expect(await until(e => e.kind === 'typing')).toMatchObject({ chatId: chat, userId: ann });
        // Read on the phone: the desktop notification goes away.
        server.readElsewhere(chat, hello);
        expect(await until(e => e.kind === 'read')).toMatchObject({ chatId: chat, messageId: hello });
        expect(await until(e => e.kind === 'clear')).toMatchObject({ chatId: chat, totalUnread: 0 });
        server.deleteAs(ann, chat, hello);
        expect(await until(e => e.kind === 'messageDeleted')).toMatchObject({ chatId: chat, messageId: hello });

        events.length = 0;
        server.refuseConnections(1);
        server.dropConnections();
        const missed = server.postAs(ann, chat, '<p>while away</p>');
        await until(e => e.kind === 'reconcile' && e.reason === 'reconnected');
        expect(events.filter(e => e.kind === 'messageAdded')).toEqual([]);
        expect((await chats.readMessages(chat)).items.some(m => m.messageId === missed)).toBe(true);
        const back = server.postAs(ann, chat, '<p>back</p>');
        expect(await until(e => e.kind === 'messageAdded')).toMatchObject({ message: { messageId: back } });

        chats.unwatch();
        await until(e => e.kind === 'stopped');
        expect(chats.isWatching).toBe(false);
        expect(server.connections()).toBe(0);
    });
});
