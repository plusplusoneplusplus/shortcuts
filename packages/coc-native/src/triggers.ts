/**
 * coc's PR auto-repair trigger decisions, run natively
 * (`rust/core/src/triggers/`): the `ci-failure` monitor's evaluator, the CI
 * infrastructure-failure classifier, the failed-job log excerpt and the
 * texts around the repair prompts. Was coc's `server/triggers/`
 * `ci-failure-evaluator`, `ci-infra-classifier`, `ci-failure-prompt` and the
 * pure half of `ci-log-fetcher`.
 *
 * The evaluator is a loop here: Rust decides, or asks for the failing jobs'
 * logs or for infra-failed runs to be re-run; the caller's callbacks answer
 * (provider calls stay in coc) and Rust decides again with the answer.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** The slice of the addon this capability needs. */
export interface NativeTriggersAddon {
    classifyCiInfraFailure: typeof Bindings.classifyCiInfraFailure;
    matchCiInfraSignature: typeof Bindings.matchCiInfraSignature;
    ciFailedBeforeCheckout: typeof Bindings.ciFailedBeforeCheckout;
    parseGithubActionsRun: typeof Bindings.parseGithubActionsRun;
    collectFailingCiRuns: typeof Bindings.collectFailingCiRuns;
    truncateToLastLines: typeof Bindings.truncateToLastLines;
    jobFailureExcerpt: typeof Bindings.jobFailureExcerpt;
    perJobLineBudget: typeof Bindings.perJobLineBudget;
    classifyCiFailedJob: typeof Bindings.classifyCiFailedJob;
    buildCiFailureExcerpt: typeof Bindings.buildCiFailureExcerpt;
    buildConflictGaveUpNotice: typeof Bindings.buildConflictGaveUpNotice;
    buildConflictHeadsUp: typeof Bindings.buildConflictHeadsUp;
    buildCiInfraSection: typeof Bindings.buildCiInfraSection;
    withCiInfraSection: typeof Bindings.withCiInfraSection;
    buildInfraRerunNote: typeof Bindings.buildInfraRerunNote;
    evaluateCiFailure: typeof Bindings.evaluateCiFailure;
    ciRunKey: typeof Bindings.ciRunKey;
    failedJobIndexForCheck: typeof Bindings.failedJobIndexForCheck;
}

const REQUIRED: readonly (keyof NativeTriggersAddon)[] = [
    'classifyCiInfraFailure', 'matchCiInfraSignature', 'ciFailedBeforeCheckout', 'parseGithubActionsRun',
    'collectFailingCiRuns', 'truncateToLastLines', 'jobFailureExcerpt', 'perJobLineBudget', 'classifyCiFailedJob',
    'buildCiFailureExcerpt', 'buildConflictGaveUpNotice', 'buildConflictHeadsUp', 'buildCiInfraSection',
    'withCiInfraSection', 'buildInfraRerunNote', 'evaluateCiFailure', 'ciRunKey', 'failedJobIndexForCheck',
];

function isTriggersAddon(addon: unknown): addon is NativeTriggersAddon {
    const candidate = addon as Record<string, unknown> | null;
    return !!candidate && REQUIRED.every(name => typeof candidate[name] === 'function');
}

let cached: NativeTriggersAddon | undefined;

/** Required trigger decision capability; a missing or stale addon is a hard error. */
export function loadNativeTriggers(): NativeTriggersAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isTriggersAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the PR trigger capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

const orUndefined = <T>(value: T | null | undefined): T | undefined => value ?? undefined;

function stepsIn(steps: readonly CiJobStep[] | undefined): Bindings.NativeCiJobStep[] | undefined {
    return steps?.map(step => ({ name: step.name, conclusion: step.conclusion ?? undefined, number: step.number }));
}

// ============================================================================
// CI infrastructure classifier
// ============================================================================

