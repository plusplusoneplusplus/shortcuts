import { describe, expect, it, vi } from 'vitest';
import * as path from 'path';
import { explorerChangeFromBatch } from '@plusplusoneplusplus/coc-native';
import { ExplorerWatcher, watchRepoFiles } from '../../src/server/repos/explorer-watcher';
import { FakeNativeWatchService } from '../helpers/fake-native-watch-service';

const ROOT = path.resolve('repo');

function setup(roots: Record<string, string | undefined> = { ws: ROOT }, keepAliveMs = 0) {
    const service = new FakeNativeWatchService();
    const changed = vi.fn();
    const watcher = new ExplorerWatcher(async id => roots[id], changed, service, keepAliveMs);
    return { service, changed, watcher };
}

describe('explorerChangeFromBatch', () => {
    it('maps changed paths to their unique parent directories, root as empty string', () => {
        expect(explorerChangeFromBatch({ paths: ['a.ts', 'src/b.ts', 'src/c.ts', 'src/lib/d.ts'], rescan: false }))
            .toEqual({ dirs: ['', 'src', 'src/lib'], rescan: false });
    });

    it('normalizes backslashes and reports a rescan without directories', () => {
        expect(explorerChangeFromBatch({ paths: ['src\\x.ts'], rescan: false }).dirs).toEqual(['src']);
        expect(explorerChangeFromBatch({ paths: ['src/x.ts'], rescan: true })).toEqual({ dirs: [], rescan: true });
    });
});

