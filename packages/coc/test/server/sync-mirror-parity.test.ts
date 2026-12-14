/**
 * End-to-end parity for `copyDirContents` after its decisions moved to the
 * native planner.
 *
 * `coc-native`'s `rust/core/tests/fixtures/sync_mirror/golden.json` logged
 * every mutating filesystem call the pre-port TypeScript made over a set of
 * tree pairs. The cases it also verified on a real case-sensitive disk are
 * replayed here through the new snapshot → native plan → apply path, on the
 * real disk, and must make exactly the same calls in the same order and
 * report the same copy count. (Windows and macOS name semantics are covered
 * in Rust against the in-memory volumes.) The golden was recorded on a
 * case-sensitive disk, so the replay runs only where the temp volume is
 * case-sensitive too (Linux); default Windows and macOS volumes fold case and
 * would make different, platform-correct calls.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';
import { copyDirContents } from '../../src/server/sync/sync-engine';

interface GoldenEntry {
    name: string;
    isDir: boolean;
    mtimeMs: number | null;
    content?: string;
    children?: GoldenEntry[] | null;
}

interface GoldenCase {
    name: string;
    ignore: string[];
    mirrorDeletes: boolean;
    preserveNewerThanMs: number | null;
    src: GoldenEntry[] | null;
    dest: GoldenEntry[] | null;
    log: string[];
    copied: number;
    diskVerified?: boolean;
}

// The fixture lives with the Rust tests in coc-native; locate that package
// through module resolution rather than a path into its source tree.
const nativeEntry = createRequire(__filename).resolve('@plusplusoneplusplus/coc-native');
const nativeRoot = path.resolve(path.dirname(nativeEntry), '..', '..');
const golden = JSON.parse(fs.readFileSync(
    path.join(nativeRoot, 'rust', 'core', 'tests', 'fixtures', 'sync_mirror', 'golden.json'),
    'utf8',
)) as { mirror: GoldenCase[] };

const diskCases = golden.mirror.filter(c => c.diskVerified);

function tempVolumeIsCaseSensitive(): boolean {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-case-probe-'));
    try {
        fs.writeFileSync(path.join(dir, 'a'), '');
        return !fs.existsSync(path.join(dir, 'A'));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}
const caseSensitive = tempVolumeIsCaseSensitive();

function writeTree(dir: string, entries: GoldenEntry[]): void {
    fs.mkdirSync(dir, { recursive: true });
    for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDir) writeTree(p, e.children ?? []);
        else fs.writeFileSync(p, Buffer.from(e.content ?? '', 'base64'));
        if (!e.isDir && e.mtimeMs !== null) fs.utimesSync(p, e.mtimeMs / 1000, e.mtimeMs / 1000);
    }
    // Directory mtimes last: writing a child freshens its parent.
    for (const e of entries) {
        if (e.isDir && e.mtimeMs !== null) fs.utimesSync(path.join(dir, e.name), e.mtimeMs / 1000, e.mtimeMs / 1000);
    }
}

describe.runIf(caseSensitive)('copyDirContents parity with the pre-port TypeScript', () => {
    let root: string;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-mirror-parity-'));
    });

    afterEach(() => {
        vi.restoreAllMocks();
        fs.rmSync(root, { recursive: true, force: true });
    });

    it('has disk-verified cases to replay', () => {
        expect(diskCases.length).toBeGreaterThanOrEqual(40);
    });

    it.each(diskCases.map(c => [c.name, c] as const))('%s', async (_name, c) => {
        const src = path.join(root, 'src');
        const dest = path.join(root, 'dest');
        if (c.src !== null) writeTree(src, c.src);
        if (c.dest !== null) writeTree(dest, c.dest);

        const log: string[] = [];
        const rel = (p: unknown) => path.relative(root, String(p)).split(path.sep).join('/');
        const record = <K extends 'mkdir' | 'rm' | 'unlink' | 'copyFile' | 'utimes'>(
            name: K,
            format: (...args: unknown[]) => string,
        ) => {
            const original = fs.promises[name].bind(fs.promises) as (...args: unknown[]) => Promise<unknown>;
            vi.spyOn(fs.promises, name).mockImplementation(((...args: unknown[]) => {
                log.push(format(...args));
                return original(...args);
            }) as never);
        };
        record('mkdir', p => `mkdir ${rel(p)}`);
        record('rm', p => `rm ${rel(p)}`);
        record('unlink', p => `unlink ${rel(p)}`);
        record('copyFile', (s, d) => `copy ${rel(s)} -> ${rel(d)}`);
        record('utimes', p => `utimes ${rel(p)}`);

        const copied = await copyDirContents(src, dest, {
            ignore: new Set(c.ignore),
            mirrorDeletes: c.mirrorDeletes,
            preserveNewerThanMs: c.preserveNewerThanMs ?? undefined,
        });

        expect(log).toEqual(c.log);
        expect(copied).toBe(c.copied);
    });
});
