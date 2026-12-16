import { describe, it, expect, vi, afterEach } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/api/serverChanges');
import type { CocClient } from '../../../src/react/api/coc-client';
import { subscribeServerChanges, subscribeServerConnected, serverChangesLive, resetServerChanges, CHANGES_RETRY_MS } from '../../../src/react/api/serverChanges';
import { CHANGES_HANDOFF_DRAIN_MS, watchPageEvents } from '../../../src/react/api/pageWatch';
import { fakeWatchStream, type FakeWatchStream } from '../../helpers/watch-stream';
import { ServerChangeFeed, watchChanges } from '@plusplusoneplusplus/coc-api';

/** A Connect JSON server-stream body: one enveloped frame per message, then the end-of-stream frame. */
function streamResponse(messages: unknown[], end: unknown = {}, hold?: Promise<void>): Response {
    const frame = (flags: number, body: unknown) => {
        const json = new TextEncoder().encode(JSON.stringify(body));
        const out = new Uint8Array(5 + json.length);
        out[0] = flags;
        new DataView(out.buffer).setUint32(1, json.length);
        out.set(json, 5);
        return out;
    };
    const body = new ReadableStream<Uint8Array>({
        async start(controller) {
            for (const m of messages) {controller.enqueue(frame(0, m));}
            if (hold) {await hold;}
            controller.enqueue(frame(2, end));
            controller.close();
        },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/connect+json' } });
}

function clientAt(baseUrl: string, fetchMock: ReturnType<typeof vi.fn>): CocClient {
    return { options: { baseUrl, apiBasePath: '/api', fetch: fetchMock } } as unknown as CocClient;
}

afterEach(() => { resetServerChanges(); vi.useRealTimers(); });

describe('subscribeServerChanges', () => {
    it('keeps the old stream open through a handoff so its held-back change still arrives, without re-reading everything', async () => {
        vi.useFakeTimers();
        const streams: FakeWatchStream[] = [];
        const fetchMock = vi.fn(async (_url, init) => {
            const stream = fakeWatchStream(init);
            streams.push(stream);
            return stream.response;
        });
        const projects = ['first'];
        const snapshots: string[][] = [];
        const refresh = vi.fn(() => snapshots.push([...projects]));
        const chats = vi.fn();
        const client = clientAt('https://handoff.test', fetchMock);
        const stopRepos = subscribeServerChanges(client, 'repos', refresh);
        const stopChats = subscribeServerChanges(client, 'chats', chats);
        const connected = vi.fn();
        const stopConnected = subscribeServerConnected(client, connected);
        const abortFiles = new AbortController();
        let filesDone: Promise<void> | undefined;
        try {
            await vi.advanceTimersByTimeAsync(0);
            streams[0].push({ heartbeat: true });
            streams[0].push({ subscriptionId: 'changes', synced: true });
            streams[0].push({ subscriptionId: 'changes', changed: { topic: 'repos', ids: ['first'] } });
            await vi.advanceTimersByTimeAsync(0);
            expect(snapshots).toEqual([['first']]);
            // The server saved this project, but its old subscription holds the
            // signal back (one per topic per second) until after the handoff.
            projects.push('third');
            filesDone = (async () => {
                for await (const _event of watchPageEvents({ apiBase: 'https://handoff.test/api', fetch: fetchMock },
                    { case: 'files', value: { repoId: 'ws' } }, abortFiles.signal)) { /* hold */ }
            })();
            await vi.advanceTimersByTimeAsync(0);
            streams[1].push({ heartbeat: true });
            streams[1].push({ subscriptionId: 'changes', synced: true });
            streams[1].push({ subscriptionId: 'files', synced: true });
            await vi.advanceTimersByTimeAsync(0);
            // Adding a subscription is not a reconnect: no topic is re-read.
            expect(snapshots).toEqual([['first']]);
            expect(chats).not.toHaveBeenCalled();
            expect(connected).toHaveBeenCalledTimes(1);
            const oldSignal = (fetchMock.mock.calls[0][1] as RequestInit).signal!;
            expect(oldSignal.aborted).toBe(false);

            // The held-back signal arrives through the old stream.
            streams[0].push({ subscriptionId: 'changes', changed: { topic: 'repos', ids: ['third'] } });
            await vi.advanceTimersByTimeAsync(0);
            expect(snapshots).toEqual([['first'], ['first', 'third']]);
            expect(refresh).toHaveBeenLastCalledWith([], ['third']);

            await vi.advanceTimersByTimeAsync(CHANGES_HANDOFF_DRAIN_MS);
            expect(oldSignal.aborted).toBe(true);
            expect(serverChangesLive(client)).toBe(true);
        } finally {
            stopRepos();
            stopChats();
            stopConnected();
            abortFiles.abort();
            await filesDone;
        }
    });

    it('still delivers a change the old stream held back when membership changes during the real one-second batch delay', async () => {
        vi.useFakeTimers();
        const feed = new ServerChangeFeed();
        const streams: FakeWatchStream[] = [];
        const producers: Promise<void>[] = [];
        const fetchMock = vi.fn(async (_url, init) => {
            const stream = fakeWatchStream(init);
            streams.push(stream);
            for (const sub of stream.request.subscriptions) {
                if (sub.changes) producers.push((async () => {
                    for await (const response of watchChanges(feed, { topics: [] }, init.signal, 1000)) {
                        stream.push({ subscriptionId: sub.id, ...(response.event.case === 'synced'
                            ? { synced: true } : { changed: response.event.value }) });
                    }
                })());
            }
            return stream.response;
        });
        const saved = ['first'];
        const snapshots: string[][] = [];
        const read = () => snapshots.push([...saved]);
        const client = clientAt('https://batch.test', fetchMock);
        const stopChanged = subscribeServerChanges(client, 'repos', read);
        const stopConnected = subscribeServerConnected(client, read);
        const files = new AbortController();
        let filesDone: Promise<void> | undefined;
        try {
            await vi.advanceTimersByTimeAsync(0);
            feed.notify('repos');
            await vi.advanceTimersByTimeAsync(0); // First signal starts the 1 s batching delay.
            expect(snapshots.at(-1)).toEqual(['first']);
            await vi.advanceTimersByTimeAsync(100);
            saved.push('third');
            feed.notify('repos'); // Held by the old stream's batching delay.
            await vi.advanceTimersByTimeAsync(0);
            expect(snapshots.at(-1)).toEqual(['first']);
            filesDone = (async () => {
                for await (const _event of watchPageEvents({ apiBase: 'https://batch.test/api', fetch: fetchMock },
                    { case: 'files', value: { repoId: 'ws' } }, files.signal)) { /* hold */ }
            })();
            await vi.advanceTimersByTimeAsync(0);
            streams[1].push({ subscriptionId: 'files', synced: true });
            await vi.advanceTimersByTimeAsync(0);
            // Replacement has no delta: it began at the saved version. The old
            // stream stays open until its batching delay ends and sends the change.
            expect(streams).toHaveLength(2);
            expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(false);
            expect(snapshots.at(-1)).toEqual(['first']);
            await vi.advanceTimersByTimeAsync(1000);
            expect(snapshots.at(-1)).toEqual(['first', 'third']);
            await vi.advanceTimersByTimeAsync(CHANGES_HANDOFF_DRAIN_MS);
            expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
            expect(serverChangesLive(client)).toBe(true);
        } finally {
            stopChanged();
            stopConnected();
            files.abort();
            await filesDone;
            await vi.advanceTimersByTimeAsync(1000);
            await Promise.all(producers);
        }
    });

    it('keeps the stream open when the last listener leaves and another joins in the same tick', async () => {
        let release!: () => void;
        const hold = new Promise<void>(r => { release = r; });
        const fetchMock = vi.fn().mockResolvedValue(streamResponse([{ heartbeat: true }, { subscriptionId: 'changes', synced: true }], {}, hold));
        const client = clientAt('https://swap.test', fetchMock);
        const first = vi.fn();
        const stopFirst = subscribeServerChanges(client, 'chats', first);
        await vi.waitFor(() => expect(serverChangesLive(client)).toBe(true));
        stopFirst();
        const second = vi.fn();
        const stopSecond = subscribeServerChanges(client, 'chats', second);
        await Promise.resolve();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(false);
        expect(serverChangesLive(client)).toBe(true);
        stopSecond();
        await Promise.resolve();
        expect(serverChangesLive(client)).toBe(false);
        release();
    });

    it('opens one changes stream per server and calls listeners of the changed topic', async () => {
        let release!: () => void;
        const hold = new Promise<void>(r => { release = r; });
        const fetchMock = vi.fn().mockResolvedValue(streamResponse([
            { heartbeat: true },
            { subscriptionId: 'changes', synced: true },
            { subscriptionId: 'changes', changed: { topic: 'chats' } },
            { subscriptionId: 'changes', changed: { topic: 'projects' } },
        ], {}, hold));
        const client = clientAt('https://a.test', fetchMock);
        const chats = vi.fn();
        const projects = vi.fn();
        const stopChats = subscribeServerChanges(client, 'chats', chats);
        const stopProjects = subscribeServerChanges(client, 'projects', projects);
        await vi.waitFor(() => expect(projects).toHaveBeenCalledTimes(1));
        expect(chats).toHaveBeenCalledTimes(1);
        expect(serverChangesLive(client)).toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0];
        expect(String(url)).toBe('https://a.test/rpc/coc.v1.EventService/Watch');
        expect(new TextDecoder().decode((init.body as Uint8Array).subarray(5))).toContain('"changes"');
        stopChats();
        stopProjects();
        await Promise.resolve();
        expect(serverChangesLive(client)).toBe(false);
        expect(init.signal.aborted).toBe(true);
        release();
    });

    it('stops for good on a server without the changes target', async () => {
        vi.useFakeTimers();
        const fetchMock = vi.fn().mockImplementation(async () => streamResponse([
            { heartbeat: true },
            { subscriptionId: 'changes', ended: { code: 'invalid_argument', message: 'subscription has no target' } },
        ]));
        const client = clientAt('https://old.test', fetchMock);
        subscribeServerChanges(client, 'chats', () => {});
        await vi.advanceTimersByTimeAsync(CHANGES_RETRY_MS * 10);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(serverChangesLive(client)).toBe(false);
        expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    });

    it('reconnects after the stream drops', async () => {
        vi.useFakeTimers();
        const fetchMock = vi.fn().mockImplementation(async () => streamResponse([{ heartbeat: true }, { subscriptionId: 'changes', synced: true }]));
        subscribeServerChanges(clientAt('https://b.test', fetchMock), 'chats', () => {});
        await vi.advanceTimersByTimeAsync(0);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(CHANGES_RETRY_MS);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
        resetServerChanges();
        await vi.advanceTimersByTimeAsync(CHANGES_RETRY_MS * 2);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it.each(['invalid_argument', 'unavailable'])('aborts a held HTTP response on subscription end: %s', async code => {
        vi.useFakeTimers();
        const signals: AbortSignal[] = [];
        const fetchMock = vi.fn().mockImplementation(async (_url, init) => {
            signals.push(init.signal);
            const hold = new Promise<void>(resolve => init.signal.addEventListener('abort', () => resolve(), { once: true }));
            return streamResponse([{ subscriptionId: 'changes', ended: { code } }], {}, hold);
        });
        subscribeServerChanges(clientAt('https://held.test', fetchMock), 'chats', () => {});
        await vi.advanceTimersByTimeAsync(0);
        expect(signals[0].aborted).toBe(true);
        await vi.advanceTimersByTimeAsync(CHANGES_RETRY_MS);
        expect(fetchMock).toHaveBeenCalledTimes(code === 'invalid_argument' ? 1 : 2);
    });
});