describe('ExplorerWatcher', () => {
    it('subscribes once per workspace with gitignore-aware recursive options', async () => {
        const { service, watcher } = setup();
        await expect(watcher.acquire('ws')).resolves.toBe(true);
        await expect(watcher.acquire('ws')).resolves.toBe(true);
        expect(service.subscriptions.size).toBe(1);
        expect(service.subscriptions.get(1)!.options).toMatchObject({
            workspaceId: 'ws', root: ROOT, recursive: true, respectGitignore: true, extensions: [],
            ignoreDirs: ['node_modules'],
        });
        expect(watcher.isWatching('ws')).toBe(true);
    });

    it('shares one start between concurrent acquires', async () => {
        const { service, watcher } = setup();
        const [a, b] = await Promise.all([watcher.acquire('ws'), watcher.acquire('ws')]);
        expect([a, b]).toEqual([true, true]);
        expect(service.subscriptions.size).toBe(1);
    });

    it('forwards batches as directory changes and drops empty batches', async () => {
        const { service, changed, watcher } = setup();
        await watcher.acquire('ws');
        service.emit(1, ['src/a.ts']);
        service.emit(1, []);
        service.emit(1, [], true);
        expect(changed.mock.calls).toEqual([
            ['ws', { dirs: ['src'], rescan: false }],
            ['ws', { dirs: [], rescan: true }],
        ]);
    });

    it('unsubscribes only when the last reference is released', async () => {
        const { service, watcher } = setup();
        await watcher.acquire('ws');
        await watcher.acquire('ws');
        watcher.release('ws');
        expect(service.subscriptions.size).toBe(1);
        watcher.release('ws');
        expect(service.subscriptions.size).toBe(0);
        expect(watcher.isWatching('ws')).toBe(false);
        watcher.release('ws');
        await expect(watcher.acquire('ws')).resolves.toBe(true);
        expect(service.subscriptions.size).toBe(1);
    });

    it('keeps the watch for a while after the last release, so reopening adds no new watch', async () => {
        vi.useFakeTimers();
        try {
            const { service, watcher } = setup({ ws: ROOT }, 30_000);
            await watcher.acquire('ws');
            watcher.release('ws');
            expect(service.subscriptions.size).toBe(1);
            await vi.advanceTimersByTimeAsync(10_000);
            await expect(watcher.acquire('ws')).resolves.toBe(true);
            expect([...service.subscriptions.keys()]).toEqual([1]);
            watcher.release('ws');
            await vi.advanceTimersByTimeAsync(29_000);
            expect(service.subscriptions.size).toBe(1);
            await vi.advanceTimersByTimeAsync(1_000);
            expect(service.subscriptions.size).toBe(0);
            expect(watcher.isWatching('ws')).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it('adds the watch off the event loop when the service can', async () => {
        const service = new FakeNativeWatchService();
        let finish: (() => void) | undefined;
        const asyncService = Object.assign(service, {
            subscribeAsync: (options: Parameters<typeof service.subscribe>[0], onBatch: Parameters<typeof service.subscribe>[1]) =>
                new Promise<number>(resolve => { finish = () => resolve(service.subscribe(options, onBatch)); }),
        });
        const watcher = new ExplorerWatcher(async () => ROOT, vi.fn(), asyncService, 0);
        const live = watcher.acquire('ws');
        await vi.waitFor(() => expect(finish).toBeDefined());
        expect(watcher.isWatching('ws')).toBe(false);
        finish!();
        await expect(live).resolves.toBe(true);
        expect(watcher.isWatching('ws')).toBe(true);
    });

    it('drops a watch that finished adding after its last release', async () => {
        const service = new FakeNativeWatchService();
        let finish: (() => void) | undefined;
        const asyncService = Object.assign(service, {
            subscribeAsync: (options: Parameters<typeof service.subscribe>[0], onBatch: Parameters<typeof service.subscribe>[1]) =>
                new Promise<number>(resolve => { finish = () => resolve(service.subscribe(options, onBatch)); }),
        });
        const watcher = new ExplorerWatcher(async () => ROOT, vi.fn(), asyncService, 0);
        const live = watcher.acquire('ws');
        await vi.waitFor(() => expect(finish).toBeDefined());
        watcher.release('ws');
        finish!();
        await expect(live).resolves.toBe(false);
        expect(service.subscriptions.size).toBe(0);
    });

    it('does not subscribe when released before the root resolves', async () => {
        const { service, watcher } = setup();
        const pending = watcher.acquire('ws');
        watcher.release('ws');
        await expect(pending).resolves.toBe(false);
        expect(service.subscriptions.size).toBe(0);
    });

    it('reports not-live for unknown workspaces and native failures', async () => {
        const { watcher } = setup({});
        await expect(watcher.acquire('missing')).resolves.toBe(false);
        const service = new FakeNativeWatchService();
        service.dispose();
        const broken = new ExplorerWatcher(async () => ROOT, vi.fn(), service);
        await expect(broken.acquire('ws')).resolves.toBe(false);
    });

    it('dispose ends every subscription and refuses new ones', async () => {
        const { service, watcher } = setup({ a: ROOT, b: path.resolve('other') });
        await watcher.acquire('a');
        await watcher.acquire('b');
        watcher.dispose();
        expect(service.subscriptions.size).toBe(0);
        await expect(watcher.acquire('a')).resolves.toBe(false);
    });
});

describe('watchRepoFiles', () => {
    it('acquires the repo, sends synced then its changes, and releases on abort', async () => {
        const { service, watcher } = setup({ ws: ROOT, other: ROOT });
        const controller = new AbortController();
        const gen = watchRepoFiles(watcher, 'ws', controller.signal);
        expect((await gen.next()).value).toEqual({ event: { case: 'synced', value: true } });
        expect(watcher.isWatching('ws')).toBe(true);
        const next = gen.next();
        service.emit(1, ['src/a.ts']);
        expect((await next).value).toEqual({ event: { case: 'filesChanged', value: { dirs: ['src'], rescan: false } } });
        const done = gen.next();
        controller.abort();
        expect((await done).done).toBe(true);
        expect(watcher.isWatching('ws')).toBe(false);
    });

    it('ends as unavailable when the repo cannot be watched', async () => {
        const { watcher } = setup({ ws: undefined });
        const gen = watchRepoFiles(watcher, 'ws', new AbortController().signal);
        await expect(gen.next()).rejects.toThrow(/cannot watch/);
    });
});
