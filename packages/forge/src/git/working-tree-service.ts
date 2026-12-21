/**
 * WorkingTreeService — working-tree operations for the git module.
 *
 * Every git command here runs in the native addon: git runs on a libuv worker
 * and the porcelain parse happens in Rust, so nothing in this file spawns a
 * child process. The one exception is a repository inside a WSL distro, which
 * still reaches git through `wsl.exe` from Node — the addon runs git on the
 * host and never learns that WSL exists.
 *
 * Deleting an untracked file is `fs`, not git, and stays where it is.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadNativeGit } from '@plusplusoneplusplus/coc-native';
import { loadWorkingTreePatch } from '../diff/local-patch';
import type { NativeGitAddon, NativeGitStatusEntry } from '@plusplusoneplusplus/coc-native';
import { getLogger } from '@plusplusoneplusplus/coc-core';
import { runGitViaWsl, translateWslArgs } from './exec';
import type { GitOperationResult } from '@plusplusoneplusplus/coc-native';
import { GitChange, GitChangeStatus, GitChangeStage } from './types';
import { resolveWorkspaceExecutionContext } from '@plusplusoneplusplus/coc-native';

// ─────────────────────────────────────────────────────────────────────────────
// Internal helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Milliseconds a working-tree command gets when the caller does not pick one. */
const DEFAULT_TIMEOUT_MS = 30_000;

/** Per-call overrides for one working-tree git command. */
interface RunGitOptions {
    /** Milliseconds before the command is killed. Defaults to 30 000. */
    timeout?: number;
}

/**
 * Coerce a timeout to the unsigned 32-bit integer the native boundary takes.
 *
 * N-API rejects the conversion for a float or a value past 2^32, where Node
 * merely behaved oddly; clamping keeps a sloppy caller working rather than
 * turning it into a new failure mode.
 */
function toUint32(value: number): number {
    if (!Number.isFinite(value) || value < 0) {
        return DEFAULT_TIMEOUT_MS;
    }
    return Math.min(Math.floor(value), 0xffffffff);
}

/**
 * The native git capability, and whether this repository has to take the WSL
 * path to reach git.
 *
 * The addon is loaded on both paths: even a WSL repository parses its porcelain
 * in Rust. Callers that would otherwise swallow a `NativeAddonLoadError` into
 * "no changes" or "no diff" call this before their try/catch, so a stale binary
 * still names the rebuild.
 */
function native(repoRoot: string): { addon: NativeGitAddon; wsl: boolean } {
    return {
        addon: loadNativeGit(),
        wsl: resolveWorkspaceExecutionContext(repoRoot).kind === 'wsl',
    };
}

/**
 * Run one git command against this repository.
 *
 * Native host → the addon's runner, on a libuv worker. WSL → `wsl.exe` from
 * Node, with path-shaped arguments translated into the distro's namespace,
 * because the file paths this service is handed are the absolute host paths
 * `getAllChanges` built. Both paths reject with `git <args> failed: <stderr>`.
 */
async function runGit(repoRoot: string, args: string[], options: RunGitOptions = {}): Promise<string> {
    const { addon, wsl } = native(repoRoot);
    const timeout = options.timeout ?? DEFAULT_TIMEOUT_MS;
    if (wsl) {
        const executionContext = resolveWorkspaceExecutionContext(repoRoot);
        // Unreachable: `native()` just reported `wsl: true`. It exists to keep
        // the narrowing honest rather than cast it away.
        if (executionContext.kind !== 'wsl') {
            throw new Error(`${repoRoot} is not a WSL repository`);
        }
        return runGitViaWsl(
            executionContext,
            translateWslArgs(['-C', repoRoot, ...args], executionContext),
            { timeout, errorArgs: args },
        );
    }
    return addon.execGit(args, repoRoot, { timeout: toUint32(timeout) });
}

