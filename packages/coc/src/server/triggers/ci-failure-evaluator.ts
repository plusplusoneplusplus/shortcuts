/**
 * One owner-routed monitor for CI transitions and explicitly authorized
 * conflicts. The decisions run natively (`evaluateCiFailure` in
 * coc-native); this class fetches the PR snapshot and answers the
 * evaluator's requests for failed-job logs and infra reruns through the
 * injected provider calls. Evaluation returns state only; the manager
 * persists it, owns writer admission and delivery retries, and handles
 * expiry. Merged/closed PRs request disarm.
 */

import {
    evaluateCiFailure,
    type CiCheckSnapshot,
    type CiFailureLogs,
    type CiPrChecksSnapshot,
    type CiRunRef,
} from '@plusplusoneplusplus/coc-native';
import type { Trigger } from './trigger-types';
import type { EvaluationOutcome, EventEvaluator } from './trigger-manager';

/**
 * Fetches the current PR + checks snapshot for a condition monitor. Injected so
 * the evaluator can be unit-tested without provider/HTTP wiring; the production
 * implementation reuses the server-side origin-scoped checks path.
 */
export interface CiChecksFetcher {
    (args: { workspaceId: string; originId: string; prId: string }): Promise<CiPrChecksSnapshot>;
}

/**
 * Fetches a truncated log excerpt for the currently-failing checks, plus
 * their classified failed jobs. Optional: the fix still fires when logs
 * cannot be fetched. A plain string is an excerpt with no job details.
 * Implementations resolve `undefined` on a transient failure; a rejection
 * is also tolerated and never blocks the fix.
 */
export interface CiLogFetcher {
    (args: {
        workspaceId: string;
        originId: string;
        prId: string;
        failingChecks: CiCheckSnapshot[];
    }): Promise<string | CiFailureLogs | undefined>;
}

/**
 * Re-runs the failed jobs of one completed workflow run with the credentials
 * CoC uses for that repository. Resolves `true` once the provider accepted it;
 * never throws.
 */
export interface CiInfraRerunner {
    (args: { workspaceId: string; originId: string; prId: string; run: CiRunRef }): Promise<boolean>;
}

export class CiFailureEvaluator implements EventEvaluator {
    private readonly fetcher: CiChecksFetcher;
    private readonly logFetcher?: CiLogFetcher;
    private readonly rerunner?: CiInfraRerunner;
    private readonly now: () => number;

    constructor(
        fetcher: CiChecksFetcher,
        logFetcher?: CiLogFetcher,
        options: { now?: () => number; rerunner?: CiInfraRerunner } = {},
    ) {
        this.fetcher = fetcher;
        this.logFetcher = logFetcher;
        this.rerunner = options.rerunner;
        this.now = options.now ?? Date.now;
    }

    async evaluate(trigger: Trigger, options?: { manualCi?: boolean }): Promise<EvaluationOutcome> {
        const event = trigger.event;
        // Defensive: this evaluator only handles ci-failure condition monitors.
        if (event.type !== 'condition-monitor' || event.monitor !== 'ci-failure') {
            return { fire: false, event };
        }
        const ids = { workspaceId: trigger.workspaceId, originId: event.originId, prId: event.prId };
        const snapshot = await this.fetcher(ids);
        const { logFetcher, rerunner } = this;
        return evaluateCiFailure({
            event,
            snapshot,
            inFlight: trigger.inFlight,
            manualCi: options?.manualCi,
            now: this.now(),
            ...(logFetcher ? { fetchLogs: (failingChecks: CiCheckSnapshot[]) => logFetcher({ ...ids, failingChecks }) } : {}),
            ...(rerunner ? { rerun: (run: CiRunRef) => rerunner({ ...ids, run }) } : {}),
        });
    }
}
