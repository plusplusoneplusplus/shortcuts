/**
 * One unattended `pull --rebase`, shared by auto-pull ticks and the repo-group
 * "Pull all" action.
 *
 * Nobody watches these pulls, so the rules are stricter than the manual Pull
 * button:
 *
 *   1. Single-flight — skip when a `pull` job is already running for the
 *      workspace. `GitOperationRunner.start` re-checks this and answers with a
 *      409, which is treated the same way.
 *   2. Dirty pre-check — skip a tree with staged/unstaged changes. Untracked
 *      files never block a pull, so they do not count as dirty.
 *   3. In-progress pre-check — skip when a rebase, merge, or cherry-pick is in
 *      progress.
 *   4. Otherwise pull *through* `GitOperationRunner`, so the job record, cache
 *      invalidation, and `git-changed` broadcast match a manual pull. A
 *      `pull --rebase` that stops on a conflict is aborted and the branch
 *      restored.
 *
 * `start()` returns once the job record exists and settles the job in the
 * background, so the terminal result is exposed as a separate `result` promise
 * the caller may await (Pull all) or observe later (auto-pull tick).
 *
 * Neither `startSafePull` nor `result` ever rejects.
 */

import { BranchService, type RepoOperationType } from '@plusplusoneplusplus/coc-native';
import { WorkingTreeService, type GitChange } from '@plusplusoneplusplus/coc-native';
import { GitOpsStore } from '@plusplusoneplusplus/coc-native';
import { execGitAsync } from '@plusplusoneplusplus/coc-native';
import { GitOperationRunner, type GitChangeBroadcaster, type GitOperationOutcome } from './git-operation-runner';
import type { AutoPullOutcome } from '@plusplusoneplusplus/coc-native';

/** Messages attached to a non-success outcome and shown by the client. */
export const SAFE_PULL_MESSAGES = {
    dirty: 'Skipped: uncommitted changes in the working tree.',
    precheckError: 'Skipped: could not check the working tree.',
    inProgress: 'Skipped: a rebase, merge, or cherry-pick is in progress.',
    conflictRolledBack: 'The pull conflicted with local commits and was rolled back. Pull manually to resolve.',
    conflictStuck: 'The pull conflicted and the rollback failed; the repository is still mid-rebase.',
    genericFailure: 'The pull could not complete cleanly.',
} as const;

export interface SafePullDeps {
    workspaceId: string;
    /** Absolute path of the repository to pull. */
    repoRoot: string;
    /** True when a `pull` job is already running for this workspace. */
    isPullRunning: () => Promise<boolean>;
    /** Working-tree changes for the dirty pre-check. */
    getChanges: (repoRoot: string) => Promise<readonly GitChange[]>;
    /** Git operation in progress (rebase/merge/cherry-pick), or `'none'`. */
    getRepoOperation: (repoRoot: string) => Promise<RepoOperationType>;
    /** Aborts the rebase a conflicted `pull --rebase` left behind. */
    abortRebase: (repoRoot: string) => Promise<GitOperationOutcome>;
    /** The pull itself — same `BranchService` call the manual route makes. */
    pull: (repoRoot: string) => Promise<GitOperationOutcome>;
    /** Owns the job record, the 409 guard, cache invalidation, and the broadcast. */
    runner: GitOperationRunner;
    /** Optional HEAD probe; when set, a success reports whether HEAD moved. */
    getHead?: (repoRoot: string) => Promise<string>;
}

export interface SafePullResult {
    outcome: AutoPullOutcome;
    /** Detail for skips and failures. */
    message?: string;
    /** Set on `success` when `getHead` is available: did the pull move HEAD? */
    updated?: boolean;
}

export interface SafePullStart {
    /** Set when a pull job was started. */
    jobId?: string;
    /** Terminal result; already resolved when a pre-check skipped the pull. */
    result: Promise<SafePullResult>;
}

/**
 * Tracked (staged/unstaged) changes an incoming pull could clobber. Untracked
 * files are excluded — they never block a pull, and treating a stray untracked
 * file as dirty would silently stall auto-pull forever.
 */
export function hasBlockingChanges(changes: readonly GitChange[]): boolean {
    return changes.some(c => c.stage === 'staged' || c.stage === 'unstaged');
}

/** An `APIError` carrying HTTP 409 — the runner's single-flight guard. */
function isConflictError(err: unknown): boolean {
    return typeof err === 'object' && err !== null && (err as { statusCode?: unknown }).statusCode === 409;
}

function errorMessage(err: unknown): string {
    return err instanceof Error && err.message ? err.message : SAFE_PULL_MESSAGES.genericFailure;
}

async function tryGetHead(deps: SafePullDeps): Promise<string | undefined> {
    try {
        return deps.getHead ? await deps.getHead(deps.repoRoot) : undefined;
    } catch {
        return undefined;
    }
}

