import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamsIc3LiveEvent, TeamsIc3Request, TeamsIc3SessionOptions } from '@plusplusoneplusplus/coc-native';

const native = vi.hoisted(() => ({
    requests: [] as { kind: string; purpose: string }[],
    watch: undefined as undefined | ((event: TeamsIc3LiveEvent) => void),
    settings: [] as unknown[],
    fail: undefined as undefined | Error,
}));
vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => {
    const original = await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>();
    return {
        ...original,
        TeamsIc3Session: class {
            constructor(private readonly options: TeamsIc3SessionOptions) {}
            async connect(signal = new AbortController().signal) {
                const credential = await this.options.credentials.getCredential({ purpose: 'read', forceRefresh: false, signal });
                return { tenantId: credential.tenantId, userId: credential.userId };
            }
            async request(request: TeamsIc3Request) {
                if (native.fail) throw native.fail;
                native.requests.push({ kind: request.kind, purpose: 'request' });
                switch (request.kind) {
                    case 'listChats': return { kind: 'chats', page: { items: [{ chatId: '19:a@thread.v2', kind: 'group', title: 'T' }], rawCount: 1 } };
                    case 'readMessages': return { kind: 'messages', page: { items: [], rawCount: 0 } };
                    case 'sendMessage': return { kind: 'sent', messageId: '42' };
                    default: return { kind: 'ok' };
                }
            }
            watch(options: unknown, onEvent: (event: TeamsIc3LiveEvent) => void) { native.settings.push(options); native.watch = onEvent; }
            unwatch() { native.watch?.({ kind: 'stopped', reason: 'unwatched' }); }
            setNotifyPolicy(policy: unknown) { native.settings.push(policy); }
            setChatMuted(chatId: string, muted: boolean) { native.settings.push({ chatId, muted }); }
            chatViewed(chatId: string) { native.settings.push({ viewed: chatId }); }
            attachStore(store: unknown) { native.settings.push({ attached: store }); return { provider: 'teams', userId: objectId }; }
            async syncOnce() { native.requests.push({ kind: 'syncOnce', purpose: 'sync' }); return { conversations: 1, messages: 2, pending: 0 }; }
            async backfill(id: string, pages: number) { native.requests.push({ kind: `backfill ${id} ${pages}`, purpose: 'sync' }); return 3; }
            dispose() {}
        },
    };
});

const tenantId = '00000000-0000-0000-0000-000000000010';
const objectId = '00000000-0000-0000-0000-000000000001';
const token = () => `header.${Buffer.from(JSON.stringify({ aud: 'https://ic3.teams.office.com',
    exp: Math.floor(Date.now() / 1000) + 3600, oid: objectId, tid: tenantId, name: 'Fixture' })).toString('base64url')}.signature`;

import { Ic3ChatClient } from '../../src/teams/ic3/ic3-chat-client';
import { TeamsOperationError } from '../../src/teams/operations';

beforeEach(() => {
    native.requests = []; native.settings = []; native.watch = undefined; native.fail = undefined;
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected TypeScript HTTP request'); }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const client = (region: 'emea' | undefined = 'emea') => new Ic3ChatClient({ region, acquireToken: async () => token() });

describe('Ic3ChatClient', () => {
    it('reads chats and history and writes through one native session', async () => {
        const chats = client();
        expect((await chats.listChats()).items[0]).toMatchObject({ chatId: '19:a@thread.v2', title: 'T' });
        await chats.readMessages('19:a@thread.v2', { threadRootId: '1' });
        expect(await chats.send('19:a@thread.v2', { text: 'hi' })).toBe('42');
        await chats.edit('19:a@thread.v2', '42', { text: 'hello', html: true });
        await chats.delete('19:a@thread.v2', '42');
        await chats.react('19:a@thread.v2', '42', 'like');
        await chats.unreact('19:a@thread.v2', '42', 'like');
        await chats.typing('19:a@thread.v2');
        await chats.markRead('19:a@thread.v2', '42');
        expect(native.requests.map(r => r.kind)).toEqual([
            'listChats', 'readMessages', 'sendMessage', 'editMessage', 'deleteMessage', 'setReaction', 'removeReaction', 'sendTyping', 'markRead',
        ]);
        expect(await chats.account()).toMatchObject({ tenantId, userId: objectId, displayName: 'Fixture' });
        chats.dispose();
    });

    it('rejects before credentials or network without a region', async () => {
        await expect(new Ic3ChatClient({ acquireToken: async () => token() }).listChats()).rejects.toMatchObject({ code: 'configuration', outcome: 'not-attempted' });
    });

    it('reports an interrupted write as possibly delivered', async () => {
        const chats = client();
        await chats.listChats();
        const controller = new AbortController();
        native.fail = new Error('boom');
        await expect(chats.send('19:a@thread.v2', { text: 'x' }, undefined, controller.signal))
            .rejects.toMatchObject({ outcome: 'unknown' });
        await expect(chats.listChats()).rejects.toMatchObject({ outcome: 'not-attempted' });
    });

    it('runs one watch and changes its settings only while it runs', async () => {
        const chats = client();
        expect(() => chats.setNotifyPolicy({ groups: 'all' })).toThrow(TeamsOperationError);
        const events: TeamsIc3LiveEvent[] = [];
        await chats.watch({ groups: 'mentionsAndReplies' }, event => events.push(event));
        expect(chats.isWatching).toBe(true);
        expect(native.settings[0]).toEqual({ notify: { groups: 'mentionsAndReplies' } });
        chats.setNotifyPolicy({ doNotDisturb: true });
        chats.setChatMuted('19:a@thread.v2', true);
        chats.chatViewed('19:a@thread.v2');
        native.watch!({ kind: 'reconcile', reason: 'startup' });
        chats.unwatch();
        expect(chats.isWatching).toBe(false);
        expect(events.map(e => e.kind)).toEqual(['reconcile', 'stopped']);
        expect(native.settings.slice(1)).toEqual([{ doNotDisturb: true }, { chatId: '19:a@thread.v2', muted: true }, { viewed: '19:a@thread.v2' }]);
    });

    it('attaches a message store once per session and syncs and backfills through it', async () => {
        const chats = client();
        await expect(chats.syncStore()).rejects.toMatchObject({ code: 'configuration', outcome: 'not-attempted' });
        const store = { name: 'store' };
        expect(await chats.attachStore(store as never)).toEqual({ provider: 'teams', userId: objectId });
        expect(await chats.syncStore()).toEqual({ conversations: 1, messages: 2, pending: 0 });
        expect(await chats.backfill('chat/x', 2)).toBe(3);
        await chats.watch(undefined, () => undefined);
        expect(native.settings.filter(s => (s as { attached?: unknown }).attached)).toEqual([{ attached: store }]);
        expect(native.requests.map(r => r.kind)).toEqual(['syncOnce', 'backfill chat/x 2']);
    });
});
