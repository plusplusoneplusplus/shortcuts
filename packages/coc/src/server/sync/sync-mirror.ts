/**
 * Mirror-copy kernel for the notes sync engine.
 *
 * The directory-mirroring primitive (change-only copy, mirror-delete, ignore
 * semantics) lives here, along with {@link SyncMirrorCopier} which binds it to
 * a workspace's local-notes ⇄ sync-repo directions.
 *
 * The decisions are native: `coc-native`'s `planSyncMirror` takes snapshots of
 * both trees and returns the steps, pinned to the TypeScript recursion it
 * replaced. This module owns the I/O around it — the snapshots, the volume
 * name-semantics probe, and applying each step in order.
 */

import * as fs from 'fs';
import * as path from 'path';
import { planSyncMirror } from '@plusplusoneplusplus/coc-native';
import type { NativeSyncNameFolding, NativeSyncTreeEntry } from '@plusplusoneplusplus/coc-native';

/**
 * Names that must never be copied into — or mirror-deleted from — the sync
 * repo. `.git` is the repo's own history and `.lock` is our sync lock file;
 * both live in the destination but not in the notes source, so an unguarded
 * mirror copy would delete them and force a re-clone every tick.
 */
export const SYNC_IGNORE_NAMES: ReadonlySet<string> = new Set(['.git', '.lock']);

/** Whether `p` exists (`fs.promises.access` succeeds). */
export async function pathExists(p: string): Promise<boolean> {
    return fs.promises.access(p).then(() => true, () => false);
}

export interface CopyDirOptions {
    /** Basenames to never copy from the source or delete from the destination. */
    ignore?: ReadonlySet<string>;
    /**
     * Whether a path missing from `src` should be deleted from `dest`.
     * Defaults to true — that mirror-delete is what makes this a mirror.
     *
     * Pass false when `src` is not yet known to describe the whole tree, so
     * "absent here" cannot be read as "deleted by the user". The outbound
     * copy does exactly that until reconcile has established a baseline.
     */
    mirrorDeletes?: boolean;
    /**
     * A cutoff (epoch ms) below which a `dest`-only entry may be mirror-deleted.
     * When set, the delete pass skips any entry whose own mtime is at or after
     * the cutoff, treating it as created too recently to be a deletion `src` is
     * authoritative about.
     *
     * This guards the inbound copy's mid-tick creation race: `src` (the clone)
     * is snapshotted early in a tick, but a note can be written locally before
     * the copy-back runs, so it is absent from `src` yet is not a deletion —
     * deleting it would destroy fresh work. Skipped entries sync normally on the
     * next tick. Checking each entry's own mtime is enough at every depth: a new
     * note freshens its parent dir's mtime too, and a stale dir holding a
     * brand-new file is the nested case the recursion handles by descending and
     * re-checking that file's own mtime. Only meaningful when
     * `mirrorDeletes` is not false.
     */
    preserveNewerThanMs?: number;
}

/**
 * Mirror `src` into `dest`: copy new/changed files, mirror-delete anything in
 * `dest` that no longer exists in `src`, and leave unchanged files untouched.
 *
 * Two properties matter for keeping disk churn low:
 *   - Ignored names (e.g. the sync repo's own `.git`/`.lock`) are skipped in
 *     BOTH the delete pass and the copy pass, so they survive every cycle.
 *   - Files whose size and whole-millisecond mtime match are skipped; same-size
 *     files are byte-compared and only their mtime realigned when identical,
 *     so `git add -A` can skip re-hashing them.
 *
 * "Does `src` have this name" and "which `dest` entry is this name" follow each
 * volume's name semantics, as the filesystem lookups they replaced did: on a
 * case-insensitive volume `note.md` finds `Note.md` (a case-only rename keeps
 * the existing spelling), and on macOS an NFC name finds its NFD twin.
 *
 * @returns the number of files actually written (copied), for callers/tests
 *          that want to confirm an idle cycle wrote nothing.
 */
