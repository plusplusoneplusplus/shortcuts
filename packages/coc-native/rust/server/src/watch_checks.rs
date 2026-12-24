//! Reads the pull request of a watch and judges it: the checks and merge state
//! as they are now, the logs of what failed, and the re-run of jobs that broke
//! by themselves. For `node` this is coc's `triggers/ci-checks-fetcher.ts`,
//! `ci-log-fetcher.ts` and `ci-failure-evaluator.ts`; the rules are
//! `coc_native_core::triggers::evaluator`.
//!
//! Node says which repo a watch means (`pr-watch-repo`: a sandbox's repo is not
//! a registered one).

use coc_native_core::providers::accounts::types::AccountContext;
use coc_native_core::ralph::json::Js;
use coc_native_core::triggers::evaluator::{
    evaluate_ci_failure, CiCheck, CiEvaluationInput, CiEvaluationOutcome, CiEvaluationStep,
    CiFailureLogs, CiMergeability, CiMonitorState, CiRunRef, CiSnapshot, CiStateField, InfraReruns,
    KeyedText,
};
use coc_native_core::triggers::fetch::{
    ci_fetch_transport, fetch_ci_failure_logs, rerun_ci_failed_jobs, CiRunWithToken,
};
use coc_native_core::triggers::lifecycle::PrHead;
use coc_native_core::triggers::logs::{
    collect_failing_runs, GithubActionsRun, DEFAULT_MAX_JOB_LOG_LINES, DEFAULT_MAX_LOG_LINES,
};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::credentials::{AccountScope, Credentials};
use crate::rpc::{self, RpcError, Upstream};
use crate::services::pull_request_actions::{Actions, PullRequestScope};

/// Why a pull request was not judged.
pub enum NotRead {
    /// The provider or the repo's sign-in said no; the watch shows it.
    Provider(String),
    /// Node did not answer.
    Failed(String),
}

/// Node's answer to `pr-watch-repo`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", untagged)]
enum WatchedRepo {
    Error {
        error: String,
    },
    #[serde(rename_all = "camelCase")]
    Repo {
        repo_id: String,
        scope: Value,
    },
}

pub struct WatchChecks {
    node: Upstream,
    pull_requests: Actions,
    credentials: Credentials,
}

impl WatchChecks {
    pub fn new(node: Upstream) -> Self {
        let pull_requests = Actions::new(node.clone());
        Self { node, pull_requests, credentials: Credentials::default() }
    }

    /// The pull request of a CI watch as it is now: its state, head and checks
    /// (coc's `ciChecksFetcher`), and the accounts of its repo.
    async fn snapshot(&self, watch: &Js) -> Result<(Value, AccountScope), NotRead> {
        let event = watch.prop("event");
        let workspace = watch.prop("workspaceId").js_string();
        let origin = event.prop("originId").js_string();
        let body = json!({ "workspaceId": workspace, "originId": origin });
        let failed = |error: String| NotRead::Failed(format!("pr-watch-repo: {error}"));
        let repo = rpc::query_and_wait(&self.node, "pr-watch-repo", &body).await;
        let repo = serde_json::from_value(repo.map_err(|error| failed(error.to_string()))?);
        let (repo_id, scope) =
            match repo.map_err(|error| failed(RpcError::Decode(error.to_string()).to_string()))? {
                WatchedRepo::Error { error } => return Err(NotRead::Provider(error)),
                WatchedRepo::Repo { repo_id, scope } => (repo_id, scope),
            };
        let accounts = PullRequestScope::deserialize(&scope);
        let accounts = accounts.map_err(|error| failed(error.to_string()))?.accounts;
        let ask = json!({
            "repoId": repo_id, "scope": scope, "number": event.prop("prId").js_string(),
        });
        let snapshot = self.pull_requests.current_checks(ask).await;
        let snapshot = snapshot.map_err(|error| NotRead::Provider(error.message))?;
        Ok((snapshot, accounts))
    }

