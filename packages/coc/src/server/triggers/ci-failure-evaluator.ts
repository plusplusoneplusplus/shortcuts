/**
 * One owner-routed monitor for CI transitions and explicitly authorized conflicts.
 * Conflict attempts use the provider-qualified PR/head/base tuple and a bounded
 * cross-head budget. Unknown previews wait; policies remain visible blockers.
 * Current-head CI transitions remain independent of merge readiness.
 * Evaluation returns state only; the manager persists it, owns writer admission
 * and delivery retries, and handles expiry. Merged/closed PRs request disarm.
 */

import type { PrAutoFixSource } from '@plusplusoneplusplus/forge';
import type { ConditionMonitorEvent, Trigger } from './trigger-types';
import {
    CI_FAILURE_SETTLE_MAX_WAIT_MS, MAX_CI_FIX_ATTEMPTS, MAX_CONFLICT_FIX_ATTEMPTS, MAX_CONFLICT_FIX_TOTAL, MAX_INFRA_RERUNS_PER_HEAD,
} from './trigger-types';
import type { EvaluationOutcome, EventEvaluator } from './trigger-manager';
import {
    buildCiFailurePrompt, buildCiInfraSection, buildConflictGaveUpNotice, buildConflictHeadsUp, buildConflictRepairPrompt,
    buildInfraRerunNote, withCiInfraSection, type CiInfraFailedJob, type CiInfraPromptMode,
} from './ci-failure-prompt';

// ============================================================================
// Snapshot types (provider-agnostic; mirror the canonical PR check vocabulary)
// ============================================================================

/** Canonical check status vocabulary (mirrors forge `CheckStatus`). */
export type CiCheckStatus =
    | 'pending'
    | 'running'
    | 'success'
    | 'failure'
    | 'cancelled'
    | 'skipped'
    | 'warning'
    | 'unknown';

/** Lifecycle state of the polled PR (mirrors forge `PullRequestStatus`). */
export type CiPrStatus = 'open' | 'closed' | 'merged' | 'draft';

/** Minimal per-check snapshot needed for transition detection + prompt. */
export interface CiCheckSnapshot {
    id: string;
    name: string;
    status: CiCheckStatus;
    detailsUrl?: string;
}

/** A single poll's view of the PR and its checks. */
export interface CiPrChecksSnapshot {
    prStatus: CiPrStatus;
    prNumber: string | number;
    /** The PR's web page; shown as a link on the auto-fix row. */
    prUrl?: string;
    /** PR head (source) branch — named in the fix prompt's delivery contract (AC-02/AC-03). */
    headRef?: string;
    /** PR head commit SHA — keys the retry-limit attempt counter (AC-05). */
    headSha?: string;
    baseSha?: string;
    baseRef?: string;
    prKey?: string;
    checksHeadSha?: string;
    mergeability?: { state: 'mergeable' | 'conflicting' | 'unknown' | 'blocked'; blockedReason?: string };
    checks: CiCheckSnapshot[];
}

/**
 * Fetches the current PR + checks snapshot for a condition monitor. Injected so
 * the evaluator can be unit-tested without provider/HTTP wiring; the production
 * implementation reuses the server-side origin-scoped checks path.
 */
export interface CiChecksFetcher {
    (args: { workspaceId: string; originId: string; prId: string }): Promise<CiPrChecksSnapshot>;
}

/** A GitHub Actions workflow run of a failed job. */
export interface CiRunRef {
    host: string;
    owner: string;
    repo: string;
    runId: string;
    /** The run attempt the failed job belongs to. */
    attempt?: number;
    /** Every job of that attempt finished (GitHub re-runs only completed runs). */
    completed?: boolean;
}

/** A failed CI job and, when it is one, its CI infrastructure failure reason. */
export interface CiFailedJob {
    name: string;
    jobId?: string;
    run: CiRunRef;
    /** Short reason (`registry limit`, `runner lost`, ...) from `ci-infra-classifier.ts`. */
    infraReason?: string;
}

/** What the log fetcher found for the failing checks. */
export interface CiFailureLogs {
    /** Bounded log excerpt for the prompt. */
    excerpt?: string;
    /** Every failed job it could list, classified. */
    jobs: CiFailedJob[];
}

