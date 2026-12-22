//! N-API bindings for coc's PR auto-repair trigger decisions
//! (`core::triggers`): the `ci-failure` monitor's evaluator, the CI
//! infrastructure classifier, the failure-log excerpt and the texts around
//! the repair prompts. `src/triggers.ts` wraps them.

use coc_native_core::triggers::evaluator::{
    self, CiCheck, CiEvaluationInput, CiEvaluationOutcome, CiEvaluationStep, CiFailedJob,
    CiFailureLogs, CiMergeability, CiMonitorState, CiNextState, CiRunRef, CiSnapshot, InfraReruns,
    KeyedText, PrAutoFix,
};
use coc_native_core::triggers::infra::{self, CiJobFailureEvidence, CiJobStep};
use coc_native_core::triggers::logs::{self, FailedJobInput, GithubActionsRun};
use coc_native_core::triggers::prompt::{self, CiInfraFailedJob, CiInfraPromptMode};
use napi::{Error, Result, Status};
use napi_derive::napi;

// ---------------------------------------------------------------------------
// Infra classifier
// ---------------------------------------------------------------------------

/// One step of a GitHub Actions job.
#[napi(object)]
pub struct NativeCiJobStep {
    pub name: Option<String>,
    pub conclusion: Option<String>,
    pub number: Option<f64>,
}

/// What the classifier looks at for one failed job.
#[napi(object)]
pub struct NativeCiJobFailureEvidence {
    pub steps: Option<Vec<NativeCiJobStep>>,
    pub log: Option<String>,
    pub annotations: Option<Vec<String>>,
}

fn steps_in(steps: Option<Vec<NativeCiJobStep>>) -> Option<Vec<CiJobStep>> {
    steps.map(|steps| {
        steps
            .into_iter()
            .map(|step| CiJobStep { name: step.name, conclusion: step.conclusion })
            .collect()
    })
}

/// The short CI infrastructure reason of a failed job, or undefined for a real failure.
#[napi]
pub fn classify_ci_infra_failure(evidence: NativeCiJobFailureEvidence) -> Option<String> {
    infra::classify_ci_infra_failure(&CiJobFailureEvidence {
        steps: steps_in(evidence.steps),
        log: evidence.log,
        annotations: evidence.annotations,
    })
    .map(str::to_owned)
}

/// The reason of the first known infrastructure signature in `text`.
#[napi]
pub fn match_ci_infra_signature(text: Option<String>) -> Option<String> {
    infra::match_infra_signature(text.as_deref()).map(str::to_owned)
}

/// Whether the job's first failed step ran before its code was checked out.
#[napi]
pub fn ci_failed_before_checkout(steps: Option<Vec<NativeCiJobStep>>) -> bool {
    infra::failed_before_checkout(steps_in(steps).as_deref())
}

// ---------------------------------------------------------------------------
// Failure logs
// ---------------------------------------------------------------------------

/// A GitHub Actions workflow run named by a check URL.
#[napi(object)]
pub struct NativeGithubActionsRun {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub run_id: String,
}

fn run_js(run: GithubActionsRun) -> NativeGithubActionsRun {
    NativeGithubActionsRun { host: run.host, owner: run.owner, repo: run.repo, run_id: run.run_id }
}

#[napi]
pub fn parse_github_actions_run(details_url: Option<String>) -> Option<NativeGithubActionsRun> {
    logs::parse_github_actions_run(details_url.as_deref()).map(run_js)
}

/// The de-duplicated workflow runs the failing checks' `detailsUrl`s name, in order.
#[napi]
pub fn collect_failing_ci_runs(details_urls: Vec<Option<String>>) -> Vec<NativeGithubActionsRun> {
    logs::collect_failing_runs(details_urls.iter().map(Option::as_deref))
        .into_iter()
        .map(run_js)
        .collect()
}

#[napi]
pub fn truncate_to_last_lines(text: String, max_lines: Option<f64>) -> String {
    logs::truncate_to_last_lines(&text, max_lines.unwrap_or(logs::DEFAULT_MAX_LOG_LINES))
}

#[napi]
pub fn job_failure_excerpt(log: String, max_lines: f64) -> String {
    logs::job_failure_excerpt(&log, max_lines)
}

