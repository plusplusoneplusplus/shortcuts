//! A chat's own automations on `AutomationService`: its crons, the wake-ups
//! the agent asked for and its pull request watches.
//!
//! Crons and wake-ups are only there while crons are on, and watches while
//! their clocks run.

use coc_api::v1::automation_trigger::Kind;
use coc_api::v1::{
    Automation, AutomationAction, AutomationActionKind, AutomationRun, AutomationRunStatus,
    AutomationSource, AutomationState, AutomationTrigger, CreateAutomationRequest, IntervalTrigger,
    OnceTrigger, PullRequestTrigger,
};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::values::GROUP_ID_PREFIX;
use coc_native_core::sandbox_manager::date_parse;
use coc_native_core::sqlite::{Database, Error};
use coc_native_core::store::cron::{self, CronRecord, WakeupRecord};
use coc_native_core::store::trigger;
use coc_native_core::triggers::js_text::{slice_units, trim};
use prost_types::Timestamp;
use serde_json::json;

use super::automation_service::automation_id;
use super::{failed, Answer, Code, ConnectError};
use crate::chat_database::ChatDatabase;
use crate::chat_timers::{ChatTimers, CronChange};
use crate::pr_watches::{watch_of, workspace_of_chat, NotCreated, PrWatches};
use crate::stores::Stores;

const CRON: &str = "chat-cron:";
const WATCH: &str = "chat-watch:";
const WAKEUP: &str = "chat-wakeup:";

/// Wake-ups CoC sets for itself have their own place in the app.
const INTERNAL_WAKEUPS: [&str; 2] = ["usage-retry_", "restart-resume_"];
const NAME_LENGTH: usize = 80;

/// Whether the second part of an automation id names a chat's automation.
pub fn is_chat_key(key: &str) -> bool {
    [CRON, WATCH, WAKEUP].iter().any(|prefix| key.starts_with(prefix))
}

#[derive(Clone)]
pub struct ChatAutomations {
    chats: ChatDatabase,
    timers: ChatTimers,
    watches: PrWatches,
}

enum Found {
    Cron(CronRecord),
    Wakeup(WakeupRecord),
    Watch(Js),
}

impl ChatAutomations {
    pub fn new(stores: &Stores) -> Option<Self> {
        Some(Self {
            chats: stores.chats.clone()?,
            timers: stores.chat_timers.clone()?,
            watches: stores.pr_watches.clone()?,
        })
    }

