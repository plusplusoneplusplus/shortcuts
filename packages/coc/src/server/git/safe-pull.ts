/**
 * One unattended `pull --rebase`, shared by auto-pull ticks and the repo-group
 * "Pull all" action.
 *
 * coc-native decides whether the repository may be pulled (`checkSafePull`)
 * and pulls it, rolling back a conflict (`runSafePull`). This module makes it
 * a job:
 *
 *   1. Single-flight — skip when a `pull` job is already running for the
 *      workspace. `GitOperationRunner.start` re-checks this and answers with a
 *      409, which is treated the same way.
 *   2. Pull *through* `GitOperationRunner`, so the job record, cache
 *      invalidation, and `git-changed` broadcast match a manual pull.
 *
 * `start()` returns once the job record exists and settles the job in the
 * background, so the terminal result is exposed as a separate `result` promise
 * the caller may await (Pull all) or observe later (auto-pull tick).
 *
 * Neither `startSafePull` nor `result` ever rejects.
 */

import { checkSafePull, GitOpsStore, runSafePull, type AutoPullOutcome, type SafePullResult } from '@plusplusoneplusplus/coc-native';
import { GitOperationRunner, type GitChangeBroadcaster, type GitOperationOutcome } from './git-operation-runner';

export interface SafePullDeps {
    workspaceId: string;
    /** Absolute path of the repository to pull. */
    repoRoot: string;
    /** True when a `pull` job is already running for this workspace. */
    isPullRunning: () => Promise<boolean>;
    /** Why the repository must not be pulled now, if so. */
    check: (repoRoot: string) => Promise<SafePullResult | undefined>;
    /** The pull itself, and what its job record stores. */
    pull: (repoRoot: string) => Promise<{ result: SafePullResult; job: GitOperationOutcome }>;
    /** Owns the job record, the 409 guard, cache invalidation, and the broadcast. */
    runner: GitOperationRunner;
}

export interface SafePullStart {
    /** Set when a pull job was started. */
    jobId?: string;
    /** Terminal result; already resolved when the pull was skipped. */
    result: Promise<SafePullResult>;
}

/** An `APIError` carrying HTTP 409 — the runner's single-flight guard. */
function isConflictError(err: unknown): boolean {
    return typeof err === 'object' && err !== null && (err as { statusCode?: unknown }).statusCode === 409;
}

function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

function done(outcome: AutoPullOutcome, message?: string): SafePullStart {
    return { result: Promise.resolve(message ? { outcome, message } : { outcome }) };
}

/** Check the repository and, when it may be pulled, start one pull job. Never rejects. */
export async function startSafePull(deps: SafePullDeps): Promise<SafePullStart> {
    try {
        if (await deps.isPullRunning()) return done('skipped-in-flight');
    } catch {
        // Unreadable job store: fall through. `start`'s own 409 guard still applies.
    }

    let settle!: (result: SafePullResult) => void;
    const result = new Promise<SafePullResult>(resolve => { settle = resolve; });
    try {
        const skip = await deps.check(deps.repoRoot);
        if (skip) return { result: Promise.resolve(skip) };
        const { jobId } = await deps.runner.start({
            workspaceId: deps.workspaceId,
            op: 'pull',
            rejectIfRunning: 'A pull operation is already running',
            run: async () => {
                try {
                    const pulled = await deps.pull(deps.repoRoot);
                    settle(pulled.result);
                    return pulled.job;
                } catch (err) {
                    settle({ outcome: 'failed', message: errorMessage(err) });
                    throw err;
                }
            },
        });
        return { jobId, result };
    } catch (err) {
        // The runner's 409 means a pull started between the first check and here.
        if (isConflictError(err)) return done('skipped-in-flight');
        return done('failed', errorMessage(err));
    }
}

/** Builds the real `SafePullDeps` for one workspace. */
export type SafePullDepsFactory = (workspaceId: string, repoRoot: string) => SafePullDeps;

/**
 * Bind `SafePullDeps` to coc-native and the real `GitOpsStore` (the same
 * `git-ops.json` the manual Pull route uses, so single-flight holds across
 * both).
 */
export function createSafePullDepsFactory(options: {
    dataDir: string;
    getWsServer?: () => GitChangeBroadcaster | undefined;
}): SafePullDepsFactory {
    const gitOpsStore = new GitOpsStore({ dataDir: options.dataDir });
    const runner = new GitOperationRunner({ gitOpsStore, getWsServer: options.getWsServer });
    return (workspaceId, repoRoot) => ({
        workspaceId,
        repoRoot,
        runner,
        isPullRunning: async () => (await gitOpsStore.getRunning(workspaceId, 'pull')).length > 0,
        check: checkSafePull,
        pull: runSafePull,
    });
}