export async function copyDirContents(src: string, dest: string, options?: CopyDirOptions): Promise<number> {
    const ignore = options?.ignore;
    const cutoff = options?.preserveNewerThanMs;
    const [srcTree, destTree, srcNames, destNames] = await Promise.all([
        snapshotTree(src, ignore),
        snapshotTree(dest, ignore),
        volumeNameFolding(src),
        volumeNameFolding(dest),
    ]);
    const plan = planSyncMirror({
        src: srcTree,
        dest: destTree,
        ignore: ignore ? [...ignore] : [],
        mirrorDeletes: options?.mirrorDeletes !== false,
        preserveNewerThanMs: cutoff,
        srcNames,
        destNames,
    });

    let copied = 0;
    for (const op of plan) {
        const destPath = path.join(dest, op.path);
        switch (op.kind) {
            case 'mkdir':
                await fs.promises.mkdir(destPath, { recursive: true });
                break;
            case 'remove': {
                // Planned off the snapshot; re-check the cutoff right before the
                // delete, so a note freshened since still counts as written
                // mid-tick and is left for the next one.
                if (cutoff !== undefined) {
                    const stat = await fs.promises.stat(destPath).catch(() => null);
                    if (stat && stat.mtimeMs >= cutoff) break;
                }
                if (op.recursive) {
                    await fs.promises.rm(destPath, { recursive: true, force: true });
                } else {
                    await fs.promises.unlink(destPath);
                }
                break;
            }
            case 'copy':
                if (await copyFile(path.join(src, op.src), destPath, op.compare)) copied++;
                break;
        }
    }
    return copied;
}

/**
 * Copy one planned file. With `compare`, the sizes matched and the mtimes did
 * not: identical bytes only realign the destination's mtime to the source, so
 * the next tick takes the fast path. The copied file's mtime is aligned to the
 * source too.
 *
 * @returns true when a copy was performed.
 */
async function copyFile(src: string, dest: string, compare: boolean): Promise<boolean> {
    const srcStat = await fs.promises.stat(src).catch(() => null);
    if (compare && await filesEqual(src, dest)) {
        if (srcStat) await fs.promises.utimes(dest, srcStat.atime, srcStat.mtime).catch(() => { /* best-effort */ });
        return false;
    }
    await fs.promises.copyFile(src, dest);
    if (srcStat) await fs.promises.utimes(dest, srcStat.atime, srcStat.mtime).catch(() => { /* best-effort */ });
    return true;
}

/** Byte-for-byte comparison of two files. */
async function filesEqual(a: string, b: string): Promise<boolean> {
    const [bufA, bufB] = await Promise.all([
        fs.promises.readFile(a),
        fs.promises.readFile(b),
    ]);
    return bufA.equals(bufB);
}

/**
 * What the planner needs of a tree: readdir order, each `Dirent`'s directory
 * bit, `fs.stat` size and mtime, and a directory's children. `undefined` for a
 * root that is missing or unreadable. Ignored names are listed (a
 * case-insensitive volume can match another name against them) but neither
 * stat'ed nor descended into, so the sync repo's `.git` is never walked.
 */
async function snapshotTree(dir: string, ignore?: ReadonlySet<string>): Promise<NativeSyncTreeEntry[] | undefined> {
    const listed = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => undefined);
    if (!listed) return undefined;
    return Promise.all(listed.map(async (entry): Promise<NativeSyncTreeEntry> => {
        const isDir = entry.isDirectory();
        if (ignore?.has(entry.name)) return { name: entry.name, isDir };
        const entryPath = path.join(dir, entry.name);
        const stat = await fs.promises.stat(entryPath).catch(() => null);
        const node: NativeSyncTreeEntry = { name: entry.name, isDir, size: stat?.size, mtimeMs: stat?.mtimeMs };
        if (isDir) node.children = await snapshotTree(entryPath, ignore);
        return node;
    }));
}

const foldingCache = new Map<string, NativeSyncNameFolding>();

/**
 * How the volume holding `dir` compares names. Case sensitivity is probed:
 * the nearest existing path component with a cased letter is stat'ed under
 * its own and its case-flipped spelling, and the volume ignores case when both
 * resolve to the same file. Normalization can't be probed without a non-ASCII
 * name, so it follows the platform: macOS volumes (APFS, HFS+) treat NFC and
 * NFD spellings as one name, Windows and Linux don't.
 */
