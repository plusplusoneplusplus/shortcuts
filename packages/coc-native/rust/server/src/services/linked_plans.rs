//! Carries plans of linked pull requests forward (core's `linked_prs`) with the
//! threads, sandboxes and sign-ins of this server. Only while the switch
//! `features.linkedPullRequests` is on, and only where this process owns all of
//! them: see [`LinkedPlans`].
//!
//! While a part's commits move, no turn may start in its checkout. Whoever
//! gives a chat a message takes the chat's lock first ([`ChatDelivery::locks`]),
//! so the move holds the locks of the sandbox's chats and then looks once more
//! that none of them works.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use coc_api::v1::{
    DeleteLinkedPlanRequest, DeleteLinkedPlanResponse, LinkedPartState, LinkedPlan, LinkedPlanPart,
    ListLinkedPlansRequest, ListLinkedPlansResponse, RetryLinkedPlanPartRequest,
    RetryLinkedPlanPartResponse,
};
use coc_native_core::dreams::now_millis;
use coc_native_core::linked_prs::moves::{self, Move, Moved};
use coc_native_core::linked_prs::plans::{Plan, PlanPart, Plans};
use coc_native_core::linked_prs::runner::{
    advance, Host, PullRequestState, Sandbox, SeenPullRequest, Thread,
};
use coc_native_core::linked_prs::{Checks, PartState};
use coc_native_core::processes::waiting_message::{Kind, Note};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::file::read as read_group;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::get_workspaces_json;
use coc_native_core::store::queue::has_open_task;
use futures_util::future::join_all;
use serde_json::{json, Value};
use tokio::sync::OwnedMutexGuard;
use uuid::Uuid;

use super::sandbox_first_chats::reason;
use super::sandbox_messages::{items, text};
use super::sandbox_reads::{rule, Reads};
use super::sandbox_service::{blocking, chat_facts};
use super::sandbox_thread_asks::ThreadStarts;
use super::sandbox_threads::LOCAL;
use super::sandbox_writes::{detached, status_is};
use super::{failed, Registry};
use crate::chat_database::ChatDatabase;
use crate::chat_delivery::{ChatDelivery, Message};
use crate::live_config::LiveConfig;
use crate::rpc::Upstream;
use crate::sandboxes::{RepoPullRequests, Sandboxes};

const NOT_OPEN: &str = "the chat database is not open yet";
const SWITCH: &str = "linkedPullRequests";
const LIST: &str = "coc.v1.ProjectService/ListLinkedPlans";
const RETRY: &str = "coc.v1.ProjectService/RetryLinkedPlanPart";
const DELETE: &str = "coc.v1.ProjectService/DeleteLinkedPlan";
/// How long between two looks at the plans.
pub const EVERY: Duration = Duration::from_secs(30);
/// How often in a row a plan is looked at while each look finds more to do.
const LOOKS: usize = 5;
/// When the checks of a pull request's tip were first seen passed, by its URL.
type Passed = Arc<Mutex<HashMap<String, (String, Instant)>>>;

#[derive(Clone)]
pub struct LinkedPlans {
    pub chats: ChatDatabase,
    pub sandboxes: Sandboxes,
    pub starts: ThreadStarts,
    pub delivery: ChatDelivery,
    pub settings: LiveConfig,
    /// [`EVERY`], but in tests.
    pub every: Duration,
}

/// What the project page shows and does: `ListLinkedPlans`,
/// `RetryLinkedPlanPart` and `DeleteLinkedPlan` of `ProjectService`.
pub(super) fn register(registry: &mut Registry, plans: &LinkedPlans) {
    let of = plans.clone();
    registry.register_unary(LIST, move |request: ListLinkedPlansRequest| {
        let of = of.clone();
        async move {
            let plans = of.open(request.project_id).await;
            let plans = plans.map_err(|error| failed("reading the linked pull requests", error))?;
            Ok(ListLinkedPlansResponse { plans: plans.into_iter().map(message).collect() })
        }
    });
    let of = plans.clone();
    registry.register_unary(RETRY, move |request: RetryLinkedPlanPartRequest| {
        let of = of.clone();
        async move {
            let RetryLinkedPlanPartRequest { project_id, plan_id, part_id } = request;
            let retry =
                move |plans: Plans| plans.try_again(&project_id, &plan_id, &part_id, now_millis());
            let done = of.with_plans(retry).await;
            done.map_err(|error| failed("trying the part again", error))?;
            Ok(RetryLinkedPlanPartResponse {})
        }
    });
    let of = plans.clone();
    registry.register_unary(DELETE, move |request: DeleteLinkedPlanRequest| {
        let of = of.clone();
        async move {
            let remove = move |plans: Plans| plans.remove(&request.project_id, &request.plan_id);
            let done = of.with_plans(remove).await;
            done.map_err(|error| failed("stopping the linked pull requests", error))?;
            Ok(DeleteLinkedPlanResponse {})
        }
    });
}

