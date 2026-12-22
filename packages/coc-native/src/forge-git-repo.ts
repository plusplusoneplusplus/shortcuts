/**
 * Running git for one repository, on the host or inside a WSL distro, and the
 * pieces of forge's `src/git` built on it: `execGitAsync`, `readGitBlob`, the
 * remote lookups, history, the range and log reads, worktree and submodule
 * commands, `pullRequestGit` and the `GitOpsStore`. Was forge's
 * `git/exec.ts`, `remote.ts`, `git-history.ts`, `worktrees.ts`,
 * `pull-request-git.ts` and `git-ops-store.ts`.
 *
 * Every call goes to `rust/core/src/forge_git/{repo,pull_request,ops_store}.rs`,
 * which picks the route itself (`wsl.exe ... -- [env K=V] git -C <linux path>`
 * for a distro, `git -C <repo>` or a `gix` read on the host). Failures read
 * `git <args> failed: <stderr>` on both routes.
 */

import * as os from 'os';
import * as path from 'path';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { gitNetworkEnv, logGitService } from './branch-service';

const FUNCTIONS = [
    'forgeGitExec',
    'forgeGitReadBlob',
    'forgeGitStatusEntries',
    'forgeGitRemoteUrl',
    'forgeGitDetectRemoteUrl',
    'forgeGitHistory',
    'forgeGitLogCommits',
    'forgeGitLogCommit',
    'forgeGitCurrentBranch',
    'forgeGitDefaultBranch',
    'forgeGitUpstreamBranch',
    'forgeGitMergeBase',
    'forgeGitCountAhead',
    'forgeGitResolveBaseRef',
    'forgeGitFileAtRef',
    'forgeGitExecutionPath',
    'forgeGitWorktreeAddArgs',
    'forgeGitWorktreeRemoveArgs',
    'forgeGitSubmoduleUpdateArgs',
    'forgeGitPullRequest',
    'ForgeGitCancellation',
    'ForgeGitOpsStore',
] as const;

export type NativeForgeGitRepoAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

