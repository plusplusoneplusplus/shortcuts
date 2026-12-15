import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
import { watchPageEvents, HIDDEN_WATCH_GRACE_MS } from '../../../src/react/api/pageWatch';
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
    const done = (async () => {
        for await (const response of watchPageEvents({ ...target(), apiBase }, subscription, abort.signal, disconnect)) {
            events.push(response.event);
        }
    })();
    return { abort, events, disconnect, done };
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
    for (const controller of controllers.splice(0)) controller.abort();
    await flush();
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe('page-local Watch owner', () => {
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
        expect(streams[0].signal.aborted).toBe(true);
        expect(streams[1].request.subscriptions).toHaveLength(1);
        a.abort.abort();
        expect(streams[1].signal.aborted).toBe(true);
    });

    it('resyncs surviving subscriptions after membership changes and rejects obsolete chunks', async () => {
        const chat = listen({ case: 'chat', value: { chatId: 'c', activity: true } });
        await flush();
        streams[0].push({ subscriptionId: 'chat', activity: { kind: 'conversation-snapshot', data: { revision: 1 } } });
        await flush();
        const files = listen({ case: 'files', value: { repoId: 'ws' } });
        await flush();
        expect(streams[0].signal.aborted).toBe(true);
        streams[0].push({ subscriptionId: 'chat', activity: { kind: 'chunk', data: { content: 'obsolete' } } });
        streams[1].push({ subscriptionId: 'chat', activity: { kind: 'conversation-snapshot', data: { revision: 2 } } });
        streams[1].push({ subscriptionId: 'chat', activity: { kind: 'chunk', data: { content: 'new' } } });
        await flush();
        expect(chat.events).toHaveLength(3);
        expect(JSON.stringify(chat.events)).not.toContain('obsolete');
        expect(chat.disconnect).toHaveBeenCalled();
        files.abort.abort();
        await flush();
        expect(streams[2].request.subscriptions[0].id).toBe('chat');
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

    it('does not reconnect for a short hidden interval', async () => {
        listen({ case: 'changes', value: {} });
        await flush();
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(10_000);
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(30_000);
        expect(streams).toHaveLength(1);
        expect(streams[0].signal.aborted).toBe(false);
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
        await vi.advanceTimersByTimeAsync(30_000);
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

    it('fails explicitly at 33 subscriptions instead of opening another stream', async () => {
        for (let i = 0; i < 32; i++) listen({ case: 'files', value: { repoId: String(i) } });
        const overflow = listen({ case: 'files', value: { repoId: 'overflow' } });
        await expect(overflow.done).rejects.toThrow('at most 32');
        await flush();
        expect(streams).toHaveLength(1);
        expect(streams[0].request.subscriptions).toHaveLength(32);
    });

    it('does not receive a transient notification emitted during abort-before-replace', async () => {
        const notifications = listen({ case: 'notifications', value: {} });
        await flush();
        let boundaryEvents = 0;
        const originalFetch = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(async (url, init) => {
            const response = await originalFetch(url, init);
            init.signal.addEventListener('abort', () => {
                boundaryEvents++;
                streams.at(-1)!.push({ subscriptionId: 'notifications', notification: {
                    projectId: 'p', chatId: 'c', title: 'Boundary event',
                } });
            }, { once: true });
            return response;
        });
        const files = listen({ case: 'files', value: { repoId: 'ws' } });
        await flush();
        // The first stream was created before installing the abort observer.
        files.abort.abort();
        await flush();
        expect(boundaryEvents).toBe(1);
        expect(notifications.events).toHaveLength(0);
    });
});
