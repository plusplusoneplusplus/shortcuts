import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
import { watchPageEvents, HIDDEN_WATCH_GRACE_MS, WATCH_FIRST_RESPONSE_TIMEOUT_MS, WATCH_RESPONSE_TIMEOUT_MS, CHANGES_HANDOFF_DRAIN_MS, nextWatchRetryMs } from '../../../src/react/api/pageWatch';
import { remoteServerStateForApiBase, requestRemoteWatchRetry, resetRemoteConnectionStoreForTests, setRemoteServerStatuses } from '../../../src/react/features/remote-shell/remoteConnectionStatus';
import { fakeWatchStream, type FakeWatchStream } from '../../helpers/watch-stream';

const controllers: AbortController[] = [];
let streams: Array<FakeWatchStream & { signal: AbortSignal; url: string }>;
let fetchMock: ReturnType<typeof vi.fn>;
const flush = () => vi.advanceTimersByTimeAsync(0);
const target = () => ({ apiBase: '/api', fetch: fetchMock });
function listen(subscription: Parameters<typeof watchPageEvents>[1], apiBase = '/api') {
    const abort = new AbortController();
    controllers.push(abort);
    const events: unknown[] = [];
    const disconnect = vi.fn();
    const resync = vi.fn();
    const done = (async () => {
        for await (const response of watchPageEvents({ ...target(), apiBase }, subscription, abort.signal, disconnect, resync)) {
            events.push(response.event);
        }
    })();
    return { abort, events, disconnect, resync, done };
}
beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    streams = [];
    fetchMock = vi.fn(async (url, init) => {
        const stream = fakeWatchStream(init);
        streams.push({ ...stream, signal: init.signal, url: String(url) });
        return stream.response;
    });
});
afterEach(async () => {
    resetRemoteConnectionStoreForTests();
    for (const controller of controllers.splice(0)) controller.abort();
    await flush();
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe('page-local Watch owner', () => {
    it.each([
        { warmOnly: false, kind: 'conversation-snapshot', data: { turns: [{ role: 'assistant', content: 'Reply so far' }] } },
        { warmOnly: true, kind: 'warm_status', data: { status: 'warm' } },
    ])('gives a late chat reader its own initial $kind', async ({ warmOnly, kind, data }) => {
        const subscription = { case: 'chat' as const, value: { chatId: 'same-chat', activity: true, warmOnly } };
        const first = listen(subscription);
        await flush();
        const initialId = streams[0].request.subscriptions[0].id;
        const activity = { kind, data };
        streams[0].push({ subscriptionId: initialId, activity });
        await flush();
        const expected = { case: 'activity', value: expect.objectContaining(activity) };
        expect(first.events).toContainEqual(expected);

        const second = listen(subscription);
        await flush();
        expect(streams).toHaveLength(2); // Replacement of the same chat lane, not another lane.
        const subscriptions = streams[1].request.subscriptions;
        expect(subscriptions).toHaveLength(2);
        expect(new Set(subscriptions.map((sub: { id: string }) => sub.id)).size).toBe(2);
        expect(subscriptions.map((sub: { chat: unknown }) => sub.chat)).toEqual([
            subscriptions[0].chat, subscriptions[0].chat,
        ]);
        for (const sub of subscriptions) streams[1].push({ subscriptionId: sub.id, activity });
        await flush();
        expect(first.events).toContainEqual(expected);
        expect(second.events).toEqual([expected]);
        expect(streams[0].signal.aborted).toBe(true);
        expect(first.disconnect).not.toHaveBeenCalled();
        expect(second.disconnect).not.toHaveBeenCalled();
    });

    it('coalesces different consumers into one stream and reference-counts identical subscriptions', async () => {
        const a = listen({ case: 'changes', value: {} });
        const b = listen({ case: 'files', value: { repoId: 'ws' } });
        const same = listen({ case: 'files', value: { repoId: 'ws' } });
        await flush();
        expect(streams).toHaveLength(1);
        expect(streams[0].request.subscriptions).toHaveLength(2);
        streams[0].push({ subscriptionId: 'files', filesChanged: { dirs: ['src'] } });
        await flush();
        expect(b.events).toHaveLength(1);
        expect(same.events).toEqual(b.events);
        b.abort.abort();
        await flush();
        expect(streams).toHaveLength(1);
        same.abort.abort();
        await flush();
        streams[1].push({ heartbeat: true });
        await flush();
        expect(streams[0].signal.aborted).toBe(true);
        expect(streams[1].request.subscriptions).toHaveLength(1);
        a.abort.abort();
        expect(streams[1].signal.aborted).toBe(true);
    });

    it('keeps chat traffic separate so list membership does not restart chats', async () => {
        const chat = listen({ case: 'chat', value: { chatId: 'c', activity: true } });
        await flush();
        streams[0].push({ subscriptionId: 'chat', activity: { kind: 'conversation-snapshot', data: { revision: 1 } } });
        await flush();
        const files = listen({ case: 'files', value: { repoId: 'ws' } });
        await flush();
        expect(streams[0].signal.aborted).toBe(false);
        streams[0].push({ subscriptionId: 'chat', activity: { kind: 'chunk', data: { content: 'new' } } });
        await flush();
        expect(chat.events).toHaveLength(2);
        expect(chat.disconnect).not.toHaveBeenCalled();
        files.abort.abort();
        await flush();
        expect(streams).toHaveLength(2);
        expect(streams[0].signal.aborted).toBe(false);
    });

    it('closes after thirty seconds hidden, keeps intent and reconnects once on visibility', async () => {
        const a = listen({ case: 'changes', value: {} });
        await flush();
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(HIDDEN_WATCH_GRACE_MS - 1);
        expect(streams[0].signal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(streams[0].signal.aborted).toBe(true);
        const files = listen({ case: 'files', value: { repoId: 'ws' } });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(streams).toHaveLength(1);
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
        document.dispatchEvent(new Event('visibilitychange'));
        await flush();
        expect(streams).toHaveLength(2);
        streams[1].push({ subscriptionId: 'changes', synced: true });
        streams[1].push({ subscriptionId: 'files', synced: true });
        await flush();
        expect(a.events).toHaveLength(1);
        expect(files.events).toHaveLength(1);
    });

    it('keeps a fresh stream when visible again or online', async () => {
        const changes = listen({ case: 'changes', value: {} });
        await flush();
        streams[0].push({ heartbeat: true });
        streams[0].push({ subscriptionId: 'changes', synced: true });
        await flush();
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(5_000);
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('online'));
        await flush();
        expect(streams).toHaveLength(1);
        expect(changes.disconnect).not.toHaveBeenCalled();
        expect(streams[0].signal.aborted).toBe(false);
    });

    it.each(['visible', 'online'])('reconnects a stale stream on %s after the clock advances', async trigger => {
        const changes = listen({ case: 'changes', value: {} });
        await flush();
        streams[0].push({ heartbeat: true });
        streams[0].push({ subscriptionId: 'changes', synced: true });
        await flush();
        // A sleeping laptop advances the clock without running the heartbeat timers.
        vi.setSystemTime(Date.now() + 40_000);
        if (trigger === 'visible') document.dispatchEvent(new Event('visibilitychange'));
        else window.dispatchEvent(new Event('online'));
        await flush();
        expect(streams).toHaveLength(2);
        expect(streams[0].signal.aborted).toBe(true);
        streams[1].push({ heartbeat: true });
        streams[1].push({ subscriptionId: 'changes', synced: true });
        await flush();
        expect(changes.events.filter((event: any) => event.case === 'synced')).toHaveLength(2);
    });

    it('allows a first chat snapshot to arrive after sixty seconds', async () => {
        const chat = listen({ case: 'chat', value: { chatId: 'slow', activity: true } });
        await flush();
        await vi.advanceTimersByTimeAsync(60_000);
        window.dispatchEvent(new Event('online'));
        await flush();
        expect(streams).toHaveLength(1);
        expect(streams[0].signal.aborted).toBe(false);
        streams[0].push({ subscriptionId: 'chat', activity: { kind: 'conversation-snapshot', data: { revision: 1 } } });
        await flush();
        expect(chat.events).toContainEqual(expect.objectContaining({
            case: 'activity', value: expect.objectContaining({ kind: 'conversation-snapshot' }),
        }));
    });

    it('increases both first and later response limits after timeouts, including after an initial heartbeat', async () => {
        const chat = listen({ case: 'chat', value: { chatId: 'slow', activity: true } });
        await flush();
        await vi.advanceTimersByTimeAsync(WATCH_FIRST_RESPONSE_TIMEOUT_MS);
        expect(streams[0].signal.aborted).toBe(true);
        await vi.advanceTimersByTimeAsync(3_000);
        expect(streams).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(streams[1].signal.aborted).toBe(false);
        streams[1].push({ heartbeat: true });
        await flush();
        await vi.advanceTimersByTimeAsync(WATCH_RESPONSE_TIMEOUT_MS * 2);
        expect(streams[1].signal.aborted).toBe(true);
        await vi.advanceTimersByTimeAsync(3_000);
        expect(streams).toHaveLength(3);
        streams[2].push({ heartbeat: true });
        await flush();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(streams[2].signal.aborted).toBe(false);
        streams[2].push({ subscriptionId: 'chat', activity: { kind: 'conversation-snapshot', data: { revision: 2 } } });
        await flush();
        expect(chat.events).toContainEqual(expect.objectContaining({
            case: 'activity', value: expect.objectContaining({ kind: 'conversation-snapshot' }),
        }));
    });

    it('resets the timeout only after a fully synced stream delivers for a minute', async () => {
        listen({ case: 'chat', value: { chatId: 'slow', activity: true } });
        await flush();
        for (const [index, limit] of [WATCH_RESPONSE_TIMEOUT_MS, WATCH_RESPONSE_TIMEOUT_MS * 2].entries()) {
            streams[index].push({ heartbeat: true });
            await flush();
            await vi.advanceTimersByTimeAsync(limit);
            expect(streams[index].signal.aborted).toBe(true);
            await vi.advanceTimersByTimeAsync(3_000);
        }
        const healthy = streams[2];
        healthy.push({ heartbeat: true });
        await flush();
        for (let i = 0; i < 5; i++) {
            await vi.advanceTimersByTimeAsync(15_000);
            healthy.push({ heartbeat: true });
            await flush();
        }
        // Heartbeats without the initial snapshot must not reset the timeout.
        await vi.advanceTimersByTimeAsync(30_000);
        expect(healthy.signal.aborted).toBe(false);
        healthy.push({ subscriptionId: 'chat', activity: { kind: 'conversation-snapshot', data: {} } });
        await flush();
        for (let i = 0; i < 4; i++) {
            await vi.advanceTimersByTimeAsync(15_000);
            healthy.push({ heartbeat: true });
            await flush();
        }
        await vi.advanceTimersByTimeAsync(WATCH_RESPONSE_TIMEOUT_MS - 1);
        expect(healthy.signal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(healthy.signal.aborted).toBe(true);
    });

    it('caps the response timeout at eight times the base', async () => {
        listen({ case: 'chat', value: { chatId: 'slow', activity: true } });
        await flush();
        for (const [index, factor] of [1, 2, 4, 8].entries()) {
            streams[index].push({ heartbeat: true });
            await flush();
            await vi.advanceTimersByTimeAsync(WATCH_RESPONSE_TIMEOUT_MS * factor);
            expect(streams[index].signal.aborted).toBe(true);
            await vi.advanceTimersByTimeAsync(3_000);
        }
        streams[4].push({ heartbeat: true });
        await flush();
        await vi.advanceTimersByTimeAsync(WATCH_RESPONSE_TIMEOUT_MS * 8 - 1);
        expect(streams[4].signal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(streams[4].signal.aborted).toBe(true);
    });

    it('waits for every subscription to sync before starting the healthy minute', async () => {
        listen({ case: 'changes', value: {} });
        listen({ case: 'files', value: { repoId: 'ws' } });
        await flush();
        streams[0].push({ heartbeat: true });
        await flush();
        await vi.advanceTimersByTimeAsync(WATCH_RESPONSE_TIMEOUT_MS);
        await vi.advanceTimersByTimeAsync(3_000);
        const stream = streams[1];
        stream.push({ subscriptionId: 'changes', synced: true });
        await flush();
        for (let i = 0; i < 4; i++) {
            await vi.advanceTimersByTimeAsync(15_000);
            stream.push({ heartbeat: true });
            await flush();
        }
        await vi.advanceTimersByTimeAsync(30_000);
        expect(stream.signal.aborted).toBe(false);
        stream.push({ subscriptionId: 'files', synced: true });
        await flush();
        for (let i = 0; i < 4; i++) {
            await vi.advanceTimersByTimeAsync(15_000);
            stream.push({ heartbeat: true });
            await flush();
        }
        await vi.advanceTimersByTimeAsync(WATCH_RESPONSE_TIMEOUT_MS);
        expect(stream.signal.aborted).toBe(true);
    });

    it('reconnects a frozen stream after a missed Watch heartbeat', async () => {
        const changes = listen({ case: 'changes', value: {} });
        await flush();
        streams[0].push({ heartbeat: true });
        streams[0].push({ subscriptionId: 'changes', synced: true });
        await flush();

        await vi.advanceTimersByTimeAsync(WATCH_RESPONSE_TIMEOUT_MS);
        await flush();
        expect(changes.disconnect).toHaveBeenCalledWith(expect.objectContaining({ message: 'Watch response timed out' }));
        expect(streams[0].signal.aborted).toBe(true);

        await vi.advanceTimersByTimeAsync(3_000);
        await flush();
        expect(streams).toHaveLength(2);
        streams[1].push({ heartbeat: true });
        streams[1].push({ subscriptionId: 'changes', synced: true });
        await flush();
    });

    it('retries immediately on online while waiting', async () => {
        listen({ case: 'changes', value: {} });
        await flush();
        streams[0].push({ heartbeat: true });
        streams[0].end();
        await flush();
        window.dispatchEvent(new Event('online'));
        await flush();
        expect(streams).toHaveLength(2);
        expect(streams[0].signal.aborted).toBe(true);
    });

    it('isolates a failed server and cancels its retry with its last subscriber', async () => {
        listen({ case: 'changes', value: {} }, 'https://healthy.test/api');
        const bad = listen({ case: 'changes', value: {} }, 'https://down.test/api');
        await flush();
        streams[1].end();
        await flush();
        expect(streams[1].signal.aborted).toBe(true);
        expect(streams[0].signal.aborted).toBe(false);
        expect(bad.disconnect).toHaveBeenCalledTimes(1);
        bad.abort.abort();
        await vi.advanceTimersByTimeAsync(15_000);
        streams[0].push({ heartbeat: true });
        await flush();
        await vi.advanceTimersByTimeAsync(15_000);
        streams[0].push({ heartbeat: true });
        await flush();
        expect(streams).toHaveLength(2);
    });

    it('keeps healthy subscriptions when one target ends', async () => {
        const a = listen({ case: 'changes', value: {} });
        listen({ case: 'files', value: { repoId: 'ws' } });
        await flush();
        streams[0].push({ subscriptionId: 'files', ended: { code: 'unavailable' } });
        streams[0].push({ subscriptionId: 'changes', changed: { topic: 'chats' } });
        await flush();
        expect(a.events).toHaveLength(1);
        expect(streams[0].signal.aborted).toBe(false);
    });

    it('logs overflow and leaves existing refresh active instead of throwing', async () => {
        for (let i = 0; i < 32; i++) listen({ case: 'files', value: { repoId: String(i) } });
        const overflow = listen({ case: 'files', value: { repoId: 'overflow' } });
        expect(overflow.disconnect).toHaveBeenCalledWith(expect.objectContaining({ message: 'Watch subscription limit reached' }));
        await flush();
        expect(streams).toHaveLength(1);
        expect(streams[0].request.subscriptions).toHaveLength(32);
    });

    it('keeps reading the old stream until the replacement opens, without duplicate synced', async () => {
        const notifications = listen({ case: 'notifications', value: {} });
        const changes = listen({ case: 'changes', value: {} });
        await flush();
        streams[0].push({ heartbeat: true });
        streams[0].push({ subscriptionId: 'changes', synced: true });
        await flush();
        const files = listen({ case: 'files', value: { repoId: 'ws' } });
        await flush();
        expect(streams[0].signal.aborted).toBe(false);
        streams[0].push({ subscriptionId: 'notifications', notification: { projectId: 'p', chatId: 'c', title: 'Boundary event' } });
        streams[0].push({ subscriptionId: 'changes', changed: { topic: 'chats', ids: ['before'] } });
        await flush();
        streams[1].push({ heartbeat: true });
        streams[1].push({ subscriptionId: 'changes', synced: true });
        streams[1].push({ subscriptionId: 'changes', changed: { topic: 'chats', ids: ['after'] } });
        await flush();
        // The old stream stays open briefly for change signals it held back.
        expect(streams[0].signal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(CHANGES_HANDOFF_DRAIN_MS);
        expect(streams[0].signal.aborted).toBe(true);
        expect(notifications.events.filter((event: any) => event.case === 'notification')).toHaveLength(1);
        expect(changes.events.filter((event: any) => event.case === 'synced')).toHaveLength(1);
        expect(changes.disconnect).not.toHaveBeenCalled();
        files.abort.abort();
        await flush();
        streams[1].push({ subscriptionId: 'changes', changed: { topic: 'chats', ids: ['during-remove'] } });
        streams[2].push({ heartbeat: true });
        streams[2].push({ subscriptionId: 'changes', synced: true });
        await flush();
        expect(changes.events.filter((event: any) => event.case === 'changed')).toHaveLength(3);
    });

    it('retains the old transport when the candidate cannot open and retries', async () => {
        const changes = listen({ case: 'changes', value: {} });
        await flush();
        streams[0].push({ heartbeat: true });
        await flush();
        fetchMock.mockRejectedValueOnce(new Error('unavailable'));
        listen({ case: 'files', value: { repoId: 'ws' } });
        await flush();
        streams[0].push({ subscriptionId: 'changes', changed: { topic: 'chats' } });
        await flush();
        expect(streams[0].signal.aborted).toBe(false);
        expect(changes.disconnect).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(3000);
        expect(streams).toHaveLength(2);
    });

    it('does not ask a retained changes subscription to resync, and publishes no second synced', async () => {
        const changes = listen({ case: 'changes', value: {} });
        await flush();
        streams[0].push({ heartbeat: true });
        streams[0].push({ subscriptionId: 'changes', synced: true });
        await flush();
        expect(changes.resync).not.toHaveBeenCalled();
        listen({ case: 'files', value: { repoId: 'ws' } });
        await flush();
        expect(changes.resync).not.toHaveBeenCalled();
        streams[1].push({ heartbeat: true });
        streams[1].push({ subscriptionId: 'changes', synced: true });
        await flush();
        // The old stream delivers its held-back signals instead (CHANGES_HANDOFF_DRAIN_MS).
        expect(changes.resync).not.toHaveBeenCalled();
        expect(changes.events.filter((e: any) => e.case === 'synced')).toHaveLength(1);
        expect(changes.disconnect).not.toHaveBeenCalled();
    });

    it('switches chat subscriptions without reopening the lists transport', async () => {
        listen({ case: 'changes', value: {} });
        const firstChat = listen({ case: 'chat', value: { chatId: 'first', activity: true } });
        await flush();
        streams[0].push({ heartbeat: true });
        streams[1].push({ heartbeat: true });
        await flush();
        firstChat.abort.abort();
        listen({ case: 'chat', value: { chatId: 'second', activity: true } });
        await flush();
        expect(streams).toHaveLength(3);
        expect(streams[0].signal.aborted).toBe(false);
        expect(streams[2].request.subscriptions[0].chat.chatId).toBe('second');
    });

    it('keeps chat deltas on the old source until the replacement snapshot, then rejects late old tool events', async () => {
        const chat = listen({ case: 'chat', value: { chatId: 'c', activity: true } });
        const activity = (kind: string, data: unknown) => ({ subscriptionId: 'chat', activity: { kind, data } });
        await flush();
        streams[0].push(activity('conversation-snapshot', { turns: [] }));
        await flush();
        const warm = listen({ case: 'chat', value: { chatId: 'c', activity: true, warmOnly: true } });
        await flush();
        streams[1].push({ heartbeat: true }); // Must not switch away from old chat yet.
        streams[0].push(activity('tool-start', { toolCallId: 'task-1', toolName: 'task' }));
        await flush();
        const tools = () => chat.events.filter((e: any) => e.value?.kind === 'tool-start');
        expect(tools()).toHaveLength(1);
        const snapshot = { turns: [{ role: 'assistant', turnIndex: 1, content: '', timeline: [
            { type: 'tool-start', toolCall: { id: 'task-1', toolName: 'task', status: 'running' } },
        ] }] };
        streams[1].push(activity('conversation-snapshot', snapshot));
        streams[0].push(activity('tool-start', { toolCallId: 'task-1', toolName: 'task' }));
        streams[0].push(activity('tool-complete', { toolCallId: 'task-1', result: 'late old result' }));
        await flush();
        expect(tools()).toHaveLength(1);
        expect(JSON.stringify(chat.events)).not.toContain('late old result');
        const warmId = streams[1].request.subscriptions.find((sub: any) => sub.chat.warmOnly).id;
        streams[1].push({ subscriptionId: warmId, activity: { kind: 'warm_status', data: { status: 'warm' } } });
        await flush();
        expect(streams[0].signal.aborted).toBe(true);
        expect(chat.disconnect).not.toHaveBeenCalled();
        warm.abort.abort(); // Removal starts another snapshot handoff in the same lane.
        await flush();
        streams[2].push(activity('conversation-snapshot', snapshot));
        await flush();
        expect(streams[1].signal.aborted).toBe(true);
    });

    it('delivers notifications from both sources until old close while another list target is pending', async () => {
        const notes = listen({ case: 'notifications', value: {} });
        const changes = listen({ case: 'changes', value: {} });
        await flush();
        streams[0].push({ heartbeat: true });
        await flush();
        const files = listen({ case: 'files', value: { repoId: 'ws' } });
        await flush();
        // Partial readiness leaves the previous request open.
        const notification = { projectId: 'p', chatId: 'c', title: 'Done', at: '2026-12-15T17:00:00Z' };
        streams[1].push({ subscriptionId: 'notifications', notification });
        await flush();
        expect(streams[0].signal.aborted).toBe(false);
        streams[0].push({ subscriptionId: 'notifications', notification });
        streams[0].push({ subscriptionId: 'notifications', notification: { ...notification, title: 'Old buffered note' } });
        await flush();
        expect(notes.events.filter((e: any) => e.case === 'notification')).toHaveLength(3);
        streams[1].push({ heartbeat: true });
        await flush();
        await vi.advanceTimersByTimeAsync(CHANGES_HANDOFF_DRAIN_MS);
        expect(streams[0].signal.aborted).toBe(true);
        expect(changes.disconnect).not.toHaveBeenCalled();
        files.abort.abort();
    });

    it('switches each subscription on its first event while others keep the old source', async () => {
        const changes = listen({ case: 'changes', value: {} });
        const notifications = listen({ case: 'notifications', value: {} });
        await flush();
        streams[0].push({ heartbeat: true });
        streams[0].push({ subscriptionId: 'changes', synced: true });
        await flush();
        listen({ case: 'files', value: { repoId: 'ws' } });
        await flush();
        streams[1].push({ subscriptionId: 'changes', synced: true });
        streams[0].push({ subscriptionId: 'notifications', notification: { title: 'old stream still active' } });
        await flush();
        expect(streams[0].signal.aborted).toBe(false);
        expect(changes.events.filter((e: any) => e.case === 'synced')).toHaveLength(1);
        expect(notifications.events.filter((e: any) => e.case === 'notification')).toHaveLength(1);
        streams[1].push({ heartbeat: true });
        await flush();
        await vi.advanceTimersByTimeAsync(CHANGES_HANDOFF_DRAIN_MS);
        expect(streams[0].signal.aborted).toBe(true);
    });

    it('keeps only notifications after the hidden grace and fully resyncs on return', async () => {
        const notifications = listen({ case: 'notifications', value: {} });
        const changes = listen({ case: 'changes', value: {} });
        await flush();
        streams[0].push({ heartbeat: true });
        streams[0].push({ subscriptionId: 'changes', synced: true });
        await flush();
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(HIDDEN_WATCH_GRACE_MS);
        expect(streams[1].request.subscriptions).toEqual([{ id: 'notifications', notifications: {} }]);
        streams[1].push({ heartbeat: true });
        streams[1].push({ subscriptionId: 'notifications', notification: { title: 'Hidden event' } });
        await flush();
        expect(streams[0].signal.aborted).toBe(true);
        expect(notifications.events.filter((event: any) => event.case === 'notification')).toHaveLength(1);
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
        document.dispatchEvent(new Event('visibilitychange'));
        await flush();
        streams[2].push({ heartbeat: true });
        streams[2].push({ subscriptionId: 'changes', synced: true });
        await flush();
        expect(changes.events.filter((event: any) => event.case === 'synced')).toHaveLength(2);
    });
});

describe('Watch lanes and the remote registry', () => {
    const base = 'http://127.0.0.1:14000';
    const entry = (status: 'failed' | 'online' | 'offline') => ({ serverId: 'yt', label: 'yt-dt', status, baseUrl: base });
    const changes = { case: 'changes' as const, value: { topics: [] } };

    it('does not retry a server the registry reports failed, and reconnects when it is online', async () => {
        setRemoteServerStatuses([entry('failed')]);
        listen(changes, `${base}/api`);
        await flush();
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(fetchMock).not.toHaveBeenCalled();
        setRemoteServerStatuses([entry('online')]);
        await flush();
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('holds a failed SSH server that has no baseUrl, matched by its tunnel address', async () => {
        setRemoteServerStatuses([{ serverId: 'yt', label: 'yt-dt', status: 'failed', tunnelUrl: base }]);
        expect(remoteServerStateForApiBase(`${base}/api`)).toBe('down');
        listen(changes, `${base}/api`);
        await flush();
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('stops retrying after a failure once the registry reports offline, and Try again reconnects', async () => {
        setRemoteServerStatuses([entry('online')]);
        fetchMock.mockRejectedValue(new TypeError('net::ERR_CONNECTION_REFUSED'));
        listen(changes, `${base}/api`);
        await flush();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        setRemoteServerStatuses([entry('offline')]);
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        requestRemoteWatchRetry();
        await flush();
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('keeps retrying servers the registry does not know, with a 5 minute cap', async () => {
        fetchMock.mockRejectedValue(new TypeError('refused'));
        listen(changes, '/api');
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fetchMock.mock.calls.length).toBeGreaterThan(3);
        expect(nextWatchRetryMs(3_000, 1)).toBe(6_000);
        expect(nextWatchRetryMs(16_000, 3)).toBe(30_000);
        expect(nextWatchRetryMs(30_000, 6)).toBe(60_000);
        expect(nextWatchRetryMs(240_000, 9)).toBe(300_000);
        expect(nextWatchRetryMs(300_000, 12)).toBe(300_000);
    });
});