/** One step of a GitHub Actions job, as the jobs API reports it. */
export interface CiJobStep {
    name?: string;
    conclusion?: string | null;
    number?: number;
}

/** What the classifier looks at for one failed job. */
export interface CiJobFailureEvidence {
    steps?: readonly CiJobStep[];
    /** The failing part of the job log (timestamps stripped is fine). */
    log?: string;
    /** Check-run annotation messages (e.g. "The runner has received a shutdown signal"). */
    annotations?: readonly string[];
}

/** The reasons of the known infrastructure signatures, most specific first. */
export const CI_INFRA_REASONS = ['registry limit', 'container pull', 'runner lost', 'network timeout'] as const;

/** The reason of the first known infrastructure signature in `text`, if any. */
export function matchInfraSignature(text: string | undefined): string | undefined {
    return orUndefined(loadNativeTriggers().matchCiInfraSignature(text));
}

/**
 * True when the job's first failed step ran before its code was checked out
 * and was not a workflow script: the runner's own setup, or an action step
 * (`Run owner/repo@ref`) placed before the checkout step.
 */
export function failedBeforeCheckout(steps: readonly CiJobStep[] | undefined): boolean {
    return loadNativeTriggers().ciFailedBeforeCheckout(stepsIn(steps));
}

/**
 * The short infrastructure reason for a failed job (`registry limit`,
 * `container pull`, `runner lost`, `network timeout`, `job setup`), or
 * `undefined` when it looks like a real failure.
 */
export function classifyCiInfraFailure(evidence: CiJobFailureEvidence): string | undefined {
    return orUndefined(loadNativeTriggers().classifyCiInfraFailure({
        steps: stepsIn(evidence.steps),
        log: evidence.log,
        annotations: evidence.annotations ? [...evidence.annotations] : undefined,
    }));
}

// ============================================================================
// Failure logs
// ============================================================================

/** Total lines kept across all failed jobs, so the injected prompt stays small. */
export const DEFAULT_MAX_LOG_LINES = 300;
/** Most lines kept for one failed job. */
export const DEFAULT_MAX_JOB_LOG_LINES = 80;

/** A GitHub Actions workflow run named by a check `detailsUrl`. */
export interface GithubActionsRun {
    host: string;
    owner: string;
    repo: string;
    runId: string;
}

/**
 * Parse `https://<host>/<owner>/<repo>/actions/runs/<run-id>[/job/<job-id>]`.
 * `undefined` for the legacy `/runs/<check-run-id>` form and any other URL.
 */
export function parseGithubActionsRun(detailsUrl?: string): GithubActionsRun | undefined {
    if (typeof detailsUrl !== 'string') return undefined;
    return orUndefined(loadNativeTriggers().parseGithubActionsRun(detailsUrl));
}

/** The de-duplicated, order-preserving workflow runs the failing checks name. */
export function collectFailingRuns(failingChecks: readonly { detailsUrl?: string }[]): GithubActionsRun[] {
    return loadNativeTriggers().collectFailingCiRuns(
        failingChecks.map(check => (typeof check.detailsUrl === 'string' ? check.detailsUrl : undefined)),
    );
}

/**
 * Keep only the last `maxLines` lines of `text` (trailing whitespace trimmed
 * first); when cut, a one-line marker says how many lines were dropped.
 */
export function truncateToLastLines(text: string, maxLines = DEFAULT_MAX_LOG_LINES): string {
    return loadNativeTriggers().truncateToLastLines(text, maxLines);
}

/**
 * The part of one job log that explains the failure: timestamps stripped,
 * cut after the last `##[error]` line, then its last `maxLines` lines.
 */
export function jobFailureExcerpt(log: string, maxLines: number): string {
    return loadNativeTriggers().jobFailureExcerpt(log, maxLines);
}

/** Lines each of `jobCount` jobs may keep within the total budget. */
export function perJobLineBudget(jobCount: number, maxLines: number, maxJobLines: number): number {
    return loadNativeTriggers().perJobLineBudget(jobCount, maxLines, maxJobLines);
}

