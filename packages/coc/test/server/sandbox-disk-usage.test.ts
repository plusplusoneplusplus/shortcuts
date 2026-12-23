import { afterEach, describe, expect, it, vi } from 'vitest';
import * as path from 'path';
import { createSingleFlightScan, hasSandboxFolder, measureAllocatedBytes, updateLowDiskWarning, type DiskUsageFileSystem } from '../../src/server/sandboxes/sandbox-disk-usage';

function stats(blocks: number, directory = false, symlink = false) {
    return { blocks, size: blocks * 512, dev: 1, ino: 1, nlink: 1, isDirectory: () => directory, isSymbolicLink: () => symlink };
}

const root = path.join(path.sep, 'box');

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('sandbox allocated disk usage', () => {
    it('excludes parked sandboxes from disk scans and rankings', () => {
        expect([{ status: 'parked' }, { status: 'ready' }, { status: 'preparing' }].filter(hasSandboxFolder))
            .toEqual([{ status: 'ready' }, { status: 'preparing' }]);
    });

    it('starts once on a low-space transition and clears only on a known healthy reading or disable', () => {
        expect(updateLowDiskWarning(false, true, 24, 25)).toEqual({ low: true, started: true });
        expect(updateLowDiskWarning(true, true, 24, 25)).toEqual({ low: true, started: false });
        expect(updateLowDiskWarning(true, true, undefined, 25)).toEqual({ low: true, started: false });
        expect(updateLowDiskWarning(true, true, 25, 25)).toEqual({ low: true, started: false });
        expect(updateLowDiskWarning(true, true, 25 + 2 * 1024 ** 3 - 1, 25)).toEqual({ low: true, started: false });
        expect(updateLowDiskWarning(true, true, 25 + 2 * 1024 ** 3, 25)).toEqual({ low: false, started: false });
        expect(updateLowDiskWarning(true, false, 1, 25)).toEqual({ low: false, started: false });
    });

    it('counts allocated blocks and does not follow symbolic links', async () => {
        const calls: string[] = [];
        const nodes: Record<string, ReturnType<typeof stats>> = {
            [root]: stats(8, true), [path.join(root, 'build')]: stats(16, true), [path.join(root, 'build', 'object')]: stats(32), [path.join(root, 'linked')]: stats(4, false, true),
        };
        const fileSystem: DiskUsageFileSystem = {
            readdir: async dir => dir === root ? ['build', 'linked'] : ['object'],
            lstat: async file => { calls.push(file); return nodes[file]; },
        };
        await expect(measureAllocatedBytes(root, fileSystem)).resolves.toBe(60 * 512);
        expect(calls).not.toContain(path.join(root, 'linked', 'anything'));
    });

    it('fails the whole measurement when allocated size is unavailable', async () => {
        const fileSystem: DiskUsageFileSystem = {
            readdir: async () => ['unknown'],
            lstat: async file => file === root ? stats(1, true) : ({ ...stats(1), blocks: undefined, size: NaN }),
        };
        await expect(measureAllocatedBytes(root, fileSystem)).rejects.toThrow('Size unavailable');
    });

    it('skips vanished files and directories but fails for a missing root or other errors', async () => {
        const missing = Object.assign(new Error('gone'), { code: 'ENOENT' });
        const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
        const fileSystem: DiskUsageFileSystem = {
            readdir: async dir => {
                if (dir === path.join(root, 'vanished-dir')) throw missing;
                return ['vanished-file', 'vanished-dir', 'kept'];
            },
            lstat: async file => {
                if (file === path.join(root, 'vanished-file')) throw missing;
                return stats(1, file === root || file === path.join(root, 'vanished-dir'));
            },
        };
        await expect(measureAllocatedBytes(root, fileSystem)).resolves.toBe(1024);
        await expect(measureAllocatedBytes(root, { ...fileSystem, lstat: async () => { throw missing; } })).rejects.toThrow('gone');
        await expect(measureAllocatedBytes(root, { ...fileSystem, readdir: async () => { throw denied; } })).rejects.toThrow('denied');
    });

    it('counts hard links once per device and inode and falls back to length without blocks', async () => {
        const fileSystem: DiskUsageFileSystem = {
            readdir: async () => ['first', 'second', 'other-device', 'windows'],
            lstat: async file => {
                if (file === root) return stats(1, true);
                if (file === path.join(root, 'windows')) return { ...stats(1), blocks: undefined, size: 123 };
                return { ...stats(2), nlink: 2, dev: file === path.join(root, 'other-device') ? 2 : 1, ino: 42 };
            },
        };
        await expect(measureAllocatedBytes(root, fileSystem)).resolves.toBe(512 + 2 * 1024 + 123);
    });

    it('yields between batches and skips a scan that is already running', async () => {
        const yieldToEventLoop = vi.spyOn(globalThis, 'setImmediate');
        const fileSystem: DiskUsageFileSystem = {
            readdir: async () => Array.from({ length: 300 }, (_, index) => String(index)),
            lstat: async file => file === root ? stats(1, true) : stats(1),
        };
        let settled = false;
        const measured = measureAllocatedBytes(root, fileSystem).then(value => { settled = true; return value; });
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