#[napi]
pub fn per_job_line_budget(job_count: f64, max_lines: f64, max_job_lines: f64) -> f64 {
    logs::per_job_line_budget(job_count, max_lines, max_job_lines)
}

/// A failed job as the jobs API lists it, with its (trimmed) log and,
/// when the log is empty, its check-run annotations.
#[napi(object)]
pub struct NativeCiFailedJobLog {
    pub name: String,
    pub run_id: String,
    pub steps: Option<Vec<NativeCiJobStep>>,
    pub log: String,
    pub annotations: Option<Vec<String>>,
}

#[napi(object)]
pub struct NativeCiClassifiedJob {
    pub label: String,
    pub infra_reason: Option<String>,
}

/// Classify a failed job from the failing part of its log and label its excerpt section.
#[napi]
pub fn classify_ci_failed_job(job: NativeCiFailedJobLog) -> NativeCiClassifiedJob {
    let classified = logs::classify_failed_job(&FailedJobInput {
        name: job.name,
        run_id: job.run_id,
        steps: steps_in(job.steps),
        log: job.log,
        annotations: job.annotations,
    });
    NativeCiClassifiedJob {
        label: classified.label,
        infra_reason: classified.infra_reason.map(str::to_owned),
    }
}

#[napi(object)]
pub struct NativeCiExcerptJob {
    pub label: String,
    pub log: String,
}

/// One bounded excerpt section per failed job; undefined when no job has a log.
#[napi]
pub fn build_ci_failure_excerpt(
    jobs: Vec<NativeCiExcerptJob>,
    max_lines: f64,
    max_job_lines: f64,
) -> Option<String> {
    let jobs: Vec<(String, String)> = jobs.into_iter().map(|job| (job.label, job.log)).collect();
    logs::build_failure_excerpt(&jobs, max_lines, max_job_lines)
}

// ---------------------------------------------------------------------------
// Prompt texts
// ---------------------------------------------------------------------------

#[napi(object)]
pub struct NativeConflictGaveUpArgs {
    pub pr_number: String,
    pub reason: String,
    pub head_ref: Option<String>,
    pub base_ref: Option<String>,
}

#[napi]
pub fn build_conflict_gave_up_notice(args: NativeConflictGaveUpArgs) -> String {
    prompt::build_conflict_gave_up_notice(
        &args.pr_number,
        &args.reason,
        args.head_ref.as_deref(),
        args.base_ref.as_deref(),
    )
}

#[napi(object)]
pub struct NativeConflictHeadsUpArgs {
    pub pr_number: String,
    pub head_ref: Option<String>,
    pub base_ref: Option<String>,
    pub head_sha: Option<String>,
    pub base_sha: Option<String>,
}

#[napi]
pub fn build_conflict_heads_up(args: NativeConflictHeadsUpArgs) -> String {
    prompt::build_conflict_heads_up(
        &args.pr_number,
        args.head_ref.as_deref(),
        args.base_ref.as_deref(),
        args.head_sha.as_deref(),
        args.base_sha.as_deref(),
    )
}

#[napi(object)]
pub struct NativeCiInfraFailedJob {
    pub name: String,
    pub reason: String,
}

fn infra_jobs(jobs: Vec<NativeCiInfraFailedJob>) -> Vec<CiInfraFailedJob> {
    jobs.into_iter().map(|job| CiInfraFailedJob { name: job.name, reason: job.reason }).collect()
}

/// `mode` is `mixed`, `rerun-unavailable` or `already-rerun`.
#[napi]
pub fn build_ci_infra_section(
    pr_number: String,
    mode: String,
    jobs: Vec<NativeCiInfraFailedJob>,
) -> Result<String> {
    let mode = CiInfraPromptMode::parse(&mode).ok_or_else(|| {
        Error::new(Status::InvalidArg, format!("Unknown CI infra prompt mode: {mode}"))
    })?;
    Ok(prompt::build_ci_infra_section(&pr_number, mode, &infra_jobs(jobs)))
}

#[napi]
pub fn with_ci_infra_section(prompt_text: String, section: String) -> String {
    prompt::with_ci_infra_section(&prompt_text, &section)
}

#[napi]
pub fn build_infra_rerun_note(jobs: Vec<NativeCiInfraFailedJob>) -> String {
    prompt::build_infra_rerun_note(&infra_jobs(jobs))
}

// ---------------------------------------------------------------------------
// Evaluator
// ---------------------------------------------------------------------------

