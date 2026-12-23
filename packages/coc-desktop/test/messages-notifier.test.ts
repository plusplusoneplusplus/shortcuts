import { describe, expect, it, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import {
    WatchMessagesResponseSchema, WatchResponseSchema, type WatchMessagesResponse, type WatchResponse,
} from '@plusplusoneplusplus/coc-api';
import { messagesChatHash, startMessagesNotifier } from '../src/messages-notifier';

const DM = '19:alex@unq.gbl.spaces';

function stream() {
    const queue: WatchResponse[] = [];
    let wake: (() => void) | undefined;
    let fail: Error | undefined;
    const iterable = async function* (signal: AbortSignal) {
        while (!signal.aborted) {
            if (fail) { const e = fail; fail = undefined; throw e; }
            const next = queue.shift();
            if (next) { yield next; continue; }
            await new Promise<void>(resolve => { wake = resolve; signal.addEventListener('abort', () => resolve(), { once: true }); });
        }
    };
    return {
        watch: vi.fn(iterable),
        emit(event: WatchMessagesResponse['event'], totalUnread = 0) {
            queue.push(create(WatchResponseSchema, {
                subscriptionId: 'messages',
                event: { case: 'messaging', value: create(WatchMessagesResponseSchema, { event, totalUnread }) },
            }));
            wake?.();
        },
        end(code: string) {
            queue.push(create(WatchResponseSchema, {
                subscriptionId: 'messages', event: { case: 'ended', value: { code, message: '' } },
            }));
            wake?.();
        },
        fail(error: Error) { fail = error; wake?.(); },
    };
}

function harness(focused = false) {
    const s = stream();
    const shown: { title: string; body: string; onClick: () => void; closed: boolean }[] = [];
    const deps = {
        baseUrl: 'http://127.0.0.1:1',
        watch: s.watch,
        retryDelaysMs: [1],
        show: vi.fn((n: { title: string; body: string; onClick: () => void }) => {
            const entry = { ...n, closed: false };
            shown.push(entry);
            return { close: () => { entry.closed = true; } };
        }),
        setBadge: vi.fn(),
        isFocused: vi.fn(() => focused),
        openChat: vi.fn(),
        log: vi.fn(),
    };
    return { s, shown, deps, notifier: startMessagesNotifier(deps) };
}

const notify = (messageId: string, extra: Record<string, unknown> = {}) => ({
    case: 'notify' as const,
    value: { $typeName: 'coc.v1.MessagingNotification' as const, conversationId: DM, messageId, title: '', senderName: 'Alex Kim', preview: 'hi', reason: 'direct', unread: 1, ...extra },
});

describe('messages notifier', () => {
    it('shows one notification per chat, replaces it, and opens the chat on click', async () => {
        const { s, shown, deps, notifier } = harness();
        s.emit(notify('1'), 1);
        await vi.waitFor(() => expect(shown).toHaveLength(1));
        expect(shown[0]).toMatchObject({ title: 'Alex Kim', body: 'hi' });
        expect(deps.setBadge).toHaveBeenLastCalledWith(1);
        s.emit(notify('2', { title: 'Design review', preview: 'look' }), 2);
        await vi.waitFor(() => expect(shown).toHaveLength(2));
        expect(shown[0].closed).toBe(true);
        expect(shown[1]).toMatchObject({ title: 'Design review', body: 'Alex Kim: look' });
        shown[1].onClick();
        expect(deps.openChat).toHaveBeenCalledWith(DM);
        expect(shown[1].closed).toBe(true);
        notifier.stop();
    });

    it('names the network when a message has neither a title nor a sender', async () => {
        const { s, shown, notifier } = harness();
        s.emit(notify('1', { senderName: '' }));
        s.emit(notify('2', { senderName: '', conversationId: 'slack/T0ACME/D0JO' }));
        s.emit(notify('3', { senderName: '', conversationId: 'telegram/1000/u7' }));
        await vi.waitFor(() => expect(shown.map(n => n.title)).toEqual(['Teams', 'Slack', 'Telegram']));
        notifier.stop();
    });

    it('retracts the matching message, clears on read, and skips while focused', async () => {
        const { s, shown, deps, notifier } = harness();
        s.emit(notify('1'), 1);
        await vi.waitFor(() => expect(shown).toHaveLength(1));
        s.emit({ case: 'retract', value: { $typeName: 'coc.v1.MessageDeleted', conversationId: DM, messageId: 'other' } }, 1);
        s.emit({ case: 'retract', value: { $typeName: 'coc.v1.MessageDeleted', conversationId: DM, messageId: '1' } }, 0);
        await vi.waitFor(() => expect(shown[0].closed).toBe(true));
        expect(deps.setBadge).toHaveBeenLastCalledWith(0);
        deps.isFocused.mockReturnValue(true);
        s.emit(notify('3'), 1);
        s.emit({ case: 'cleared', value: { $typeName: 'coc.v1.ConversationRead', conversationId: DM } }, 0);
        await vi.waitFor(() => expect(deps.setBadge).toHaveBeenCalledTimes(4));
        expect(shown).toHaveLength(1);
        notifier.stop();
    });

    it('reconnects after a stream error but stops when the messages subscription is unavailable', async () => {
        const { s, deps, notifier } = harness();
        await vi.waitFor(() => expect(s.watch).toHaveBeenCalledTimes(1));
        s.fail(new Error('reset'));
        await vi.waitFor(() => expect(s.watch).toHaveBeenCalledTimes(2));
        s.end('unimplemented');
        await vi.waitFor(() => expect(deps.log).toHaveBeenCalledWith(
            '[coc-desktop] messages: EventService messages subscription unavailable; notifications off',
        ));
        expect(s.watch).toHaveBeenCalledTimes(2);
        expect(deps.show).not.toHaveBeenCalled();
        notifier.stop();
        expect(messagesChatHash(DM)).toBe('#messages/19%3Aalex%40unq.gbl.spaces');
    });
});
