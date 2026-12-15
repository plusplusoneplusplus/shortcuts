import { describe, it, expect, vi, afterEach } from 'vitest';
import { ServerChangeFeed, WatchReads, notifyOnWrites, signalServerMessage, signalsOfServerMessage } from '../../src/server/rpc/change-feed';

afterEach(() => { vi.useRealTimers(); });

const pacing = { minIntervalMs: 1_000, resyncMs: 60_000, idleMs: 15_000 };

describe('ServerChangeFeed', () => {
    it('wakes a waiter on its topic only', async () => {
        const feed = new ServerChangeFeed();
        const signal = new AbortController().signal;
        const chats = feed.wait('chats', 0, signal, 5_000);
        let projectsDone = false;
        void feed.wait('projects', 0, signal, 50).then(() => { projectsDone = true; });
        feed.notify('chats');
        await expect(chats).resolves.toBe(true);
        expect(feed.version('chats')).toBe(1);
        expect(feed.version('projects')).toBe(0);
        expect(projectsDone).toBe(false);
    });

    it('answers at once when the topic already moved past `since`', async () => {
        const feed = new ServerChangeFeed();
        feed.notify('projects');
        await expect(feed.wait('projects', 0, new AbortController().signal, 10_000)).resolves.toBe(true);
    });

    it('resolves false on timeout and on abort', async () => {
        vi.useFakeTimers();
        const feed = new ServerChangeFeed();
        const timedOut = feed.wait('chats', 0, new AbortController().signal, 100);
        await vi.advanceTimersByTimeAsync(100);
        await expect(timedOut).resolves.toBe(false);
        const controller = new AbortController();
        const aborted = feed.wait('chats', 0, controller.signal, 10_000);
        controller.abort();
        await expect(aborted).resolves.toBe(false);
    });
});

describe('signalsOfServerMessage', () => {
    it('maps process, topology and order events', () => {
        expect(signalsOfServerMessage({ type: 'process-updated', process: { id: 'p1' } } as never)).toEqual({ topics: ['chats', 'projects'], ids: ['p1'] });
        expect(signalsOfServerMessage({ type: 'workspace-topology-changed' }).topics).toEqual(['chats', 'projects', 'repos', 'sandboxes']);
        expect(signalsOfServerMessage({ type: 'server-topology-changed' }).topics).toEqual(['chats', 'projects', 'repos', 'sandboxes', 'servers']);
        expect(signalsOfServerMessage({ type: 'project-order-changed' }).topics).toEqual(['projects', 'repos']);
    });

    it('maps the other store events to their topics', () => {
        const topics = (type: string) => signalsOfServerMessage({ type }).topics;
        expect(signalsOfServerMessage({ type: 'queue-updated', queue: { repoId: 'r1' } } as never).topics).toEqual(['queue']);
        expect(topics('queue-updated')).toEqual([]);
        expect(topics('tasks-changed')).toEqual(['tasks']);
        expect(topics('schedule-run-complete')).toEqual(['schedules']);
        expect(signalsOfServerMessage({ type: 'work-item-removed', itemId: 'w1' } as never)).toEqual({ topics: ['work_items'], ids: ['w1'] });
        expect(topics('git-changed')).toEqual(['git']);
        expect(topics('diff-comment-updated')).toEqual(['comments']);
        expect(topics('tool-inventory-changed')).toEqual([]);
        expect(signalsOfServerMessage({ type: 'notes-changed', changedPaths: ['a.md'] } as never)).toEqual({ topics: ['notes'], ids: ['a.md'] });
        expect(signalsOfServerMessage({ type: 'comment-resolved', filePath: 'x.md' } as never)).toEqual({ topics: ['comments'], ids: ['x.md'] });
        expect(signalsOfServerMessage({ type: 'canvas-updated', canvasId: 'cv' } as never)).toEqual({ topics: ['canvases'], ids: ['cv'] });
        expect(signalsOfServerMessage({ type: 'ralph-session-changed', sessionId: 's1' } as never)).toEqual({ topics: ['ralph'], ids: ['s1'] });
        expect(signalsOfServerMessage({ type: 'cron-tick', processId: 'p2' } as never)).toEqual({ topics: ['crons'], ids: ['p2'] });
    });
});