/**
 * Fetches a truncated log excerpt for the currently-failing checks (AC-02),
 * plus their classified failed jobs. Injected and OPTIONAL so the evaluator
 * stays pure/unit-testable and the fix still fires when logs cannot be
 * fetched. A plain string is an excerpt with no job details. Implementations
 * must never throw on a transient log-fetch failure — resolve `undefined`
 * instead; the evaluator also guards the call so a rejection can never block
 * the fix.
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

/** Stable key of a workflow run across attempts. */
export function ciRunKey(run: Pick<CiRunRef, 'host' | 'owner' | 'repo' | 'runId'>): string {
    return `${run.host}/${run.owner}/${run.repo}/${run.runId}`.toLowerCase();
}

/**
 * The failed job behind a failing check: by the job id in its details URL or
 * check id (`check-<id>`; a GitHub Actions job id is its check-run id), else
 * by name. `undefined` when the check is not a listed GitHub Actions job.
 */
export function failedJobForCheck(check: CiCheckSnapshot, jobs: readonly CiFailedJob[]): CiFailedJob | undefined {
    const jobId = check.detailsUrl?.match(/\/actions\/runs\/\d+\/job\/(\d+)/)?.[1] ?? check.id.match(/^check-(\d+)$/)?.[1];
    return (jobId ? jobs.find(job => job.jobId === jobId) : undefined) ?? jobs.find(job => job.name === check.name);
}

