/**
 * `BranchService`: branch listing, switching, creating, deleting, merging,
 * push/pull/fetch, stash, cherry-pick, patch export/apply, history rewording
 * and repository state. Was forge's `git/branch-service.ts`.
 *
 * Every method is one call into `rust/core/src/forge_git/branch_service.rs`,
 * which runs git on the host (or `gix` for the reads) or, for a repository
 * inside a WSL distro, through `wsl.exe`. This wrapper keeps the old class
 * shape, adds the registered network credentials to push, pull and fetch, and
 * forwards the lines the operation logged to the registered git logger.
 *
 * Also here: the `safe.directory` helpers and the network-credential
 * provider registry the old forge modules owned.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

const FUNCTIONS = [
    'forgeGitBranchService',
    'forgeGitEnsureSafeDirectory',
    'forgeGitResolveSafeDirectory',
    'forgeGitClearSafeDirectoryCache',
] as const;

type NativeBranchServiceAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

function loadNativeBranchService(): NativeBranchServiceAddon {
    const addon = loadNativeAddon() as Partial<NativeBranchServiceAddon> | null;
    if (addon && FUNCTIONS.every(name => typeof addon[name] === 'function')) {
        return addon as NativeBranchServiceAddon;
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the branch service capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

// ── Types (were forge's git/types.ts) ───────────────────────────────────────

/** The status of a branch relative to its tracking branch. */
export interface BranchStatus {
    /** Current branch name */
    name: string;
    /** Whether HEAD is detached */
    isDetached: boolean;
    /** Detached HEAD commit hash (only if isDetached) */
    detachedHash?: string;
    /** Number of commits ahead of tracking branch */
    ahead: number;
    /** Number of commits behind tracking branch */
    behind: number;
    /** Remote tracking branch (e.g., 'origin/main') */
    trackingBranch?: string;
    /** Whether there are uncommitted changes */
    hasUncommittedChanges: boolean;
}

/** Repository metadata returned by one `git status --porcelain=v2 --branch` call. */
export interface GitRepositoryStatus {
    /** Current branch name, or `HEAD` when detached. */
    branch: string;
    /** Whether HEAD is detached. */
    isDetached: boolean;
    /** Whether the index or working tree contains changes. */
    dirty: boolean;
    /** Number of local commits not present upstream. */
    ahead: number;
    /** Number of upstream commits not present locally. */
    behind: number;
    /** Configured upstream branch, when present. */
    trackingBranch?: string;
    /** Whether the repository has no commits yet. */
    unborn: boolean;
}

export interface GitBranch {
    /** Branch name */
    name: string;
    /** Whether this is the current branch */
    isCurrent: boolean;
    /** Whether this is a remote branch */
    isRemote: boolean;
    /** Remote name for remote branches (e.g., 'origin') */
    remoteName?: string;
    /** Last commit subject */
    lastCommitSubject?: string;
    /** Last commit relative date */
    lastCommitDate?: string;
}

/** Options for paginated branch listing. */
export interface BranchListOptions {
    /** Maximum number of branches to return */
    limit?: number;
    /** Number of branches to skip */
    offset?: number;
    /** Search pattern to filter branches (case-insensitive substring match) */
    searchPattern?: string;
}

export interface PaginatedBranchResult {
    /** Branches in this page */
    branches: GitBranch[];
    /** Total count of matching branches */
    totalCount: number;
    /** Whether there are more branches available */
    hasMore: boolean;
}

export interface GitOperationResult {
    success: boolean;
    error?: string;
    output?: string;
}

export interface GitCherryPickOptions {
    hashes?: string[];
    targetBranch?: string;
}

export interface GitCherryPickResult {
    success: boolean;
    conflicts: boolean;
    message: string;
    dirty?: boolean;
    targetBranch?: string;
    originalBranch?: string | null;
    appliedHashes?: string[];
}

export interface GitPatchExportPayload {
    commitHash: string;
    subject: string;
    authorName: string;
    authorEmail: string;
    authorDate: string;
    patch: string;
}

export type GitPatchExportResult =
    | ({ success: true } & GitPatchExportPayload)
    | { success: false; error: string };

export interface GitPatchMultiExportPayload {
    /** Concatenated format-patch mailbox containing every commit, oldest-first. */
    patch: string;
    /** Per-commit metadata in the same order they appear in the mailbox. */
    commits: GitPatchExportPayload[];
}

