/**
 * One server-side auto-pull tick.
 *
 * The timer that calls this lives in `auto-pull-manager`; this module owns only
 * *what a tick does*. The pre-checks, the pull through `GitOperationRunner`, and
 * the conflict rollback live in `safe-pull` (shared with repo-group "Pull all");
 * the tick adds only the run-state writes (AC-03).
 *
 * A skipped tick records its outcome at once. A started pull returns
 * `started-job` and records the terminal outcome when the job settles.
 *
 * A tick never throws: every failure path resolves to an outcome, so a rejected
 * promise can't kill the interval that scheduled it.
 */

import { writeAutoPullState, type AutoPullOutcome } from '@plusplusoneplusplus/coc-native';
import { SAFE_PULL_MESSAGES, startSafePull, type SafePullDeps } from './safe-pull';

export { hasBlockingChanges } from './safe-pull';

/** Messages persisted alongside a non-success outcome and shown by the client. */
export const AUTO_PULL_MESSAGES = SAFE_PULL_MESSAGES;

/** What one tick decided. `started-job` is the only non-terminal outcome. */
export type AutoPullTickOutcome = AutoPullOutcome | 'started-job';

export interface AutoPullTickDeps extends SafePullDeps {
    /** Where the run-state file lives (`<dataDir>/repos/<workspaceId>/`). */
    dataDir: string;
    /** Epoch millis for `lastRunAt`. Injectable so tests don't depend on the clock. */
    now?: () => number;
}

export interface AutoPullTickResult {
    outcome: AutoPullTickOutcome;
    /** Set when `outcome === 'started-job'`. */
    jobId?: string;
    /** Detail persisted with skips and failures. */
    message?: string;
}

/** Run one auto-pull tick for a repository. Never rejects. */
export async function runAutoPullTick(deps: AutoPullTickDeps): Promise<AutoPullTickResult> {
    const nowMs = () => (deps.now ? deps.now() : Date.now());
    const record = (outcome: AutoPullOutcome, message?: string): AutoPullTickResult => {
        writeAutoPullState(deps.dataDir, deps.workspaceId, {
            lastRunAt: new Date(nowMs()).toISOString(),
            outcome,
            ...(message ? { message } : {}),
        });
        return message ? { outcome, message } : { outcome };
    };

    const { jobId, result } = await startSafePull(deps);
    if (jobId === undefined) {
        const { outcome, message } = await result;
        return record(outcome, message);
    }
    void result.then(({ outcome, message }) => record(outcome, message)).catch(() => { /* best-effort */ });
    return { outcome: 'started-job', jobId };
}