// ============================================================================
// Evaluator
// ============================================================================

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

        const snapshot = await this.fetcher({
            workspaceId: trigger.workspaceId,
            originId: event.originId,
            prId: event.prId,
        });

        // Auto-disarm once the PR is terminal (merged/closed). `draft` and `open`
        // keep the monitor armed and polling.
        if (snapshot.prStatus === 'merged' || snapshot.prStatus === 'closed') {
            return {
                fire: false,
                event,
                autoDisarm: { status: 'disarmed', reason: `PR ${snapshot.prStatus}` },
                settled: { status: snapshot.prStatus, prNumber: String(snapshot.prNumber) },
            };
        }

        // Compute the refreshed last-seen snapshot and detect failure transitions.
        const nextLastSeen: Record<string, string> = {};
        const newlyFailing: CiCheckSnapshot[] = [];
        for (const check of snapshot.checks) {
            nextLastSeen[check.id] = check.status;
            const prev = event.attemptSha === snapshot.headSha || !snapshot.headSha
                ? event.lastSeenChecks[check.id] : undefined;
            if (check.status === 'failure' && (prev !== 'failure' || options?.manualCi)) {
                newlyFailing.push(check);
            }
        }

        // Resolve the retry counter for the CURRENT head SHA (AC-05). A new
        // commit (SHA change) resets the count/notice; an absent SHA falls back
        // to a stable '' key so the cap still accumulates rather than resetting
        // every poll.
        const shaKey = snapshot.headSha ?? '';
        const sameSha = event.attemptSha === shaKey;
        const attemptCount = sameSha ? (event.attemptCount ?? 0) : 0;
        const attemptNotified = sameSha ? (event.attemptNotified ?? false) : false;
        const priorChecks = sameSha || !snapshot.headSha ? event.lastSeenChecks : {};

        const nextEvent: ConditionMonitorEvent = {
            ...event,
            lastSeenChecks: nextLastSeen,
            attemptSha: shaKey,
            attemptCount,
            attemptNotified,
            ciFailureWaitSince: undefined,
            infraReruns: event.infraReruns?.sha === shaKey ? event.infraReruns : undefined,
            ...(snapshot.prKey ? { prKey: snapshot.prKey } : {}),
        };

        const expanded = event.repairScope === 'ci-and-conflicts';
        if (!expanded && snapshot.mergeability?.state === 'conflicting') {
            nextEvent.repairStatus = 'Merge conflict requires explicit conflict repair authorization';
        }
        if (expanded) {
            if (event.prKey && snapshot.prKey && event.prKey !== snapshot.prKey) {
                nextEvent.prKey = event.prKey;
                nextEvent.repairStatus = 'PR identity changed; reauthorize in the owner chat';
                return this.noFire(event, nextEvent);
            }
            // Provider policy/approval blockers are display state, never a repair instruction.
            const policy = snapshot.mergeability?.state === 'blocked' ? snapshot.mergeability.blockedReason
                ?? 'Waiting for provider approvals or policies' : undefined;
            nextEvent.repairStatus = policy ?? (snapshot.mergeability?.state === 'unknown' || !snapshot.mergeability
                ? 'Waiting for provider mergeability'
                : snapshot.checksHeadSha !== snapshot.headSha || !snapshot.headSha || snapshot.checks.length === 0
                    ? 'Waiting for fresh current-head CI'
                    : snapshot.checks.some(c => c.status === 'pending' || c.status === 'running' || c.status === 'unknown')
                        ? (nextEvent.infraReruns?.note ? `${nextEvent.infraReruns.note}; waiting for CI` : 'Waiting for current-head CI')
                        : 'Monitoring; provider merge policies still apply');
            if (snapshot.mergeability?.state === 'conflicting' && !options?.manualCi) {
                if (!snapshot.prKey || !snapshot.headSha || !snapshot.baseSha || !snapshot.headRef) {
                    nextEvent.repairStatus = 'Conflict blocked: provider identity, branch or commit snapshot unavailable';
                    return this.noFire(event, nextEvent);
                }
                const key = JSON.stringify([snapshot.prKey, snapshot.headSha, snapshot.baseSha]);
                const attempts = event.conflictAttempts ?? {};
                const count = attempts[key] ?? 0;
                const total = Object.values(attempts).reduce((sum, value) => sum + value, 0);
                nextEvent.conflictAttemptKey = key;
                // A conflict the owner thread has not been told about yet (the
                // base moved or a new head still conflicts): the manager steers
                // this into its running turn, if one is running.
                const headsUp = event.conflictSteerKey === key ? undefined : { key, text: buildConflictHeadsUp({
                    prNumber: snapshot.prNumber, headRef: snapshot.headRef, baseRef: snapshot.baseRef,
                    headSha: snapshot.headSha, baseSha: snapshot.baseSha,
                }) };
                if (trigger.inFlight) {
                    nextEvent.lastSeenChecks = priorChecks;
                    nextEvent.repairStatus = 'Repair in flight; waiting for its new head';
                    return { ...this.noFire(event, nextEvent), ...(headsUp ? { headsUp } : {}) };
                }
                if (event.conflictBlocked && event.conflictAttemptKey === key) {
                    nextEvent.repairStatus = event.conflictBlocked;
                    return this.giveUp(event, nextEvent, key, snapshot);
                }
                if (event.conflictAwaitingHead === snapshot.headSha && event.conflictAttemptKey === key) {
                    nextEvent.conflictBlocked = 'Conflict repair produced no new head or an ambiguous resolution; human action required';
                    nextEvent.repairStatus = nextEvent.conflictBlocked;
                    return this.giveUp(event, nextEvent, key, snapshot);
                }
                if (count >= MAX_CONFLICT_FIX_ATTEMPTS || total >= MAX_CONFLICT_FIX_TOTAL) {
                    nextEvent.repairStatus = 'Conflict repair retry budget exhausted; human action required';
                    return this.giveUp(event, nextEvent, key, snapshot);
                }
                nextEvent.conflictAttempts = { ...attempts, [key]: count + 1 };
                nextEvent.conflictAwaitingHead = snapshot.headSha;
                nextEvent.conflictBlocked = undefined;
                // The repair request itself tells the thread about this conflict.
                nextEvent.conflictSteerKey = key;
                nextEvent.repairStatus = 'Repairing confirmed merge conflict';
                return { fire: true, repairKind: 'conflict', event: nextEvent, ...(headsUp ? { headsUp } : {}),
                    prAutoFix: prAutoFixSource(snapshot, 'conflict'), actionPrompt: buildConflictRepairPrompt({
                    prNumber: snapshot.prNumber, prKey: snapshot.prKey, headRef: snapshot.headRef,
                    headSha: snapshot.headSha, baseSha: snapshot.baseSha, baseRef: snapshot.baseRef,
                }) };
            }
            if (!options?.manualCi && (snapshot.mergeability?.state === 'unknown' || !snapshot.mergeability)) {
                return this.noFire(event, { ...nextEvent, lastSeenChecks: priorChecks });
            }
        }

        // Authoritative production snapshots carry a checks/head receipt. Never
        // treat a changed head's old failure/green snapshot as actionable.
        if (snapshot.checksHeadSha !== undefined && snapshot.checksHeadSha !== snapshot.headSha) {
            nextEvent.repairStatus = 'Waiting for fresh current-head CI';
            return this.noFire(event, { ...nextEvent, lastSeenChecks: priorChecks });
        }
        if (newlyFailing.length === 0) {
            // No new failure transition — track the latest state and keep polling.
            return this.noFire(event, nextEvent);
        }

        // A failing transition is pending. Enforce the per-SHA retry cap.
        if (attemptCount >= MAX_CI_FIX_ATTEMPTS) {
            nextEvent.repairStatus = 'CI repair retry budget exhausted for this head; human action required';
            if (attemptNotified) {
                // Already notified for this SHA — stay armed (a new commit resets
                // the cap) but do not fire or re-notify.
                return { fire: false, event: nextEvent };
            }
            // First time hitting the cap for this SHA — withhold the fix, mark the
            // notice as sent, and signal the manager to surface it once.
            return {
                fire: false,
                event: { ...nextEvent, attemptNotified: true },
                retryLimitReached: true,
            };
        }

        // Other checks of this head are still running: wait for them (bounded)
        // so one repair turn sees every failure instead of fixing them one CI
        // round at a time. The failure stays "new" until the repair fires.
        const pendingChecks = snapshot.checks.filter(c => c.status === 'pending' || c.status === 'running');
        if (pendingChecks.length > 0 && !options?.manualCi) {
            const waitSince = sameSha && event.ciFailureWaitSince !== undefined ? event.ciFailureWaitSince : this.now();
            if (this.now() - waitSince < CI_FAILURE_SETTLE_MAX_WAIT_MS) {
                return this.noFire(event, {
                    ...nextEvent,
                    lastSeenChecks: priorChecks,
                    ciFailureWaitSince: waitSince,
                    repairStatus: `CI failing; waiting for ${pendingChecks.length} running check${pendingChecks.length === 1 ? '' : 's'} before repairing`,
                });
            }
        }

        // Under the cap — fire and record this attempt against the current SHA.
        // Name every currently-failing check (full picture), not only the newly
        // failed ones, plus cancelled and still-running checks of the head.
        const failingChecks = snapshot.checks.filter(c => c.status === 'failure');
        const cancelledChecks = snapshot.checks.filter(c => c.status === 'cancelled');

        // Best-effort: pre-fetch a truncated log excerpt to inject into the
        // prompt (AC-02). A log-fetch failure must NEVER block the fix from
        // firing, so the call is guarded and degrades to an excerpt-less prompt.
        let logs: CiFailureLogs | undefined;
        if (this.logFetcher) {
            try {
                const fetched = await this.logFetcher({
                    workspaceId: trigger.workspaceId,
                    originId: event.originId,
                    prId: event.prId,
                    failingChecks,
                });
                logs = typeof fetched === 'string' ? { excerpt: fetched, jobs: [] } : fetched;
            } catch {
                logs = undefined;
            }
        }

        // CI infrastructure failures (registry limit, lost runner, download
        // timeouts): when they are ALL the head's failures, CoC re-runs the
        // jobs itself, once per run, without waking the thread.
        const infraJobs = new Map<CiCheckSnapshot, CiFailedJob>();
        for (const check of failingChecks) {
            const job = logs ? failedJobForCheck(check, logs.jobs) : undefined;
            if (job?.infraReason) infraJobs.set(check, job);
        }
        const allInfra = infraJobs.size > 0 && infraJobs.size === failingChecks.length;
        let infraMode: CiInfraPromptMode | undefined = infraJobs.size === 0 ? undefined : allInfra ? 'rerun-unavailable' : 'mixed';
        if (allInfra && !options?.manualCi) {
            const rerun = await this.rerunInfra(trigger, event, shaKey, [...infraJobs.values()]);
            if (rerun.waiting) return this.noFire(event, { ...nextEvent, lastSeenChecks: priorChecks });
            if (rerun.exhausted) infraMode = 'already-rerun';
            if (rerun.record) {
                const note = buildInfraRerunNote([...infraJobs.values()].map(job => ({ name: job.name, reason: job.infraReason as string })));
                nextEvent.infraReruns = { sha: shaKey, runs: rerun.record, note };
                if (rerun.all) return this.noFire(event, { ...nextEvent, repairStatus: note });
            }
        }

        const promptChecks = failingChecks.map(check => {
            const job = infraJobs.get(check);
            return job ? { ...check, name: `${check.name} (CI infrastructure failure: ${job.infraReason})` } : check;
        });
        let actionPrompt = buildCiFailurePrompt(snapshot.prNumber, promptChecks, snapshot.headRef, logs?.excerpt, {
            cancelledChecks, pendingChecks,
        });
        if (infraMode) {
            const jobs: CiInfraFailedJob[] = [...infraJobs.values()].map(job => ({ name: job.name, reason: job.infraReason as string }));
            actionPrompt = withCiInfraSection(actionPrompt, buildCiInfraSection({ prNumber: snapshot.prNumber, mode: infraMode, jobs }));
        }
        return {
            fire: true,
            repairKind: 'ci',
            prAutoFix: prAutoFixSource(snapshot, 'ci', failingChecks.length),
            event: { ...nextEvent, attemptCount: attemptCount + 1,
                repairStatus: 'Repairing current-head CI; provider policies still apply' },
            actionPrompt,
        };
    }

    /**
     * Re-run the runs of infra-failed jobs, within the caps: one rerun per run
     * and {@link MAX_INFRA_RERUNS_PER_HEAD} per head. `record` is the updated
     * rerun record when any run was re-run (`all` when every one was);
     * `exhausted` when a run was already re-run once (its rerun failed again)
     * or the head's budget is used up; `waiting` while the provider still
     * reports the attempt CoC re-ran.
     * Anything else (no rerunner, a run still going, the provider refused)
     * falls back to waking the thread.
     */
    private async rerunInfra(
        trigger: Trigger, event: ConditionMonitorEvent, sha: string, jobs: CiFailedJob[],
    ): Promise<{ record?: Record<string, number>; all?: boolean; exhausted?: boolean; waiting?: boolean }> {
        const previous = event.infraReruns?.sha === sha ? event.infraReruns.runs : {};
        const runs = new Map<string, CiRunRef>();
        for (const job of jobs) runs.set(ciRunKey(job.run), job.run);
        // The provider still reports the attempt CoC re-ran: the new attempt has not started yet.
        if ([...runs].some(([key, run]) => previous[key] !== undefined && run.attempt !== undefined && run.attempt <= previous[key])) {
            return { waiting: true };
        }
        if ([...runs.keys()].some(key => previous[key] !== undefined)
            || Object.keys(previous).length + runs.size > MAX_INFRA_RERUNS_PER_HEAD) {
            return { exhausted: true };
        }
        if (!this.rerunner || trigger.inFlight || [...runs.values()].some(run => run.completed === false)) return {};
        const record = { ...previous };
        let all = true;
        for (const [key, run] of runs) {
            let ok = false;
            try {
                ok = await this.rerunner({ workspaceId: trigger.workspaceId, originId: event.originId, prId: event.prId, run });
            } catch {
                ok = false;
            }
            if (ok) record[key] = run.attempt ?? 1;
            else all = false;
        }
        // Runs that were re-run are recorded even when another one was refused,
        // so a repeat failure of them is never re-run a second time.
        return Object.keys(record).length > Object.keys(previous).length ? { record, all } : {};
    }

    /**
     * Conflict repair stopped for this PR/head/base: no fire, plus a one-time
     * notice for the owner thread (until it is delivered, every tick asks again).
     */
    private giveUp(previous: ConditionMonitorEvent, event: ConditionMonitorEvent, key: string, snapshot: CiPrChecksSnapshot): EvaluationOutcome {
        const outcome = this.noFire(previous, event);
        if (previous.conflictNoticeKey === key) return outcome;
        return { ...outcome, notice: { key, text: buildConflictGaveUpNotice({
            prNumber: snapshot.prNumber, reason: event.repairStatus ?? 'human action required',
            headRef: snapshot.headRef, baseRef: snapshot.baseRef,
        }) } };
    }

    private noFire(previous: ConditionMonitorEvent, event: ConditionMonitorEvent): EvaluationOutcome {
        return { fire: false, event, changed: previous.repairStatus !== event.repairStatus };
    }
}

/** What the owner chat shows for this repair turn instead of the prompt text. */
function prAutoFixSource(snapshot: CiPrChecksSnapshot, kind: PrAutoFixSource['kind'], failingChecks?: number): PrAutoFixSource {
    const prUrl = snapshot.prUrl && /^https?:\/\//i.test(snapshot.prUrl) ? snapshot.prUrl : undefined;
    return {
        kind,
        prNumber: String(snapshot.prNumber),
        ...(prUrl ? { prUrl } : {}),
        ...(failingChecks !== undefined ? { failingChecks } : {}),
    };
}
