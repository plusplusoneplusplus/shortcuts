import * as fs from 'fs';
import * as path from 'path';

type DiskStats = Pick<fs.Stats, 'isDirectory' | 'isSymbolicLink'> & { blocks?: number };
export interface DiskUsageFileSystem {
    readdir(dir: string): Promise<string[]>;
    lstat(file: string): Promise<DiskStats>;
}

const nativeFs: DiskUsageFileSystem = {
    readdir: dir => fs.promises.readdir(dir),
    lstat: file => fs.promises.lstat(file),
};

/** Counts allocated blocks without following symbolic links. A partial scan fails as a whole. */
export async function measureAllocatedBytes(root: string, fileSystem = nativeFs): Promise<number> {
    const pending = [root];
    let allocatedBytes = 0;
    let visited = 0;
    while (pending.length) {
        const file = pending.pop()!;
        const stat = await fileSystem.lstat(file);
        if (typeof stat.blocks !== 'number' || !Number.isFinite(stat.blocks) || stat.blocks < 0) {
            throw new Error(`Allocated size unavailable for ${file}`);
        }
        allocatedBytes += stat.blocks * 512;
        if (stat.isDirectory() && !stat.isSymbolicLink()) {
            for (const name of await fileSystem.readdir(file)) pending.push(path.join(file, name));
        }
        if (++visited % 256 === 0) await new Promise<void>(resolve => setImmediate(resolve));
    }
    return allocatedBytes;
}

export function updateLowDiskWarning(previous: boolean, enabled: boolean, freeBytes: number | undefined, thresholdBytes: number): { low: boolean; started: boolean } {
    if (!enabled) return { low: false, started: false };
    if (freeBytes === undefined) return { low: previous, started: false };
    const low = freeBytes < thresholdBytes;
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