fn message(plan: Plan) -> LinkedPlan {
    let part = |part: PlanPart| {
        let state = match part.state {
            PartState::Waiting => LinkedPartState::Waiting,
            PartState::Working => LinkedPartState::Working,
            PartState::Ready => LinkedPartState::Ready,
            PartState::Merged => LinkedPartState::Merged,
            PartState::Stuck => LinkedPartState::Stuck,
        };
        LinkedPlanPart {
            stuck_reason: part.stuck_reason().unwrap_or_default().to_owned(),
            id: part.id,
            title: part.title,
            state: state.into(),
            thread_id: part.thread.map(|id| format!("sandbox:{id}")).unwrap_or_default(),
            pull_request_url: part.pull_request.unwrap_or_default(),
        }
    };
    LinkedPlan {
        id: plan.id,
        title: plan.title,
        parts: plan.parts.into_iter().map(part).collect(),
    }
}

impl LinkedPlans {
    /// Looks at the plans now and then. Node must be up.
    pub async fn start(self, node: Upstream) {
        let mut reads = Reads::new(self.chats.clone(), node, Some(self.sandboxes.clone()));
        reads.prepared = Some(self.starts.prepared());
        reads.starts = Some(self.starts.clone());
        let passed = Passed::default();
        // What went wrong last time, so that it is logged once.
        let mut known = Vec::new();
        loop {
            // Node opens the sandboxes when it starts.
            if self.settings.feature(SWITCH) && self.sandboxes.opened().is_some() {
                let errors = self.look(&reads, &passed).await;
                for error in errors.iter().filter(|error| !known.contains(*error)) {
                    eprintln!("[coc-server] linked pull requests: {error}");
                }
                known = errors;
            }
            tokio::time::sleep(self.every).await;
        }
    }

    /// One look at every plan; what failed.
    async fn look(&self, reads: &Reads, passed: &Passed) -> Vec<String> {
        let plans = match self.plans() {
            Ok(plans) => plans,
            Err(error) => return vec![error],
        };
        let read = plans.clone();
        let found = blocking(move || {
            let mut found = Vec::new();
            for project in read.projects()? {
                found.extend(read.list(&project)?.into_iter().map(|plan| (project.clone(), plan)));
            }
            Ok(found)
        });
        let found = match found.await {
            Ok(found) => found,
            Err(error) => return vec![error],
        };
        let open = found.into_iter().filter(|(_, plan)| is_open(plan) || owes_news(plan));
        let carried = open.map(|(project, plan)| {
            let host = ServerHost {
                reads: reads.clone(),
                delivery: self.delivery.clone(),
                plans: plans.clone(),
                passed: Arc::clone(passed),
                every: self.every,
                project,
                id: plan.id.clone(),
                repo_url: plan.repo_url.clone(),
            };
            async move {
                let title = plan.title.clone();
                let mut errors = host.carry(plan).await.unwrap_or_else(|error| vec![error]);
                errors.extend(host.tell_chat().await.err());
                errors.into_iter().map(move |error| format!("{title}: {error}")).collect::<Vec<_>>()
            }
        });
        join_all(carried).await.concat()
    }