    async fn read<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Database) -> Result<T, Error> + Send + 'static,
    ) -> Result<T, Answer> {
        let read = self.chats.transaction(work).await;
        read.map_err(|error| failed("reading the chats' automations", error))
    }

    /// Those of some workspaces, or of all; of one chat unless it is empty.
    pub async fn list(
        &self,
        workspaces: Option<Vec<String>>,
        chat: String,
    ) -> Result<Vec<Automation>, Answer> {
        let (timers, watching) = (self.timers_on().await?, self.watches_on().await?);
        self.read(move |database| {
            let scopes = match workspaces {
                Some(ids) => ids.into_iter().map(Some).collect(),
                None => vec![None],
            };
            let of_chat = |id: &str| chat.is_empty() || id == chat;
            let mut found = Vec::new();
            for scope in &scopes {
                let scope = scope.as_deref();
                let owner = |stored: &Option<String>| {
                    scope.map(str::to_owned).or(stored.clone()).filter(|id| !id.is_empty())
                };
                let crons = match scope {
                    _ if !timers => Vec::new(),
                    Some(id) => cron::crons_by_workspace(database, id)?,
                    None => cron::all_crons(database)?,
                };
                for cron in crons.iter().filter(|cron| of_chat(&cron.process_id)) {
                    found.extend(owner(&cron.workspace_id).map(|id| of_cron(&id, cron)));
                }
                // One that fired is done.
                let wakeups = match scope {
                    _ if !timers => Vec::new(),
                    Some(id) => cron::wakeups_by_workspace(database, id)?,
                    None => cron::pending_wakeups(database)?,
                };
                let wakeups = wakeups.iter().filter(|wakeup| {
                    wakeup.status == "pending" && asked_for(wakeup) && of_chat(&wakeup.process_id)
                });
                for wakeup in wakeups {
                    found.extend(owner(&wakeup.workspace_id).map(|id| of_wakeup(&id, wakeup)));
                }
                let watches = match scope {
                    _ if !watching => Vec::new(),
                    Some(id) => trigger::get_by_workspace(database, id)?,
                    None => trigger::get_all(database)?,
                };
                for row in watches.iter().filter(|row| of_chat(&row.process_id)) {
                    let watch = watch_of(row)?;
                    if is_pr_watch(&watch) {
                        found.push(of_watch(&watch));
                    }
                }
            }
            Ok(found)
        })
        .await
    }

    /// `id` is the automation's, `key` its second part.
    pub async fn get(&self, workspace: &str, key: &str, id: &str) -> Result<Automation, Answer> {
        Ok(message(workspace, &self.find(workspace, key, id).await?))
    }

    async fn find(&self, workspace: &str, key: &str, id: &str) -> Result<Found, Answer> {
        let own = key.to_owned();
        let on =
            if own.starts_with(WATCH) { self.watches_on().await? } else { self.timers_on().await? };
        if !on {
            return Err(not_found(id));
        }
        let found = self.read(move |database| {
            Ok(if let Some(id) = own.strip_prefix(WAKEUP) {
                cron::get_wakeup(database, id)?.filter(asked_for).map(Found::Wakeup)
            } else if let Some(id) = own.strip_prefix(CRON) {
                let mut cron = cron::get_cron(database, id)?;
                // One stored before crons had a workspace is its chat's.
                if let Some(cron) = cron.as_mut().filter(|cron| cron.workspace_id.is_none()) {
                    cron.workspace_id = workspace_of_chat(database, &cron.process_id)?;
                }
                cron.map(Found::Cron)
            } else {
                let id = own.strip_prefix(WATCH).unwrap_or_default();
                let watch = trigger::get_by_id(database, id)?.as_ref().map(watch_of).transpose()?;
                watch.filter(is_pr_watch).map(Found::Watch)
            })
        });
        let found = found.await?.ok_or_else(|| not_found(id))?;
        let owner = match &found {
            Found::Cron(cron) => cron.workspace_id.clone(),
            Found::Wakeup(wakeup) => wakeup.workspace_id.clone(),
            Found::Watch(watch) => Some(watch.prop("workspaceId").js_string()),
        };
        if owner.as_deref() != Some(workspace) {
            let owner = owner.unwrap_or_else(|| "unknown".to_owned());
            eprintln!("[automation-scope] {key} requested through workspace {workspace} but belongs to {owner}");
            return Err(not_found(id));
        }
        Ok(found)
    }

    /// Pause or resume one.
    pub async fn set_state(
        &self,
        workspace: &str,
        key: &str,
        id: &str,
        state: AutomationState,
    ) -> Result<Automation, Answer> {
        let pause = match state {
            AutomationState::Active => false,
            AutomationState::Paused => true,
            _ => {
                let why = "a chat automation can only be set ACTIVE or PAUSED";
                return Err(ConnectError::new(Code::InvalidArgument, why).into());
            }
        };
        let changing = |error: String| failed("changing the chat's automation", error);
        let changed = match self.find(workspace, key, id).await? {
            Found::Wakeup(_) => return Err(refused("a wake-up can only be cancelled")),
            Found::Cron(cron) => {
                let change = if pause { CronChange::Pause } else { CronChange::Resume };
                let changed = self.timers.change_cron(cron.id, change).await.map_err(changing)?;
                changed.map(|changed| changed.map(Found::Cron))
            }
            Found::Watch(watch) => {
                let target = if pause { "paused" } else { "active" };
                let watch = watch.prop("id").js_string();
                let changed = self.watches.set_status(watch, target).await.map_err(changing)?;
                changed.map(|changed| changed.map(Found::Watch))
            }
        };
        let changed = changed.ok_or_else(|| not_found(id))?.map_err(refused)?;
        Ok(message(workspace, &changed))
    }

    /// A pull request watch for a chat, or with `run_once` a one-time fix.
    pub async fn create(&self, req: CreateAutomationRequest) -> Result<Automation, Answer> {
        if !self.watches_on().await? {
            let why = "pull request watches are off on this server";
            return Err(ConnectError::new(Code::Unimplemented, why).into());
        }
        let workspace = if req.project_id.is_empty() { req.repo_id } else { req.project_id };
        let triggers = req.automation.map(|wanted| wanted.triggers).unwrap_or_default();
        let mut triggers = triggers.into_iter().map(|trigger| trigger.kind);
        let pr = match (triggers.next(), triggers.next()) {
            (Some(Some(Kind::PullRequest(pr))), None) => pr,
            _ => PullRequestTrigger::default(),
        };
        if pr.origin_id.is_empty() || pr.pr_id.is_empty() {
            let why = "a chat automation needs exactly one pull_request trigger with origin_id and pr_id";
            return Err(ConnectError::new(Code::InvalidArgument, why).into());
        }
        let wide = pr.fix_conflicts && !req.run_once;
        let request = json!({
            "processId": req.chat_id,
            "event": {
                "type": "condition-monitor", "monitor": "ci-failure",
                "originId": pr.origin_id, "prId": pr.pr_id,
                "repairScope": if wide { "ci-and-conflicts" } else { "ci" },
            },
        });
        let created = match req.run_once {
            true => self.watches.repair_once(workspace, request).await,
            false => self.watches.create(workspace, request, true).await,
        };
        created.map(|watch| of_watch(&watch)).map_err(|why| match why {
            NotCreated::Invalid(why) => ConnectError::new(Code::InvalidArgument, why).into(),
            NotCreated::Conflict(why) => refused(why),
            NotCreated::Failed(error) => failed("creating the pull request watch", error),
        })
    }

    pub async fn remove(&self, workspace: &str, key: &str, id: &str) -> Result<(), Answer> {
        let removed = match self.find(workspace, key, id).await? {
            // One that fired or was cancelled has nothing left to stop.
            Found::Wakeup(wakeup) => self.timers.cancel_wakeup(wakeup.id).await,
            Found::Cron(cron) => {
                self.timers.change_cron(cron.id, CronChange::Cancel).await.map(|_| ())
            }
            Found::Watch(watch) => self.watches.remove(watch.prop("id").js_string()).await,
        };
        removed.map_err(|error| failed("deleting the chat's automation", error))
    }
}

