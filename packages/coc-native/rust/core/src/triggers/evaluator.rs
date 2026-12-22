//! The decisions of the `ci-failure` condition monitor: one owner-routed
//! monitor for CI transitions and explicitly authorized merge conflicts.
//!
//! [`evaluate_ci_failure`] is pure. It either decides the tick's outcome or
//! asks for one more fact first — the failing jobs' logs, or the results of
//! re-running infra-failed runs — and the caller (TypeScript, which owns the
//! provider calls) answers and evaluates again with the same input plus the
//! answer. Every answer only adds facts, so a repeat evaluation retraces the
//! same path up to the new decision.
//!
//! The next monitor state is returned as an ordered patch: the fields the
//! evaluation assigned, in the order the TypeScript evaluator first
//! assigned them, so `Object.assign({ ...event }, patch)` rebuilds its exact
//! object (key order included).

use serde_json::{json, Value};

use super::prompt::{
    build_ci_infra_section, build_conflict_gave_up_notice, build_conflict_heads_up,
    build_infra_rerun_note, with_ci_infra_section, CiInfraFailedJob, CiInfraPromptMode,
};

/// Fixes fired per head SHA before the monitor stops and notifies once.
pub const MAX_CI_FIX_ATTEMPTS: f64 = 10.0;
/// Longest a new failure waits for the head's other running checks.
pub const CI_FAILURE_SETTLE_MAX_WAIT_MS: f64 = 20.0 * 60_000.0;
/// Infra reruns CoC does itself per head.
pub const MAX_INFRA_RERUNS_PER_HEAD: usize = 2;
/// Conflict repairs per PR/head/base.
pub const MAX_CONFLICT_FIX_ATTEMPTS: f64 = 10.0;
/// Conflict repairs across all heads of a PR.
pub const MAX_CONFLICT_FIX_TOTAL: f64 = 10.0;

/// One check of the polled head.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CiCheck {
    pub id: String,
    pub name: String,
    pub status: String,
    pub details_url: Option<String>,
}

/// Provider mergeability of the PR.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CiMergeability {
    /// `mergeable`, `conflicting`, `unknown` or `blocked`.
    pub state: String,
    pub blocked_reason: Option<String>,
}

/// A single poll's view of the PR and its checks.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CiSnapshot {
    /// `open`, `closed`, `merged` or `draft`.
    pub pr_status: String,
    /// `String(prNumber)`.
    pub pr_number: String,
    pub pr_url: Option<String>,
    pub head_ref: Option<String>,
    pub head_sha: Option<String>,
    pub base_sha: Option<String>,
    pub base_ref: Option<String>,
    pub pr_key: Option<String>,
    pub checks_head_sha: Option<String>,
    pub mergeability: Option<CiMergeability>,
    pub checks: Vec<CiCheck>,
}

/// Workflow runs CoC re-ran itself for one head.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct InfraReruns {
    pub sha: String,
    /// Run key → re-run attempt, in insertion order.
    pub runs: Vec<(String, f64)>,
    pub note: Option<String>,
}

/// The monitor state fields the evaluator reads and writes (the rest of the
/// event passes through untouched).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CiMonitorState {
    /// Check id → last-seen status, in insertion order.
    pub last_seen_checks: Vec<(String, String)>,
    pub repair_scope: Option<String>,
    pub pr_key: Option<String>,
    pub repair_status: Option<String>,
    pub conflict_attempts: Option<Vec<(String, f64)>>,
    pub conflict_attempt_key: Option<String>,
    pub conflict_awaiting_head: Option<String>,
    pub conflict_blocked: Option<String>,
    pub conflict_notice_key: Option<String>,
    pub conflict_steer_key: Option<String>,
    pub attempt_sha: Option<String>,
    pub attempt_count: Option<f64>,
    pub attempt_notified: Option<bool>,
    pub ci_failure_wait_since: Option<f64>,
    pub infra_reruns: Option<InfraReruns>,
}

/// A GitHub Actions workflow run of a failed job.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CiRunRef {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub run_id: String,
    pub attempt: Option<f64>,
    pub completed: Option<bool>,
}

/// A failed CI job and, when it is one, its infrastructure failure reason.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CiFailedJob {
    pub name: String,
    pub job_id: Option<String>,
    pub run: CiRunRef,
    pub infra_reason: Option<String>,
}