    /// The repo of `project` a new plan is for, and its main branch: the one at
    /// `url`, else the one the project's threads start in.
    pub async fn repo(&self, project: &str, url: Option<String>) -> Result<Js, String> {
        let data_dir = self.chats.data_dir().ok_or(NOT_OPEN)?;
        let folder = data_dir.to_string_lossy().into_owned();
        let (_, host) = self.sandboxes.opened().ok_or("The sandboxes are still being opened")?;
        let database = self.chats.get().ok_or(NOT_OPEN)?;
        let (of, at) = (project.to_owned(), folder.clone());
        let repo = blocking(move || {
            let group = read_group(&at, &of, false).ok_or("Project not found")?;
            let runs_on = text(&group.prop("runOn").prop("serverId"));
            if !runs_on.is_empty() && runs_on != LOCAL {
                return Err("This project's threads run on another server. Linked pull requests \
                     need them on the project's own server"
                    .into());
            }
            let workspaces = get_workspaces_json(&database).map_err(|error| error.to_string())?;
            let workspaces = Js::parse(&workspaces).ok_or("the workspaces are not JSON")?;
            let named = url.map(|url| ("mainRepo", Js::obj(vec![("url", Js::Str(url))])));
            let asked = vec![
                ("request", Js::obj(named.into_iter().collect())),
                ("group", group),
                ("workspaces", workspaces),
            ];
            let repos = rule("threads.startRepos", Js::obj(asked))?;
            let refused = repos.prop("refusal");
            if refused.truthy() {
                return Err(text(&refused.prop("message")));
            }
            let repo = repos.prop("checkout").prop("0");
            match repo.prop("readOnly").truthy() {
                true => Err("The project has no writable repo".into()),
                false => Ok(repo),
            }
        });
        let repo = repo.await?;
        let url = text(&repo.prop("url"));
        // Fails for a repo that is not on GitHub, or with no account for it.
        host.pull_requests(&url).await?;
        let main = match text(&repo.prop("baseRef")) {
            branch if !branch.is_empty() => branch,
            _ => moves::default_branch(&url, &folder, &host).await.map_err(|error| error.message)?,
        };
        Ok(Js::obj(vec![("repoUrl", Js::Str(url)), ("mainBranch", Js::Str(main))]))
    }

    /// Stores a plan the user has started; once, however often it is asked.
    pub async fn add(&self, project: String, plan: Js) -> Result<(), String> {
        if !self.settings.feature(SWITCH) {
            return Err("Linked pull requests are turned off on this server".into());
        }
        self.with_plans(move |plans| {
            let plan = plan.stringify().unwrap_or_default();
            let plan: Plan = serde_json::from_str(&plan).map_err(|error| error.to_string())?;
            match plans.get(&project, &plan.id)? {
                Some(_) => Ok(()),
                None => plans.add(&project, &plan, now_millis()),
            }
        })
        .await
    }

    /// The plans of `project` with work left; none while the switch is off.
    async fn open(&self, project: String) -> Result<Vec<Plan>, String> {
        if !self.settings.feature(SWITCH) {
            return Ok(vec![]);
        }
        let mut plans = self.with_plans(move |plans| plans.list(&project)).await?;
        plans.retain(is_open);
        Ok(plans)
    }

    async fn with_plans<T: Send + 'static>(
        &self,
        work: impl FnOnce(Plans) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let plans = self.plans()?;
        blocking(move || work(plans)).await
    }

    fn plans(&self) -> Result<Plans, String> {
        Plans::new(self.chats.get().ok_or(NOT_OPEN)?)
    }
}

fn is_open(plan: &Plan) -> bool {
    plan.parts.iter().any(|part| !part.merged)
}

/// Whether its chat has not heard yet how it stands.
fn owes_news(plan: &Plan) -> bool {
    plan.chat.is_some() && plan.news() != plan.told
}

/// This server for the plan `id` of `project`.
struct ServerHost {
    reads: Reads,
    delivery: ChatDelivery,
    plans: Plans,
    passed: Passed,
    every: Duration,
    project: String,
    id: String,
    repo_url: String,
}

impl ServerHost {
    async fn carry(&self, mut plan: Plan) -> Result<Vec<String>, String> {
        for _ in 1..LOOKS {
            let pass = advance(plan, self).await?;
            if !pass.acted || !pass.errors.is_empty() {
                return Ok(pass.errors);
            }
            let Some(now) = self.stored().await? else { return Ok(vec![]) };
            plan = now;
        }
        advance(plan, self).await.map(|pass| pass.errors)
    }

    /// Adds a line to the chat that proposed the plan once every part has
    /// merged or one is stuck. A chat that works takes it at a later look.
    async fn tell_chat(&self) -> Result<(), String> {
        let Some(plan) = self.stored().await?.filter(owes_news) else { return Ok(()) };
        let (Some(chat), news) = (&plan.chat, plan.news()) else { return Ok(()) };
        if let Some(news) = &news {
            // The same until it is noted, so a stop in between adds no second line.
            let receipt = format!("linked-plan-{}-{}", plan.id, plan.times_told);
            if !self.delivery.post(&self.reads.node, chat, &receipt, news).await? {
                return Ok(());
            }
        }
        let (plans, project, id) = (self.plans.clone(), self.project.clone(), self.id.clone());
        blocking(move || plans.told(&project, &id, news, now_millis())).await
    }