/// How long a read waits after a start for Node to say whether chat timers
/// are on, and for the pull request watches to start.
const KNOWN_WITHIN: std::time::Duration = std::time::Duration::from_secs(20);

impl ChatAutomations {
    /// Whether crons and wake-ups are on. Right after a start Node may not have
    /// said yet: that waits, and is an error past [`KNOWN_WITHIN`], never an
    /// empty list.
    async fn timers_on(&self) -> Result<bool, Answer> {
        self.timers.known_on(KNOWN_WITHIN).await.ok_or_else(|| {
            not_ready("Node has not said whether chat crons and wake-ups are on")
        })
    }

    /// Whether the pull request watches are on (see [`Self::timers_on`]).
    async fn watches_on(&self) -> Result<bool, Answer> {
        (self.watches.known_on(KNOWN_WITHIN).await)
            .ok_or_else(|| not_ready("the pull request watches have not started"))
    }
}

fn not_ready(why: &str) -> Answer {
    let why = format!("the chats' automations are not ready: {why} ({}s after the call)", KNOWN_WITHIN.as_secs());
    ConnectError::new(Code::Unavailable, why).into()
}

fn not_found(id: &str) -> Answer {
    ConnectError::new(Code::NotFound, format!("automation {id} not found")).into()
}

fn refused(why: impl Into<String>) -> Answer {
    ConnectError::new(Code::FailedPrecondition, why).into()
}

