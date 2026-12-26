import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';

/**
 * Write compact JSON to a file atomically (temp file, then rename). The temp
 * file name is unique and created exclusively, so concurrent writers to the same target never share a
 * temp file. The temp file is removed if the write or rename fails.
 */
export function atomicWriteJsonUnique(filePath: string, data: unknown, mode?: number): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${randomUUID()}.tmp`;
    try {
        fs.writeFileSync(tmpPath, JSON.stringify(data), { flag: 'wx', mode });
        fs.renameSync(tmpPath, filePath);
    } finally {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    }
}

/**
 * Write indented JSON to a file atomically. Ensures the parent directory exists.
 * Cleans up the temp file on failure and rethrows.
 */
export async function atomicWriteJSON(filePath: string, data: unknown): Promise<void> {
    const tmpPath = filePath + '.tmp';
    const dir = path.dirname(filePath);
    await fs.promises.mkdir(dir, { recursive: true });
    try {
        await fs.promises.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
        await fs.promises.rename(tmpPath, filePath);
    } catch (err) {
        try { await fs.promises.unlink(tmpPath); } catch { /* ignore */ }
        throw err;
    }
}

/**
 * Safely extract a human-readable message from an unknown thrown value.
 * Returns err.message for Error instances, String(err) otherwise.
 */
export function getErrorMessage(err: unknown, fallback = 'Unknown error'): string {
    if (err instanceof Error) return err.message;
    const str = String(err);
    return str !== '[object Object]' ? str : fallback;
}
