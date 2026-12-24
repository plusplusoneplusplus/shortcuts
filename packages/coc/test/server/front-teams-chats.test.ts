import { afterEach, describe, expect, it, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { Code, createClient, createRouterTransport, type HandlerContext } from '@connectrpc/connect';
import { MessagingProvider, MessagingService, MessagingState, WatchMessagesRequestSchema, type WatchMessagesResponse } from '@plusplusoneplusplus/coc-api';
import { InternalChannelError } from '@plusplusoneplusplus/coc-native';
import { FrontTeamsChats } from '../../src/server/messaging/front-teams-chats';
import type { AccountChatsRuntime } from '../../src/server/messaging/account-chats-runtime';
import { slackNetwork } from '../../src/server/messaging/chat-networks';
import { accountChatsOf } from '../../src/server/rpc/messaging-accounts';
import { createMessagingWatchHandler, registerMessagingService } from '../../src/server/rpc/messaging-service';

const READY = { statusChanged: { state: 'MESSAGING_STATE_READY' }, totalUnread: 3 };

/** coc-server's side: what it was asked, and what `answer` says. */
function setup(answer: (op: string, body: any) => unknown = () => null) {
    let region: 'amer' | 'emea' | null = null;
    const listeners = new Set<() => void>();
    const calls: [string, any][] = [];
    const chats = new FrontTeamsChats({
        dataDir: '/data', enabled: true,
        teams: {
            getIc3Region: () => region,
            adoptIc3Region: found => { region = found as 'emea'; listeners.forEach(tell => tell()); return true; },
            onIc3RegionChange: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
        },
        channel: {
            call: async (store: string, op: string, body: unknown) => {
                expect(store).toBe('teams_chats');
                await Promise.resolve();
                calls.push([op, body]);
                return (op === 'watch' ? answer(op, body) ?? READY : answer(op, body)) as never;
            },
        },
    });
    const client = createClient(MessagingService, createRouterTransport(router => { registerMessagingService(router, chats); }));
    const stop = new AbortController();
    const watch = (signal = stop.signal) => createMessagingWatchHandler(chats)(create(WatchMessagesRequestSchema), { signal } as HandlerContext)[Symbol.asyncIterator]();
    return { chats, client, calls, watch, stop, listeners };
}
const next = async (events: AsyncIterator<WatchMessagesResponse>) => (await events.next()).value as WatchMessagesResponse;

describe('Teams chats that coc-server owns', () => {
    let stop: AbortController | undefined;
    afterEach(() => { stop?.abort(); });

    it('tells coc-server the region and the switch, in order', async () => {
        const { chats, calls, listeners } = setup();
        chats.setEnabled(true);
        chats.setEnabled(false);
        chats.setEnabled(true);
        await chats.regionFound('emea');
        // Each telling has what holds when it is sent.
        expect(calls.at(-1)).toEqual(['configure', { dataDir: '/data', region: 'emea', enabled: true }]);
        expect(calls.every(([op]) => op === 'configure')).toBe(true);
        chats.dispose();
        expect(listeners.size).toBe(0);
    });

    it('hands requests on after the settings, and gives back answers and errors', async () => {
        let answer: unknown = '{"messageId":"7","later":1}';
        const { client, calls } = setup(op => op === 'call' ? answer : null);
        expect(await client.sendChatMessage({ conversationId: 'c', images: [{ data: new Uint8Array([1]), mimeType: 'image/png' }] })).toMatchObject({ messageId: '7' });
        expect(calls.map(([op]) => op)).toEqual(['configure', 'call']);
        expect(calls[1][1].method).toBe('SendChatMessage');
        expect(JSON.parse(calls[1][1].request)).toEqual({ conversationId: 'c', images: [{ data: 'AQ==', mimeType: 'image/png' }] });
        answer = { code: 'unauthenticated', message: 'sign in' };
        await expect(client.sendTyping({ conversationId: 'c' })).rejects.toMatchObject({ code: Code.Unauthenticated, rawMessage: 'sign in' });
    });

    it('keeps Slack requests here, and gives both networks the notification policy', async () => {
        const { chats, calls } = setup(op => op === 'call' ? '{"notifyPolicy":{"doNotDisturb":true}}' : null);
        const slack = { network: slackNetwork(), status: { state: 'signed-out', settings: { groups: 'all', doNotDisturb: false } }, setNotify: vi.fn() };
        const client = createClient(MessagingService, createRouterTransport(router => {
            registerMessagingService(router, chats, undefined, { accounts: [accountChatsOf(slack as unknown as AccountChatsRuntime)] });
        }));
        expect(await client.getMessagingStatus({ provider: MessagingProvider.SLACK })).toMatchObject({ state: MessagingState.SIGNED_OUT });
        expect(calls.filter(([op]) => op === 'call')).toEqual([]);
        const update = { updateMask: { paths: ['notify_policy'] }, notifyPolicy: { doNotDisturb: true } };
        expect(await client.updateConversation(update)).toMatchObject({ notifyPolicy: { doNotDisturb: true } });
        expect(calls.filter(([op]) => op === 'call').map(([, body]) => body.method)).toEqual(['UpdateConversation']);
        expect(slack.setNotify).toHaveBeenCalledWith(expect.objectContaining({ doNotDisturb: true }));
    });

    it('says unavailable, never the channel error, when coc-server does not answer', async () => {
        const failed = setup(() => { throw new InternalChannelError('unavailable', 'connect ECONNREFUSED 127.0.0.1:9'); });
        await expect(failed.client.listConversations({})).rejects.toMatchObject({ code: Code.Unavailable, rawMessage: 'Teams chats did not answer' });
        await expect(failed.watch().next()).rejects.toMatchObject({ code: Code.Unavailable });
        // The failed viewer is gone.
        await vi.waitFor(() => expect(failed.calls.at(-1)).toEqual(['watch', { viewers: false }]));
    });

    it('gives every viewer the status and then the live events, and tells who watches', async () => {
        const { chats, calls, watch, ...rest } = setup();
        stop = rest.stop;
        const mine = new AbortController();
        const [a, b] = [watch(), watch(mine.signal)];
        for (const events of [a, b]) {
            expect(await next(events)).toMatchObject({ event: { case: 'statusChanged' }, totalUnread: 3 });
            expect(await next(events)).toMatchObject({ event: { case: 'reconcile', value: { reason: 'startup' } }, totalUnread: 3 });
        }
        chats.liveEvent('{"typing":{"conversationId":"c","userId":"u"},"totalUnread":4,"later":1}');
        for (const events of [a, b]) {expect(await next(events)).toMatchObject({ event: { case: 'typing', value: { userId: 'u' } }, totalUnread: 4 });}

        const ended = b.next();
        mine.abort();
        expect((await ended).done).toBe(true);
        expect(calls.filter(([op]) => op === 'watch').map(([, body]) => body.viewers)).toEqual([true, true]);
        // A viewer that falls behind is told to read again.
        for (let i = 0; i < 501; i++) {chats.liveEvent(`{"typing":{"conversationId":"${i}"},"totalUnread":${i}}`);}
        expect(await next(a)).toMatchObject({ event: { case: 'reconcile', value: { reason: 'overflow' } }, totalUnread: 500 });
        const last = a.next();
        stop.abort();
        await last;
        await vi.waitFor(() => expect(calls.at(-1)).toEqual(['watch', { viewers: false }]));
    });
});