    /// The state and head of the pull request of a CI watch, read again before
    /// a fix that waited for its chat runs (coc's `readPrHead`).
    pub async fn pr_head(&self, watch: &Js) -> Result<PrHead, String> {
        if watch.prop("event").prop("monitor") != Js::str("ci-failure") {
            return Err("Not a CI monitor".to_owned());
        }
        let (snapshot, _) = self.snapshot(watch).await.map_err(|not_read| match not_read {
            NotRead::Provider(error) | NotRead::Failed(error) => error,
        })?;
        let snapshot = Js::from_value(&snapshot);
        let head = snapshot.prop("headSha");
        Ok(PrHead {
            pr_status: snapshot.prop("prStatus").js_string(),
            head_sha: matches!(head, Js::Str(_)).then(|| head.js_string()),
        })
    }

    /// Judge the pull request of `watch`, a trigger as coc's
    /// `trigger-types.ts` has it; answers its `EvaluationOutcome`.
    pub async fn evaluate(&self, watch: &Js, manual: bool, now: f64) -> Result<Js, NotRead> {
        let event = watch.prop("event");
        if event.prop("monitor") != Js::str("ci-failure") {
            let kind = event.prop("type").js_string();
            return Err(NotRead::Provider(format!("nothing reads a {kind} watch")));
        }
        let workspace = watch.prop("workspaceId").js_string();
        let (snapshot, accounts) = self.snapshot(watch).await?;

        let mut input = evaluation_input(watch, &Js::from_value(&snapshot), manual, now);
        loop {
            match evaluate_ci_failure(&input) {
                CiEvaluationStep::Outcome(outcome) => {
                    return Ok(outcome_json(&event, &input.snapshot, *outcome));
                }
                CiEvaluationStep::FetchLogs(failing) => {
                    let checks = &input.snapshot.checks;
                    let urls = failing.iter().map(|at| checks[*at].details_url.as_deref());
                    let mut runs = Vec::new();
                    for run in collect_failing_runs(urls) {
                        match self.token(&accounts, &workspace, &run).await {
                            Ok(Some(token)) => runs.push(CiRunWithToken { run, token }),
                            Ok(None) => {}
                            Err(error) => eprintln!(
                                "[coc-server] no logs of failed run {}: {error}",
                                run.run_id
                            ),
                        }
                    }
                    input.logs = Some(logs_of(&runs).await);
                }
                CiEvaluationStep::Rerun(runs) => {
                    let mut accepted = Vec::new();
                    for run in &runs {
                        let started = self.rerun(&accounts, &workspace, run).await;
                        if let Err(error) = &started {
                            let run = &run.run_id;
                            eprintln!("[coc-server] CI run {run} was not re-run: {error}");
                        }
                        accepted.push(started.is_ok());
                    }
                    input.reruns = Some(accepted);
                }
            }
        }
    }

    /// The token of the account connected for the repository of a run.
    async fn token(
        &self,
        accounts: &AccountScope,
        workspace: &str,
        run: &GithubActionsRun,
    ) -> Result<Option<String>, String> {
        let context = AccountContext {
            remote_url: format!("https://{}/{}/{}", run.host, run.owner, run.repo),
            repo_id: Some(workspace.to_owned()),
            project_id: None,
        };
        let found = self.credentials.github(accounts, &context).await;
        let found = found.map_err(|error| error.to_string())?;
        Ok(found.map(|found| found.token.expose().to_owned()))
    }

    async fn rerun(
        &self,
        accounts: &AccountScope,
        workspace: &str,
        run: &CiRunRef,
    ) -> Result<(), String> {
        let run = GithubActionsRun {
            host: run.host.clone(),
            owner: run.owner.clone(),
            repo: run.repo.clone(),
            run_id: run.run_id.clone(),
        };
        let token = self.token(accounts, workspace, &run).await?;
        let token = token.ok_or("no account is connected for its repository")?;
        rerun_ci_failed_jobs(&ci_fetch_transport(), &run, &token).await
    }
}