export type GitPatchMultiExportResult =
    | ({ success: true } & GitPatchMultiExportPayload)
    | { success: false; error: string };

export interface GitPatchApplyOptions {
    stashAndContinue?: boolean;
    stashMessage?: string;
}

export interface GitPatchApplyResult {
    success: boolean;
    conflicts: boolean;
    message: string;
    headHash?: string;
    dirty?: boolean;
    stashed?: boolean;
    gitState?: RepoState;
    /** Commits that landed on HEAD during this apply (full or partial on conflict). */
    appliedCount?: number;
}

export type RepoOperationType = 'none' | 'merge' | 'rebase' | 'cherry-pick';
export type GitOperationInProgress = RepoOperationType | 'am';

export interface RepoState {
    operation: RepoOperationType;
    conflictFiles: string[];
    gitOperation?: GitOperationInProgress;
}

// ── Network credentials (was forge's git/network-env.ts) ────────────────────

/**
 * Credentials for Git network commands (fetch, pull, push, ls-remote).
 *
 * The host application registers one provider; it returns extra environment
 * (usually `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` setting
 * an `http.<url>.extraheader`) for a repository, or `undefined` to leave Git
 * with the machine's own credentials.
 */
export type GitNetworkEnvProvider = (repoRoot: string) => Promise<Record<string, string> | undefined>;

let networkEnvProvider: GitNetworkEnvProvider | undefined;

/** Register (or with `undefined`, clear) the process-wide provider. */
export function setGitNetworkEnvProvider(next: GitNetworkEnvProvider | undefined): void {
    networkEnvProvider = next;
}

/** The registered provider, if any. */
export function getGitNetworkEnvProvider(): GitNetworkEnvProvider | undefined {
    return networkEnvProvider;
}

/** Extra environment for a network Git command in `repoRoot`; `{}` when none. */
export async function gitNetworkEnv(repoRoot: string): Promise<Record<string, string>> {
    return networkEnvProvider ? ((await networkEnvProvider(repoRoot)) ?? {}) : {};
}

// ── Logging ─────────────────────────────────────────────────────────────────

/**
 * Where git service failures are reported: `(category, message, error, level)`.
 * `level` is `'error'` unless a line says `'warn'` (submodule updates, git
 * ops store write retries).
 */
export type GitServiceLogger = (category: string, message: string, error?: Error, level?: 'error' | 'warn') => void;

let gitServiceLogger: GitServiceLogger | undefined;

/** Register (or with `undefined`, clear) the logger git service failures go to. */
export function setGitServiceLogger(next: GitServiceLogger | undefined): void {
    gitServiceLogger = next;
}

/** Report one line to the registered git logger, if any. */
export function logGitService(category: string, message: string, error?: Error, level: 'error' | 'warn' = 'error'): void {
    gitServiceLogger?.(category, message, error, level);
}

// ── safe.directory (was forge's git/safe-directory.ts) ──────────────────────

/**
 * The `safe.directory` entry Git for Windows expects for a repository reached
 * through the WSL UNC share; `undefined` for any other path or host.
 */
export async function resolveGitSafeDirectory(repoRoot: string): Promise<string | undefined> {
    // Only Git for Windows needs an entry; elsewhere the addon is never touched.
    if (process.platform !== 'win32') return undefined;
    return (await loadNativeBranchService().forgeGitResolveSafeDirectory(repoRoot)) ?? undefined;
}

/** Add {@link resolveGitSafeDirectory}'s entry to the global list, once per process. */
export async function ensureGitSafeDirectoryAsync(repoRoot: string): Promise<void> {
    if (process.platform !== 'win32') return;
    await loadNativeBranchService().forgeGitEnsureSafeDirectory(repoRoot);
}

/** Forget which entries were already ensured. */
export function clearGitSafeDirectoryCache(): void {
    loadNativeBranchService().forgeGitClearSafeDirectoryCache();
}

// ── The service ─────────────────────────────────────────────────────────────

interface Envelope<T> {
    result: T;
    logs: Array<{ message: string; error?: string }>;
}

const NETWORK_OPS = new Set(['push', 'pushUpTo', 'pull', 'pullCurrentBranch', 'fetch', 'fetchCurrentBranch']);