#[napi(object)]
pub struct NativeCiCheck {
    pub id: String,
    pub name: String,
    pub status: String,
    pub details_url: Option<String>,
}

#[napi(object)]
pub struct NativeCiMergeability {
    pub state: String,
    pub blocked_reason: Option<String>,
}

#[napi(object)]
pub struct NativeCiSnapshot {
    pub pr_status: String,
    pub pr_number: String,
    pub pr_url: Option<String>,
    pub head_ref: Option<String>,
    pub head_sha: Option<String>,
    pub base_sha: Option<String>,
    pub base_ref: Option<String>,
    pub pr_key: Option<String>,
    pub checks_head_sha: Option<String>,
    pub mergeability: Option<NativeCiMergeability>,
    pub checks: Vec<NativeCiCheck>,
}

#[napi(object)]
pub struct NativeCiStatusEntry {
    pub key: String,
    pub value: String,
}

#[napi(object)]
pub struct NativeCiCountEntry {
    pub key: String,
    pub value: f64,
}

#[napi(object)]
pub struct NativeCiInfraReruns {
    pub sha: String,
    pub runs: Vec<NativeCiCountEntry>,
    pub note: Option<String>,
}

/// The monitor fields the evaluator reads and writes; records are entry lists.
#[napi(object)]
pub struct NativeCiMonitorState {
    pub last_seen_checks: Vec<NativeCiStatusEntry>,
    pub repair_scope: Option<String>,
    pub pr_key: Option<String>,
    pub repair_status: Option<String>,
    pub conflict_attempts: Option<Vec<NativeCiCountEntry>>,
    pub conflict_attempt_key: Option<String>,
    pub conflict_awaiting_head: Option<String>,
    pub conflict_blocked: Option<String>,
    pub conflict_notice_key: Option<String>,
    pub conflict_steer_key: Option<String>,
    pub attempt_sha: Option<String>,
    pub attempt_count: Option<f64>,
    pub attempt_notified: Option<bool>,
    pub ci_failure_wait_since: Option<f64>,
    pub infra_reruns: Option<NativeCiInfraReruns>,
}

#[napi(object)]
pub struct NativeCiRunRef {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub run_id: String,
    pub attempt: Option<f64>,
    pub completed: Option<bool>,
}

#[napi(object)]
pub struct NativeCiFailedJob {
    pub name: String,
    pub job_id: Option<String>,
    pub run: NativeCiRunRef,
    pub infra_reason: Option<String>,
}

#[napi(object)]
pub struct NativeCiFailureLogs {
    pub excerpt: Option<String>,
    pub jobs: Vec<NativeCiFailedJob>,
}

#[napi(object)]
pub struct NativeCiEvaluationInput {
    pub state: NativeCiMonitorState,
    pub snapshot: NativeCiSnapshot,
    pub in_flight: bool,
    pub manual_ci: bool,
    pub now: f64,
    pub has_log_fetcher: bool,
    pub has_rerunner: bool,
    /// The log fetcher answered (`logs` is what it found, if anything).
    pub logs_fetched: bool,
    pub logs: Option<NativeCiFailureLogs>,
    /// Whether each requested run was re-run, in request order.
    pub reruns: Option<Vec<bool>>,
}

#[napi(object)]
pub struct NativeCiNextState {
    /// The event keys assigned, in first-assignment order.
    pub assigned: Vec<String>,
    pub state: NativeCiMonitorState,
}

#[napi(object)]
pub struct NativeCiKeyedText {
    pub key: String,
    pub text: String,
}

#[napi(object)]
pub struct NativeCiPrAutoFix {
    pub kind: String,
    pub pr_number: String,
    pub pr_url: Option<String>,
    pub failing_checks: Option<u32>,
}

#[napi(object)]
pub struct NativeCiEvaluationOutcome {
    pub fire: bool,
    pub next: Option<NativeCiNextState>,
    pub changed: Option<bool>,
    /// `merged` or `closed`: disarm.
    pub settled: Option<String>,
    pub action_prompt: Option<String>,
    pub repair_kind: Option<String>,
    pub pr_auto_fix: Option<NativeCiPrAutoFix>,
    pub retry_limit_reached: bool,
    pub notice: Option<NativeCiKeyedText>,
    pub heads_up: Option<NativeCiKeyedText>,
}