async function volumeNameFolding(dir: string): Promise<NativeSyncNameFolding> {
    const resolved = path.resolve(dir);
    const cached = foldingCache.get(resolved);
    if (cached) return cached;
    const folding = {
        caseInsensitive: await isCaseInsensitiveVolume(resolved),
        normalizeUnicode: process.platform === 'darwin',
    };
    foldingCache.set(resolved, folding);
    return folding;
}

async function isCaseInsensitiveVolume(resolved: string): Promise<boolean> {
    const statOf = (p: string) => fs.promises.stat(p, { bigint: true }).catch(() => null);
    for (let current = resolved; ;) {
        const base = path.basename(current);
        const flipped = [...base].map(c => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join('');
        if (flipped !== base) {
            const self = await statOf(current);
            if (self) {
                const other = await statOf(path.join(path.dirname(current), flipped));
                return !!other && other.ino === self.ino && other.dev === self.dev;
            }
        }
        const parent = path.dirname(current);
        // No cased component on the way up: fall back to the platform default.
        if (parent === current) return process.platform === 'win32' || process.platform === 'darwin';
        current = parent;
    }
}

/**
 * Binds the mirror primitives to a workspace's two sync directions: local notes
 * → sync repo (outbound) and sync repo → local notes (inbound). Both directions
 * skip {@link SYNC_IGNORE_NAMES} so the repo's own `.git`/`.lock` survive.
 */
export class SyncMirrorCopier {
    constructor(
        private readonly localDir: string,
        private readonly syncRepoDir: string,
    ) {}

    /**
     * Copy local notes over the sync repo.
     *
     * `hasBaseline` decides whether a note the local tree lacks is a deletion to
     * propagate or a note this device simply hasn't been told about yet. Only a
     * reconcile baseline can tell those apart: it is the point at which the two
     * sides were proven to hold the same notes, so anything missing since is the
     * user's doing. Without one — a fresh mirror, an unrelated remote, a notes
     * dir that hasn't been restored yet — an empty or partial local tree would
     * otherwise mirror-delete the remote's notes and push the result.
     *
     * The parameter is required rather than defaulted: this is the destructive
     * direction, and a caller that forgets should not compile.
     */
    async copyLocalToRepo(hasBaseline: boolean): Promise<void> {
        if (await pathExists(this.localDir)) {
            // Never touch the sync repo's own .git / .lock on the outbound copy.
            await copyDirContents(this.localDir, this.syncRepoDir, {
                ignore: SYNC_IGNORE_NAMES,
                mirrorDeletes: hasBaseline,
            });
        }
    }

    /**
     * Copy the sync repo's tree back onto local notes: a full mirror, changed
     * files only, so a deletion pulled from the remote reaches this device's
     * notes dir instead of surviving and being re-pushed next tick.
     *
     * `hasBaseline` gates the mirror-delete the same way {@link copyLocalToRepo}
     * does — this is the destructive direction inbound, so a note the clone
     * lacks is only treated as a deletion once reconcile has proven the clone
     * shares history with local. `tickStartMs` (the tick's start time) protects
     * a note created after the clone was snapshotted but before this copy runs:
     * such a note is absent from the clone yet is not a deletion, so the delete
     * pass skips anything freshened at or after it. Both are required rather
     * than defaulted: this direction can destroy local notes, and a caller that
     * forgets should not compile.
     */
    async copyRepoToLocal(hasBaseline: boolean, tickStartMs: number): Promise<void> {
        if (await pathExists(this.syncRepoDir)) {
            await fs.promises.mkdir(this.localDir, { recursive: true });
            // Everything except .git and .lock, writing only changed files so an
            // idle inbound copy doesn't churn mtimes (and the notes fs-watcher).
            await copyDirContents(this.syncRepoDir, this.localDir, {
                ignore: SYNC_IGNORE_NAMES,
                mirrorDeletes: hasBaseline,
                preserveNewerThanMs: tickStartMs,
            });
        }
    }
}