describe('signalServerMessage', () => {
    it('signals the feed with the event workspace and items', () => {
        const feed = new ServerChangeFeed();
        const heard: unknown[] = [];
        feed.listen((topic, workspaceId, ids) => heard.push([topic, workspaceId, ids]));
        signalServerMessage(feed, { type: 'process-added', process: { id: 'p1', workspaceId: 'ws' } } as never);
        signalServerMessage(feed, { type: 'queue-updated', queue: { repoId: 'r1' } } as never);
        signalServerMessage(feed, { type: 'schedule-added', repoId: 'r2' } as never);
        expect(heard).toEqual([
            ['chats', 'ws', ['p1']],
            ['projects', 'ws', undefined],
            ['queue', 'r1', undefined],
            ['schedules', 'r2', undefined],
        ]);
    });
});

describe('WatchReads', () => {
    it('without a feed, re-reads every min interval like the old poll loop', async () => {
        vi.useFakeTimers();
        const reads = new WatchReads(undefined, 'chats', pacing);
        reads.read();
        const next = reads.next(new AbortController().signal);
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(next).resolves.toBe(true);
    });

    it('with a feed, waits for a change, no sooner than the min interval', async () => {
        vi.useFakeTimers();
        const feed = new ServerChangeFeed();
        const reads = new WatchReads(feed, 'chats', pacing);
        reads.read();
        let result: boolean | undefined;
        void reads.next(new AbortController().signal).then(r => { result = r; });
        feed.notify('chats');
        await vi.advanceTimersByTimeAsync(999);
        expect(result).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        expect(result).toBe(true);
    });

    it('with a feed and no change, returns false at the idle time and true at the resync', async () => {
        vi.useFakeTimers();
        const feed = new ServerChangeFeed();
        const reads = new WatchReads(feed, 'chats', pacing);
        reads.read();
        const signal = new AbortController().signal;
        // The min interval passes first, then the idle wait.
        const idle = reads.next(signal);
        await vi.advanceTimersByTimeAsync(16_000);
        await expect(idle).resolves.toBe(false);
        let resync: boolean | undefined;
        const loop = (async () => { while (!(resync = await reads.next(signal))) { /* heartbeat */ } })();
        await vi.advanceTimersByTimeAsync(44_000);
        await loop;
        expect(resync).toBe(true);
    });

    it('ignores changes on another topic and changes seen before the read', async () => {
        vi.useFakeTimers();
        const feed = new ServerChangeFeed();
        const reads = new WatchReads(feed, 'chats', pacing);
        feed.notify('chats');
        reads.read();
        feed.notify('projects');
        const next = reads.next(new AbortController().signal);
        await vi.advanceTimersByTimeAsync(16_000);
        await expect(next).resolves.toBe(false);
    });
});

describe('notifyOnWrites', () => {
    it('signals after unary writes, not reads or streams, and not on failure', async () => {
        const feed = new ServerChangeFeed();
        const impl = {
            async listChats() { return 'list'; },
            async updateChat() { return 'ok'; },
            async deleteChat(): Promise<never> { throw new Error('nope'); },
            async reportActiveRepo() { return {}; },
            async *watchChats() { yield 1; },
        };
        const served = notifyOnWrites(impl, feed, ['chats', 'projects']);
        await served.listChats();
        await served.reportActiveRepo();
        expect(feed.version('chats')).toBe(0);
        await expect(served.updateChat()).resolves.toBe('ok');
        expect(feed.version('chats')).toBe(1);
        expect(feed.version('projects')).toBe(1);
        await expect(served.deleteChat()).rejects.toThrow('nope');
        expect(feed.version('chats')).toBe(1);
        expect(served.watchChats).toBe(impl.watchChats);
    });

    it('returns the impl itself without a feed', () => {
        const impl = { async updateChat() { return 1; } };
        expect(notifyOnWrites(impl, undefined, ['chats'])).toBe(impl);
    });
});
