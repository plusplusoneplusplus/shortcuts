// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
    subscribeExplorerLive,
    type ExplorerLiveEvent,
} from '../../../../src/react/features/repo-detail/explorer/explorerLiveSync';
import { resetCloneRegistryForTests } from '../../../../src/react/repos/cloneRegistry';
import { fakeWatchStream, type FakeWatchStream } from '../../../helpers/watch-stream';
import { emitServerChange } from '../../../helpers/server-changes';

let streams: FakeWatchStream[];

beforeEach(() => {
    vi.useFakeTimers();
    resetCloneRegistryForTests();
    streams = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        const stream = fakeWatchStream(init);
        streams.push(stream);
        return stream.response;
    }));
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

function events(): { list: ExplorerLiveEvent[]; listener: (e: ExplorerLiveEvent) => void } {
    const list: ExplorerLiveEvent[] = [];
    return { list, listener: e => list.push(e) };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

describe('subscribeExplorerLive', () => {
    it('opens one shared files subscription per workspace and closes it with the last listener', async () => {
        const a = events();
        const b = events();
        const offA = subscribeExplorerLive('ws', undefined, a.listener);
        const offB = subscribeExplorerLive('ws', undefined, b.listener);
        await flush();
        expect(streams).toHaveLength(1);
        expect(streams[0].request.subscriptions).toEqual([{ id: 'files', files: { repoId: 'ws' } }]);
        const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
        expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/rpc\/coc\.v1\.EventService\/Watch$/);
        offA();
        const signal = (fetchMock.mock.calls[0][1] as RequestInit).signal!;
        expect(signal.aborted).toBe(false);
        offB();
        expect(signal.aborted).toBe(true);
    });

    it('reports status, changes and the workspace Git signal', async () => {
        const a = events();
        const off = subscribeExplorerLive('ws', undefined, a.listener);
        await flush();
        streams[0].push({ subscriptionId: 'files', synced: true });
        streams[0].push({ subscriptionId: 'files', filesChanged: { dirs: ['src'] } });
        await flush();
        emitServerChange('git', ['other']);
        emitServerChange('git', ['ws']);
        expect(a.list).toEqual([
            { kind: 'status', live: true },
            { kind: 'changed', dirs: ['src'], rescan: false },
            { kind: 'git' },
        ]);
        off();
    });

    it('tells a late subscriber the channel is already live', async () => {
        const first = events();
        const off1 = subscribeExplorerLive('ws', undefined, first.listener);
        await flush();
        streams[0].push({ subscriptionId: 'files', synced: true });
        await flush();
        const late = events();
        const off2 = subscribeExplorerLive('ws', undefined, late.listener);
        expect(late.list).toEqual([{ kind: 'status', live: true }]);
        off1();
        off2();
    });

    it('goes not-live when the stream drops, reconnects with backoff, and rescans after coming back', async () => {
        const a = events();
        const off = subscribeExplorerLive('ws', undefined, a.listener);
        await flush();
        streams[0].push({ subscriptionId: 'files', synced: true });
        streams[0].end();
        await flush();
        expect(a.list.at(-1)).toEqual({ kind: 'status', live: false });
        await vi.advanceTimersByTimeAsync(2999);
        expect(streams).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(streams).toHaveLength(2);
        streams[1].push({ subscriptionId: 'files', synced: true });
        await flush();
        expect(a.list.slice(-2)).toEqual([
            { kind: 'status', live: true },
            { kind: 'changed', dirs: [], rescan: true },
        ]);
        off();
    });

    it('stays not-live without retrying when the server cannot watch the repo', async () => {
        const a = events();
        const off = subscribeExplorerLive('ws', undefined, a.listener);
        await flush();
        streams[0].push({ subscriptionId: 'files', ended: { code: 'unavailable', message: 'cannot watch' } });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(streams).toHaveLength(1);
        expect(a.list).toEqual([]);
        off();
    });

    it('stops reconnecting once nobody listens', async () => {
        const a = events();
        const off = subscribeExplorerLive('ws', undefined, a.listener);
        await flush();
        streams[0].end();
        await flush();
        off();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(streams).toHaveLength(1);
    });

    it('never connects for an unresolved remote owner', async () => {
        const a = events();
        const off = subscribeExplorerLive('ws', 'remote:server-1:ws', a.listener);
        await flush();
        expect(streams).toHaveLength(0);
        expect(a.list).toEqual([]);
        off();
    });
});