/** A failed job with its log (empty when unreadable) and, without a log, its annotations. */
export interface CiFailedJobLog {
    name: string;
    runId: string;
    steps?: readonly CiJobStep[];
    log: string;
    annotations?: readonly string[];
}

/**
 * Classify a failed job from the failing part of its log (or its
 * annotations) and label its excerpt section
 * (`<name> (run <id>)[ [CI infrastructure failure: <reason>]]`).
 */
export function classifyCiFailedJob(job: CiFailedJobLog): { label: string; infraReason?: string } {
    const result = loadNativeTriggers().classifyCiFailedJob({
        name: job.name,
        runId: job.runId,
        steps: stepsIn(job.steps),
        log: job.log,
        annotations: job.annotations ? [...job.annotations] : undefined,
    });
    return { label: result.label, ...(result.infraReason ? { infraReason: result.infraReason } : {}) };
}

/**
 * One bounded excerpt section per failed job (`===== <label> =====`) within
 * `maxLines` in total; `undefined` when no job has a log.
 */
export function buildCiFailureExcerpt(
    jobs: readonly { label: string; log: string }[], maxLines: number, maxJobLines: number,
): string | undefined {
    return orUndefined(loadNativeTriggers().buildCiFailureExcerpt(
        jobs.map(({ label, log }) => ({ label, log })), maxLines, maxJobLines,
    ));
}

// ============================================================================
// Prompt texts
// ============================================================================

/** A failed CI job classified as a CI infrastructure failure. */
export interface CiInfraFailedJob {
    name: string;
    reason: string;
}

/** Why a CI-fix turn names infrastructure failures. */
export type CiInfraPromptMode = 'mixed' | 'rerun-unavailable' | 'already-rerun';

/**
 * The display-only note posted in the owner thread when automatic conflict
 * repair stops for a PR/head/base: what happened and what to do next.
 */
export function buildConflictGaveUpNotice(args: {
    prNumber: string | number; reason: string; headRef?: string; baseRef?: string;
}): string {
    return loadNativeTriggers().buildConflictGaveUpNotice({
        prNumber: String(args.prNumber), reason: args.reason, headRef: args.headRef, baseRef: args.baseRef,
    });
}

/**
 * Steered into the owner thread's running turn when its PR becomes (or
 * stays) conflicted after a push or after the target branch moved.
 */
export function buildConflictHeadsUp(args: {
    prNumber: string | number; headRef?: string; baseRef?: string; headSha?: string; baseSha?: string;
}): string {
    return loadNativeTriggers().buildConflictHeadsUp({
        prNumber: String(args.prNumber), headRef: args.headRef, baseRef: args.baseRef, headSha: args.headSha, baseSha: args.baseSha,
    });
}

/** The section a CI-fix prompt gets when some failed jobs are CI infrastructure failures. */
export function buildCiInfraSection(args: {
    prNumber: string | number; mode: CiInfraPromptMode; jobs: readonly CiInfraFailedJob[];
}): string {
    return loadNativeTriggers().buildCiInfraSection(
        String(args.prNumber), args.mode, args.jobs.map(({ name, reason }) => ({ name, reason })),
    );
}

/** Insert `section` after the first paragraph of a CI-fix prompt (its summary line). */
export function withCiInfraSection(prompt: string, section: string): string {
    return loadNativeTriggers().withCiInfraSection(prompt, section);
}

/** The PR chip note after CoC re-ran infra-failed jobs itself. */
export function buildInfraRerunNote(jobs: readonly CiInfraFailedJob[]): string {
    return loadNativeTriggers().buildInfraRerunNote(jobs.map(({ name, reason }) => ({ name, reason })));
}

// ============================================================================
// ci-failure evaluator
// ============================================================================

/** Canonical check status vocabulary (mirrors forge `CheckStatus`). */
export type CiCheckStatus = 'pending' | 'running' | 'success' | 'failure' | 'cancelled' | 'skipped' | 'warning' | 'unknown';