/// `outcome`, or a request: `fetchLogs` (indexes of the failing checks) or
/// `rerun` (the runs to re-run, in order).
#[napi(object)]
pub struct NativeCiEvaluationStep {
    pub kind: String,
    pub outcome: Option<NativeCiEvaluationOutcome>,
    pub failing_checks: Option<Vec<u32>>,
    pub runs: Option<Vec<NativeCiRunRef>>,
}

fn status_entries(entries: Vec<NativeCiStatusEntry>) -> Vec<(String, String)> {
    entries.into_iter().map(|entry| (entry.key, entry.value)).collect()
}

fn count_entries(entries: Vec<NativeCiCountEntry>) -> Vec<(String, f64)> {
    entries.into_iter().map(|entry| (entry.key, entry.value)).collect()
}

fn state_in(state: NativeCiMonitorState) -> CiMonitorState {
    CiMonitorState {
        last_seen_checks: status_entries(state.last_seen_checks),
        repair_scope: state.repair_scope,
        pr_key: state.pr_key,
        repair_status: state.repair_status,
        conflict_attempts: state.conflict_attempts.map(count_entries),
        conflict_attempt_key: state.conflict_attempt_key,
        conflict_awaiting_head: state.conflict_awaiting_head,
        conflict_blocked: state.conflict_blocked,
        conflict_notice_key: state.conflict_notice_key,
        conflict_steer_key: state.conflict_steer_key,
        attempt_sha: state.attempt_sha,
        attempt_count: state.attempt_count,
        attempt_notified: state.attempt_notified,
        ci_failure_wait_since: state.ci_failure_wait_since,
        infra_reruns: state.infra_reruns.map(|reruns| InfraReruns {
            sha: reruns.sha,
            runs: count_entries(reruns.runs),
            note: reruns.note,
        }),
    }
}

fn state_out(state: CiMonitorState) -> NativeCiMonitorState {
    let counts = |entries: Vec<(String, f64)>| {
        entries.into_iter().map(|(key, value)| NativeCiCountEntry { key, value }).collect()
    };
    NativeCiMonitorState {
        last_seen_checks: state
            .last_seen_checks
            .into_iter()
            .map(|(key, value)| NativeCiStatusEntry { key, value })
            .collect(),
        repair_scope: state.repair_scope,
        pr_key: state.pr_key,
        repair_status: state.repair_status,
        conflict_attempts: state.conflict_attempts.map(counts),
        conflict_attempt_key: state.conflict_attempt_key,
        conflict_awaiting_head: state.conflict_awaiting_head,
        conflict_blocked: state.conflict_blocked,
        conflict_notice_key: state.conflict_notice_key,
        conflict_steer_key: state.conflict_steer_key,
        attempt_sha: state.attempt_sha,
        attempt_count: state.attempt_count,
        attempt_notified: state.attempt_notified,
        ci_failure_wait_since: state.ci_failure_wait_since,
        infra_reruns: state.infra_reruns.map(|reruns| NativeCiInfraReruns {
            sha: reruns.sha,
            runs: counts(reruns.runs),
            note: reruns.note,
        }),
    }
}

fn run_in(run: NativeCiRunRef) -> CiRunRef {
    CiRunRef {
        host: run.host,
        owner: run.owner,
        repo: run.repo,
        run_id: run.run_id,
        attempt: run.attempt,
        completed: run.completed,
    }
}

fn run_out(run: CiRunRef) -> NativeCiRunRef {
    NativeCiRunRef {
        host: run.host,
        owner: run.owner,
        repo: run.repo,
        run_id: run.run_id,
        attempt: run.attempt,
        completed: run.completed,
    }
}

fn check_in(check: NativeCiCheck) -> CiCheck {
    CiCheck { id: check.id, name: check.name, status: check.status, details_url: check.details_url }
}

fn failed_jobs_in(jobs: Vec<NativeCiFailedJob>) -> Vec<CiFailedJob> {
    jobs.into_iter()
        .map(|job| CiFailedJob {
            name: job.name,
            job_id: job.job_id,
            run: run_in(job.run),
            infra_reason: job.infra_reason,
        })
        .collect()
}

fn keyed(text: KeyedText) -> NativeCiKeyedText {
    NativeCiKeyedText { key: text.key, text: text.text }
}