/// What the log fetcher returned (`None` excerpt and no jobs for a plain miss).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CiFailureLogs {
    pub excerpt: Option<String>,
    pub jobs: Vec<CiFailedJob>,
}

/// Everything one evaluation looks at.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CiEvaluationInput {
    pub state: CiMonitorState,
    pub snapshot: CiSnapshot,
    pub in_flight: bool,
    pub manual_ci: bool,
    pub now: f64,
    pub has_log_fetcher: bool,
    pub has_rerunner: bool,
    /// The answer to [`CiEvaluationStep::FetchLogs`]: `Some(None)` when the
    /// fetcher found nothing or failed.
    pub logs: Option<Option<CiFailureLogs>>,
    /// The answer to [`CiEvaluationStep::Rerun`]: whether each run was re-run.
    pub reruns: Option<Vec<bool>>,
}

/// A field of the monitor state the evaluation assigned.
#[derive(Clone, Debug, PartialEq)]
pub enum CiStateField {
    LastSeenChecks,
    AttemptSha,
    AttemptCount,
    AttemptNotified,
    CiFailureWaitSince,
    InfraReruns,
    PrKey,
    RepairStatus,
    ConflictAttemptKey,
    ConflictAttempts,
    ConflictAwaitingHead,
    ConflictBlocked,
    ConflictSteerKey,
}

impl CiStateField {
    /// The TypeScript event key.
    pub fn key(&self) -> &'static str {
        match self {
            Self::LastSeenChecks => "lastSeenChecks",
            Self::AttemptSha => "attemptSha",
            Self::AttemptCount => "attemptCount",
            Self::AttemptNotified => "attemptNotified",
            Self::CiFailureWaitSince => "ciFailureWaitSince",
            Self::InfraReruns => "infraReruns",
            Self::PrKey => "prKey",
            Self::RepairStatus => "repairStatus",
            Self::ConflictAttemptKey => "conflictAttemptKey",
            Self::ConflictAttempts => "conflictAttempts",
            Self::ConflictAwaitingHead => "conflictAwaitingHead",
            Self::ConflictBlocked => "conflictBlocked",
            Self::ConflictSteerKey => "conflictSteerKey",
        }
    }
}

/// The next monitor state: the assigned fields in first-assignment order,
/// with their values in `state` (`None` assigns `undefined`).
#[derive(Clone, Debug, PartialEq)]
pub struct CiNextState {
    pub assigned: Vec<CiStateField>,
    pub state: CiMonitorState,
}

impl CiNextState {
    fn touch(&mut self, field: CiStateField) {
        if !self.assigned.contains(&field) {
            self.assigned.push(field);
        }
    }
    fn set_status(&mut self, status: impl Into<String>) {
        self.state.repair_status = Some(status.into());
        self.touch(CiStateField::RepairStatus);
    }
    fn set_last_seen(&mut self, checks: Vec<(String, String)>) {
        self.state.last_seen_checks = checks;
        self.touch(CiStateField::LastSeenChecks);
    }
}

/// A one-time text for the owner thread.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct KeyedText {
    pub key: String,
    pub text: String,
}

/// What the owner chat shows for a repair turn instead of the prompt.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PrAutoFix {
    /// `ci` or `conflict`.
    pub kind: &'static str,
    pub pr_number: String,
    pub pr_url: Option<String>,
    pub failing_checks: Option<usize>,
}

/// The decision of one tick.
#[derive(Clone, Debug, PartialEq)]
pub struct CiEvaluationOutcome {
    pub fire: bool,
    /// `None` keeps the event as it was.
    pub next: Option<CiNextState>,
    /// `previous.repairStatus !== next.repairStatus` (no-fire outcomes only).
    pub changed: Option<bool>,
    /// The PR is merged or closed: disarm with `PR <status>`.
    pub settled: Option<String>,
    pub action_prompt: Option<String>,
    /// `ci` or `conflict`.
    pub repair_kind: Option<&'static str>,
    pub pr_auto_fix: Option<PrAutoFix>,
    pub retry_limit_reached: bool,
    pub notice: Option<KeyedText>,
    pub heads_up: Option<KeyedText>,
}

impl CiEvaluationOutcome {
    fn new(fire: bool, next: Option<CiNextState>) -> Self {
        Self {
            fire,
            next,
            changed: None,
            settled: None,
            action_prompt: None,
            repair_kind: None,
            pr_auto_fix: None,
            retry_limit_reached: false,
            notice: None,
            heads_up: None,
        }
    }
}