/** Parse `git status --porcelain=v2 --branch` output without inspecting file names. */
export async function parsePorcelainV2BranchStatus(output: string): Promise<GitRepositoryStatus> {
    return call<GitRepositoryStatus>('', 'parsePorcelainV2BranchStatus', { output });
}

async function call<T>(repoRoot: string, op: string, input: Record<string, unknown> = {}): Promise<T> {
    const native = loadNativeBranchService();
    let networkEnv: Record<string, string> | undefined;
    if (NETWORK_OPS.has(op)) {
        try {
            networkEnv = await gitNetworkEnv(repoRoot);
        } catch (error) {
            // The provider ran inside the old method's try: its failure is the
            // operation's failure.
            const message = error instanceof Error ? error.message : 'Unknown error';
            return { success: false, error: message } as T;
        }
    }
    const text = await native.forgeGitBranchService(repoRoot, op, JSON.stringify(input), networkEnv);
    const envelope = JSON.parse(text) as Envelope<T>;
    for (const line of envelope.logs) {
        gitServiceLogger?.('Git', line.message, line.error === undefined ? undefined : new Error(line.error));
    }
    return envelope.result;
}

export class BranchService {
    /** Read branch, tracking, and working-tree metadata; null when not a readable repository. */
    getRepositoryStatus(repoRoot: string): Promise<GitRepositoryStatus | null> {
        return call(repoRoot, 'getRepositoryStatus');
    }

    /** The current branch status. */
    getBranchStatus(repoRoot: string, hasUncommittedChanges: boolean): Promise<BranchStatus | null> {
        return call(repoRoot, 'getBranchStatus', { hasUncommittedChanges });
    }

    getLocalBranches(repoRoot: string): Promise<GitBranch[]> {
        return call(repoRoot, 'getLocalBranches');
    }

    getRemoteBranches(repoRoot: string): Promise<GitBranch[]> {
        return call(repoRoot, 'getRemoteBranches');
    }

    getAllBranches(repoRoot: string): Promise<{ local: GitBranch[]; remote: GitBranch[] }> {
        return call(repoRoot, 'getAllBranches');
    }

    getLocalBranchCount(repoRoot: string, searchPattern?: string): Promise<number> {
        return call(repoRoot, 'getLocalBranchCount', { searchPattern });
    }

    getRemoteBranchCount(repoRoot: string, searchPattern?: string): Promise<number> {
        return call(repoRoot, 'getRemoteBranchCount', { searchPattern });
    }

    getLocalBranchesPaginated(repoRoot: string, options: BranchListOptions = {}): Promise<PaginatedBranchResult> {
        return call(repoRoot, 'getLocalBranchesPaginated', { options });
    }

    getRemoteBranchesPaginated(repoRoot: string, options: BranchListOptions = {}): Promise<PaginatedBranchResult> {
        return call(repoRoot, 'getRemoteBranchesPaginated', { options });
    }

    /** Search branches by name (local and remote). */
    searchBranches(repoRoot: string, searchPattern: string, limit: number = 50): Promise<{ local: GitBranch[]; remote: GitBranch[] }> {
        return call(repoRoot, 'searchBranches', { searchPattern, limit });
    }

    switchBranch(repoRoot: string, branchName: string, options?: { create?: boolean; force?: boolean }): Promise<GitOperationResult> {
        return call(repoRoot, 'switchBranch', { branchName, options });
    }

    /** Create a new branch from the current HEAD. */
    createBranch(repoRoot: string, branchName: string, checkout: boolean = true): Promise<GitOperationResult> {
        return call(repoRoot, 'createBranch', { branchName, checkout });
    }

    deleteBranch(repoRoot: string, branchName: string, force: boolean = false): Promise<GitOperationResult> {
        return call(repoRoot, 'deleteBranch', { branchName, force });
    }

    renameBranch(repoRoot: string, oldName: string, newName: string): Promise<GitOperationResult> {
        return call(repoRoot, 'renameBranch', { oldName, newName });
    }

    /** Merge a branch into the current branch. */
    mergeBranch(repoRoot: string, branchName: string): Promise<GitOperationResult> {
        return call(repoRoot, 'mergeBranch', { branchName });
    }

    push(repoRoot: string, setUpstream: boolean = false): Promise<GitOperationResult> {
        return call(repoRoot, 'push', { setUpstream });
    }