// ─────────────────────────────────────────────────────────────────────────────
// Working-tree status
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `git status` arguments for the change list.
 *
 * `--untracked-files=all` lists every untracked file individually instead of
 * collapsing a fully-untracked directory into a single trailing-slash entry
 * (e.g. `Plans/`). Collapsed entries produce empty leaf names in the client's
 * file-tree builder; per-file entries render real filenames and let the
 * delete-untracked action operate per file.
 *
 * Only the WSL path spells them out — the native path knows them itself.
 */
const STATUS_ARGS = ['status', '--porcelain', '-z', '--untracked-files=all'];

/** A status this slow is a hang the Git tab should not sit waiting on. */
const STATUS_TIMEOUT_MS = 15_000;

/**
 * Read the working tree's change list, whichever side of WSL the repo is on.
 *
 * The porcelain parser lives in Rust and exists exactly once. A repo inside a
 * WSL distro still runs git through `wsl.exe` from here, then hands the text to
 * the same parser, so the two paths cannot drift.
 */
async function readStatusEntries(
    addon: NativeGitAddon,
    repoRoot: string,
): Promise<NativeGitStatusEntry[]> {
    if (resolveWorkspaceExecutionContext(repoRoot).kind === 'wsl') {
        const stdout = await runGit(repoRoot, STATUS_ARGS, { timeout: STATUS_TIMEOUT_MS });
        return addon.parseGitStatusPorcelain(stdout);
    }
    return addon.gitStatusEntries(repoRoot, { timeout: STATUS_TIMEOUT_MS });
}

/**
 * Turn a native status entry into the `GitChange` the UI consumes.
 *
 * Rust reports the path exactly as git printed it — repository-relative. The
 * join back to an absolute path stays here because `path.join` and
 * `path.basename` are what shaped every path the Git tab has ever shown, and
 * their Windows separator handling is not worth re-deriving in Rust.
 */
function toGitChange(entry: NativeGitStatusEntry, repoRoot: string, repositoryName: string): GitChange {
    const absolute = (value: string): string =>
        path.isAbsolute(value) ? value : path.join(repoRoot, value);
    return {
        filePath: absolute(entry.path),
        originalPath: entry.originalPath ? absolute(entry.originalPath) : undefined,
        status: entry.status as GitChangeStatus,
        stage: entry.stage as GitChangeStage,
        repositoryRoot: repoRoot,
        repositoryName,
    };
}

// ─────────────────────────────────────────────────────────────────────────────
// Single-change revert
// ─────────────────────────────────────────────────────────────────────────────

/**
 * How one status row is reverted.
 * - `discard-unstaged`: restore the worktree file from the index; staged changes stay.
 * - `restore-from-head`: restore index and worktree from HEAD. Undoes a staged change
 *   (and any unstaged edits to the same file); a file absent from HEAD is removed.
 * - `delete-untracked`: delete the untracked file from disk.
 */
export type WorkingTreeRevertKind = 'discard-unstaged' | 'restore-from-head' | 'delete-untracked';

/** The status fields a revert plan reads. */
export type WorkingTreeRevertRow = Pick<GitChange, 'filePath' | 'stage' | 'status' | 'originalPath'>;

/** The revert for one row, or null when it has no safe revert (conflicts, unknown statuses). */
export function workingTreeRevertKind(row: Pick<GitChange, 'stage' | 'status'>): WorkingTreeRevertKind | null {
    if (row.stage === 'untracked') return 'delete-untracked';
    if (row.stage === 'staged') return ['modified', 'added', 'deleted', 'renamed', 'copied'].includes(row.status) ? 'restore-from-head' : null;
    // An unstaged `added` row is an intent-to-add file: `checkout --` would empty it.
    if (row.status === 'added') return 'restore-from-head';
    return row.status === 'modified' || row.status === 'deleted' ? 'discard-unstaged' : null;
}