    async fn stored(&self) -> Result<Option<Plan>, String> {
        let (plans, project, id) = (self.plans.clone(), self.project.clone(), self.id.clone());
        blocking(move || plans.get(&project, &id)).await
    }

    async fn pull_requests(&self) -> Result<RepoPullRequests, String> {
        let (_, host) = self.reads.engine().map_err(reason)?;
        host.pull_requests(&self.repo_url).await
    }

    /// The newest pull request from `branch`, an open one first.
    async fn pull_request(&self, branch: &str) -> Result<Option<SeenPullRequest>, String> {
        let provider = self.pull_requests().await?;
        for status in ["open", "closed"] {
            let wanted = json!({ "status": status, "sourceBranch": branch, "top": 1 });
            let found = provider.call("listPullRequests", vec![wanted]).await?;
            let Some(number) = found.get(0).map(|found| found["number"].clone()) else { continue };
            // Only this one says whether it can merge.
            let read = provider.call("getPullRequest", vec![number.clone()]).await?;
            let head = read["headSha"].as_str().unwrap_or_default();
            let mut seen = seen(&read)?;
            if seen.state == PullRequestState::Open {
                let checks = provider.call("getChecks", vec![number, json!(head)]).await?;
                let mut passed = self.passed.lock().unwrap_or_else(PoisonError::into_inner);
                seen.checks = settled(&mut passed, &seen, checks_of(&checks), self.every);
                // It waits for a review or another rule of the repo.
                if seen.checks == Checks::Passed && read["mergeability"]["state"] == "blocked" {
                    seen.checks = Checks::Pending;
                }
            }
            return Ok(Some(seen));
        }
        Ok(None)
    }

    /// The thread's link and its sandbox, brought back if it was put aside.
    async fn ready(&self, thread: &str) -> Result<(Js, Js), String> {
        let link = self.reads.thread(&self.project, thread).await.map_err(reason)?;
        let id = text(&link.prop("sandboxId"));
        let mut record = self.reads.record(&id).await.map_err(reason)?;
        if status_is(&record, "parked") {
            record = self.reads.change("restore", &id, vec![]).await.map_err(reason)?;
        }
        if !status_is(&record, "ready") {
            return Err("its sandbox is not ready".into());
        }
        Ok((link, record))
    }

    /// Holds the chats of the sandbox `workspace` still: no turn starts in it
    /// until the locks are dropped. An error when one works already.
    async fn hold(&self, workspace: Js) -> Result<Vec<OwnedMutexGuard<()>>, String> {
        let database = self.reads.store().map_err(reason)?.database;
        let (chats, of) = (database.clone(), workspace.clone());
        let mut ids = blocking(move || {
            let chats = chat_facts(&chats, &of)?;
            Ok(items(&chats).iter().map(|chat| text(&chat.prop("id"))).collect::<Vec<_>>())
        })
        .await?;
        ids.sort();
        let locks = self.delivery.locks();
        let mut held = Vec::new();
        for id in &ids {
            held.push(locks.hold(id).await.0);
        }
        if blocking(move || works(&database, &workspace)).await? {
            return Err("its thread has just started to work".into());
        }
        Ok(held)
    }
}

impl Host for ServerHost {
    async fn look(&self, thread: &str) -> Result<Thread, String> {
        let link = self.reads.thread(&self.project, thread).await.map_err(reason)?;
        if link == Js::Undef {
            return Ok(Thread::Missing);
        }
        let failed = |why: &Js, otherwise: &str| {
            let why = text(why);
            Ok(Thread::Failed(if why.is_empty() { otherwise.to_owned() } else { why }))
        };
        match text(&link.prop("state")).as_str() {
            "preparing" => return Ok(Thread::Preparing),
            "started" => {}
            _ => return failed(&link.prop("error"), "Its thread could not start."),
        }
        let record = self.reads.record(&text(&link.prop("sandboxId"))).await.map_err(reason)?;
        let branch = text(&record.prop("branch"));
        let repos = record.prop("repos");
        // Its own repo is checked out first.
        let Some(repo) = items(&repos).first().filter(|_| !branch.is_empty()) else {
            return failed(&record.prop("error"), "Its sandbox is gone.");
        };
        let pull_request = self.pull_request(&branch).await?;
        let merged =
            pull_request.as_ref().is_some_and(|pr| pr.state == PullRequestState::Merged);
        // A sandbox may be closed as soon as its pull request has merged.
        if !merged && !status_is(&record, "ready") && !status_is(&record, "parked") {
            return failed(&record.prop("error"), "Its sandbox was closed.");
        }
        let database = self.reads.store().map_err(reason)?.database;
        let (workspace, first) = (record.prop("workspaceId"), text(&link.prop("processId")));
        let busy = blocking(move || {
            let open = has_open_task(&database, &first).map_err(|error| error.to_string())?;
            Ok(open || works(&database, &workspace)?)
        });
        Ok(Thread::Ready(Sandbox {
            busy: busy.await?,
            branch,
            base: text(&repo.prop("baseSha")),
            pull_request,
        }))
    }