fn next_out(next: CiNextState) -> NativeCiNextState {
    NativeCiNextState {
        assigned: next.assigned.iter().map(|field| field.key().to_owned()).collect(),
        state: state_out(next.state),
    }
}

fn auto_fix_out(fix: PrAutoFix) -> NativeCiPrAutoFix {
    NativeCiPrAutoFix {
        kind: fix.kind.to_owned(),
        pr_number: fix.pr_number,
        pr_url: fix.pr_url,
        failing_checks: fix.failing_checks.map(|count| count as u32),
    }
}

fn outcome_out(outcome: CiEvaluationOutcome) -> NativeCiEvaluationOutcome {
    NativeCiEvaluationOutcome {
        fire: outcome.fire,
        next: outcome.next.map(next_out),
        changed: outcome.changed,
        settled: outcome.settled,
        action_prompt: outcome.action_prompt,
        repair_kind: outcome.repair_kind.map(str::to_owned),
        pr_auto_fix: outcome.pr_auto_fix.map(auto_fix_out),
        retry_limit_reached: outcome.retry_limit_reached,
        notice: outcome.notice.map(keyed),
        heads_up: outcome.heads_up.map(keyed),
    }
}

/// Evaluate one tick of a `ci-failure` monitor: the decision, or the one
/// fact it needs first (see `core::triggers::evaluator`).
#[napi]
pub fn evaluate_ci_failure(input: NativeCiEvaluationInput) -> NativeCiEvaluationStep {
    let snapshot = input.snapshot;
    let core_input = CiEvaluationInput {
        state: state_in(input.state),
        snapshot: CiSnapshot {
            pr_status: snapshot.pr_status,
            pr_number: snapshot.pr_number,
            pr_url: snapshot.pr_url,
            head_ref: snapshot.head_ref,
            head_sha: snapshot.head_sha,
            base_sha: snapshot.base_sha,
            base_ref: snapshot.base_ref,
            pr_key: snapshot.pr_key,
            checks_head_sha: snapshot.checks_head_sha,
            mergeability: snapshot
                .mergeability
                .map(|m| CiMergeability { state: m.state, blocked_reason: m.blocked_reason }),
            checks: snapshot.checks.into_iter().map(check_in).collect(),
        },
        in_flight: input.in_flight,
        manual_ci: input.manual_ci,
        now: input.now,
        has_log_fetcher: input.has_log_fetcher,
        has_rerunner: input.has_rerunner,
        logs: input.logs_fetched.then(|| {
            input.logs.map(|logs| CiFailureLogs {
                excerpt: logs.excerpt,
                jobs: failed_jobs_in(logs.jobs),
            })
        }),
        reruns: input.reruns,
    };
    match evaluator::evaluate_ci_failure(&core_input) {
        CiEvaluationStep::Outcome(outcome) => NativeCiEvaluationStep {
            kind: "outcome".into(),
            outcome: Some(outcome_out(*outcome)),
            failing_checks: None,
            runs: None,
        },
        CiEvaluationStep::FetchLogs(indexes) => NativeCiEvaluationStep {
            kind: "fetchLogs".into(),
            outcome: None,
            failing_checks: Some(indexes.into_iter().map(|index| index as u32).collect()),
            runs: None,
        },
        CiEvaluationStep::Rerun(runs) => NativeCiEvaluationStep {
            kind: "rerun".into(),
            outcome: None,
            failing_checks: None,
            runs: Some(runs.into_iter().map(run_out).collect()),
        },
    }
}

/// Stable key of a workflow run across attempts.
#[napi]
pub fn ci_run_key(run: NativeGithubActionsRun) -> String {
    evaluator::ci_run_key(&CiRunRef {
        host: run.host,
        owner: run.owner,
        repo: run.repo,
        run_id: run.run_id,
        attempt: None,
        completed: None,
    })
}

/// The index in `jobs` of the failed job behind a failing check, if any.
#[napi]
pub fn failed_job_index_for_check(
    check: NativeCiCheck,
    jobs: Vec<NativeCiFailedJob>,
) -> Option<u32> {
    let jobs = failed_jobs_in(jobs);
    let found = evaluator::failed_job_for_check(&check_in(check), &jobs)?;
    jobs.iter().position(|job| std::ptr::eq(job, found)).map(|index| index as u32)
}
