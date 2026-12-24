//! Automatic pulls: one timer per repo whose `autoPull` preference is on.
//!
//! They belong to the process that owns the git operation jobs
//! (`COC_STORE_OWNER_GIT_OPS`), since each pull is such a job; for `node` they
//! are coc's `server/git/auto-pull-manager.ts`. `git_rules` plans each timer,
//! so a restart goes on with the countdown from the last run, and
//! `git_run::pull_unattended` is what a timer does.
//!
//! The timers start once Node is healthy ([`AutoPull::start`]). Node then says
//! when a repo's preferences changed (`git_ops/auto_pull_changed`) and asks
//! when the next pull is due (`git_ops/auto_pull_next_run`). The list of repos
//! is Node's: it is asked for on every run and never kept.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use coc_api::v1::AutoPullStatus;
use coc_base::store_owner::StoreId;
use coc_native_core::preferences::{read_repo_preferences, ToolPolicy, Val};
use coc_native_core::providers::util::iso_from_millis;
use coc_native_core::ralph::json::Js;
use coc_native_core::server_git::auto_pull_state::{
    read_auto_pull_state, write_auto_pull_state, AUTO_PULL_STATE_FILE_NAME,
};
use coc_native_core::server_git::git_rules;
use coc_native_core::server_git::safe_pull::PullResult;
use coc_native_core::storage_snapshot::layout::repo_data_path;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::time::{interval_at, Instant, MissedTickBehavior};
use tokio_util::sync::CancellationToken;

use super::git_run::{now_ms, pull_unattended};
use super::git_service::time;
use crate::credentials::Credentials;
use crate::internal::{ChannelError, ErrorCode, Registry};
use crate::rpc::{self, RpcError, Upstream};
use crate::startup_retry;
use crate::stores::GitOps;

/// Node's query for its repos and data directory (`server/git/front-registration.ts`).
const REPOS_QUERY: &str = "auto-pull-repos";

#[derive(Clone)]
pub struct AutoPull(Arc<Shared>);

struct Shared {
    git_ops: Arc<GitOps>,
    credentials: Credentials,
    /// Set once Node is healthy; no timer runs before.
    node: OnceLock<Upstream>,
    timers: Mutex<Timers>,
}

#[derive(Default)]
struct Timers {
    by_repo: HashMap<String, Timer>,
    armed: u64,
}