    async fn change(
        &self,
        was: &PlanPart,
        change: impl FnOnce(&mut PlanPart) + Send + 'static,
    ) -> Result<(), String> {
        let (plans, was) = (self.plans.clone(), was.clone());
        let (project, id) = (self.project.clone(), self.id.clone());
        blocking(move || plans.change_part(&project, &id, &was, now_millis(), change)).await
    }

    fn new_thread_id(&self) -> String {
        super::sandbox_thread_starts::new_id()
    }

    async fn start(&self, part: &PlanPart, thread: &str, from: &str) -> Result<(), String> {
        let request = Js::obj(vec![
            ("content", Js::Str(first_message(part, from))),
            ("title", Js::str(&part.title)),
            ("serverId", Js::str(LOCAL)),
            (
                "mainRepo",
                Js::obj(vec![("url", Js::str(&self.repo_url)), ("baseRef", Js::str(from))]),
            ),
        ]);
        let (reads, project) = (self.reads.clone(), self.project.clone());
        let thread = thread.to_owned();
        let started = detached(async move { reads.start(&project, thread, request).await });
        started.await.map(drop).map_err(reason)
    }

    async fn tell(&self, thread: &str, message: String) -> Result<(), String> {
        let (link, _) = self.ready(thread).await?;
        let (chat, receipt) = (text(&link.prop("processId")), Uuid::new_v4().to_string());
        let kind = Kind::Chat { mode: None, effort: None };
        let note =
            Note { receipt: &receipt, text: &message, model: None, source: Js::Undef, kind };
        let message = Message { chat: &chat, note, name: None };
        self.delivery.accept(&self.reads.node, &message).await?
    }

    async fn retarget(&self, url: &str, to: &str) -> Result<(), String> {
        let change = json!({ "targetBranch": to });
        let provider = self.pull_requests().await?;
        provider.call("updatePullRequest", vec![number_of(url)?, change]).await.map(drop)
    }

    async fn move_commits(
        &self,
        thread: &str,
        onto: &str,
        own_from: &str,
    ) -> Result<Moved, String> {
        let (_, record) = self.ready(thread).await?;
        let repos = record.prop("repos");
        let cwd = text(&items(&repos).first().ok_or("its sandbox has no repo")?.prop("path"));
        let branch = text(&record.prop("branch"));
        let (_, host) = self.reads.engine().map_err(reason)?;
        let _held = self.hold(record.prop("workspaceId")).await?;
        let part =
            Move { cwd: &cwd, repo_url: &self.repo_url, branch: &branch, onto, own_from };
        moves::move_commits(part, &host).await.map_err(|error| error.message)
    }

    async fn merge(&self, url: &str, head: &str) -> Result<(), String> {
        let how = json!({ "mergeMethod": "squash", "expectedHeadSha": head });
        let provider = self.pull_requests().await?;
        provider.call("mergePullRequest", vec![number_of(url)?, how]).await.map(drop)
    }
}

/// What a part's thread is asked first.
fn first_message(part: &PlanPart, from: &str) -> String {
    format!(
        "{}\n\nThis is one part of a larger task that is split into pull requests that build on \
         each other. Your branch starts from {from}. Open one pull request for your work, against \
         {from}, once it is ready for review. CoC moves it onto newer commits and merges it when \
         its turn comes, so don't merge it, don't turn on auto-merge and don't change its target \
         branch. That branch changes later, so don't name it in the description.",
        part.brief
    )
}

fn number_of(url: &str) -> Result<Value, String> {
    let number = url.rsplit('/').next().and_then(|number| number.parse::<u64>().ok());
    number.map(|number| json!(number)).ok_or_else(|| format!("{url} is no pull request"))
}