    /** Push commits up to (and including) `commitHash`, leaving newer ones local. */
    pushUpTo(repoRoot: string, commitHash: string): Promise<GitOperationResult> {
        return call(repoRoot, 'pushUpTo', { commitHash });
    }

    pull(repoRoot: string, rebase: boolean = false): Promise<GitOperationResult> {
        return call(repoRoot, 'pull', { rebase });
    }

    /** Pull only the checked-out branch's configured upstream. */
    pullCurrentBranch(repoRoot: string, rebase: boolean = false): Promise<GitOperationResult> {
        return call(repoRoot, 'pullCurrentBranch', { rebase });
    }

    /** Non-interactive `git rebase -i --autosquash @{upstream}`. */
    rebaseAutosquash(repoRoot: string): Promise<GitOperationResult> {
        return call(repoRoot, 'rebaseAutosquash');
    }

    fetch(repoRoot: string, remote?: string): Promise<GitOperationResult> {
        return call(repoRoot, 'fetch', { remote });
    }

    /** Fetch only the checked-out branch's configured upstream. */
    fetchCurrentBranch(repoRoot: string): Promise<GitOperationResult> {
        return call(repoRoot, 'fetchCurrentBranch');
    }

    stashChanges(repoRoot: string, message?: string): Promise<GitOperationResult> {
        return call(repoRoot, 'stashChanges', { message });
    }

    /**
     * Cherry-pick commit(s). Calls without options keep the plain "onto current
     * HEAD" behavior; branch-targeted or multi-commit calls are atomic.
     */
    cherryPick(repoRoot: string, hash: string, options?: GitCherryPickOptions): Promise<GitCherryPickResult> {
        return call(repoRoot, 'cherryPick', { hash, options });
    }

    /** Export one commit as a format-patch payload suitable for `git am`. */
    exportCommitPatch(repoRoot: string, hash: string): Promise<GitPatchExportResult> {
        return call(repoRoot, 'exportCommitPatch', { hash });
    }

    /** Export several commits (oldest-first) as one format-patch mailbox. */
    exportCommitPatches(repoRoot: string, hashes: string[]): Promise<GitPatchMultiExportResult> {
        return call(repoRoot, 'exportCommitPatches', { hashes });
    }

    /** Apply a format-patch mailbox with `git am --3way`. */
    applyCommitPatch(repoRoot: string, patchBody: string, options: GitPatchApplyOptions = {}): Promise<GitPatchApplyResult> {
        return call(repoRoot, 'applyCommitPatch', { patchBody, options });
    }

    popStash(repoRoot: string): Promise<GitOperationResult> {
        return call(repoRoot, 'popStash');
    }

    /** Amend the HEAD commit message; resolves with the new HEAD hash. */
    amendCommitMessage(repoRoot: string, title: string, body?: string): Promise<{ success: boolean; hash?: string; error?: string }> {
        return call(repoRoot, 'amendCommitMessage', { title, body });
    }

    hasUncommittedChanges(repoRoot: string): Promise<boolean> {
        return call(repoRoot, 'hasUncommittedChanges');
    }

    /** The in-progress operation (merge/rebase/cherry-pick/am) and its conflicted files. */
    getRepoState(repoRoot: string): Promise<RepoState> {
        return call(repoRoot, 'getRepoState');
    }

    rebaseContinue(repoRoot: string): Promise<GitOperationResult> {
        return call(repoRoot, 'rebaseContinue');
    }

    rebaseAbort(repoRoot: string): Promise<GitOperationResult> {
        return call(repoRoot, 'rebaseAbort');
    }

    mergeContinue(repoRoot: string): Promise<GitOperationResult> {
        return call(repoRoot, 'mergeContinue');
    }

    mergeAbort(repoRoot: string): Promise<GitOperationResult> {
        return call(repoRoot, 'mergeAbort');
    }

    /** Reword the title of a non-HEAD commit with an interactive rebase. */
    rewordCommit(repoRoot: string, hash: string, title: string): Promise<GitOperationResult> {
        return call(repoRoot, 'rewordCommit', { hash, title });
    }

    /** Drop one unpushed commit with an interactive rebase (aborted on failure). */
    dropCommit(repoRoot: string, hash: string): Promise<GitOperationResult> {
        return call(repoRoot, 'dropCommit', { hash });
    }

    /** No-op, for Disposable compatibility. */
    dispose(): void {
        // No resources to clean up
    }
}
