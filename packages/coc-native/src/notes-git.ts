/**
 * The git repository inside one workspace's managed notes folder: status,
 * history, diffs, revisions, init/deinit, commit (all or named files),
 * restore, sync with an origin and reset from it.
 *
 * Every rule lives in `rust/core/src/notes_git`, including the request
 * checks (paths inside the notes folder, 4–40 hex revisions, 404 for a
 * missing revision, 409 when not initialized). coc keeps what touches
 * preferences and timers. Pinned by
 * `rust/core/tests/fixtures/notes_git/golden.json`. There is no JavaScript
 * fallback.
 *
 * These shapes alias `native-bindings.ts`, generated from the `#[napi]` items
 * in `rust/napi/src/notes_git.rs`.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

/** A refused notes git request: 400 bad input, 403 outside the notes folder, 404 unknown revision, 409 not initialized. */
export class NotesGitError extends Error {
    constructor(readonly status: 400 | 403 | 404 | 409 | 500, message: string) {
        super(message);
        this.name = 'NotesGitError';
    }
}

export interface NativeNotesGitStatus {
    initialized: boolean;
    branch: string;
    clean: boolean;
    staged: string[];
    unstaged: string[];
    untracked: string[];
    totalChanges: number;
    hasUpstream: boolean;
    ahead: number | null;
    behind: number | null;
}

export type NativeNotesGitLogEntry = Bindings.NotesGitLogItem;
export type NativeNotesGitFileVersion = Bindings.NotesGitFileVersion;
export type NativeNotesGitDiffFile = Bindings.NotesGitDiffEntry;
export type NativeNotesGitSyncResult = Bindings.NotesGitSyncOutcome;

export interface NativeNotesGitCommitResult {
    committed: boolean;
    hash?: string;
    message?: string;
}

/** One notes folder's repository. */
export interface NativeNotesGitRepo {
    /** Working-tree status; a missing folder or repo is `initialized: false`. */
    status(): Promise<NativeNotesGitStatus>;
    /** One page of history: `limit` 1–100 (0: 20), `offset` ≥ 0; failures are `[]`. */
    log(limit: number, offset: number): Promise<NativeNotesGitLogEntry[]>;
    /** Commits that touched `relPath`, renames followed (`limit` 1–200). */
    fileLog(relPath: string, limit: number): Promise<NativeNotesGitFileVersion[]>;
    /** The working tree's changes, or what commit `hash` changed. */
    diff(hash?: string): Promise<{ files: NativeNotesGitDiffFile[] }>;
    /** `relPath`'s text at `hash`. */
    readRevision(hash: string, relPath: string): Promise<string>;
    /** Create the folder and initialize the repo (idempotent). */
    init(): Promise<void>;
    /** Remove `.git`; the notes stay. */
    deinit(): Promise<void>;
    /** Commit pending edits, rebase onto `origin/<branch>` (blank: main), push. */
    sync(remoteUrl: string, branch?: string): Promise<NativeNotesGitSyncResult>;
    /** Wipe the folder and clone `remoteUrl` at `branch` (blank: main). */
    resetFromOrigin(remoteUrl: string, branch?: string): Promise<{ branch: string }>;
    /** Commit everything, or only `paths` as a named checkpoint. */
    commit(message?: string, paths?: string[]): Promise<NativeNotesGitCommitResult>;
    /** Overwrite `relPath` with its text at `hash`. */
    restoreFile(relPath: string, hash: string): Promise<{ mtimeMs: number }>;
}

const FUNCTIONS = [
    'notesGitStatus',
    'notesGitLog',
    'notesGitFileLog',
    'notesGitDiff',
    'notesGitReadRevision',
    'notesGitInit',
    'notesGitDeinit',
    'notesGitSync',
    'notesGitResetFromOrigin',
    'notesGitCommit',
    'notesGitRestoreFile',
] as const;

/** The exact addon slice the notes git capability requires. */
export type NativeNotesGitAddon = { [K in (typeof FUNCTIONS)[number]]: (typeof Bindings)[K] };

function isNotesGitAddon(addon: unknown): addon is NativeNotesGitAddon {
    const candidate = addon as NativeNotesGitAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

/** Load the notes git capability; throws {@link NativeAddonLoadError} for a missing or stale binary. */
export function loadNativeNotesGit(): NativeNotesGitAddon {
    const addon = loadNativeAddon();
    if (isNotesGitAddon(addon)) return addon;
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the notes git capability.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Whether the capability is usable, and why not. Never throws. */
export function nativeNotesGitStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded) return status;
    if (isNotesGitAddon(loadNativeAddon())) return status;
    return {
        loaded: false,
        binaryPath: status.binaryPath,
        reason: `${status.binaryPath} does not export the notes git capability`,
    };
}

const STATUS_PREFIX = /^\[notes-git:(\d{3})\]\s?/;

/** A rejection from the core: `[notes-git:<code>]` becomes a {@link NotesGitError}; anything else passes through. */
function decode(error: unknown): unknown {
    if (!(error instanceof Error)) return error;
    const match = STATUS_PREFIX.exec(error.message);
    if (!match) return error;
    return new NotesGitError(Number(match[1]) as NotesGitError['status'], error.message.slice(match[0].length));
}

async function call<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        throw decode(error);
    }
}

/** The repository in `notesDir`. */
export function notesGitRepo(notesDir: string): NativeNotesGitRepo {
    const native = () => loadNativeNotesGit();
    return {
        status: () => call(async () => {
            const s = await native().notesGitStatus(notesDir);
            return { ...s, ahead: s.ahead ?? null, behind: s.behind ?? null };
        }),
        log: (limit, offset) => call(() => native().notesGitLog(notesDir, limit, offset)),
        fileLog: (relPath, limit) => call(() => native().notesGitFileLog(notesDir, relPath, limit)),
        diff: hash => call(async () => ({ files: await native().notesGitDiff(notesDir, hash) })),
        readRevision: (hash, relPath) => call(() => native().notesGitReadRevision(notesDir, hash, relPath)),
        init: () => call(() => native().notesGitInit(notesDir)),
        deinit: () => call(() => native().notesGitDeinit(notesDir)),
        sync: (remoteUrl, branch) => call(() => native().notesGitSync(notesDir, remoteUrl, branch)),
        resetFromOrigin: (remoteUrl, branch) =>
            call(async () => ({ branch: await native().notesGitResetFromOrigin(notesDir, remoteUrl, branch) })),
        commit: (message, paths) => call(async () => {
            const r = await native().notesGitCommit(notesDir, message, paths);
            const result: NativeNotesGitCommitResult = { committed: r.committed };
            if (r.hash != null) result.hash = r.hash;
            if (r.message != null) result.message = r.message;
            return result;
        }),
        restoreFile: (relPath, hash) =>
            call(async () => ({ mtimeMs: await native().notesGitRestoreFile(notesDir, relPath, hash) })),
    };
}
