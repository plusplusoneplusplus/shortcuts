import { afterEach, describe, expect, it, vi } from 'vitest';
import { ServerChangeFeed, watchChanges } from '../src/change-feed';

afterEach(() => { vi.useRealTimers(); });

async function take<T>(gen: AsyncGenerator<T>, n: number): Promise<T[]> {
    const out: T[] = [];
    for (let i = 0; i < n; i++) {
        const r = await gen.next();
        if (r.done) break;
        out.push(r.value);
    }
    return out;
}

describe('ServerChangeFeed', () => {
    it('wakes waiters of the notified topic only and counts versions', async () => {
        const feed = new ServerChangeFeed();
        const signal = new AbortController().signal;
        const chats = feed.wait('chats', 0, signal, 5_000);
        feed.notify('chats');
        await expect(chats).resolves.toBe(true);
        expect(feed.version('chats')).toBe(1);
        expect(feed.version('projects')).toBe(0);
        await expect(feed.wait('chats', 0, signal, 10)).resolves.toBe(true);
    });

    it('resolves false on timeout and on abort', async () => {
        const feed = new ServerChangeFeed();
        await expect(feed.wait('chats', 0, new AbortController().signal, 5)).resolves.toBe(false);
        const controller = new AbortController();
        const aborted = feed.wait('chats', 0, controller.signal, 10_000);
        controller.abort();
        await expect(aborted).resolves.toBe(false);
    });
});

describe('watchChanges', () => {
    it('sends synced, then one changed per moved topic', async () => {
        const feed = new ServerChangeFeed();
        const controller = new AbortController();
        const gen = watchChanges(feed, { topics: [] }, controller.signal, 0);
        expect(await take(gen, 1)).toEqual([{ event: { case: 'synced', value: true } }]);
        feed.notify('chats', 'projects');
        const events = await take(gen, 2);
        expect(events.map(e => e.event.case === 'changed' ? e.event.value.topic : '')).toEqual(['chats', 'projects']);
        expect(events.map(e => e.event.case === 'changed' ? e.event.value.workspaceIds : null)).toEqual([[], []]);
        controller.abort();
        expect((await gen.next()).done).toBe(true);
    });

    it('coalesces a burst into one signal per topic per interval', async () => {
        vi.useFakeTimers();
        const feed = new ServerChangeFeed();
        const controller = new AbortController();
        const gen = watchChanges(feed, { topics: ['chats'] }, controller.signal, 1_000);
        await take(gen, 1);
        feed.notify('chats');
        expect((await gen.next()).value).toEqual({ event: { case: 'changed', value: { topic: 'chats', workspaceIds: [], ids: [] } } });
        const next = gen.next();
        feed.notify('chats');
        feed.notify('chats');
        feed.notify('projects');
        let got: unknown;
        void next.then(r => { got = r.value; });
        await vi.advanceTimersByTimeAsync(999);
        expect(got).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        expect(got).toEqual({ event: { case: 'changed', value: { topic: 'chats', workspaceIds: [], ids: [] } } });
        controller.abort();
    });

    it('names the workspaces that changed since the last signal, or none once a change named none', async () => {
        const feed = new ServerChangeFeed();
        const controller = new AbortController();
        const gen = watchChanges(feed, { topics: ['chats'] }, controller.signal, 0);
        await take(gen, 1);
        feed.notifyIn('ws-a', 'chats');
        feed.notifyIn('ws-b', 'chats');
        feed.notifyIn('ws-a', 'chats');
        expect((await gen.next()).value).toEqual({ event: { case: 'changed', value: { topic: 'chats', workspaceIds: ['ws-a', 'ws-b'], ids: [] } } });
        feed.notifyIn('ws-a', 'chats');
        feed.notify('chats');
        expect((await gen.next()).value).toEqual({ event: { case: 'changed', value: { topic: 'chats', workspaceIds: [], ids: [] } } });
        controller.abort();
    });

    it('names the items that changed since the last signal, or none once a change named none', async () => {
        const feed = new ServerChangeFeed();
        const controller = new AbortController();
        const gen = watchChanges(feed, { topics: ['chats', 'comments'] }, controller.signal, 0);
        await take(gen, 1);
        feed.notifyItems('chats', 'ws-a', ['c1']);
        feed.notifyItems('chats', 'ws-a', ['c2', 'c1']);
        expect((await gen.next()).value).toEqual({ event: { case: 'changed', value: { topic: 'chats', workspaceIds: ['ws-a'], ids: ['c1', 'c2'] } } });
        feed.notifyItems('comments', undefined, ['a.md']);
        feed.notifyIn('ws-b', 'comments');
        expect((await gen.next()).value).toEqual({ event: { case: 'changed', value: { topic: 'comments', workspaceIds: [], ids: [] } } });
        controller.abort();
    });

    it('signals the newer topics too', async () => {
        const feed = new ServerChangeFeed();
        const controller = new AbortController();
        const gen = watchChanges(feed, { topics: ['git', 'config'] }, controller.signal, 0);
        await take(gen, 1);
        feed.notifyIn('repo-1', 'git');
        expect((await gen.next()).value).toEqual({ event: { case: 'changed', value: { topic: 'git', workspaceIds: ['repo-1'], ids: [] } } });
        feed.notify('config');
        expect((await gen.next()).value).toEqual({ event: { case: 'changed', value: { topic: 'config', workspaceIds: [], ids: [] } } });
        controller.abort();
    });

    it('ends at once when every asked topic is unknown', async () => {
        const gen = watchChanges(new ServerChangeFeed(), { topics: ['nope'] }, new AbortController().signal);
        expect((await gen.next()).done).toBe(true);
    });
});
