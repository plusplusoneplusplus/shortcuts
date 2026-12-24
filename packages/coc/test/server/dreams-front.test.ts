/** What coc-server asks and tells this process about dreams. */
import { describe, expect, it, vi } from 'vitest';
import type { DreamRunRecord } from '@plusplusoneplusplus/coc-native';
import { dreamsFrontRegistration } from '../../src/server/dreams/front-registration';

function setup(enabled = true) {
    const deps = {
        enabled: () => enabled,
        settings: () => ({ idleCheckIntervalMs: 60_000, minIdleMs: 5 }),
        repos: vi.fn(async () => ['w1']),
        enqueueIdleRun: vi.fn(async (_workspaceId: string) => ({ id: 't1' })),
        onRunChanged: vi.fn(),
        queueStored: vi.fn(async () => undefined),
    };
    return { ...deps, queries: dreamsFrontRegistration(deps).queries! };
}

describe('dreamsFrontRegistration', () => {
    it('names the repos that may dream once coc-server has the queue, and none while dreams are off', async () => {
        const on = setup();
        expect(await on.queries['dreams-idle']({})).toEqual({ intervalMs: 60_000, minIdleMs: 5, repos: ['w1'] });
        expect(on.queueStored).toHaveBeenCalledOnce();
        const off = setup(false);
        expect(await off.queries['dreams-idle']({})).toMatchObject({ repos: [] });
        expect(await off.queries['dreams-enabled']({})).toBe(false);
    });

    it('queues a dream and hears how it goes', async () => {
        const { queries, enqueueIdleRun, onRunChanged } = setup();
        expect(await queries['dreams-enqueue']({ repo: 'w1' })).toEqual({});
        expect(enqueueIdleRun).toHaveBeenCalledWith('w1');
        expect(await queries['dreams-enqueue']({})).toBeUndefined();
        const run = { id: 'dream-run-1', workspaceId: 'w1' } as DreamRunRecord;
        expect(await queries['dream-run-changed']({ run })).toEqual({});
        expect(onRunChanged).toHaveBeenCalledWith(run);
    });
});
