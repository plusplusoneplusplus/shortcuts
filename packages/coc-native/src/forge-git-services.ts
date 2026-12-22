/**
 * `WorkingTreeService`, `GitRangeService` and the local patch loaders
 * (`loadRangePatch`, `loadWorkingTreePatch`, ...). Were forge's
 * `git/working-tree-service.ts`, `git/git-range-service.ts` and
 * `diff/{local-patch,remote-patch,diff-utils}.ts`.
 *
 * Every method is one call into `rust/core/src/forge_git/services.rs`, which
 * runs git on the host or, for a repository inside a WSL distro, through
 * `wsl.exe`, and processes patches in Rust. This wrapper keeps the old
 * shapes, turns an `AbortSignal` into a native cancellation, forwards the
 * lines an operation logged to the registered git logger, and keeps the
 * per-instance default-branch cache. Supplied (pull-request) patches stay
 * here because their bytes come from a JavaScript callback.
 */

import * as fs from 'fs';
import { logGitService, type GitOperationResult } from './branch-service';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { loadNativeGit } from './git';
import type { WorkspaceExecutionContext } from './generated-base';

const FUNCTIONS = ['forgeGitServices', 'ForgeGitCancellation'] as const;

type NativeGitServicesAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

function loadNativeGitServices(): NativeGitServicesAddon {
    const addon = loadNativeAddon() as Partial<NativeGitServicesAddon> | null;
    if (addon && FUNCTIONS.every(name => typeof addon[name] === 'function')) {
        return addon as NativeGitServicesAddon;
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the git services capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

// ── Types (were forge's git/types.ts and diff/types.ts) ─────────────────────

/** Git change status types matching git's porcelain output. */
export type GitChangeStatus = Bindings.GitCommitFile['status'];

export type GitChangeStage = 'staged' | 'unstaged' | 'untracked';

export interface GitChange {
    /** Absolute path to the changed file */
    filePath: string;
    /** Original path (for renames/copies) */
    originalPath?: string;
    status: GitChangeStatus;
    stage: GitChangeStage;
    /** Repository root path this change belongs to */
    repositoryRoot: string;
    /** Repository display name (folder name) */
    repositoryName: string;
    /** Counts for this section only; absent when unavailable or binary. */
    additions?: number;
    deletions?: number;
    isBinary?: boolean;
}

/**
 * Which ref the branch diff is compared against.
 *
 * - `default-branch`: the repo's default remote branch (origin/main, …) — everything on this branch.
 * - `upstream`: the current branch's `@{upstream}` — unpushed commits only.
 */
export type GitRangeBaseMode = 'default-branch' | 'upstream';

/** A range of commits (e.g. feature branch changes vs origin/main). */
export interface GitCommitRange {
    baseRef: string;
    headRef: string;
    commitCount: number;
    /** Files changed in range, capped at `maxFiles` */
    files: GitCommitRangeFile[];
    additions: number;
    deletions: number;
    mergeBase: string;
    /** Current branch name (absent when detached) */
    branchName?: string;
    repositoryRoot: string;
    repositoryName: string;
    /** Base mode actually used to resolve `baseRef` */
    baseMode: GitRangeBaseMode;
    /** Set when `upstream` was requested but the branch has no upstream, so the default branch was used instead */
    baseModeFallback?: true;
}

export interface GitCommitRangeFile {
    /** File path relative to repository root */
    path: string;
    status: GitChangeStatus;
    additions: number;
    deletions: number;
    /** Old path (for renames) */
    oldPath?: string;
    repositoryRoot: string;
}

export interface GitRangeConfig {
    /** Maximum number of changed files `detectCommitRange` returns (default: 100) */
    maxFiles?: number;
    /** Accepted for compatibility; has no effect. */
    showOnDefaultBranch?: boolean;
}

/** Options for {@link GitRangeService.detectCommitRange}. */
export interface DetectCommitRangeOptions {
    /** Which ref to diff against. Defaults to `'default-branch'`. */
    baseMode?: GitRangeBaseMode;
    signal?: AbortSignal;
}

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

/** The status fields a revert plan reads. */
export type WorkingTreeRevertRow = Pick<GitChange, 'filePath' | 'stage' | 'status' | 'originalPath'>;

/** One row to revert, plus every related row the caller saw when it confirmed. */
export interface WorkingTreeRevertRequest {
    filePath: string;
    stage: GitChangeStage;
    expected: WorkingTreeRevertRow[];
}

/** A file entry in a patch (without its text). */
export interface DiffFileEntry {
    /** Relative path to the file within the repository. */
    path: string;
    /** Original path before rename/copy (only set for renames/copies). */
    originalPath?: string;
    status: GitChangeStatus;
    additions?: number;
    deletions?: number;
    isBinary?: boolean;
}

/** The diff content for one file or a whole patch. */
export type DiffContent = Bindings.PatchContent;

/** Aggregate statistics for a patch. */
export type DiffSummary = Bindings.PatchSummary;

export interface LocalPatchOptions {
    /** Truncate the content after this many lines (`DiffContent.truncated`). */
    maxLines?: number;
    /** Context lines around each hunk (git's `-U<n>`). */
    contextLines?: number;
    /** Cancels this read without revoking other requests sharing its Rust store. */
    signal?: AbortSignal;
}

/** A loaded local patch: files sorted by path, each file's text, and the whole patch. */
export interface LocalPatch {
    files: DiffFileEntry[];
    contentByPath: Map<string, DiffContent>;
    content: DiffContent;
    summary: DiffSummary;
}

// ── The crossing ────────────────────────────────────────────────────────────

interface Envelope<T> {
    result?: T;
    error?: string;
    logs: Array<{ message: string; error?: string }>;
}

async function call<T>(repoRoot: string, op: string, input: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const native = loadNativeGitServices();
    const cancellation = signal ? new native.ForgeGitCancellation() : undefined;
    const abort = () => cancellation?.cancel();
    signal?.addEventListener('abort', abort, { once: true });
    let envelope: Envelope<T>;
    try {
        envelope = JSON.parse(await native.forgeGitServices(repoRoot, op, JSON.stringify(input), cancellation)) as Envelope<T>;
    } finally {
        signal?.removeEventListener('abort', abort);
    }
    for (const line of envelope.logs) {
        logGitService('Git', line.message, line.error === undefined ? undefined : new Error(line.error));
    }
    signal?.throwIfAborted();
    if (envelope.error !== undefined) throw new Error(envelope.error);
    return envelope.result as T;
}

type WirePatch = Omit<LocalPatch, 'contentByPath'> & { contentByPath: Array<[string, DiffContent]> };

function toLocalPatch(wire: WirePatch): LocalPatch {
    return { ...wire, contentByPath: new Map(wire.contentByPath) };
}

function patchInput(filePath: string | undefined, options: LocalPatchOptions | undefined): Record<string, unknown> {
    return { filePath, options: { contextLines: options?.contextLines, maxLines: options?.maxLines } };
}

// ── Local patches ───────────────────────────────────────────────────────────

/** `base...head`: what `head` changed since it left `base`. */
export async function loadRangePatch(root: string, base: string, head: string, filePath?: string, options?: LocalPatchOptions): Promise<LocalPatch> {
    return toLocalPatch(await call<WirePatch>(root, 'patch.loadRangePatch', { base, head, ...patchInput(filePath, options) }, options?.signal));
}

/** `base head`: the two trees compared directly (10 s timeout). */
export async function loadComparisonPatch(root: string, base: string, head: string, filePath?: string, options?: LocalPatchOptions): Promise<LocalPatch> {
    return toLocalPatch(await call<WirePatch>(root, 'patch.loadComparisonPatch', { base, head, ...patchInput(filePath, options) }, options?.signal));
}

/** A commit against its first parent (or the empty tree). */
export async function loadCommitPatch(root: string, commit: string, filePath?: string, options?: LocalPatchOptions): Promise<LocalPatch> {
    return toLocalPatch(await call<WirePatch>(root, 'patch.loadCommitPatch', { commit, ...patchInput(filePath, options) }, options?.signal));
}

/** `git show` of a commit (first-parent for merges). */
export async function loadCommitShowPatch(root: string, commit: string, filePath?: string, options?: LocalPatchOptions): Promise<LocalPatch> {
    return toLocalPatch(await call<WirePatch>(root, 'patch.loadCommitShowPatch', { commit, ...patchInput(filePath, options) }, options?.signal));
}

/** Staged (HEAD to index), unstaged (index to disk) or both. */
export async function loadWorkingTreePatch(root: string, scope: 'all' | 'staged' | 'unstaged', filePath?: string, options?: LocalPatchOptions): Promise<LocalPatch> {
    return toLocalPatch(await call<WirePatch>(root, 'patch.loadWorkingTreePatch', { scope, ...patchInput(filePath, options) }, options?.signal));
}

/** A commit's files in git's order; binary files have no counts. */
export function loadCommitFiles(root: string, commit: string, timeout = 30000): Promise<Bindings.GitCommitFile[]> {
    return call(root, 'patch.loadCommitFiles', { commit, timeout });
}

/** Parse supplied unified-patch text: files sorted by path, and each file's text. */
export async function parseFullDiffAsync(fullDiff: string): Promise<Pick<LocalPatch, 'files' | 'contentByPath'>> {
    const wire = await call<Pick<WirePatch, 'files' | 'contentByPath'>>('', 'patch.parseFullDiffAsync', { raw: fullDiff });
    return { files: wire.files, contentByPath: new Map(wire.contentByPath) };
}

// ── Supplied (remote) patches ───────────────────────────────────────────────

/** The scoped store a pull request's supplied patches are processed in. */
export function openRemotePatchStore(
    workspaceId: string, execution: WorkspaceExecutionContext, source: Bindings.RemotePatchSource,
): Bindings.GitPatchStore {
    if (execution.kind === 'wsl' && !execution.distro) {
        throw new Error('Remote patch processing requires a resolved WSL distro identity');
    }
    const root = execution.kind === 'wsl' ? execution.linuxWorkingDirectory : execution.workingDirectory;
    if (!root) {
        throw new Error('Remote patch processing requires a repository root');
    }
    return loadNativeGit().openRemoteGitPatchStore(workspaceId, root,
        source, execution.kind === 'wsl' ? execution.distro : undefined);
}

/** Capture a scope's generation before authenticated I/O and retire it on every outcome. */
export async function loadSuppliedPatch(
    fetchDiff: () => Promise<string>, store?: Bindings.GitPatchStore, signal?: AbortSignal,
    file?: { path: string; maxLines?: number },
): Promise<Bindings.PatchResult> {
    signal?.throwIfAborted();
    const addon = loadNativeGit();
    const request = store?.beginTransport();
    let selection: ReturnType<Bindings.GitPatchStore['beginTransport']> | undefined;
    const cancel = () => { request?.cancel(); selection?.cancel(); };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
        signal?.throwIfAborted();
        // Per-file processing must retain the generation captured before transport.
        if (file) selection = store?.beginTransport();
        const raw = await fetchDiff();
        signal?.throwIfAborted();
        const patch = await (request ? request.process(raw) : addon.processGitPatch(raw));
        signal?.throwIfAborted();
        if (file) {
            const selected = patch.files.find(entry => entry.path === file.path)?.raw ?? '';
            const { content } = await (selection ? selection.process(selected, file.maxLines)
                : addon.processGitPatch(selected, file.maxLines));
            signal?.throwIfAborted();
            return { ...patch, content };
        }
        return patch;
    } catch (error) {
        signal?.throwIfAborted();
        throw error;
    } finally {
        signal?.removeEventListener('abort', cancel);
        request?.cancel();
        selection?.cancel();
    }
}

// ── WorkingTreeService ──────────────────────────────────────────────────────

/** Working-tree reads and writes for one repository at a time. */
export class WorkingTreeService {
    /** Staged, unstaged and untracked changes; `[]` on failure unless `throwOnError`. */
    getAllChanges(repoRoot: string, options?: { includeStats?: boolean; throwOnError?: boolean }): Promise<GitChange[]> {
        return call(repoRoot, 'wt.getAllChanges', { options });
    }

    /** `git add -- <file>`. */
    stageFile(repoRoot: string, filePath: string): Promise<GitOperationResult> {
        return call(repoRoot, 'wt.stageFile', { filePath });
    }

    /** `git add -- <files>`, per file when the batch fails. */
    stageFiles(repoRoot: string, filePaths: string[]): Promise<{ success: boolean; staged: number; errors: string[] }> {
        return call(repoRoot, 'wt.stageFiles', { filePaths });
    }

    /** `git reset HEAD -- <file>`, `git rm --cached` before the first commit. */
    unstageFile(repoRoot: string, filePath: string): Promise<GitOperationResult> {
        return call(repoRoot, 'wt.unstageFile', { filePath });
    }

    /** {@link unstageFile} for many files, batched first. */
    unstageFiles(repoRoot: string, filePaths: string[]): Promise<{ success: boolean; unstaged: number; errors: string[] }> {
        return call(repoRoot, 'wt.unstageFiles', { filePaths });
    }

    /** `git checkout -- <file>`: destructive and irreversible. */
    discardChanges(repoRoot: string, filePath: string): Promise<GitOperationResult> {
        return call(repoRoot, 'wt.discardChanges', { filePath });
    }

    /**
     * Unstage everything, discard tracked changes and delete untracked
     * files. Errors are prefixed with the failing phase
     * (`unstage`/`discard`/`delete`).
     */
    discardAll(repoRoot: string): Promise<{ success: boolean; discarded: number; errors: string[] }> {
        return call(repoRoot, 'wt.discardAll');
    }

    /** One file's full-context diff; `''` on error or when there is none. */
    getFileDiff(repoRoot: string, filePath: string, staged: boolean): Promise<string> {
        return call(repoRoot, 'wt.getFileDiff', { filePath, staged });
    }

    /** Delete an untracked file, or a directory recursively. */
    deleteUntrackedFile(repoRoot: string, filePath: string): Promise<GitOperationResult> {
        return call(repoRoot, 'wt.deleteUntrackedFile', { filePath });
    }

    /**
     * Revert one status row after re-reading status. Refuses unless the
     * fresh rows for the affected paths match `expected` exactly.
     */
    revertChange(repoRoot: string, request: WorkingTreeRevertRequest): Promise<GitOperationResult> {
        return call(repoRoot, 'wt.revertChange', { request });
    }

    /** The changes a commit would take now and their diff; throws when status cannot be read. */
    getCommitContext(repoRoot: string): Promise<WorkingTreeCommitContext> {
        return call(repoRoot, 'wt.getCommitContext');
    }

    /** Commit staged changes, or everything when nothing is staged. */
    commitChanges(repoRoot: string, message: string): Promise<WorkingTreeCommitResult> {
        return call(repoRoot, 'wt.commitChanges', { message: message ?? '' });
    }
}

// ── GitRangeService ─────────────────────────────────────────────────────────

const DEFAULT_BRANCH_CACHE_TTL = 60_000;

/** Branch-range reads: the current branch against its base. */
export class GitRangeService {
    private readonly config: GitRangeConfig;
    private readonly defaultBranchCache = new Map<string, { branch: string; timestamp: number }>();

    constructor(config?: GitRangeConfig) {
        this.config = { ...config };
    }

    /** The current branch; `'HEAD'` when detached, unborn or unreadable. */
    getCurrentBranch(repoRoot: string): Promise<string> {
        return call(repoRoot, 'range.getCurrentBranch');
    }

    /** `origin/main`, `origin/master`, `origin/HEAD`'s target, then local `main`/`master`; remote answers are cached for a minute. */
    async getDefaultRemoteBranch(repoRoot: string): Promise<string | null> {
        if (!fs.existsSync(repoRoot)) return null;
        const cached = this.defaultBranchCache.get(repoRoot);
        if (cached && Date.now() - cached.timestamp < DEFAULT_BRANCH_CACHE_TTL) return cached.branch;
        const found = await call<{ name: string; fromRemote: boolean } | null>(repoRoot, 'range.getDefaultRemoteBranch');
        if (!found) return null;
        if (found.fromRemote) this.defaultBranchCache.set(repoRoot, { branch: found.name, timestamp: Date.now() });
        return found.name;
    }

    /** The current branch's upstream (uncached); `null` when none. */
    getUpstreamBranch(repoRoot: string): Promise<string | null> {
        return call(repoRoot, 'range.getUpstreamBranch');
    }

    getMergeBase(repoRoot: string, ref1: string, ref2: string): Promise<string | null> {
        return call(repoRoot, 'range.getMergeBase', { ref1, ref2 });
    }

    countCommitsAhead(repoRoot: string, baseRef: string, headRef: string): Promise<number> {
        return call(repoRoot, 'range.countCommitsAhead', { baseRef, headRef });
    }

    /** Every file changed in `base...head`. */
    getChangedFiles(repoRoot: string, baseRef: string, headRef: string, signal?: AbortSignal): Promise<GitCommitRangeFile[]> {
        return call(repoRoot, 'range.getChangedFiles', { baseRef, headRef }, signal);
    }

    /** Complete patch statistics, including files beyond the display cap. */
    getDiffStats(repoRoot: string, baseRef: string, headRef: string, signal?: AbortSignal): Promise<{ additions: number; deletions: number }> {
        return call(repoRoot, 'range.getDiffStats', { baseRef, headRef }, signal);
    }

    /** The base ref for a mode; `upstream` falls back to the default branch (`baseModeFallback`). */
    resolveBaseRef(
        repoRoot: string,
        baseMode: GitRangeBaseMode = 'default-branch',
    ): Promise<{ baseRef: string | null; baseMode: GitRangeBaseMode; baseModeFallback?: true }> {
        return call(repoRoot, 'range.resolveBaseRef', { baseMode });
    }

    /**
     * The current branch's commit range, or `null`. In `upstream` mode an
     * empty range is still returned so callers can keep the range view open.
     */
    detectCommitRange(repoRoot: string, options?: DetectCommitRangeOptions): Promise<GitCommitRange | null> {
        return call(repoRoot, 'range.detectCommitRange',
            { options: { baseMode: options?.baseMode }, config: this.config }, options?.signal);
    }

    /** One file's full-context diff in `base...head`; `''` on failure. */
    getFileDiff(repoRoot: string, baseRef: string, headRef: string, filePath: string, signal?: AbortSignal): Promise<string> {
        return call(repoRoot, 'range.getFileDiff', { baseRef, headRef, filePath }, signal);
    }

    /** A file's content at `ref` (trailing newline kept); `''` when it names nothing. */
    getFileAtRef(repoRoot: string, ref: string, filePath: string): Promise<string> {
        return call(repoRoot, 'range.getFileAtRef', { ref, filePath });
    }

    /** The whole `base...head` diff; `''` on failure. */
    getRangeDiff(repoRoot: string, baseRef: string, headRef: string, signal?: AbortSignal): Promise<string> {
        return call(repoRoot, 'range.getRangeDiff', { baseRef, headRef }, signal);
    }

    /** Clear the default-branch cache for one repository, or all. */
    invalidateCache(repoRoot?: string): void {
        if (repoRoot) this.defaultBranchCache.delete(repoRoot);
        else this.defaultBranchCache.clear();
    }

    dispose(): void {
        this.defaultBranchCache.clear();
    }
}