async fn logs_of(runs: &[CiRunWithToken]) -> Option<CiFailureLogs> {
    if runs.is_empty() {
        return None;
    }
    let (lines, job_lines) = (DEFAULT_MAX_LOG_LINES, DEFAULT_MAX_JOB_LOG_LINES);
    let fetched = fetch_ci_failure_logs(&ci_fetch_transport(), runs, lines, job_lines).await;
    for line in fetched.debug {
        eprintln!("[coc-server] {line}");
    }
    fetched.logs
}

fn text(of: &Js, key: &str) -> Option<String> {
    match of.prop(key) {
        Js::Str(text) => Some(text),
        _ => None,
    }
}

fn number(of: &Js, key: &str) -> Option<f64> {
    match of.prop(key) {
        Js::Num(number) => Some(number),
        _ => None,
    }
}

fn numbers(of: &Js) -> Vec<(String, f64)> {
    of.js_entries().into_iter().map(|(key, value)| (key.clone(), value.to_number())).collect()
}

/// What the rules look at: `snapshot` is a `prChecksSnapshot`.
pub fn evaluation_input(watch: &Js, snapshot: &Js, manual: bool, now: f64) -> CiEvaluationInput {
    let event = watch.prop("event");
    let seen = event.prop("lastSeenChecks");
    let seen = seen.js_entries().into_iter().map(|(id, status)| (id.clone(), status.js_string()));
    let attempts = event.prop("conflictAttempts");
    let reruns = event.prop("infraReruns");
    let state = CiMonitorState {
        last_seen_checks: seen.collect(),
        repair_scope: text(&event, "repairScope"),
        pr_key: text(&event, "prKey"),
        repair_status: text(&event, "repairStatus"),
        conflict_attempts: attempts.truthy().then(|| numbers(&attempts)),
        conflict_attempt_key: text(&event, "conflictAttemptKey"),
        conflict_awaiting_head: text(&event, "conflictAwaitingHead"),
        conflict_blocked: text(&event, "conflictBlocked"),
        conflict_notice_key: text(&event, "conflictNoticeKey"),
        conflict_steer_key: text(&event, "conflictSteerKey"),
        attempt_sha: text(&event, "attemptSha"),
        attempt_count: number(&event, "attemptCount"),
        attempt_notified: match event.prop("attemptNotified") {
            Js::Bool(notified) => Some(notified),
            _ => None,
        },
        ci_failure_wait_since: number(&event, "ciFailureWaitSince"),
        infra_reruns: reruns.truthy().then(|| InfraReruns {
            sha: text(&reruns, "sha").unwrap_or_default(),
            runs: numbers(&reruns.prop("runs")),
            note: text(&reruns, "note"),
        }),
    };
    let checks = match snapshot.prop("checks") {
        Js::Arr(checks) => checks,
        _ => Vec::new(),
    };
    let checks = checks.iter().map(|check| CiCheck {
        id: check.prop("id").js_string(),
        name: check.prop("name").js_string(),
        status: check.prop("status").js_string(),
        details_url: text(check, "detailsUrl"),
    });
    let mergeability = snapshot.prop("mergeability");
    CiEvaluationInput {
        state,
        snapshot: CiSnapshot {
            pr_status: snapshot.prop("prStatus").js_string(),
            pr_number: snapshot.prop("prNumber").js_string(),
            pr_url: text(snapshot, "prUrl"),
            head_ref: text(snapshot, "headRef"),
            head_sha: text(snapshot, "headSha"),
            base_sha: text(snapshot, "baseSha"),
            base_ref: text(snapshot, "baseRef"),
            pr_key: text(snapshot, "prKey"),
            checks_head_sha: text(snapshot, "checksHeadSha"),
            mergeability: mergeability.truthy().then(|| CiMergeability {
                state: mergeability.prop("state").js_string(),
                blocked_reason: text(&mergeability, "blockedReason"),
            }),
            checks: checks.collect(),
        },
        in_flight: watch.prop("inFlight").truthy(),
        manual_ci: manual,
        now,
        has_log_fetcher: true,
        has_rerunner: true,
        logs: None,
        reruns: None,
    }
}

fn record<T>(entries: Vec<(String, T)>, value: impl Fn(T) -> Js) -> Js {
    Js::Obj(entries.into_iter().map(|(key, entry)| (key, value(entry))).collect())
}

