/**
 * The rules of coc's `server/git` (`rust/core/src/server_git/git_rules.rs`):
 * hash checks, clone and GitHub remote names, the AI commit message, why a
 * patch cannot be applied, and the auto-pull schedule; and the unattended
 * `pull --rebase` (`safe_pull.rs`).
 */

import { gitNetworkEnv, logGitService, type GitPatchApplyResult } from './branch-service';
import type { WorkingTreeCommitContext } from './forge-git-services';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { ruleAnswer } from './rules';
import type { AutoPullOutcome, AutoPullRunState } from './server-git';
import type { RepoIdentity } from './shared-git';

const FUNCTIONS = ['gitRuleRun', 'serverGitSafePullCheck', 'serverGitSafePull'] as const;

type NativeGitRulesAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

function addon(): NativeGitRulesAddon {
    const loaded = loadNativeAddon() as Partial<NativeGitRulesAddon> | null;
    if (loaded && FUNCTIONS.every(name => typeof loaded[name] === 'function')) {return loaded as NativeGitRulesAddon;}
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the git rules capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Runs one rule, throwing a `RuleError` when it refuses. */
function run<T>(op: { op: string } & Record<string, unknown>): T {
    // The native parser refuses lone surrogates.
    const text = JSON.stringify(op, (_key, value) =>
        typeof value === 'string' ? (value as string & { toWellFormed(): string }).toWellFormed() : value);
    return ruleAnswer<T>(addon().gitRuleRun(text));
}

/** The status a one-letter code stands for, for the rows a client sends back. */
export function gitStatusFromChar(char: string): string {
    return run({ op: 'statusFromChar', char });
}

// ── Hashes, clone names and remotes ─────────────────────────────────────────

/** The trimmed git hashes of a non-empty list; throws a `RuleError` for anything else. */
export function readGitHashes(value: unknown, field: string): string[] {
    return run<{ hashes: string[] }>({ op: 'hashList', value, field }).hashes;
}

/** Throws a `RuleError` unless `value` is a lower-case commit hash. */
export function checkCommitHash(value: unknown, field: string): void {
    run({ op: 'commitHash', value, field });
}

/** The arguments of a `git clone`; throws a `RuleError` for an address git would read as an option. */
export function gitCloneArgs(url: string, dirName = ''): string[] {
    return run({ op: 'cloneArgs', url, dirName });
}

/** The folder name git derives from a clone URL. */
export function cloneDirectoryName(url: string): string {
    return run({ op: 'cloneName', url });
}

/** The github.com repository behind a remote URL; undefined for any other host. */
export function parseGitHubOrigin(url: string): { owner: string; repo: string; url: string } | undefined {
    return run<{ owner: string; repo: string; url: string } | null>({ op: 'githubRemote', url }) ?? undefined;
}

// ── AI commit messages ──────────────────────────────────────────────────────

/** The prompt that asks for a Conventional Commits message for the changes in `context`. */
export function buildCommitMessagePrompt(repoRoot: string, context: WorkingTreeCommitContext): string {
    return run({ op: 'commitPrompt', repoRoot, context, windows: process.platform === 'win32' });
}

/** The model's answer without code fences or extra blank lines. */
export function cleanCommitMessage(raw: string): string {
    return run({ op: 'cleanMessage', raw });
}

// ── Patch transfer ──────────────────────────────────────────────────────────

/** An answer the route sends as it is. */
export interface PatchTransferResponse {
    status: number;
    payload: Record<string, unknown>;
}

/**
 * Why the patch in a request `body` cannot go to `target`: it does not say
 * which repository it comes from, or that is not a clone of `target`'s.
 * Without a `target` only the request is checked. Throws a `RuleError` on a
 * malformed patch.
 */
export function patchRefusal(body: unknown, target?: { identity: RepoIdentity; name: string }): PatchTransferResponse | null {
    return run({ op: 'patchRefusal', body, target: target?.identity, name: target?.name });
}

/** The 409 for a target with a git operation in progress. */
export function patchRepoStateRefusal(repoState: object): PatchTransferResponse | null {
    return run({ op: 'patchRepoState', repoState });
}

/** The 409 for a detached HEAD; throws a `RuleError` when there is no branch status at all. */
export function patchBranchRefusal(branch: object | null): PatchTransferResponse | null {
    return run({ op: 'patchBranch', branch });
}

/** The 409 for a patch stopped by local changes or conflicts; throws a `RuleError` for any other failure. */
export function patchFailure(result: GitPatchApplyResult): PatchTransferResponse {
    return run({ op: 'patchFailure', result });
}

// ── Auto-pull ───────────────────────────────────────────────────────────────

/** The `autoPull` block of a repo's preferences. */
export interface AutoPullPreference {
    enabled?: unknown;
    intervalMinutes?: unknown;
}

/** What to do with a repo's auto-pull timer. */
export type AutoPullPlan = 'clear' | 'keep' | {
    arm: {
        intervalMinutes: number;
        delayMs: number;
        /** The first tick is the short one after a restart, staggered against other repos'. */
        overdue: boolean;
    };
};

/** Plans a repo's timer; `armed` is the interval it already runs at. */
export function planAutoPull(input: {
    preference: AutoPullPreference | undefined;
    armed: number | undefined;
    now: number;
    staggerIndex: number;
    lastRunAt: string | undefined;
}): AutoPullPlan {
    return run({ op: 'autoPullArm', ...input });
}

/** A repo's auto-pull schedule and last run, as clients see them. */
export interface AutoPullStatus {
    enabled: boolean;
    intervalMinutes?: number;
    /** ISO instant of the next scheduled tick; absent when no timer is armed. */
    nextRunAt?: string;
    lastRunAt?: string;
    outcome?: AutoPullOutcome;
    message?: string;
}

export function autoPullStatus(
    preference: AutoPullPreference | undefined,
    state: AutoPullRunState | undefined,
    nextRunAt: string | undefined,
): AutoPullStatus {
    return run({ op: 'autoPullStatus', preference, state, nextRunAt });
}

/** How an unattended pull ended, or why it was skipped. */
export interface SafePullResult {
    outcome: AutoPullOutcome;
    /** Detail for skips, failures and successful pulls with submodule warnings. */
    message?: string;
    /** Set on `success` when HEAD could be read: did the pull move it? */
    updated?: boolean;
}

interface Logs { logs: Array<{ message: string; error?: string }> }

function parseLogged<T>(text: string): T {
    const { logs, ...answer } = JSON.parse(text) as Logs & T;
    for (const line of logs) {logGitService('Git', line.message, line.error === undefined ? undefined : new Error(line.error));}
    return answer as T;
}

/**
 * Repair safe stale submodules and return why `repoRoot` must not be pulled
 * unattended now, or undefined when it can be pulled.
 */
export async function checkSafePull(repoRoot: string): Promise<SafePullResult | undefined> {
    let networkEnv: Record<string, string> | undefined;
    let credentialsError: string | undefined;
    try {
        networkEnv = await gitNetworkEnv(repoRoot);
    } catch (error) {
        credentialsError = error instanceof Error ? error.message : 'Unknown error';
    }
    return parseLogged<{ skip: SafePullResult | null }>(await addon().serverGitSafePullCheck(repoRoot, networkEnv, credentialsError)).skip ?? undefined;
}

/**
 * `pull --rebase` on the current branch; a rebase it leaves stopped on a
 * conflict is aborted. `job` is what the job record stores.
 */
export async function runSafePull(repoRoot: string): Promise<{ result: SafePullResult; job: { success: boolean; error?: string; output?: string } }> {
    let networkEnv: Record<string, string> | undefined;
    let credentialsError: string | undefined;
    try {
        networkEnv = await gitNetworkEnv(repoRoot);
    } catch (error) {
        credentialsError = error instanceof Error ? error.message : 'Unknown error';
    }
    return parseLogged(await addon().serverGitSafePull(repoRoot, networkEnv, credentialsError));
}