/// An evaluation's result: a decision, or the one fact it needs first.
#[derive(Clone, Debug, PartialEq)]
pub enum CiEvaluationStep {
    Outcome(Box<CiEvaluationOutcome>),
    /// Fetch the logs of these failing checks (indexes into `snapshot.checks`).
    FetchLogs(Vec<usize>),
    /// Re-run the failed jobs of each run, in order.
    Rerun(Vec<CiRunRef>),
}

/// Stable key of a workflow run across attempts.
pub fn ci_run_key(run: &CiRunRef) -> String {
    format!("{}/{}/{}/{}", run.host, run.owner, run.repo, run.run_id).to_lowercase()
}

fn ascii_digits_after<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    let rest = text.strip_prefix(prefix)?;
    let end = rest.bytes().position(|b| !b.is_ascii_digit()).unwrap_or(rest.len());
    (end > 0).then(|| &rest[..end])
}

/// The job id in `/actions/runs/<digits>/job/<digits>` (first match).
fn job_id_in_url(url: &str) -> Option<&str> {
    let mut search = 0;
    while let Some(found) = url[search..].find("/actions/runs/") {
        let start = search + found;
        let after = &url[start + "/actions/runs/".len()..];
        let run_end = after.bytes().position(|b| !b.is_ascii_digit()).unwrap_or(after.len());
        if run_end > 0 {
            if let Some(job) = ascii_digits_after(&after[run_end..], "/job/") {
                return Some(job);
            }
        }
        search = start + 1;
    }
    None
}

/// The failed job behind a failing check: by the job id in its details URL
/// or check id (`check-<id>`), else by name.
pub fn failed_job_for_check<'a>(
    check: &CiCheck,
    jobs: &'a [CiFailedJob],
) -> Option<&'a CiFailedJob> {
    let job_id = check.details_url.as_deref().and_then(job_id_in_url).or_else(|| {
        ascii_digits_after(&check.id, "check-").filter(|digits| digits.len() == check.id.len() - 6)
    });
    job_id
        .and_then(|id| jobs.iter().find(|job| job.job_id.as_deref() == Some(id)))
        .or_else(|| jobs.iter().find(|job| job.name == check.name))
}

fn record_get<'a, V>(record: &'a [(String, V)], key: &str) -> Option<&'a V> {
    record.iter().find(|(k, _)| k == key).map(|(_, v)| v)
}

fn record_set<V>(record: &mut Vec<(String, V)>, key: &str, value: V) {
    match record.iter_mut().find(|(k, _)| k == key) {
        Some(entry) => entry.1 = value,
        None => record.push((key.to_owned(), value)),
    }
}

fn is_pending(status: &str) -> bool {
    status == "pending" || status == "running"
}

fn pr_auto_fix(
    snapshot: &CiSnapshot,
    kind: &'static str,
    failing_checks: Option<usize>,
) -> PrAutoFix {
    let pr_url = snapshot.pr_url.as_ref().filter(|url| {
        let lower = url.get(..8).unwrap_or(url).to_ascii_lowercase();
        lower.starts_with("http://") || lower.starts_with("https://")
    });
    PrAutoFix {
        kind,
        pr_number: snapshot.pr_number.clone(),
        pr_url: pr_url.cloned(),
        failing_checks,
    }
}

fn no_fire(previous: &CiMonitorState, next: CiNextState) -> CiEvaluationOutcome {
    let changed = previous.repair_status != next.state.repair_status;
    let mut outcome = CiEvaluationOutcome::new(false, Some(next));
    outcome.changed = Some(changed);
    outcome
}

fn give_up(
    previous: &CiMonitorState,
    next: CiNextState,
    key: &str,
    snapshot: &CiSnapshot,
) -> CiEvaluationOutcome {
    let reason = next.state.repair_status.clone().unwrap_or_else(|| "human action required".into());
    let mut outcome = no_fire(previous, next);
    if previous.conflict_notice_key.as_deref() != Some(key) {
        outcome.notice = Some(KeyedText {
            key: key.to_owned(),
            text: build_conflict_gave_up_notice(
                &snapshot.pr_number,
                &reason,
                snapshot.head_ref.as_deref(),
                snapshot.base_ref.as_deref(),
            ),
        });
    }
    outcome
}