/// A wake-up the agent asked for.
fn asked_for(wakeup: &WakeupRecord) -> bool {
    !INTERNAL_WAKEUPS.iter().any(|prefix| wakeup.id.starts_with(prefix))
}

/// A CI watch, and not a rule of the Sentinel to-dos.
fn is_pr_watch(watch: &Js) -> bool {
    let event = watch.prop("event");
    !watch.prop("binding").truthy()
        && event.prop("type") == Js::str("condition-monitor")
        && event.prop("monitor") == Js::str("ci-failure")
}

fn message(workspace: &str, found: &Found) -> Automation {
    match found {
        Found::Cron(cron) => of_cron(workspace, cron),
        Found::Wakeup(wakeup) => of_wakeup(workspace, wakeup),
        Found::Watch(watch) => of_watch(watch),
    }
}

/// An instant as JavaScript's `Date` reads it, if it does.
pub fn instant(text: &str) -> Option<Timestamp> {
    let ms = Some(date_parse(text)).filter(|ms| ms.is_finite())? as i64;
    Some(Timestamp {
        seconds: ms.div_euclid(1000),
        nanos: ms.rem_euclid(1000) as i32 * 1_000_000,
    })
}

fn maybe(text: &Option<String>) -> Option<Timestamp> {
    text.as_deref().and_then(instant)
}

/// What all three have in common.
fn base(workspace: &str, key: String, chat: &str, kind: Kind) -> Automation {
    let project = workspace.starts_with(GROUP_ID_PREFIX);
    let place = |here: bool| if here { workspace.to_owned() } else { String::new() };
    Automation {
        id: automation_id(workspace, &key),
        project_id: place(project),
        repo_id: place(!project),
        chat_id: chat.to_owned(),
        triggers: vec![AutomationTrigger { kind: Some(kind) }],
        source: AutomationSource::User.into(),
        ..Default::default()
    }
}

fn prompt(prompt: &str, model: &Option<String>) -> Option<AutomationAction> {
    Some(AutomationAction {
        kind: AutomationActionKind::Prompt.into(),
        prompt: prompt.to_owned(),
        model: model.clone().unwrap_or_default(),
        ..Default::default()
    })
}

fn run_status(failed: bool) -> i32 {
    let status = if failed { AutomationRunStatus::Failed } else { AutomationRunStatus::Succeeded };
    status.into()
}

fn of_cron(workspace: &str, cron: &CronRecord) -> Automation {
    let kind = Kind::Interval(IntervalTrigger { interval_ms: cron.interval_ms as i64 });
    let (state, reason) = match cron.status.as_str() {
        "active" => (AutomationState::Active, ""),
        "paused" => (AutomationState::Paused, cron.paused_reason.as_deref().unwrap_or("paused")),
        status @ ("cancelled" | "expired") => (AutomationState::Stopped, status),
        _ => (AutomationState::Stopped, ""),
    };
    let last = cron.last_tick_at.as_deref().filter(|at| !at.is_empty());
    Automation {
        name: cron.description.clone(),
        action: prompt(&cron.prompt, &cron.model),
        state: state.into(),
        state_reason: reason.to_owned(),
        created_at: instant(&cron.created_at),
        next_run_at: maybe(&cron.next_tick_at).filter(|_| state == AutomationState::Active),
        expires_at: instant(&cron.expires_at),
        run_count: cron.tick_count as i32,
        last_run: last.map(|at| AutomationRun {
            status: run_status(cron.consecutive_failures > 0.0),
            trigger: "cron".to_owned(),
            started_at: instant(at),
            chat_id: cron.process_id.clone(),
            ..Default::default()
        }),
        ..base(workspace, format!("{CRON}{}", cron.id), &cron.process_id, kind)
    }
}

