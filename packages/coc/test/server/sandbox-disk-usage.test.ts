import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSingleFlightScan, measureAllocatedBytes, updateLowDiskWarning, type DiskUsageFileSystem } from '../../src/server/sandboxes/sandbox-disk-usage';

function stats(blocks: number, directory = false, symlink = false) {
    return { blocks, isDirectory: () => directory, isSymbolicLink: () => symlink };
}

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('sandbox allocated disk usage', () => {
    it('starts once on a low-space transition and clears only on a known healthy reading or disable', () => {
        expect(updateLowDiskWarning(false, true, 24, 25)).toEqual({ low: true, started: true });
        expect(updateLowDiskWarning(true, true, 24, 25)).toEqual({ low: true, started: false });
        expect(updateLowDiskWarning(true, true, undefined, 25)).toEqual({ low: true, started: false });
        expect(updateLowDiskWarning(true, true, 25, 25)).toEqual({ low: false, started: false });
        expect(updateLowDiskWarning(true, false, 1, 25)).toEqual({ low: false, started: false });
    });

    it('counts allocated blocks and does not follow symbolic links', async () => {
        const calls: string[] = [];
        const nodes: Record<string, ReturnType<typeof stats>> = {
            '/box': stats(8, true), '/box/build': stats(16, true), '/box/build/object': stats(32), '/box/linked': stats(4, false, true),
        };
        const fileSystem: DiskUsageFileSystem = {
            readdir: async dir => dir === '/box' ? ['build', 'linked'] : ['object'],
            lstat: async file => { calls.push(file); return nodes[file]; },
        };
        await expect(measureAllocatedBytes('/box', fileSystem)).resolves.toBe(60 * 512);
        expect(calls).not.toContain('/box/linked/anything');
    });

    it('fails the whole measurement when allocated size is unavailable', async () => {
        const fileSystem: DiskUsageFileSystem = {
            readdir: async () => ['unknown'],
            lstat: async file => file === '/box' ? stats(1, true) : ({ isDirectory: () => false, isSymbolicLink: () => false }),
        };
        await expect(measureAllocatedBytes('/box', fileSystem)).rejects.toThrow('Allocated size unavailable');
    });

    it('yields between batches and skips a scan that is already running', async () => {
        const yieldToEventLoop = vi.spyOn(globalThis, 'setImmediate');
        const fileSystem: DiskUsageFileSystem = {
            readdir: async () => Array.from({ length: 300 }, (_, index) => String(index)),
            lstat: async file => file === '/box' ? stats(1, true) : stats(1),
        };
        let settled = false;
        const measured = measureAllocatedBytes('/box', fileSystem).then(value => { settled = true; return value; });
        await Promise.resolve();
        expect(settled).toBe(false);
        await expect(measured).resolves.toBe(301 * 512);
        expect(yieldToEventLoop).toHaveBeenCalledTimes(1);

        let release!: () => void;
        const run = vi.fn(() => new Promise<number>(resolve => { release = () => resolve(4); }));
        const singleFlight = createSingleFlightScan(run);
        const first = singleFlight();
        await expect(singleFlight()).resolves.toBeUndefined();
        expect(run).toHaveBeenCalledTimes(1);
        release();
        await expect(first).resolves.toBe(4);
        const second = singleFlight();
        release();
        await expect(second).resolves.toBe(4);
        expect(run).toHaveBeenCalledTimes(2);
    });
});