/// A pull request as the provider answers it, its checks still unread.
fn seen(read: &Value) -> Result<SeenPullRequest, String> {
    let field = |name: &str| read[name].as_str().unwrap_or_default().to_owned();
    let (url, status) = (field("url"), field("status"));
    let state = match status.as_str() {
        "open" | "draft" => PullRequestState::Open,
        "merged" => PullRequestState::Merged,
        "closed" => PullRequestState::Closed,
        _ => return Err(format!("{url} was answered without its state")),
    };
    Ok(SeenPullRequest {
        state,
        draft: status == "draft" || read["isDraft"] == true,
        target: field("targetBranch"),
        head: field("headSha"),
        checks: Checks::Pending,
        conflicts: read["mergeability"]["state"] == "conflicting",
        url,
    })
}

/// A failure wins, then anything not known to have ended. No check at all may
/// mean that none has started yet.
fn checks_of(checks: &Value) -> Checks {
    let checks = checks.as_array().map(Vec::as_slice).unwrap_or_default();
    let has = |states: &[&str]| {
        checks.iter().any(|check| states.contains(&check["status"].as_str().unwrap_or("unknown")))
    };
    if has(&["failure", "cancelled"]) {
        Checks::Failed
    } else if has(&["pending", "running", "unknown"]) || !has(&["success"]) {
        Checks::Pending
    } else {
        Checks::Passed
    }
}

/// `now` for the pull request's tip, but `Passed` only when an earlier look
/// found that too: a check that waits for another one only shows up a moment
/// after that one has ended.
fn settled(
    passed: &mut HashMap<String, (String, Instant)>,
    pr: &SeenPullRequest,
    now: Checks,
    every: Duration,
) -> Checks {
    if now != Checks::Passed {
        passed.remove(&pr.url);
        return now;
    }
    let first = passed.entry(pr.url.clone()).or_insert_with(|| (pr.head.clone(), Instant::now()));
    if first.0 != pr.head {
        *first = (pr.head.clone(), Instant::now());
    }
    // Looks right after each other are no two looks.
    if first.1.elapsed() >= every {
        Checks::Passed
    } else {
        Checks::Pending
    }
}

/// Whether a chat of the sandbox `workspace` works, will go on by itself or
/// waits for the user.
pub(super) fn works(database: &Database, workspace: &Js) -> Result<bool, String> {
    let chats = chat_facts(database, workspace)?;
    for chat in items(&chats) {
        let open = has_open_task(database, &text(&chat.prop("id")));
        if open.map_err(|error| error.to_string())? || !items(&chat.prop("pendingMessages")).is_empty() {
            return Ok(true);
        }
    }
    let rows = rule("chats.rows", Js::obj(vec![("chats", chats)]))?;
    Ok(items(&rows).iter().any(|row| {
        let working = ["created", "queued", "running", "cancelling"];
        let waits = [
            "pendingAskUserCount",
            "openDecisionCount",
            "restartResumeAt",
            "usageLimitRetryAt",
        ];
        working.contains(&text(&row.prop("status")).as_str())
            || waits.iter().any(|key| row.prop(key).truthy())
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn checks(states: &[&str]) -> Checks {
        checks_of(&states.iter().map(|state| json!({ "status": state })).collect())
    }

    #[test]
    fn checks_pass_only_when_all_have_ended_well() {
        assert_eq!(checks(&[]), Checks::Pending);
        assert_eq!(checks(&["skipped"]), Checks::Pending);
        assert_eq!(checks(&["success", "running"]), Checks::Pending);
        assert_eq!(checks(&["success", "unknown"]), Checks::Pending);
        assert_eq!(checks(&["success", "skipped", "warning"]), Checks::Passed);
        assert_eq!(checks(&["success", "running", "failure"]), Checks::Failed);
    }

    #[test]
    fn passed_checks_count_after_a_while_and_only_for_the_same_commit() {
        let read = |head: &str| {
            let read = json!({
                "url": "https://github.com/acme/app/pull/7", "status": "open", "headSha": head,
            });
            seen(&read).unwrap()
        };
        let every = Duration::from_millis(20);
        let mut passed = HashMap::new();
        let mut at = |head: &str, now: Checks| settled(&mut passed, &read(head), now, every);
        assert_eq!(at("a", Checks::Passed), Checks::Pending);
        std::thread::sleep(every);
        assert_eq!(at("a", Checks::Passed), Checks::Passed);
        assert_eq!(at("b", Checks::Passed), Checks::Pending, "another commit");
        std::thread::sleep(every);
        assert_eq!(at("b", Checks::Pending), Checks::Pending, "a later check came");
        assert_eq!(at("b", Checks::Passed), Checks::Pending);
        assert_eq!(at("b", Checks::Failed), Checks::Failed);
    }
}