/// The first line of a prompt, cut to fit a list row.
fn wakeup_name(prompt: &str) -> String {
    match prompt.split('\n').map(trim).find(|line| !line.is_empty()) {
        None => "Wake-up".to_owned(),
        Some(line) if line.encode_utf16().count() > NAME_LENGTH => {
            format!("{}…", slice_units(line, NAME_LENGTH - 1))
        }
        Some(line) => line.to_owned(),
    }
}

fn of_wakeup(workspace: &str, wakeup: &WakeupRecord) -> Automation {
    let fires_at = instant(&wakeup.fires_at);
    let pending = wakeup.status == "pending";
    let failed = wakeup.status == "failed";
    let state = if pending { AutomationState::Active } else { AutomationState::Stopped };
    let fired = wakeup.fired_at.as_deref().filter(|at| !at.is_empty());
    Automation {
        name: wakeup_name(&wakeup.prompt),
        action: prompt(&wakeup.prompt, &wakeup.model),
        state: state.into(),
        state_reason: if pending { String::new() } else { wakeup.status.clone() },
        created_at: instant(&wakeup.created_at),
        next_run_at: fires_at.filter(|_| pending),
        run_count: i32::from(failed || wakeup.status == "fired"),
        last_run: fired.map(|at| AutomationRun {
            status: run_status(failed),
            trigger: "wakeup".to_owned(),
            started_at: instant(at),
            chat_id: wakeup.process_id.clone(),
            error: wakeup.failure_reason.clone().unwrap_or_default(),
            ..Default::default()
        }),
        ..base(
            workspace,
            format!("{WAKEUP}{}", wakeup.id),
            &wakeup.process_id,
            Kind::Once(OnceTrigger { fires_at }),
        )
    }
}

/// Whether a repair status says that a person, or a new commit, must act.
fn gave_up(repair_status: &str) -> bool {
    let status = repair_status.to_ascii_lowercase();
    ["human action required", "exhausted", "ambiguous"].iter().any(|sign| status.contains(sign))
}

fn of_watch(watch: &Js) -> Automation {
    let text = |value: Js| if let Js::Str(text) = value { text } else { String::new() };
    let event = watch.prop("event");
    let (status, outcome) = (text(watch.prop("status")), text(watch.prop("outcome")));
    let repair_status = text(event.prop("repairStatus"));
    let pr = text(event.prop("prId"));
    let stopped = matches!(status.as_str(), "disarmed" | "expired") || !outcome.is_empty();
    let state = match status.as_str() {
        _ if stopped => AutomationState::Stopped,
        "paused" => AutomationState::Paused,
        _ => AutomationState::Active,
    };
    let kind = Kind::PullRequest(PullRequestTrigger {
        origin_id: text(event.prop("originId")),
        pr_id: pr.clone(),
        fix_conflicts: event.prop("repairScope") == Js::str("ci-and-conflicts"),
        gave_up: gave_up(&repair_status),
        repair_status,
    });
    let next = instant(&text(watch.prop("nextTickAt"))).filter(|_| status == "active");
    let workspace = text(watch.prop("workspaceId"));
    let key = format!("{WATCH}{}", text(watch.prop("id")));
    Automation {
        name: format!("Fix CI on pull request {pr}"),
        action: prompt("", &None),
        state: state.into(),
        state_reason: match () {
            () if !outcome.is_empty() => outcome,
            () if stopped || status == "paused" => status,
            () => String::new(),
        },
        created_at: instant(&text(watch.prop("createdAt"))),
        running: watch.prop("inFlight").truthy(),
        next_run_at: next,
        expires_at: instant(&text(watch.prop("expiresAt"))),
        ..base(&workspace, key, &text(watch.prop("processId")), kind)
    }
}