/** Paths a revert writes: a staged rename also restores its original path. */
export function workingTreeRevertPaths(row: WorkingTreeRevertRow): string[] {
    return workingTreeRevertKind(row) === 'restore-from-head' && row.status === 'renamed' && row.originalPath
        ? [row.filePath, row.originalPath] : [row.filePath];
}

/** Every status row that names one of `paths`, as source or rename original. */
export function workingTreeRevertRelatedRows<T extends WorkingTreeRevertRow>(rows: T[], paths: string[]): T[] {
    const touched = new Set(paths.map(p => path.normalize(p)));
    return rows.filter(row => touched.has(path.normalize(row.filePath))
        || (row.originalPath !== undefined && touched.has(path.normalize(row.originalPath))));
}

function revertRowKey(row: WorkingTreeRevertRow): string {
    return JSON.stringify([path.normalize(row.filePath), row.stage, row.status, row.originalPath ? path.normalize(row.originalPath) : null]);
}

/** One row to revert, plus every related row the caller saw when it confirmed. */
export interface WorkingTreeRevertRequest {
    filePath: string;
    stage: GitChangeStage;
    expected: WorkingTreeRevertRow[];
}

/** The answer when fresh status no longer matches what the caller confirmed. */
export const WORKING_TREE_REVERT_STALE = 'This file changed since the list was loaded. Refresh and try again.';

// ─────────────────────────────────────────────────────────────────────────────
// Commit
// ─────────────────────────────────────────────────────────────────────────────

/**
 * What a commit from the working tree takes.
 * - `staged`: something is staged, so only the index is committed.
 * - `all`: nothing is staged, so every change (untracked included) is staged first.
 */
export type WorkingTreeCommitMode = 'staged' | 'all';

/** The changes a commit would take, and the diff an AI message is written from. */
export interface WorkingTreeCommitContext {
    mode: WorkingTreeCommitMode;
    files: GitChange[];
    /** `git diff` of the changes, plus a synthetic section per untracked file. */
    diff: string;
}

export interface WorkingTreeCommitResult {
    success: boolean;
    hash?: string;
    mode?: WorkingTreeCommitMode;
    fileCount?: number;
    error?: string;
}

/** Bytes read from one untracked file for the diff; the rest is elided. */
const UNTRACKED_PREVIEW_BYTES = 8 * 1024;
/** Total untracked-file bytes read; later files are listed without content. */
const UNTRACKED_TOTAL_BYTES = 64 * 1024;

/** The commit mode for a change list: staged-only when anything is staged. */
export function workingTreeCommitMode(changes: Pick<GitChange, 'stage'>[]): WorkingTreeCommitMode {
    return changes.some(change => change.stage === 'staged') ? 'staged' : 'all';
}