/** Lifecycle state of the polled PR (mirrors forge `PullRequestStatus`). */
export type CiPrStatus = 'open' | 'closed' | 'merged' | 'draft';

/** Minimal per-check snapshot needed for transition detection and the prompt. */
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
    /** PR head (source) branch, named in the fix prompt's delivery contract. */
    headRef?: string;
    /** PR head commit SHA; keys the retry-limit attempt counter. */
    headSha?: string;
    baseSha?: string;
    baseRef?: string;
    prKey?: string;
    checksHeadSha?: string;
    mergeability?: { state: 'mergeable' | 'conflicting' | 'unknown' | 'blocked'; blockedReason?: string };
    checks: CiCheckSnapshot[];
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
    /** Short reason (`registry limit`, `runner lost`, ...). */
    infraReason?: string;
}

/** What the log fetcher found for the failing checks. */
export interface CiFailureLogs {
    /** Bounded log excerpt for the prompt. */
    excerpt?: string;
    /** Every failed job it could list, classified. */
    jobs: CiFailedJob[];
}

/** Stable key of a workflow run across attempts. */
export function ciRunKey(run: Pick<CiRunRef, 'host' | 'owner' | 'repo' | 'runId'>): string {
    return loadNativeTriggers().ciRunKey({ host: run.host, owner: run.owner, repo: run.repo, runId: run.runId });
}

function runIn(run: CiRunRef): Bindings.NativeCiRunRef {
    return { host: run.host, owner: run.owner, repo: run.repo, runId: run.runId, attempt: run.attempt, completed: run.completed };
}

function jobsIn(jobs: readonly CiFailedJob[]): Bindings.NativeCiFailedJob[] {
    return jobs.map(job => ({ name: job.name, jobId: job.jobId, run: runIn(job.run), infraReason: job.infraReason }));
}

function checkIn(check: CiCheckSnapshot): Bindings.NativeCiCheck {
    return { id: check.id, name: check.name, status: check.status, detailsUrl: check.detailsUrl };
}

/**
 * The failed job behind a failing check: by the job id in its details URL or
 * check id (`check-<id>`; a GitHub Actions job id is its check-run id), else
 * by name. `undefined` when the check is not a listed GitHub Actions job.
 */
export function failedJobForCheck(check: CiCheckSnapshot, jobs: readonly CiFailedJob[]): CiFailedJob | undefined {
    const index = loadNativeTriggers().failedJobIndexForCheck(checkIn(check), jobsIn(jobs));
    return index === null || index === undefined ? undefined : jobs[index];
}

/** The `ci-failure` monitor fields the evaluator reads and writes. */
export interface CiFailureMonitorState {
    lastSeenChecks: Record<string, string>;
    repairScope?: 'ci' | 'ci-and-conflicts';
    prKey?: string;
    repairStatus?: string;
    conflictAttempts?: Record<string, number>;
    conflictAttemptKey?: string;
    conflictAwaitingHead?: string;
    conflictBlocked?: string;
    conflictNoticeKey?: string;
    conflictSteerKey?: string;
    attemptSha?: string;
    attemptCount?: number;
    attemptNotified?: boolean;
    ciFailureWaitSince?: number;
    infraReruns?: { sha: string; runs: Record<string, number>; note?: string };
}

/** What the owner chat shows for a repair turn instead of the prompt text. */
export interface CiPrAutoFix {
    kind: 'ci' | 'conflict';
    prNumber: string;
    prUrl?: string;
    failingChecks?: number;
}

/** One tick's decision (the trigger manager's `EvaluationOutcome` shape). */
export interface CiFailureEvaluation<E> {
    fire: boolean;
    event: E;
    changed?: boolean;
    autoDisarm?: { status: 'disarmed'; reason: string };
    settled?: { status: 'merged' | 'closed'; prNumber: string };
    actionPrompt?: string;
    repairKind?: 'ci' | 'conflict';
    prAutoFix?: CiPrAutoFix;
    retryLimitReached?: boolean;
    notice?: { key: string; text: string };
    headsUp?: { key: string; text: string };
}