fn decided(outcome: CiEvaluationOutcome) -> CiEvaluationStep {
    CiEvaluationStep::Outcome(Box::new(outcome))
}

fn utf16_text(value: &Value) -> String {
    let units: Vec<u16> = value
        .as_array()
        .map(|units| {
            units.iter().filter_map(|unit| unit.as_u64().map(|unit| unit as u16)).collect()
        })
        .unwrap_or_default();
    String::from_utf16_lossy(&units)
}

fn prompt_helper(operation: &str, args: Value) -> String {
    let result = crate::shared_helpers::call(operation, &json!({ "args": args }))
        .expect("repair prompt helper");
    utf16_text(&result)
}

fn check_json(check: &CiCheck, name: &str) -> Value {
    let mut value = json!({ "id": check.id, "name": name, "status": check.status });
    if let Some(url) = &check.details_url {
        value["detailsUrl"] = json!(url);
    }
    value
}

/// Evaluate one tick of a `ci-failure` monitor (see the module docs).
pub fn evaluate_ci_failure(input: &CiEvaluationInput) -> CiEvaluationStep {
    let event = &input.state;
    let snapshot = &input.snapshot;
    let manual_ci = input.manual_ci;

    // Merged/closed PRs disarm; `draft` and `open` keep polling.
    if snapshot.pr_status == "merged" || snapshot.pr_status == "closed" {
        let mut outcome = CiEvaluationOutcome::new(false, None);
        outcome.settled = Some(snapshot.pr_status.clone());
        return decided(outcome);
    }

    let no_head = snapshot.head_sha.as_deref().is_none_or(str::is_empty);
    let same_head_or_unknown = event.attempt_sha == snapshot.head_sha || no_head;
    let mut next_last_seen: Vec<(String, String)> = Vec::new();
    let mut newly_failing = 0usize;
    for check in &snapshot.checks {
        record_set(&mut next_last_seen, &check.id, check.status.clone());
        let previous = if same_head_or_unknown {
            record_get(&event.last_seen_checks, &check.id)
        } else {
            None
        };
        if check.status == "failure"
            && (previous.map(String::as_str) != Some("failure") || manual_ci)
        {
            newly_failing += 1;
        }
    }

    // The retry counter is keyed to the current head; an absent SHA keys to ''.
    let sha_key = snapshot.head_sha.clone().unwrap_or_default();
    let same_sha = event.attempt_sha.as_deref() == Some(sha_key.as_str());
    let attempt_count = if same_sha { event.attempt_count.unwrap_or(0.0) } else { 0.0 };
    let attempt_notified = if same_sha { event.attempt_notified.unwrap_or(false) } else { false };
    let prior_checks =
        if same_sha || no_head { event.last_seen_checks.clone() } else { Vec::new() };

    let mut next = CiNextState { assigned: Vec::new(), state: event.clone() };
    next.set_last_seen(next_last_seen);
    next.state.attempt_sha = Some(sha_key.clone());
    next.touch(CiStateField::AttemptSha);
    next.state.attempt_count = Some(attempt_count);
    next.touch(CiStateField::AttemptCount);
    next.state.attempt_notified = Some(attempt_notified);
    next.touch(CiStateField::AttemptNotified);
    next.state.ci_failure_wait_since = None;
    next.touch(CiStateField::CiFailureWaitSince);
    next.state.infra_reruns = event.infra_reruns.clone().filter(|reruns| reruns.sha == sha_key);
    next.touch(CiStateField::InfraReruns);
    if let Some(pr_key) = snapshot.pr_key.as_ref().filter(|key| !key.is_empty()) {
        next.state.pr_key = Some(pr_key.clone());
        next.touch(CiStateField::PrKey);
    }

    let mergeability = snapshot.mergeability.as_ref().map(|m| m.state.as_str());
    let expanded = event.repair_scope.as_deref() == Some("ci-and-conflicts");
    if !expanded && mergeability == Some("conflicting") {
        next.set_status("Merge conflict requires explicit conflict repair authorization");
    }
    if expanded {
        if let (Some(old), Some(new)) = (
            event.pr_key.as_ref().filter(|key| !key.is_empty()),
            snapshot.pr_key.as_ref().filter(|key| !key.is_empty()),
        ) {
            if old != new {
                next.state.pr_key = event.pr_key.clone();
                next.touch(CiStateField::PrKey);
                next.set_status("PR identity changed; reauthorize in the owner chat");
                return decided(no_fire(event, next));
            }
        }
        // Provider policy/approval blockers are display state, never a repair instruction.
        let policy = (mergeability == Some("blocked")).then(|| {
            snapshot
                .mergeability
                .as_ref()
                .and_then(|m| m.blocked_reason.clone())
                .unwrap_or_else(|| "Waiting for provider approvals or policies".into())
        });
        let status =
            policy.unwrap_or_else(|| {
                if mergeability == Some("unknown") || mergeability.is_none() {
                    "Waiting for provider mergeability".into()
                } else if snapshot.checks_head_sha != snapshot.head_sha
                    || snapshot.head_sha.as_deref().is_none_or(str::is_empty)
                    || snapshot.checks.is_empty()
                {
                    "Waiting for fresh current-head CI".into()
                } else if snapshot.checks.iter().any(|c| {
                    c.status == "pending" || c.status == "running" || c.status == "unknown"
                }) {
                    match next
                        .state
                        .infra_reruns
                        .as_ref()
                        .and_then(|r| r.note.as_ref())
                        .filter(|n| !n.is_empty())
                    {
                        Some(note) => format!("{note}; waiting for CI"),
                        None => "Waiting for current-head CI".into(),
                    }
                } else {
                    "Monitoring; provider merge policies still apply".into()
                }
            });
        next.set_status(status);
        if mergeability == Some("conflicting") && !manual_ci {
            let present = |value: &Option<String>| value.as_deref().is_some_and(|v| !v.is_empty());
            if !present(&snapshot.pr_key)
                || !present(&snapshot.head_sha)
                || !present(&snapshot.base_sha)
                || !present(&snapshot.head_ref)
            {
                next.set_status(
                    "Conflict blocked: provider identity, branch or commit snapshot unavailable",
                );
                return decided(no_fire(event, next));
            }
            let head_sha = snapshot.head_sha.clone().unwrap_or_default();
            let key = serde_json::to_string(&[
                snapshot.pr_key.as_deref().unwrap_or_default(),
                head_sha.as_str(),
                snapshot.base_sha.as_deref().unwrap_or_default(),
            ])
            .expect("conflict key");
            let attempts = event.conflict_attempts.clone().unwrap_or_default();
            let count = record_get(&attempts, &key).copied().unwrap_or(0.0);
            let total: f64 = attempts.iter().map(|(_, value)| value).sum();
            next.state.conflict_attempt_key = Some(key.clone());
            next.touch(CiStateField::ConflictAttemptKey);
            // A conflict the owner thread has not been told about yet.
            let heads_up =
                (event.conflict_steer_key.as_deref() != Some(key.as_str())).then(|| KeyedText {
                    key: key.clone(),
                    text: build_conflict_heads_up(
                        &snapshot.pr_number,
                        snapshot.head_ref.as_deref(),
                        snapshot.base_ref.as_deref(),
                        snapshot.head_sha.as_deref(),
                        snapshot.base_sha.as_deref(),
                    ),
                });
            if input.in_flight {
                next.set_last_seen(prior_checks);
                next.set_status("Repair in flight; waiting for its new head");
                let mut outcome = no_fire(event, next);
                outcome.heads_up = heads_up;
                return decided(outcome);
            }
            let same_key = event.conflict_attempt_key.as_deref() == Some(key.as_str());
            if let Some(blocked) =
                event.conflict_blocked.as_ref().filter(|b| !b.is_empty() && same_key)
            {
                next.set_status(blocked.clone());
                return decided(give_up(event, next, &key, snapshot));
            }
            if event.conflict_awaiting_head == snapshot.head_sha && same_key {
                let blocked = "Conflict repair produced no new head or an ambiguous resolution; human action required";
                next.state.conflict_blocked = Some(blocked.into());
                next.touch(CiStateField::ConflictBlocked);
                next.set_status(blocked);
                return decided(give_up(event, next, &key, snapshot));
            }
            if count >= MAX_CONFLICT_FIX_ATTEMPTS || total >= MAX_CONFLICT_FIX_TOTAL {
                next.set_status("Conflict repair retry budget exhausted; human action required");
                return decided(give_up(event, next, &key, snapshot));
            }
            let mut attempts = attempts;
            record_set(&mut attempts, &key, count + 1.0);
            next.state.conflict_attempts = Some(attempts);
            next.touch(CiStateField::ConflictAttempts);
            next.state.conflict_awaiting_head = snapshot.head_sha.clone();
            next.touch(CiStateField::ConflictAwaitingHead);
            next.state.conflict_blocked = None;
            next.touch(CiStateField::ConflictBlocked);
            // The repair request itself tells the thread about this conflict.
            next.state.conflict_steer_key = Some(key.clone());
            next.touch(CiStateField::ConflictSteerKey);
            next.set_status("Repairing confirmed merge conflict");
            let prompt = prompt_helper(
                "buildConflictRepairPrompt",
                json!([{
                    "prNumber": snapshot.pr_number,
                    "prKey": snapshot.pr_key,
                    "headRef": snapshot.head_ref,
                    "headSha": snapshot.head_sha,
                    "baseSha": snapshot.base_sha,
                    "baseRef": snapshot.base_ref,
                }]),
            );
            let mut outcome = CiEvaluationOutcome::new(true, Some(next));
            outcome.repair_kind = Some("conflict");
            outcome.heads_up = heads_up;
            outcome.pr_auto_fix = Some(pr_auto_fix(snapshot, "conflict", None));
            outcome.action_prompt = Some(prompt);
            return decided(outcome);
        }
        if !manual_ci && (mergeability == Some("unknown") || mergeability.is_none()) {
            next.set_last_seen(prior_checks);
            return decided(no_fire(event, next));
        }
    }

    // Never treat a changed head's old failure/green snapshot as actionable.
    if snapshot.checks_head_sha.is_some() && snapshot.checks_head_sha != snapshot.head_sha {
        next.set_status("Waiting for fresh current-head CI");
        next.set_last_seen(prior_checks);
        return decided(no_fire(event, next));
    }
    if newly_failing == 0 {
        return decided(no_fire(event, next));
    }

    // A failing transition is pending. Enforce the per-SHA retry cap.
    if attempt_count >= MAX_CI_FIX_ATTEMPTS {
        next.set_status("CI repair retry budget exhausted for this head; human action required");
        if attempt_notified {
            return decided(CiEvaluationOutcome::new(false, Some(next)));
        }
        next.state.attempt_notified = Some(true);
        let mut outcome = CiEvaluationOutcome::new(false, Some(next));
        outcome.retry_limit_reached = true;
        return decided(outcome);
    }

    // Wait (bounded) for the head's other running checks so one repair turn
    // sees every failure.
    let pending: Vec<&CiCheck> = snapshot.checks.iter().filter(|c| is_pending(&c.status)).collect();
    if !pending.is_empty() && !manual_ci {
        let wait_since = match (same_sha, event.ci_failure_wait_since) {
            (true, Some(since)) => since,
            _ => input.now,
        };
        if input.now - wait_since < CI_FAILURE_SETTLE_MAX_WAIT_MS {
            next.set_last_seen(prior_checks);
            next.state.ci_failure_wait_since = Some(wait_since);
            next.set_status(format!(
                "CI failing; waiting for {} running check{} before repairing",
                pending.len(),
                if pending.len() == 1 { "" } else { "s" }
            ));
            return decided(no_fire(event, next));
        }
    }

    let failing: Vec<usize> =
        (0..snapshot.checks.len()).filter(|&i| snapshot.checks[i].status == "failure").collect();
    let cancelled: Vec<&CiCheck> =
        snapshot.checks.iter().filter(|c| c.status == "cancelled").collect();

    // Best-effort log excerpt: a log-fetch failure never blocks the fix.
    let logs: Option<&CiFailureLogs> = if input.has_log_fetcher {
        match &input.logs {
            None => return CiEvaluationStep::FetchLogs(failing.clone()),
            Some(logs) => logs.as_ref(),
        }
    } else {
        None
    };

    // CI infrastructure failures: when they are ALL the head's failures,
    // CoC re-runs the jobs itself, once per run, without waking the thread.
    let infra: Vec<(usize, &CiFailedJob)> = failing
        .iter()
        .filter_map(|&index| {
            let job = failed_job_for_check(&snapshot.checks[index], &logs?.jobs)?;
            job.infra_reason.as_ref().filter(|r| !r.is_empty()).map(|_| (index, job))
        })
        .collect();
    let infra_jobs: Vec<CiInfraFailedJob> = infra
        .iter()
        .map(|(_, job)| CiInfraFailedJob {
            name: job.name.clone(),
            reason: job.infra_reason.clone().unwrap_or_default(),
        })
        .collect();
    let all_infra = !infra.is_empty() && infra.len() == failing.len();
    let mut infra_mode = if infra.is_empty() {
        None
    } else if all_infra {
        Some(CiInfraPromptMode::RerunUnavailable)
    } else {
        Some(CiInfraPromptMode::Mixed)
    };
    if all_infra && !manual_ci {
        let previous: Vec<(String, f64)> = event
            .infra_reruns
            .as_ref()
            .filter(|reruns| reruns.sha == sha_key)
            .map(|reruns| reruns.runs.clone())
            .unwrap_or_default();
        let mut runs: Vec<(String, CiRunRef)> = Vec::new();
        for (_, job) in &infra {
            record_set(&mut runs, &ci_run_key(&job.run), job.run.clone());
        }
        // The provider still reports the attempt CoC re-ran: wait for the new one.
        let waiting =
            runs.iter().any(|(key, run)| match (record_get(&previous, key), run.attempt) {
                (Some(done), Some(attempt)) => attempt <= *done,
                _ => false,
            });
        if waiting {
            next.set_last_seen(prior_checks);
            return decided(no_fire(event, next));
        }
        let exhausted = runs.iter().any(|(key, _)| record_get(&previous, key).is_some())
            || previous.len() + runs.len() > MAX_INFRA_RERUNS_PER_HEAD;
        if exhausted {
            infra_mode = Some(CiInfraPromptMode::AlreadyRerun);
        } else if input.has_rerunner
            && !input.in_flight
            && !runs.iter().any(|(_, run)| run.completed == Some(false))
        {
            let Some(results) = &input.reruns else {
                return CiEvaluationStep::Rerun(runs.into_iter().map(|(_, run)| run).collect());
            };
            let mut record = previous.clone();
            let mut all = true;
            for (index, (key, run)) in runs.iter().enumerate() {
                if results.get(index).copied().unwrap_or(false) {
                    record_set(&mut record, key, run.attempt.unwrap_or(1.0));
                } else {
                    all = false;
                }
            }
            // Runs that were re-run are recorded even when another one was refused.
            if record.len() > previous.len() {
                let note = build_infra_rerun_note(&infra_jobs);
                next.state.infra_reruns = Some(InfraReruns {
                    sha: sha_key.clone(),
                    runs: record,
                    note: Some(note.clone()),
                });
                next.touch(CiStateField::InfraReruns);
                if all {
                    next.set_status(note);
                    return decided(no_fire(event, next));
                }
            }
        }
    }

    let pending_json: Vec<Value> = pending.iter().map(|c| check_json(c, &c.name)).collect();
    let cancelled_json: Vec<Value> = cancelled.iter().map(|c| check_json(c, &c.name)).collect();
    let failing_json: Vec<Value> = failing
        .iter()
        .map(|&index| {
            let check = &snapshot.checks[index];
            match infra.iter().find(|(i, _)| *i == index) {
                Some((_, job)) => check_json(
                    check,
                    &format!(
                        "{} (CI infrastructure failure: {})",
                        check.name,
                        job.infra_reason.as_deref().unwrap_or_default()
                    ),
                ),
                None => check_json(check, &check.name),
            }
        })
        .collect();
    let mut action_prompt = prompt_helper(
        "buildCiFixPrompt",
        json!([
            snapshot.pr_number,
            failing_json,
            snapshot.head_ref,
            logs.and_then(|logs| logs.excerpt.clone()),
            { "cancelledChecks": cancelled_json, "pendingChecks": pending_json },
        ]),
    );
    if let Some(mode) = infra_mode {
        action_prompt = with_ci_infra_section(
            &action_prompt,
            &build_ci_infra_section(&snapshot.pr_number, mode, &infra_jobs),
        );
    }
    next.state.attempt_count = Some(attempt_count + 1.0);
    next.set_status("Repairing current-head CI; provider policies still apply");
    let mut outcome = CiEvaluationOutcome::new(true, Some(next));
    outcome.repair_kind = Some("ci");
    outcome.pr_auto_fix = Some(pr_auto_fix(snapshot, "ci", Some(failing.len())));
    outcome.action_prompt = Some(action_prompt);
    decided(outcome)
}