/** A `git diff`-shaped section for one untracked file, content capped. */
function untrackedFileSection(repoRoot: string, filePath: string, budget: { left: number }): string {
    const rel = path.relative(repoRoot, filePath).split(path.sep).join('/');
    const header = `diff --git a/${rel} b/${rel}\nnew file (untracked)\n`;
    if (budget.left <= 0) return `${header}(content omitted)\n`;
    try {
        const stat = fs.statSync(filePath);
        if (!stat.isFile()) return `${header}(not a regular file)\n`;
        const size = Math.min(stat.size, UNTRACKED_PREVIEW_BYTES, budget.left);
        const buffer = Buffer.alloc(size);
        const fd = fs.openSync(filePath, 'r');
        try { fs.readSync(fd, buffer, 0, size, 0); } finally { fs.closeSync(fd); }
        if (buffer.includes(0)) return `${header}Binary file\n`;
        budget.left -= size;
        const text = buffer.toString('utf-8').replace(/\r\n/g, '\n');
        const lines = text.split('\n').map(line => `+${line}`).join('\n');
        return `${header}+++ b/${rel}\n${lines}\n${stat.size > size ? '(truncated)\n' : ''}`;
    } catch {
        return `${header}(unreadable)\n`;
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// WorkingTreeService
// ─────────────────────────────────────────────────────────────────────────────

export class WorkingTreeService {

    /**
     * Get all working-tree changes (staged, unstaged, and untracked).
     */
    async getAllChanges(repoRoot: string, options?: { includeStats?: boolean; throwOnError?: boolean }): Promise<GitChange[]> {
        const repositoryName = path.basename(repoRoot);
        // Deliberately outside the try: ordinary callers tolerate Git failures,
        // while strict status reads reject them. A capability-stale binary is a
        // NativeAddonLoadError naming the rebuild, and swallowing it would
        // render an empty Git tab for a repository full of changes.
        const addon = loadNativeGit();
        try {
            const entries = await readStatusEntries(addon, repoRoot);
            const changes = entries.map(entry => toGitChange(entry, repoRoot, repositoryName));
            if (options?.includeStats) {
                // One batched patch per populated section, never one diff per row.
                // Keep status visible if a stat read fails or a path disappears.
                for (const stage of ['staged', 'unstaged'] as const) {
                    const section = changes.filter(change => change.stage === stage && change.status !== 'conflict');
                    if (!section.length) continue;
                    try {
                        const patch = await loadWorkingTreePatch(repoRoot, stage, undefined, { contextLines: 0, maxLines: 0 });
                        const files = new Map(patch.files.map(file => [path.join(repoRoot, file.path), file]));
                        for (const change of section) {
                            const file = files.get(change.filePath);
                            if (!file) continue;
                            change.isBinary = file.isBinary;
                            if (!file.isBinary) {
                                change.additions = file.additions;
                                change.deletions = file.deletions;
                            }
                        }
                    } catch (error) {
                        getLogger().error('Git', `${stage} line counts unavailable`, error instanceof Error ? error : undefined);
                    }
                }
            }
            return changes;
        } catch (error) {
            getLogger().error('Git', 'getAllChanges failed', error instanceof Error ? error : undefined);
            if (options?.throwOnError) { throw error; }
            return [];
        }
    }

    /**
     * Stage a file (`git add -- <file>`).
     */
    async stageFile(repoRoot: string, filePath: string): Promise<GitOperationResult> {
        try {
            await runGit(repoRoot, ['add', '--', filePath]);
            return { success: true };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            getLogger().error('Git', `stageFile failed: ${filePath}`, error instanceof Error ? error : undefined);
            return { success: false, error: errorMessage };
        }
    }

    /**
     * Stage multiple files in a single git command (`git add -- <files>`).
     * Falls back to individual staging on error.
     */
    async stageFiles(repoRoot: string, filePaths: string[]): Promise<{ success: boolean; staged: number; errors: string[] }> {
        if (filePaths.length === 0) return { success: true, staged: 0, errors: [] };
        const errors: string[] = [];
        try {
            await runGit(repoRoot, ['add', '--', ...filePaths]);
        } catch {
            for (const filePath of filePaths) {
                try {
                    await runGit(repoRoot, ['add', '--', filePath]);
                } catch (e) {
                    errors.push(`${filePath}: ${e instanceof Error ? e.message : 'Unknown error'}`);
                }
            }
        }
        return { success: errors.length === 0, staged: filePaths.length - errors.length, errors };
    }

    /**
     * Unstage a file (`git reset HEAD -- <file>`).
     * Falls back to `git rm --cached` for repos with no commits yet.
     */
    async unstageFile(repoRoot: string, filePath: string): Promise<GitOperationResult> {
        try {
            await runGit(repoRoot, ['reset', 'HEAD', '--', filePath]);
            return { success: true };
        } catch {
            // No commits yet — fall back to `git rm --cached`
            try {
                await runGit(repoRoot, ['rm', '--cached', '--', filePath]);
                return { success: true };
            } catch (fallbackError) {
                const errorMessage = fallbackError instanceof Error ? fallbackError.message : 'Unknown error';
                getLogger().error('Git', `unstageFile failed: ${filePath}`, fallbackError instanceof Error ? fallbackError : undefined);
                return { success: false, error: errorMessage };
            }
        }
    }

    /**
     * Unstage multiple files in a single git command (`git reset HEAD -- <files>`).
     * Falls back to individual unstaging on error, with `git rm --cached` as last resort.
     */
    async unstageFiles(repoRoot: string, filePaths: string[]): Promise<{ success: boolean; unstaged: number; errors: string[] }> {
        if (filePaths.length === 0) return { success: true, unstaged: 0, errors: [] };
        const errors: string[] = [];
        try {
            await runGit(repoRoot, ['reset', 'HEAD', '--', ...filePaths]);
        } catch {
            for (const filePath of filePaths) {
                try {
                    await runGit(repoRoot, ['reset', 'HEAD', '--', filePath]);
                } catch {
                    try {
                        await runGit(repoRoot, ['rm', '--cached', '--', filePath]);
                    } catch (e) {
                        errors.push(`${filePath}: ${e instanceof Error ? e.message : 'Unknown error'}`);
                    }
                }
            }
        }
        return { success: errors.length === 0, unstaged: filePaths.length - errors.length, errors };
    }

    /**
     * Discard unstaged changes to a tracked file (`git checkout -- <file>`).
     * This is destructive and irreversible.
     */
    async discardChanges(repoRoot: string, filePath: string): Promise<GitOperationResult> {
        try {
            await runGit(repoRoot, ['checkout', '--', filePath]);
            return { success: true };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            getLogger().error('Git', `discardChanges failed: ${filePath}`, error instanceof Error ? error : undefined);
            return { success: false, error: errorMessage };
        }
    }

    /**
     * Discard tracked modifications/deletions for multiple files
     * (`git checkout -- <files>`), falling back to per-file checkout on batch
     * error so a single bad path does not abort the rest.
     */
    private async discardPaths(repoRoot: string, filePaths: string[]): Promise<{ discarded: number; errors: string[] }> {
        if (filePaths.length === 0) return { discarded: 0, errors: [] };
        const errors: string[] = [];
        try {
            await runGit(repoRoot, ['checkout', '--', ...filePaths]);
        } catch {
            for (const filePath of filePaths) {
                try {
                    await runGit(repoRoot, ['checkout', '--', filePath]);
                } catch (e) {
                    errors.push(`${filePath}: ${e instanceof Error ? e.message : 'Unknown error'}`);
                }
            }
        }
        return { discarded: filePaths.length - errors.length, errors };
    }

    /**
     * Discard ALL working-tree changes, returning the repo to a clean state.
     *
     * Runs three phases and reports each independently so partial failures
     * surface with enough detail to tell which step failed:
     *   1. Unstage every staged path (so its contents can then be discarded).
     *   2. Discard tracked modifications/deletions via `git checkout -- <paths>`.
     *   3. Delete untracked files/directories from disk.
     *
     * A newly-added staged file becomes untracked once unstaged, so the
     * working-tree state is re-read after phase 1 to classify what remains.
     *
     * Destructive and irreversible. Error strings are prefixed with the failing
     * phase (`unstage`/`discard`/`delete`).
     */
    async discardAll(repoRoot: string): Promise<{ success: boolean; discarded: number; errors: string[] }> {
        const initial = await this.getAllChanges(repoRoot);
        if (initial.length === 0) return { success: true, discarded: 0, errors: [] };

        const errors: string[] = [];

        // Phase 1 — unstage every staged path so worktree contents can be reset.
        const stagedPaths = [...new Set(initial.filter(c => c.stage === 'staged').map(c => c.filePath))];
        if (stagedPaths.length > 0) {
            const unstaged = await this.unstageFiles(repoRoot, stagedPaths);
            for (const e of unstaged.errors) errors.push(`unstage ${e}`);
        }

        // Re-read after unstaging: staged "added" files are now untracked.
        const remaining = stagedPaths.length > 0 ? await this.getAllChanges(repoRoot) : initial;
        const trackedPaths = [...new Set(remaining.filter(c => c.stage === 'unstaged').map(c => c.filePath))];
        const untrackedPaths = [...new Set(remaining.filter(c => c.stage === 'untracked').map(c => c.filePath))];

        // Phase 2 — discard tracked modifications/deletions.
        const discardResult = await this.discardPaths(repoRoot, trackedPaths);
        for (const e of discardResult.errors) errors.push(`discard ${e}`);

        // Phase 3 — delete untracked files/directories.
        let deleted = 0;
        for (const filePath of untrackedPaths) {
            const result = await this.deleteUntrackedFile(repoRoot, filePath);
            if (result.success) deleted++;
            else errors.push(`delete ${filePath}: ${result.error ?? 'Unknown error'}`);
        }

        return { success: errors.length === 0, discarded: discardResult.discarded + deleted, errors };
    }

    /**
     * Get the diff for a single file in the working tree.
     * - staged=true  → `git diff --staged -- <file>`
     * - staged=false → `git diff -- <file>`
     * Returns empty string on error or when there is no diff.
     */
    async getFileDiff(repoRoot: string, filePath: string, staged: boolean): Promise<string> {
        // Deliberately outside the try: an empty string here means "no diff",
        // and a missing or capability-stale binary is a NativeAddonLoadError
        // naming the rebuild — rendering it as an empty diff would hide it.
        loadNativeGit();
        try {
            return (await loadWorkingTreePatch(repoRoot, staged ? 'staged' : 'unstaged', filePath, { contextLines: 99999 })).content.raw;
        } catch (error) {
            getLogger().error('Git', `getFileDiff failed: ${filePath}`, error instanceof Error ? error : undefined);
            return '';
        }
    }

    /**
     * Delete an untracked file or directory from the filesystem.
     * Directories (e.g. untracked snapshot folders) are removed recursively.
     */
    async deleteUntrackedFile(repoRoot: string, filePath: string): Promise<GitOperationResult> {
        try {
            if (!fs.existsSync(filePath)) {
                return { success: false, error: `File does not exist: ${filePath}` };
            }
            const stat = fs.statSync(filePath);
            if (stat.isDirectory()) {
                fs.rmSync(filePath, { recursive: true });
            } else {
                fs.unlinkSync(filePath);
            }
            return { success: true };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            getLogger().error('Git', `deleteUntrackedFile failed: ${filePath}`, error instanceof Error ? error : undefined);
            return { success: false, error: errorMessage };
        }
    }

    /**
     * Revert one status row after re-reading status.
     *
     * Refuses unless the fresh rows for the affected paths match `expected`
     * exactly, so a revert never loses more than the caller confirmed. Only
     * paths git reported are touched; other files are never part of the command.
     */
    async revertChange(repoRoot: string, request: WorkingTreeRevertRequest): Promise<GitOperationResult> {
        const fail = (error: string): GitOperationResult => ({ success: false, error });
        try {
            const fresh = await this.getAllChanges(repoRoot, { throwOnError: true });
            const target = fresh.find(row => row.stage === request.stage && path.normalize(row.filePath) === path.normalize(request.filePath));
            if (!target) return fail(WORKING_TREE_REVERT_STALE);
            const kind = workingTreeRevertKind(target);
            if (!kind) return fail(target.status === 'conflict' ? 'Resolve the merge conflict before reverting this file.' : `Cannot revert a ${target.status} change.`);
            const paths = workingTreeRevertPaths(target);
            const related = workingTreeRevertRelatedRows(fresh, paths);
            const expectedKeys = request.expected.map(revertRowKey).sort();
            const freshKeys = related.map(revertRowKey).sort();
            if (JSON.stringify(expectedKeys) !== JSON.stringify(freshKeys)) return fail(WORKING_TREE_REVERT_STALE);
            for (const p of paths) {
                const rel = path.relative(repoRoot, p);
                if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return fail(`Path is outside the repository: ${p}`);
            }

            if (kind === 'delete-untracked') {
                const stat = fs.lstatSync(target.filePath);
                if (stat.isDirectory()) return fail(`Not deleting a directory: ${target.filePath}`);
                fs.unlinkSync(target.filePath);
                return { success: true };
            }
            if (kind === 'discard-unstaged') {
                await runGit(repoRoot, ['restore', '--worktree', '--', target.filePath]);
                return { success: true };
            }
            if (related.some(row => row.stage === 'untracked')) {
                return fail('An untracked file at this path would be overwritten. Move or delete it first.');
            }
            if (related.some(row => row.status === 'conflict')) {
                return fail('Resolve the merge conflict before reverting this file.');
            }
            await runGit(repoRoot, ['restore', '--source=HEAD', '--staged', '--worktree', '--', ...paths]);
            return { success: true };
        } catch (error) {
            getLogger().error('Git', `revertChange failed: ${request.filePath}`, error instanceof Error ? error : undefined);
            return fail(error instanceof Error ? error.message : 'Unknown error');
        }
    }

    /**
     * The changes a commit would take right now and their diff (see
     * `WorkingTreeCommitMode`). Throws when status cannot be read.
     */
    async getCommitContext(repoRoot: string): Promise<WorkingTreeCommitContext> {
        const changes = await this.getAllChanges(repoRoot, { throwOnError: true });
        const mode = workingTreeCommitMode(changes);
        const files = mode === 'staged' ? changes.filter(change => change.stage === 'staged') : changes;
        const parts: string[] = [];
        const tracked = await runGit(repoRoot, ['diff', '--no-color', '--no-ext-diff', ...(mode === 'staged' ? ['--cached'] : [])]);
        if (tracked.trim()) parts.push(tracked.replace(/\s+$/, ''));
        if (mode === 'all') {
            const budget = { left: UNTRACKED_TOTAL_BYTES };
            for (const change of files.filter(row => row.stage === 'untracked')) {
                parts.push(untrackedFileSection(repoRoot, change.filePath, budget).replace(/\n$/, ''));
            }
        }
        return { mode, files, diff: parts.length ? `${parts.join('\n')}\n` : '' };
    }

    /**
     * Commit the working tree with `message`.
     *
     * Staged changes only when anything is staged; otherwise every change,
     * untracked files included, is staged first. The message travels through a
     * temp file (`git commit -F`), never a shell or a path-translated argument.
     */
    async commitChanges(repoRoot: string, message: string): Promise<WorkingTreeCommitResult> {
        const normalized = (message ?? '').replace(/\r\n/g, '\n').trim();
        if (!normalized) {
            return { success: false, error: 'Commit message must not be empty' };
        }
        let tmpDir: string | undefined;
        try {
            const changes = await this.getAllChanges(repoRoot, { throwOnError: true });
            if (changes.length === 0) {
                return { success: false, error: 'Nothing to commit' };
            }
            const mode = workingTreeCommitMode(changes);
            const fileCount = mode === 'staged' ? changes.filter(change => change.stage === 'staged').length : changes.length;
            if (mode === 'all') {
                await runGit(repoRoot, ['add', '-A']);
            }
            tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-commit-'));
            const msgPath = path.join(tmpDir, 'COMMIT_EDITMSG');
            fs.writeFileSync(msgPath, `${normalized}\n`, 'utf-8');
            await runGit(repoRoot, ['commit', '-F', msgPath], { timeout: 120_000 });
            const hash = (await runGit(repoRoot, ['rev-parse', 'HEAD'])).trim();
            return { success: true, hash, mode, fileCount };
        } catch (error) {
            getLogger().error('Git', 'commitChanges failed', error instanceof Error ? error : undefined);
            return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
        } finally {
            if (tmpDir) {
                try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best effort */ }
            }
        }
    }
}