export interface EvaluateCiFailureArgs<E extends CiFailureMonitorState> {
    event: E;
    snapshot: CiPrChecksSnapshot;
    inFlight: boolean;
    manualCi?: boolean;
    now: number;
    /**
     * Fetches the failing checks' log excerpt and classified failed jobs (a
     * string is an excerpt with no job details). A rejection degrades to an
     * excerpt-less prompt; it never blocks the fix.
     */
    fetchLogs?: (failingChecks: CiCheckSnapshot[]) => Promise<string | CiFailureLogs | undefined>;
    /** Re-runs the failed jobs of one completed run; resolves true once the provider accepted it. */
    rerun?: (run: CiRunRef) => Promise<boolean>;
}

function entries<V>(record: Record<string, V> | undefined): { key: string; value: V }[] | undefined {
    return record ? Object.entries(record).map(([key, value]) => ({ key, value })) : undefined;
}

function record<V>(list: readonly { key: string; value: V }[] | null | undefined): Record<string, V> | undefined {
    return list ? Object.fromEntries(list.map(({ key, value }) => [key, value])) : undefined;
}

function stateIn(event: CiFailureMonitorState): Bindings.NativeCiMonitorState {
    return {
        lastSeenChecks: entries(event.lastSeenChecks ?? {}) ?? [],
        repairScope: event.repairScope,
        prKey: event.prKey,
        repairStatus: event.repairStatus,
        conflictAttempts: entries(event.conflictAttempts),
        conflictAttemptKey: event.conflictAttemptKey,
        conflictAwaitingHead: event.conflictAwaitingHead,
        conflictBlocked: event.conflictBlocked,
        conflictNoticeKey: event.conflictNoticeKey,
        conflictSteerKey: event.conflictSteerKey,
        attemptSha: event.attemptSha,
        attemptCount: event.attemptCount,
        attemptNotified: event.attemptNotified,
        ciFailureWaitSince: event.ciFailureWaitSince,
        infraReruns: event.infraReruns
            ? { sha: event.infraReruns.sha, runs: entries(event.infraReruns.runs) ?? [], note: event.infraReruns.note }
            : undefined,
    };
}

function fieldOut(state: Bindings.NativeCiMonitorState, key: string): unknown {
    switch (key) {
        case 'lastSeenChecks': return record(state.lastSeenChecks) ?? {};
        case 'conflictAttempts': return record(state.conflictAttempts);
        case 'infraReruns': {
            const reruns = state.infraReruns;
            if (!reruns) return undefined;
            return { sha: reruns.sha, runs: record(reruns.runs) ?? {}, ...(reruns.note != null ? { note: reruns.note } : {}) };
        }
        default: return orUndefined((state as unknown as Record<string, unknown>)[key]);
    }
}

function snapshotIn(snapshot: CiPrChecksSnapshot): Bindings.NativeCiSnapshot {
    return {
        prStatus: snapshot.prStatus,
        prNumber: String(snapshot.prNumber),
        prUrl: snapshot.prUrl,
        headRef: snapshot.headRef,
        headSha: snapshot.headSha,
        baseSha: snapshot.baseSha,
        baseRef: snapshot.baseRef,
        prKey: snapshot.prKey,
        checksHeadSha: snapshot.checksHeadSha,
        mergeability: snapshot.mergeability
            ? { state: snapshot.mergeability.state, blockedReason: snapshot.mergeability.blockedReason }
            : undefined,
        checks: snapshot.checks.map(checkIn),
    };
}

function keyedOut(value: Bindings.NativeCiKeyedText | null | undefined): { key: string; text: string } | undefined {
    return value ? { key: value.key, text: value.text } : undefined;
}

