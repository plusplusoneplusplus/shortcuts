import * as fs from 'fs';
import * as path from 'path';

type DiskStats = Pick<fs.Stats, 'isDirectory' | 'isSymbolicLink' | 'size' | 'dev' | 'ino' | 'nlink'> & { blocks?: number };
export interface DiskUsageFileSystem {
    readdir(dir: string): Promise<string[]>;
    lstat(file: string): Promise<DiskStats>;
}

const nativeFs: DiskUsageFileSystem = {
    readdir: dir => fs.promises.readdir(dir),
    lstat: file => fs.promises.lstat(file),
};

export function hasSandboxFolder(sandbox: { status: string }): boolean {
    return sandbox.status !== 'parked';
}

/** Counts allocated blocks without following symbolic links, or file sizes when blocks are unavailable. */
export async function measureAllocatedBytes(root: string, fileSystem = nativeFs): Promise<number> {
    const pending = [root];
    const hardLinks = new Set<string>();
    let allocatedBytes = 0;
    let visited = 0;
    while (pending.length) {
        const file = pending.pop()!;
        try {
            const stat = await fileSystem.lstat(file);
            const directory = stat.isDirectory() && !stat.isSymbolicLink();
            const children = directory ? await fileSystem.readdir(file) : [];
            const bytes = stat.blocks === undefined ? stat.size : stat.blocks * 512;
            if (!Number.isFinite(bytes) || bytes < 0) throw new Error(`Size unavailable for ${file}`);
            const linkKey = !directory && !stat.isSymbolicLink() && stat.nlink > 1 ? `${stat.dev}:${stat.ino}` : undefined;
            if (!linkKey || !hardLinks.has(linkKey)) {
                allocatedBytes += bytes;
                if (linkKey) hardLinks.add(linkKey);
            }
            for (const name of children) pending.push(path.join(file, name));
        } catch (error) {
            if (file === root || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        if (++visited % 256 === 0) await new Promise<void>(resolve => setImmediate(resolve));
    }
    return allocatedBytes;
}

export function updateLowDiskWarning(previous: boolean, enabled: boolean, freeBytes: number | undefined, thresholdBytes: number): { low: boolean; started: boolean } {
    if (!enabled) return { low: false, started: false };
    if (freeBytes === undefined) return { low: previous, started: false };
    const low = freeBytes < thresholdBytes + (previous ? 2 * 1024 ** 3 : 0);
    return { low, started: low && !previous };
}

/** Prevents scheduled scans from piling up behind a slow filesystem scan. */
export function createSingleFlightScan<T>(scan: () => Promise<T>): () => Promise<T | undefined> {
    let active = false;
    return async () => {
        if (active) return undefined;
        active = true;
        try { return await scan(); }
        finally { active = false; }
    };
}