/// A repo's timer. Its task stops when it no longer finds its own `number`.
struct Timer {
    number: u64,
    interval_minutes: f64,
    next_run_at_ms: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Repos {
    data_dir: String,
    repos: Vec<Repo>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Repo {
    id: String,
    root_path: String,
}

impl AutoPull {
    pub fn new(git_ops: Arc<GitOps>) -> Self {
        Self(Arc::new(Shared {
            git_ops,
            credentials: Credentials::default(),
            node: OnceLock::new(),
            timers: Mutex::default(),
        }))
    }

    /// The calls Node makes.
    pub fn register(&self, registry: &mut Registry) {
        let auto_pull = self.clone();
        registry.register(StoreId::GitOps.as_str(), "auto_pull_changed", move |body| {
            let auto_pull = auto_pull.clone();
            async move {
                auto_pull.changed(repo_id(&body)?).await?;
                Ok(Value::Null)
            }
        });
        let auto_pull = self.clone();
        registry.register(StoreId::GitOps.as_str(), "auto_pull_next_run", move |body| {
            let next = repo_id(&body).map(|id| auto_pull.next_run(id));
            async move { next.map(|next| json!(next)) }
        });
    }

    /// Arm a timer for every repo that wants one. Repos that are overdue start
    /// a little apart, so they don't all pull at once.
    pub async fn start(&self, node: Upstream, stop: CancellationToken) {
        let _ = self.0.node.set(node.clone());
        let Some(Repos { data_dir, repos }) = startup_retry::until_ready(
            &stop,
            "[coc-server] automatic pulls: listing repos",
            || repos(&node),
        )
        .await else { return };
        let mut overdue = 0;
        for repo in repos {
            overdue += u32::from(self.arm(&data_dir, &repo.id, overdue));
        }
    }

    /// Go by a repo's preference as it is now. An unchanged interval keeps the
    /// timer, so saving it again doesn't put the next pull off.
    async fn changed(&self, repo_id: &str) -> Result<(), ChannelError> {
        // `start` reads every preference.
        let Some(node) = self.0.node.get() else { return Ok(()) };
        let Repos { data_dir, repos } = repos(node).await.map_err(|error| {
            ChannelError::new(ErrorCode::Internal, format!("cannot list the repos: {error}"))
        })?;
        if repos.iter().any(|repo| repo.id == repo_id) {
            self.arm(&data_dir, repo_id, 0);
        } else {
            self.timers().by_repo.remove(repo_id);
        }
        Ok(())
    }

    /// The schedule and the last run, as coc's `auto-pull-service.ts` tells them.
    pub(super) fn status(&self, data_dir: &str, repo_id: &str) -> AutoPullStatus {
        let state = read_auto_pull_state(&state_file(data_dir, repo_id));
        let state = state.and_then(|state| Js::parse(&state.stringify()));
        let status = git_rules::run(&Js::obj(vec![
            ("op", Js::str("autoPullStatus")),
            ("preference", preference(data_dir, repo_id)),
            ("state", state.unwrap_or(Js::Undef)),
            ("nextRunAt", self.next_run(repo_id).map_or(Js::Undef, Js::Str)),
        ]));
        let status = status.expect("autoPullStatus is a rule");
        let text = |key: &str| match status.prop(key) {
            Js::Str(text) => text,
            _ => String::new(),
        };
        let interval = status.prop("intervalMinutes");
        AutoPullStatus {
            enabled: status.prop("enabled").truthy(),
            interval_minutes: if interval.is_nullish() { 0 } else { interval.to_number() as i32 },
            next_run_at: time(&text("nextRunAt")),
            last_run_at: time(&text("lastRunAt")),
            outcome: text("outcome"),
            message: text("message"),
        }
    }

    /// When the repo is pulled next, as an ISO instant.
    fn next_run(&self, repo_id: &str) -> Option<String> {
        self.timers().by_repo.get(repo_id).map(|timer| iso_from_millis(timer.next_run_at_ms))
    }

    fn timers(&self) -> MutexGuard<'_, Timers> {
        self.0.timers.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Set, keep or clear a repo's timer; answers whether its pull is overdue.
    fn arm(&self, data_dir: &str, repo_id: &str, stagger: u32) -> bool {
        let state = read_auto_pull_state(&state_file(data_dir, repo_id));
        let last_run = state.and_then(|state| Js::parse(&state.stringify()));
        let mut timers = self.timers();
        let armed = timers.by_repo.get(repo_id).map(|timer| timer.interval_minutes);
        let now = now_ms();
        let plan = git_rules::run(&Js::obj(vec![
            ("op", Js::str("autoPullArm")),
            ("preference", preference(data_dir, repo_id)),
            ("armed", Js::opt_num(armed)),
            ("now", Js::Num(now as f64)),
            ("staggerIndex", Js::Num(f64::from(stagger))),
            ("lastRunAt", last_run.map_or(Js::Undef, |state| state.prop("lastRunAt"))),
        ]));
        let plan = plan.expect("autoPullArm is a rule");
        if matches!(&plan, Js::Str(plan) if plan == "clear") {
            timers.by_repo.remove(repo_id);
        }
        let Some(plan) = plan.get("arm") else { return false };
        let interval_minutes = plan.prop("intervalMinutes").to_number();
        let delay_ms = plan.prop("delayMs").to_number();
        timers.armed += 1;
        let number = timers.armed;
        let next_run_at_ms = now + delay_ms as i64;
        let timer = Timer { number, interval_minutes, next_run_at_ms };
        timers.by_repo.insert(repo_id.to_owned(), timer);
        let first = Instant::now() + Duration::from_millis(delay_ms as u64);
        let period = Duration::from_secs_f64(interval_minutes * 60.0);
        let task = self.clone().run(data_dir.to_owned(), repo_id.to_owned(), number, first, period);
        tokio::spawn(task);
        plan.prop("overdue").truthy()
    }

    /// A timer's task: pull at `first` and then every `period`.
    async fn run(
        self,
        data_dir: String,
        repo_id: String,
        number: u64,
        first: Instant,
        period: Duration,
    ) {
        let mut ticks = interval_at(first, period);
        ticks.set_missed_tick_behavior(MissedTickBehavior::Delay);
        loop {
            ticks.tick().await;
            if !self.still_wanted(&data_dir, &repo_id, number, period) {
                return;
            }
            if let Some(result) = self.pull(&repo_id).await {
                record(&data_dir, &repo_id, &result);
            }
        }
    }

    /// Whether this timer is still its repo's and the preference is on; then
    /// its next run is a `period` away.
    fn still_wanted(&self, data_dir: &str, repo_id: &str, number: u64, period: Duration) -> bool {
        let mut timers = self.timers();
        let timer = timers.by_repo.get_mut(repo_id).filter(|timer| timer.number == number);
        let Some(timer) = timer else { return false };
        if !preference(data_dir, repo_id).prop("enabled").truthy() {
            timers.by_repo.remove(repo_id);
            return false;
        }
        timer.next_run_at_ms = now_ms() + period.as_millis() as i64;
        true
    }

    /// Pull the repo; `None` when Node no longer has it, which ends its timer.
    async fn pull(&self, repo_id: &str) -> Option<PullResult> {
        let node = self.0.node.get()?;
        let failed = |message| PullResult { outcome: "failed", message, updated: None };
        let repos = match repos(node).await {
            Ok(repos) => repos.repos,
            Err(error) => return Some(failed(Some(format!("cannot list the repos: {error}")))),
        };
        let Some(repo) = repos.into_iter().find(|repo| repo.id == repo_id) else {
            self.timers().by_repo.remove(repo_id);
            return None;
        };
        let Some(jobs) = self.0.git_ops.store() else {
            return Some(failed(Some("the git operation jobs are not open".into())));
        };
        let credentials = self.0.credentials.clone();
        // An error is already logged.
        let pulled = pull_unattended(node, jobs, credentials, repo.id, repo.root_path).await;
        Some(pulled.unwrap_or_else(|_| failed(None)))
    }
}

async fn repos(node: &Upstream) -> Result<Repos, RpcError> {
    rpc::query_as(node, REPOS_QUERY, &json!({})).await
}

fn repo_id(body: &Value) -> Result<&str, ChannelError> {
    let missing = || ChannelError::new(ErrorCode::InvalidArgument, "repoId is required");
    body["repoId"].as_str().filter(|id| !id.is_empty()).ok_or_else(missing)
}

fn state_file(data_dir: &str, repo_id: &str) -> PathBuf {
    repo_data_path(data_dir, repo_id, AUTO_PULL_STATE_FILE_NAME).into()
}

fn preference(data_dir: &str, repo_id: &str) -> Js {
    let file = repo_data_path(data_dir, repo_id, "preferences.json");
    let preferences = read_repo_preferences(&file, &ToolPolicy::current());
    let text = preferences.get("autoPull").and_then(Val::stringify);
    text.and_then(|text| Js::parse(&text)).unwrap_or(Js::Undef)
}

fn record(data_dir: &str, repo_id: &str, result: &PullResult) {
    let message = result.message.as_deref().filter(|message| !message.is_empty());
    let mut state = vec![
        ("lastRunAt", Js::Str(iso_from_millis(now_ms()))),
        ("outcome", Js::str(result.outcome)),
    ];
    state.extend(message.map(|message| ("message", Js::str(message))));
    if let Some(state) = Val::parse(&Js::obj(state).to_json()) {
        write_auto_pull_state(&state_file(data_dir, repo_id), &state);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn starting_after_a_change_keeps_one_timer_per_repo() {
        let data = tempfile::tempdir().unwrap();
        for id in ["one", "two"] {
            let folder = data.path().join("repos").join(id);
            std::fs::create_dir_all(&folder).unwrap();
            std::fs::write(
                folder.join("preferences.json"),
                r#"{"autoPull":{"enabled":true,"intervalMinutes":30}}"#,
            )
            .unwrap();
        }
        let pulls = AutoPull::new(Arc::new(GitOps::default()));
        let data = data.path().to_str().unwrap();
        pulls.arm(data, "one", 0);
        for id in ["one", "two"] {
            pulls.arm(data, id, 0);
        }
        let timers = pulls.timers();
        assert_eq!(timers.by_repo.len(), 2);
        assert_eq!(timers.armed, 2);
    }
}