/**
 * Evaluate one tick of a `ci-failure` monitor against a fetched snapshot:
 * CI failure transitions, the per-head retry cap, the bounded wait for the
 * head's running checks, infra-failure reruns, and (with
 * `repairScope: 'ci-and-conflicts'`) confirmed merge conflicts with their
 * per-PR/head/base budget. Returns state only; the trigger manager persists
 * it. The next event is `{ ...event }` with the fields the evaluation set,
 * in the order it first set them.
 */
export async function evaluateCiFailure<E extends CiFailureMonitorState>(
    args: EvaluateCiFailureArgs<E>,
): Promise<CiFailureEvaluation<E>> {
    const { event, snapshot } = args;
    const native = loadNativeTriggers();
    const input: Bindings.NativeCiEvaluationInput = {
        state: stateIn(event),
        snapshot: snapshotIn(snapshot),
        inFlight: args.inFlight,
        manualCi: args.manualCi === true,
        now: args.now,
        hasLogFetcher: !!args.fetchLogs,
        hasRerunner: !!args.rerun,
        logsFetched: false,
    };
    for (;;) {
        const step = native.evaluateCiFailure(input);
        if (step.kind === 'fetchLogs') {
            const failing = (step.failingChecks ?? []).map(index => snapshot.checks[index]);
            let logs: CiFailureLogs | undefined;
            try {
                const fetched = await args.fetchLogs!(failing);
                logs = typeof fetched === 'string' ? { excerpt: fetched, jobs: [] } : fetched;
            } catch {
                logs = undefined;
            }
            input.logsFetched = true;
            input.logs = logs ? { excerpt: logs.excerpt, jobs: jobsIn(logs.jobs ?? []) } : undefined;
            continue;
        }
        if (step.kind === 'rerun') {
            const results: boolean[] = [];
            for (const run of step.runs ?? []) {
                let ok = false;
                try {
                    ok = await args.rerun!({
                        host: run.host, owner: run.owner, repo: run.repo, runId: run.runId,
                        ...(run.attempt != null ? { attempt: run.attempt } : {}),
                        ...(run.completed != null ? { completed: run.completed } : {}),
                    });
                } catch {
                    ok = false;
                }
                results.push(ok === true);
            }
            input.reruns = results;
            continue;
        }
        const outcome = step.outcome!;
        if (outcome.settled) {
            const status = outcome.settled as 'merged' | 'closed';
            return {
                fire: false,
                event,
                autoDisarm: { status: 'disarmed', reason: `PR ${status}` },
                settled: { status, prNumber: String(snapshot.prNumber) },
            };
        }
        let next = event;
        if (outcome.next) {
            const assigned = { ...event } as Record<string, unknown>;
            for (const key of outcome.next.assigned) assigned[key] = fieldOut(outcome.next.state, key);
            next = assigned as E;
        }
        const fix = outcome.prAutoFix;
        return {
            fire: outcome.fire,
            event: next,
            ...(outcome.changed != null ? { changed: outcome.changed } : {}),
            ...(outcome.repairKind ? { repairKind: outcome.repairKind as 'ci' | 'conflict' } : {}),
            ...(fix ? {
                prAutoFix: {
                    kind: fix.kind as 'ci' | 'conflict',
                    prNumber: fix.prNumber,
                    ...(fix.prUrl != null ? { prUrl: fix.prUrl } : {}),
                    ...(fix.failingChecks != null ? { failingChecks: fix.failingChecks } : {}),
                },
            } : {}),
            ...(outcome.actionPrompt != null ? { actionPrompt: outcome.actionPrompt } : {}),
            ...(outcome.retryLimitReached ? { retryLimitReached: true } : {}),
            ...(outcome.notice ? { notice: keyedOut(outcome.notice) } : {}),
            ...(outcome.headsUp ? { headsUp: keyedOut(outcome.headsUp) } : {}),
        };
    }
}