fn field(state: &CiMonitorState, field: &CiStateField) -> Js {
    let text = |value: &Option<String>| Js::opt_str(value.as_deref());
    match field {
        CiStateField::LastSeenChecks => record(state.last_seen_checks.clone(), Js::Str),
        CiStateField::AttemptSha => text(&state.attempt_sha),
        CiStateField::AttemptCount => Js::opt_num(state.attempt_count),
        CiStateField::AttemptNotified => state.attempt_notified.map_or(Js::Undef, Js::Bool),
        CiStateField::CiFailureWaitSince => Js::opt_num(state.ci_failure_wait_since),
        CiStateField::InfraReruns => state.infra_reruns.as_ref().map_or(Js::Undef, |reruns| {
            Js::obj(vec![
                ("sha", Js::str(reruns.sha.clone())),
                ("runs", record(reruns.runs.clone(), Js::Num)),
                ("note", text(&reruns.note)),
            ])
        }),
        CiStateField::PrKey => text(&state.pr_key),
        CiStateField::RepairStatus => text(&state.repair_status),
        CiStateField::ConflictAttemptKey => text(&state.conflict_attempt_key),
        CiStateField::ConflictAttempts => {
            state.conflict_attempts.clone().map_or(Js::Undef, |of| record(of, Js::Num))
        }
        CiStateField::ConflictAwaitingHead => text(&state.conflict_awaiting_head),
        CiStateField::ConflictBlocked => text(&state.conflict_blocked),
        CiStateField::ConflictSteerKey => text(&state.conflict_steer_key),
    }
}

/// The decision as `evaluateCiFailure` in coc-native's `triggers.ts` gives it,
/// without the fields that are `undefined` there.
pub fn outcome_json(event: &Js, snapshot: &CiSnapshot, outcome: CiEvaluationOutcome) -> Js {
    if let Some(status) = outcome.settled {
        let reason = format!("PR {status}");
        return Js::obj(vec![
            ("fire", Js::Bool(false)),
            ("event", event.clone()),
            (
                "autoDisarm",
                Js::obj(vec![("status", Js::str("disarmed")), ("reason", Js::Str(reason))]),
            ),
            (
                "settled",
                Js::obj(vec![
                    ("status", Js::Str(status)),
                    ("prNumber", Js::str(snapshot.pr_number.clone())),
                ]),
            ),
        ]);
    }
    let mut event = event.clone();
    if let Some(next) = &outcome.next {
        for assigned in &next.assigned {
            event.set(assigned.key(), field(&next.state, assigned));
        }
    }
    let keyed = |note: Option<KeyedText>| {
        note.map_or(Js::Undef, |note| {
            Js::obj(vec![("key", Js::Str(note.key)), ("text", Js::Str(note.text))])
        })
    };
    let fix = outcome.pr_auto_fix.map_or(Js::Undef, |fix| {
        Js::obj(vec![
            ("kind", Js::str(fix.kind)),
            ("prNumber", Js::Str(fix.pr_number)),
            ("prUrl", Js::opt_str(fix.pr_url.as_deref())),
            ("failingChecks", Js::opt_num(fix.failing_checks.map(|count| count as f64))),
        ])
    });
    let limit = if outcome.retry_limit_reached { Js::Bool(true) } else { Js::Undef };
    let decision = Js::obj(vec![
        ("fire", Js::Bool(outcome.fire)),
        ("event", event),
        ("changed", outcome.changed.map_or(Js::Undef, Js::Bool)),
        ("repairKind", Js::opt_str(outcome.repair_kind)),
        ("prAutoFix", fix),
        ("actionPrompt", Js::opt_str(outcome.action_prompt.as_deref())),
        ("retryLimitReached", limit),
        ("notice", keyed(outcome.notice)),
        ("headsUp", keyed(outcome.heads_up)),
    ]);
    // Written and read back: a field set later goes where it would in the row.
    decision.stringify().as_deref().and_then(Js::parse).unwrap_or(decision)
}