function done(outcome: AutoPullOutcome, message?: string): SafePullStart {
    return { result: Promise.resolve(message ? { outcome, message } : { outcome }) };
}

/** Run the pre-checks and, when they pass, start one pull job. Never rejects. */
export async function startSafePull(deps: SafePullDeps): Promise<SafePullStart> {
    // 1. Single-flight.
    try {
        if (await deps.isPullRunning()) return done('skipped-in-flight');
    } catch {
        // Unreadable job store: fall through. `start`'s own 409 guard still applies.
    }

    // 2. Dirty pre-check.
    let changes: readonly GitChange[];
    try {
        changes = await deps.getChanges(deps.repoRoot);
    } catch {
        return done('skipped-precheck-error', SAFE_PULL_MESSAGES.precheckError);
    }
    if (hasBlockingChanges(changes)) return done('skipped-dirty', SAFE_PULL_MESSAGES.dirty);

    // 3. In-progress pre-check.
    try {
        if ((await deps.getRepoOperation(deps.repoRoot)) !== 'none') {
            return done('skipped-in-progress', SAFE_PULL_MESSAGES.inProgress);
        }
    } catch {
        return done('skipped-precheck-error', SAFE_PULL_MESSAGES.precheckError);
    }

    // 4. The real pull, through the runner.
    let settle!: (result: SafePullResult) => void;
    const result = new Promise<SafePullResult>(resolve => { settle = resolve; });
    try {
        const { jobId } = await deps.runner.start({
            workspaceId: deps.workspaceId,
            op: 'pull',
            rejectIfRunning: 'A pull operation is already running',
            run: async () => {
                const before = await tryGetHead(deps);
                let outcome: GitOperationOutcome;
                try {
                    outcome = await deps.pull(deps.repoRoot);
                } catch (err) {
                    settle(await rollBackConflict(deps) ?? { outcome: 'failed', message: errorMessage(err) });
                    throw err;
                }
                if (outcome.success) {
                    const after = before === undefined ? undefined : await tryGetHead(deps);
                    settle(after === undefined
                        ? { outcome: 'success' }
                        : { outcome: 'success', updated: after !== before });
                    return outcome;
                }
                const rolledBack = await rollBackConflict(deps);
                if (rolledBack) {
                    settle(rolledBack);
                    return { success: false, error: rolledBack.message };
                }
                settle({ outcome: 'failed', message: outcome.error || SAFE_PULL_MESSAGES.genericFailure });
                return outcome;
            },
        });
        return { jobId, result };
    } catch (err) {
        // The runner's 409 means a pull started between step 1 and here.
        if (isConflictError(err)) return done('skipped-in-flight');
        return done('failed', errorMessage(err));
    }
}

/**
 * If a failed pull left the repo mid-rebase, abort it. Returns the
 * `failed-conflict` result, or undefined when there was no rebase to roll back.
 */
async function rollBackConflict(deps: SafePullDeps): Promise<SafePullResult | undefined> {
    try {
        if ((await deps.getRepoOperation(deps.repoRoot)) !== 'rebase') return undefined;
    } catch {
        return undefined;
    }
    let aborted = false;
    try {
        aborted = (await deps.abortRebase(deps.repoRoot)).success;
    } catch {
        // Reported as stuck below.
    }
    return {
        outcome: 'failed-conflict',
        message: aborted ? SAFE_PULL_MESSAGES.conflictRolledBack : SAFE_PULL_MESSAGES.conflictStuck,
    };
}

/** Builds the real `SafePullDeps` for one workspace. */
export type SafePullDepsFactory = (workspaceId: string, repoRoot: string) => SafePullDeps;

/**
 * Bind `SafePullDeps` to the real `GitOpsStore` (the same `git-ops.json` the
 * manual Pull route uses, so single-flight holds across both), `BranchService`,
 * and `WorkingTreeService`. Pulls `--rebase` on the current branch only.
 */
export function createSafePullDepsFactory(options: {
    dataDir: string;
    getWsServer?: () => GitChangeBroadcaster | undefined;
}): SafePullDepsFactory {
    const gitOpsStore = new GitOpsStore({ dataDir: options.dataDir });
    const runner = new GitOperationRunner({ gitOpsStore, getWsServer: options.getWsServer });
    const branchService = new BranchService();
    const workingTreeService = new WorkingTreeService();
    return (workspaceId, repoRoot) => ({
        workspaceId,
        repoRoot,
        runner,
        isPullRunning: async () => (await gitOpsStore.getRunning(workspaceId, 'pull')).length > 0,
        getChanges: root => workingTreeService.getAllChanges(root),
        getRepoOperation: async root => (await branchService.getRepoState(root)).operation,
        abortRebase: root => branchService.rebaseAbort(root),
        pull: root => branchService.pullCurrentBranch(root, true),
        getHead: async root => (await execGitAsync(['rev-parse', 'HEAD'], root)).trim(),
    });
}