/** Throws {@link NativeAddonLoadError} for a missing, unloadable or capability-stale binary. */
export function loadNativeForgeGitRepo(): NativeForgeGitRepoAddon {
    const addon = loadNativeAddon() as Partial<NativeForgeGitRepoAddon> | null;
    if (addon && FUNCTIONS.every(name => typeof addon[name] === 'function')) {
        return addon as NativeForgeGitRepoAddon;
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the forge git repository capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

// ── Running git ─────────────────────────────────────────────────────────────

export interface ExecGitOptions {
    /** Maximum buffer size for stdout/stderr in bytes (default: 50 MB). */
    maxBuffer?: number;
    /** Timeout in milliseconds (default: 30 000). */
    timeout?: number;
    /** Working directory override (rarely needed; `-C` is preferred). */
    cwd?: string;
    /** Environment overrides inherited by the Git process on host and WSL. */
    env?: Record<string, string>;
    /** Cancellation; supported for WSL repositories only, as before. */
    signal?: AbortSignal;
}

/** {@link runRepoGit}'s extra switches. */
export interface RepoGitOptions extends ExecGitOptions {
    /** Add the repository's `safe.directory` entry first. Default true. */
    safeDirectory?: boolean;
    /**
     * Translate path-shaped arguments into a WSL distro's namespace (for
     * callers that pass absolute host file paths). Default false. Leaving
     * `maxBuffer` out with this set keeps Node's 1 MiB cap on WSL.
     */
    translateArgs?: boolean;
}

const DEFAULT_MAX_BUFFER = 50 * 1024 * 1024;
const DEFAULT_TIMEOUT = 30_000;

/**
 * Coerce an option to the unsigned 32-bit integer the native boundary takes:
 * Node accepted a float or a value past 2^32 and behaved oddly; N-API rejects
 * it, so clamping keeps a sloppy caller working.
 */
function toUint32(value: number, fallback: number): number {
    if (!Number.isFinite(value) || value < 0) return fallback;
    return Math.min(Math.floor(value), 0xffffffff);
}

/** Run `git <args>` for `repoRoot` with explicit switches; see {@link execGitAsync}. */
export async function runRepoGit(args: string[], repoRoot: string, options: RepoGitOptions = {}): Promise<string> {
    const native = loadNativeForgeGitRepo();
    const signal = options.signal;
    const cancellation = signal ? new native.ForgeGitCancellation() : undefined;
    const abort = () => cancellation?.cancel();
    if (signal?.aborted) abort();
    signal?.addEventListener('abort', abort, { once: true });
    try {
        return await native.forgeGitExec(repoRoot, args, {
            timeout: toUint32(options.timeout ?? DEFAULT_TIMEOUT, DEFAULT_TIMEOUT),
            maxBuffer: options.maxBuffer === undefined && options.translateArgs
                ? undefined
                : toUint32(options.maxBuffer ?? DEFAULT_MAX_BUFFER, DEFAULT_MAX_BUFFER),
            cwd: options.cwd,
            env: options.env ? Object.entries(options.env) : undefined,
            safeDirectory: options.safeDirectory ?? true,
            translateArgs: options.translateArgs ?? false,
        }, cancellation);
    } catch (error) {
        if (signal?.aborted) throw signal.reason;
        throw error;
    } finally {
        signal?.removeEventListener('abort', abort);
    }
}

/**
 * Execute `git <args>` in `repoRoot` and resolve with stdout, one trailing
 * line ending removed. Adds the `safe.directory` entry first; rejects with
 * `git <args> failed: <stderr>`. A WSL repository runs
 * `git -C <linux path> <args>` in its distro with `args` untouched.
 */
export function execGitAsync(args: string[], repoRoot: string, options?: ExecGitOptions): Promise<string> {
    return runRepoGit(args, repoRoot, {
        ...options,
        maxBuffer: options?.maxBuffer ?? DEFAULT_MAX_BUFFER,
        safeDirectory: true,
        translateArgs: false,
    });
}

export class GitBlobTooLargeError extends Error {
    readonly code = 'GIT_BLOB_TOO_LARGE';

    constructor(readonly maxBytes: number) {
        super(`Git blob exceeds ${maxBytes} bytes`);
        this.name = 'GitBlobTooLargeError';
    }
}

export interface ReadGitBlobOptions {
    maxBytes: number;
    /** Milliseconds before termination; zero disables the deadline. */
    timeout?: number;
}

/** Read an object by SHA without decoding or trimming, including index-only blobs. */
export async function readGitBlob(repoRoot: string, sha: string, options: ReadGitBlobOptions): Promise<Buffer> {
    const timeout = options.timeout ?? DEFAULT_TIMEOUT;
    for (const [name, value] of [['maxBytes', options.maxBytes], ['timeout', timeout]] as const) {
        if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
            throw new RangeError(`${name} must be an unsigned 32-bit integer`);
        }
    }
    const bytes = await loadNativeForgeGitRepo().forgeGitReadBlob(repoRoot, sha, options.maxBytes, timeout);
    if (bytes === null) throw new GitBlobTooLargeError(options.maxBytes);
    return bytes;
}

// ── Routed reads ────────────────────────────────────────────────────────────

/** The working tree's change list, paths repository-relative; 15 s deadline. */
export function readWorkingTreeStatus(repoRoot: string): Promise<Bindings.GitStatusEntry[]> {
    return loadNativeForgeGitRepo().forgeGitStatusEntries(repoRoot);
}

/**
 * The URL configured for `remote` (default `origin`), or `null` when it does
 * not exist or cannot be read.
 */
export async function getRemoteUrl(repoRoot: string, remote = 'origin'): Promise<string | null> {
    return loadNativeForgeGitRepo().forgeGitRemoteUrl(repoRoot, remote);
}

/**
 * The primary remote URL: `origin`, else the first remote; `undefined` when
 * the directory is not a repository or has no remotes.
 */
export async function detectRemoteUrl(repoRoot: string): Promise<string | undefined> {
    return (await loadNativeForgeGitRepo().forgeGitDetectRemoteUrl(repoRoot)) ?? undefined;
}

/** History with the shared format; a missing single revision (`rev`) is `[]`. */
export function loadGitHistory(
    root: string, options: Bindings.GitLogOptions, rev?: string, fixedSearch = false,
): Promise<Bindings.GitLogCommit[]> {
    return loadNativeForgeGitRepo().forgeGitHistory(root, options, rev, fixedSearch);
}

/** One page of history, newest first, unpushed commits marked. */
export function readCommitPage(repoRoot: string, options: Bindings.GitLogOptions): Promise<Bindings.GitLogPage> {
    return loadNativeForgeGitRepo().forgeGitLogCommits(repoRoot, options);
}

/** One commit; `null` when `rev` names none. */
export function readCommit(repoRoot: string, rev: string): Promise<Bindings.GitLogCommit | null> {
    return loadNativeForgeGitRepo().forgeGitLogCommit(repoRoot, rev);
}

/** The checked-out branch; `null` for a detached or unborn HEAD. */
export function readCurrentBranch(repoRoot: string): Promise<string | null> {
    return loadNativeForgeGitRepo().forgeGitCurrentBranch(repoRoot);
}

/** `origin/main`, `origin/master`, `origin/HEAD`'s target, then local `main`/`master`. */
export function readDefaultBranch(repoRoot: string): Promise<Bindings.GitRangeDefaultBranch | null> {
    return loadNativeForgeGitRepo().forgeGitDefaultBranch(repoRoot);
}

/** The current branch's upstream (`origin/feature`); `null` when none. */
export function readUpstreamBranch(repoRoot: string): Promise<string | null> {
    return loadNativeForgeGitRepo().forgeGitUpstreamBranch(repoRoot);
}

export function readMergeBase(repoRoot: string, one: string, two: string): Promise<string | null> {
    return loadNativeForgeGitRepo().forgeGitMergeBase(repoRoot, one, two);
}

/** Commits `headRef` has that `baseRef` does not. */
export function countCommitsAhead(repoRoot: string, baseRef: string, headRef: string): Promise<number> {
    return loadNativeForgeGitRepo().forgeGitCountAhead(repoRoot, baseRef, headRef);
}

/** The ref a range is measured against for `baseMode`. */
export function resolveRangeBaseRef(repoRoot: string, baseMode: string): Promise<Bindings.GitRangeBaseRef> {
    return loadNativeForgeGitRepo().forgeGitResolveBaseRef(repoRoot, baseMode);
}

/** A file's text at `ref`; `null` when the path names nothing there. */
export function readFileAtRef(repoRoot: string, ref: string, filePath: string): Promise<string | null> {
    return loadNativeForgeGitRepo().forgeGitFileAtRef(repoRoot, ref, filePath);
}

// ── Worktrees and submodules (was forge's git/worktrees.ts) ─────────────────

/** Long enough for a full checkout of a large repository. */
export const WORKTREE_TIMEOUT = 600_000;

/** Fetching and checking out a repository's submodules. */
export const SUBMODULE_TIMEOUT = 300_000;

/** Runs `git <args>` in `repoRoot`; the same shape as {@link execGitAsync}. */
export type WorktreeGitRunner = (args: string[], repoRoot: string, options?: ExecGitOptions) => Promise<string>;

/** Where the worktree goes and what it starts from: a new branch, or a detached HEAD. */
export type AddWorktreeOptions =
    { path: string; base: string; branch: string; detach?: never }
    | { path: string; base: string; detach: true; branch?: never };

/**
 * A host path as git for `repoRoot` sees it. A repository inside WSL runs git
 * in the distro, so a Windows path has to be translated.
 */
export function worktreeExecutionPath(repoRoot: string, filePath: string): string {
    return loadNativeForgeGitRepo().forgeGitExecutionPath(repoRoot, filePath);
}

/** `git worktree add` at `path` from `base`, on a new `branch` or detached. */
export async function addWorktree(
    repoRoot: string,
    options: AddWorktreeOptions,
    run: WorktreeGitRunner = execGitAsync,
): Promise<void> {
    const native = loadNativeForgeGitRepo();
    const target = native.forgeGitExecutionPath(repoRoot, options.path);
    const args = native.forgeGitWorktreeAddArgs(target, options.base, options.detach ? undefined : options.branch);
    await run(args, repoRoot, { timeout: WORKTREE_TIMEOUT });
}

/**
 * `git worktree remove`. Without `force` git refuses a worktree with
 * uncommitted changes, and that refusal is thrown to the caller.
 */
export async function removeWorktree(
    repoRoot: string,
    worktreePath: string,
    options: { force?: boolean } = {},
    run: WorktreeGitRunner = execGitAsync,
): Promise<void> {
    const native = loadNativeForgeGitRepo();
    const target = native.forgeGitExecutionPath(repoRoot, worktreePath);
    await run(native.forgeGitWorktreeRemoveArgs(target, !!options.force), repoRoot, { timeout: WORKTREE_TIMEOUT });
}

/** What {@link updateSubmodules} did: skipped (no `.gitmodules`), ran, or ran and failed. */
export interface UpdateSubmodulesResult {
    ran: boolean;
    error?: string;
}

/**
 * `git submodule update --init --recursive` in a checkout CoC just created or
 * moved, skipped without a `.gitmodules`. Best effort: a failure is logged as
 * a warning and returned, never thrown.
 */
export async function updateSubmodules(
    checkoutPath: string,
    run: WorktreeGitRunner = execGitAsync,
    options: Pick<ExecGitOptions, 'timeout' | 'env' | 'signal'> = {},
): Promise<UpdateSubmodulesResult> {
    const args = loadNativeForgeGitRepo().forgeGitSubmoduleUpdateArgs(checkoutPath);
    if (!args) return { ran: false };
    if (options.signal?.aborted) return { ran: false, error: 'cancelled' };
    try {
        await run(args, checkoutPath, { timeout: SUBMODULE_TIMEOUT, ...options });
        return { ran: true };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logGitService('Git', `Submodule update failed in ${checkoutPath}; continuing without it: ${message.slice(0, 500)}`, undefined, 'warn');
        return { ran: true, error: message };
    }
}

// ── Pull request git (was forge's git/pull-request-git.ts) ──────────────────

/** Result of `pullRequestGit.pickCommitsInMemory`. */
export type InMemoryPickResult =
    | { kind: 'picked'; tip: string }
    | { kind: 'conflict'; sha: string }
    /** Git is older than 2.40 (no `merge-tree --merge-base`) or a commit is a merge: use a worktree. */
    | { kind: 'unsupported' };

const NETWORK_PR_OPS = new Set(['fetchBranch', 'pushBranch', 'remoteBranchSha']);

async function pr<T>(repoRoot: string, op: string, input: Record<string, unknown> = {}): Promise<T> {
    const native = loadNativeForgeGitRepo();
    const networkEnv = NETWORK_PR_OPS.has(op) ? Object.entries(await gitNetworkEnv(repoRoot)) : undefined;
    return JSON.parse(await native.forgeGitPullRequest(repoRoot, op, JSON.stringify(input), networkEnv)) as T;
}

/**
 * Typed Git operations for PR submission, each answering trimmed stdout.
 * Network credentials from `setGitNetworkEnvProvider` reach fetch, push and
 * the remote branch probe; CLI authentication stays with the caller.
 */
export const pullRequestGit = {
    remoteUrl: (repoRoot: string): Promise<string> => pr(repoRoot, 'remoteUrl'),
    /** `origin/HEAD`'s branch, else the remote's `HEAD` (no prompt), else `main`. */
    defaultBranch: (repoRoot: string): Promise<string> => pr(repoRoot, 'defaultBranch'),
    commitsInRange: (repoRoot: string, range: string): Promise<string[]> => pr(repoRoot, 'commitsInRange', { range }),
    resolveCommit: (repoRoot: string, ref: string): Promise<string> => pr(repoRoot, 'resolveCommit', { ref }),
    orderCommits: (repoRoot: string, shas: string[]): Promise<string[]> => pr(repoRoot, 'orderCommits', { shas }),
    refExists: (repoRoot: string, ref: string): Promise<boolean> => pr(repoRoot, 'refExists', { ref }),
    fetchBranch: (repoRoot: string, base: string): Promise<string> => pr(repoRoot, 'fetchBranch', { base }),
    shortSha: (repoRoot: string, sha: string): Promise<string> => pr(repoRoot, 'shortSha', { sha }),
    commitSubject: (repoRoot: string, sha: string): Promise<string> => pr(repoRoot, 'commitSubject', { sha }),
    /** A worktree on a new `branch` from `origin/<base>`; resolves with its host path. */
    addWorktree: (repoRoot: string, branch: string, filePath: string, base: string): Promise<string> =>
        pr(repoRoot, 'addWorktree', { branch, filePath, base }),
    removeWorktree: async (repoRoot: string, filePath: string): Promise<void> => {
        await pr(repoRoot, 'removeWorktree', { filePath });
    },
    deleteBranch: (repoRoot: string, branch: string): Promise<string> => pr(repoRoot, 'deleteBranch', { branch }),
    /**
     * Replays `commits` onto `origin/<base>` without a checkout (`merge-tree
     * --write-tree` plus `commit-tree`, original author and message kept;
     * picks already on base skipped). A conflict leaves no state.
     */
    pickCommitsInMemory: (repoRoot: string, base: string, commits: string[]): Promise<InMemoryPickResult> =>
        pr(repoRoot, 'pickCommitsInMemory', { base, commits }),
    createBranch: (repoRoot: string, branch: string, sha: string): Promise<string> => pr(repoRoot, 'createBranch', { branch, sha }),
    cherryPick: (repoRoot: string, sha: string): Promise<string> => pr(repoRoot, 'cherryPick', { sha }),
    skipCherryPick: (repoRoot: string): Promise<string> => pr(repoRoot, 'skipCherryPick'),
    abortCherryPick: (repoRoot: string): Promise<string> => pr(repoRoot, 'abortCherryPick'),
    status: (repoRoot: string): Promise<string> => pr(repoRoot, 'status'),
    rebase: (repoRoot: string, base: string): Promise<string> => pr(repoRoot, 'rebase', { base }),
    abortRebase: (repoRoot: string): Promise<string> => pr(repoRoot, 'abortRebase'),
    /**
     * `git push -u origin <branch>`: done on exit 0, "Everything up-to-date",
     * or when the remote branch already matches the local tip; otherwise
     * rejects `git push -u origin <branch> failed: <detail>` with progress and
     * host hints dropped.
     */
    pushBranch: (repoRoot: string, branch: string): Promise<string> => pr(repoRoot, 'pushBranch', { branch }),
    currentBranch: (repoRoot: string): Promise<string> => pr(repoRoot, 'currentBranch'),
    headSha: (repoRoot: string): Promise<string> => pr(repoRoot, 'headSha'),
    remoteBranchSha: (repoRoot: string, branch: string): Promise<string> => pr(repoRoot, 'remoteBranchSha', { branch }),
};

export type PullRequestGit = typeof pullRequestGit;

// ── Git ops store (was forge's git/git-ops-store.ts) ────────────────────────

export type GitOpType = 'pull' | 'push' | 'fetch' | 'rebase-autosquash' | 'rebase-continue' | 'rebase-abort' | 'merge-continue' | 'merge-abort' | 'rebase-reorder' | 'reword' | 'drop-commit' | 'cherry-pick-transfer';
export type GitOpStatus = 'running' | 'success' | 'failed' | 'interrupted';

export interface GitOpWorkspaceMetadata {
    id: string;
    name?: string;
}

export interface GitOpServerMetadata {
    id: string;
    label?: string;
}

export interface GitOpCommitAuthorMetadata {
    name?: string;
    email?: string;
    date?: string;
}

export interface GitOpCommitMetadata {
    hash: string;
    subject?: string;
    author?: GitOpCommitAuthorMetadata;
}

export interface GitPatchTransferOperationMetadata {
    kind: 'patch-transfer';
    sourceServer?: GitOpServerMetadata;
    sourceWorkspace?: GitOpWorkspaceMetadata;
    sourceCommit?: GitOpCommitMetadata;
    sourceCommits?: GitOpCommitMetadata[];
    normalizedSourceRemoteUrl?: string | null;
    targetWorkspace: GitOpWorkspaceMetadata;
    targetBranch?: string | null;
    targetHead?: string;
    newCommitHash?: string;
    stashed?: boolean;
}

export type GitOpMetadata = GitPatchTransferOperationMetadata;

export interface GitOpJob {
    id: string;
    workspaceId: string;
    op: GitOpType;
    status: GitOpStatus;
    startedAt: string;      // ISO 8601
    finishedAt?: string;     // ISO 8601
    output?: string;
    error?: string;
    pid?: number;            // for stale-job detection on restart
    metadata?: GitOpMetadata;
}

export interface GitOpsStoreOptions {
    dataDir?: string;
    maxJobsPerWorkspace?: number;
}

/**
 * Git operation jobs per workspace in `<dataDir>/repos/<id>/git-ops.json`
 * (at most `maxJobsPerWorkspace`, running jobs always kept). Writes of one
 * store are serialized and atomic; a missing or unreadable file is no jobs.
 */
export class GitOpsStore {
    private readonly dataDir: string;
    private readonly maxJobs: number;
    private store?: Bindings.ForgeGitOpsStore;

    constructor(options?: GitOpsStoreOptions) {
        this.dataDir = options?.dataDir ?? process.env.COC_DATA_DIR ?? path.join(os.homedir(), '.coc');
        this.maxJobs = toUint32(options?.maxJobsPerWorkspace ?? 10, 10);
    }

    /**
     * The native store, opened on first use. Construction stays free of the
     * addon so wiring a server never fails on it; the first read or write
     * rejects with the load error instead. One instance per store keeps its
     * writes serialized.
     */
    private get native(): Bindings.ForgeGitOpsStore {
        this.store ??= new (loadNativeForgeGitRepo().ForgeGitOpsStore)(this.dataDir, this.maxJobs);
        return this.store;
    }

    private static unwrap<T>(text: string): T {
        const envelope = JSON.parse(text) as { result: T; warnings: string[] };
        for (const line of envelope.warnings) logGitService('GitOpsStore', line, undefined, 'warn');
        return envelope.result;
    }

    async create(job: GitOpJob): Promise<GitOpJob> {
        GitOpsStore.unwrap(await this.native.create(JSON.stringify(job)));
        return job;
    }

    async update(workspaceId: string, jobId: string, patch: Partial<Pick<GitOpJob, 'status' | 'finishedAt' | 'output' | 'error'>>): Promise<GitOpJob | undefined> {
        // A key set to `undefined` removes it, as `JSON.stringify` did after the spread.
        const unset = Object.entries(patch).filter(([, value]) => value === undefined).map(([key]) => key);
        const updated = GitOpsStore.unwrap<GitOpJob | null>(await this.native.update(workspaceId, jobId, JSON.stringify(patch), unset));
        return updated ?? undefined;
    }

    async getById(workspaceId: string, jobId: string): Promise<GitOpJob | undefined> {
        return GitOpsStore.unwrap<GitOpJob | null>(await this.native.getById(workspaceId, jobId)) ?? undefined;
    }

    async getLatest(workspaceId: string, op?: GitOpType): Promise<GitOpJob | undefined> {
        return GitOpsStore.unwrap<GitOpJob | null>(await this.native.getLatest(workspaceId, op || undefined)) ?? undefined;
    }

    async getRunning(workspaceId: string, op?: GitOpType): Promise<GitOpJob[]> {
        return GitOpsStore.unwrap<GitOpJob[]>(await this.native.getRunning(workspaceId, op || undefined));
    }

    /** Mark jobs a restart left `running` as `interrupted`; resolves with how many. */
    async markStaleRunningJobs(): Promise<number> {
        return GitOpsStore.unwrap<number>(await this.native.markStaleRunningJobs(new Date().toISOString()));
    }
}
