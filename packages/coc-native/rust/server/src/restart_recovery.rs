//! What a restart left behind in the chats, when no Node server runs
//! (`without_node`): a chat whose turn was cut off is ended or waits again,
//! lines about commands that no longer run go away, and seconds later a chat
//! that was cut off is told to continue (coc's `finalize-orphaned-turn.ts`,
//! `restart-resume.ts` and the start in its `server/index.ts`).
//!
//! The plan to continue a chat is its `metadata.restartResume`, which pages
//! show; the message itself is a wake-up of [`ChatTimers`].

use std::collections::HashSet;
use std::sync::{Mutex, PoisonError};

use coc_api_core::chat_status::{restart_recovery, Status};
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::processes::restart_intent::{
    classify_restart_run, clear_restart_intent, merge_restart_candidates, record_startup_recovery,
    EndTime, RestartProcess, RestartVerdict,
};
use coc_native_core::provider_rules::{
    recently_active, resume_change, resume_plan, EarlierResume, ResumeChange, ResumePlan,
};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::values::date_parse;
use coc_native_core::sqlite::{Database, Error as SqliteError, Parameters, Value as SqlValue};
use coc_native_core::store::cron::{self, WakeupRecord};
use coc_native_core::store::process_ops::{get_turns_json, get_workspaces_json};
use coc_native_core::transcripts::json::Json;
use coc_native_core::triggers::lifecycle::random_uuid;
use serde_json::{json, Value};

use crate::chat_database::ChatDatabase;
use crate::chat_timers::ChatTimers;
use crate::live_config::LiveConfig;
use crate::own_queues::OwnQueues;
use crate::queue_place::SANDBOX_PREFIX;
use crate::running_work::{end_reply, head, update, write_status_line};
use crate::stores::Stores;

const ORPHANED: &str = "Process orphaned by server restart";
const CONTINUE: &str = "Continue where you left off. The CoC server restarted during your last turn, so it stopped partway. Check the current state of files and commands before repeating work.";
/// Providers and connections to other servers are ready by then.
const CONTINUE_AFTER_MS: f64 = 10_000.0;
const PLAN: &str = "restartResume";

type Stored<T> = Result<T, SqliteError>;

pub struct RestartRecovery {
    chats: ChatDatabase,
    timers: Option<ChatTimers>,
    settings: LiveConfig,
    data_dir: String,
    cut_off: Mutex<CutOff>,
}

/// What the start found.
#[derive(Default)]
struct CutOff {
    chats: Vec<String>,
    /// The list on disk of what the restart cut off, which goes once the chats
    /// have a plan.
    intent: Option<String>,
}

impl RestartRecovery {
    pub fn new(stores: &Stores, data_dir: &str) -> Option<Self> {
        Some(Self {
            chats: stores.chats.clone()?,
            timers: stores.chat_timers.clone(),
            settings: stores.settings.clone()?,
            data_dir: data_dir.to_owned(),
            cut_off: Mutex::default(),
        })
    }

    /// Settle the chats that the last run left in the middle of something.
    /// Those in `continued` have a task that goes on with them.
    pub fn settle(&self, continued: &HashSet<String>) -> Result<(), String> {
        let database = self.chats.get().ok_or("the chat database is not open")?;
        let failed = |error: SqliteError| error.to_string();
        let (mut chats, settled) = settle_chats(&database, continued).map_err(failed)?;
        if settled > 0 {
            eprintln!("[coc-server] settled {settled} chat(s) that the restart cut off");
        }
        drop_status_lines(&database).map_err(failed)?;
        // Saved first: another stop before they have a plan finds them again.
        let (now, pid) = (now_millis() as f64, f64::from(std::process::id()));
        let mut intent = None;
        if let Some(saved) = record_startup_recovery(&self.data_dir, &chats, now, pid) {
            let interrupted = interrupted(&database, &saved).map_err(failed)?;
            chats = merge_restart_candidates(&[chats, interrupted]);
            intent = saved.get("id").and_then(Json::as_str).map(str::to_owned);
        }
        *self.cut_off() = CutOff { chats, intent };
        Ok(())
    }

    /// Plan to continue the chats that were cut off.
    pub async fn resume(&self) {
        let CutOff { chats, intent } = std::mem::take(&mut *self.cut_off());
        // Of an earlier run, which may have ended before it could settle them.
        match self.with_plans().await {
            Ok(planned) => {
                for chat in planned {
                    self.changed(&chat).await;
                }
            }
            Err(error) => eprintln!("[coc-server] cannot read the chats to continue: {error}"),
        }
        let mut count = 0;
        for chat in chats {
            match self.plan(&chat).await {
                Ok(planned) => count += usize::from(planned),
                Err(error) => {
                    eprintln!("[coc-server] cannot plan to continue the chat {chat}: {error}");
                }
            }
        }
        if count > 0 {
            eprintln!("[coc-server] {count} chat(s) that the restart cut off continue soon");
        }
        if let Some(intent) = intent {
            clear_restart_intent(&self.data_dir, &intent);
        }
    }

    /// Queue the turns that hand a chat its person's answer, which was stored
    /// but whose task was lost.
    pub async fn hand_over_answers(&self, queues: &OwnQueues) -> Result<(), String> {
        let read = |database: &Database| {
            let answered = "SELECT id FROM processes
                WHERE json_extract(metadata, '$.__pendingAskUserAnswer') IS NOT NULL";
            let mut heads = Vec::new();
            for chat in ids(database, answered)? {
                heads.extend(head(database, &chat)?.map(|head| (chat, head)));
            }
            Ok(heads)
        };
        let queued = queues.continued(true);
        for (chat, head) in self.chats.transaction(read).await? {
            if queued.contains(&chat) {
                continue;
            }
            let mut payload = Js::obj(vec![
                ("kind", Js::str("chat")),
                ("processId", Js::str(&*chat)),
                // The turn makes its message from the stored answer.
                ("prompt", Js::str("")),
                ("mode", Js::str("ask")),
                ("context", Js::obj(vec![("askUserResume", Js::Bool(true))])),
            ]);
            for (key, value) in [
                ("workingDirectory", head.prop("workingDirectory")),
                ("workspaceId", head.prop("metadata").prop("workspaceId")),
            ] {
                if value.truthy() {
                    payload.set(key, value);
                }
            }
            let task = Js::obj(vec![
                ("processId", Js::str(&*chat)),
                ("type", Js::str("chat")),
                ("priority", Js::str("normal")),
                ("payload", payload),
                ("config", Js::obj(vec![])),
                ("displayName", Js::str("Answer received")),
            ]);
            queues.add(task).await??;
        }
        Ok(())
    }

    /// `chat` changed: its plan may be over.
    pub async fn changed(&self, chat: &str) {
        if let Err(error) = self.follow(chat).await {
            eprintln!("[coc-server] cannot update the plan to continue the chat {chat}: {error}");
        }
    }

    /// `chat-act` for the plan to continue a chat; `None`: it is about
    /// something else.
    pub async fn act(&self, body: &Value) -> Option<Result<Value, String>> {
        let chat = body["chatId"].as_str()?;
        let done = match body["act"].as_str()? {
            "resume-restart" => self.resume_now(chat).await,
            "cancel-restart-resume" => self.cancel(chat).await,
            _ => return None,
        };
        Some(done.map(|done| json!({ "done": done })))
    }

    /// Continue `chat` now; false when it has no plan to.
    async fn resume_now(&self, chat: &str) -> Result<bool, String> {
        let Some((head, plan)) = self.planned(chat).await? else { return Ok(false) };
        let Some(timers) = self.timers().filter(|_| !plan.fired) else { return Ok(false) };
        if text(&head, "status") != Some("failed") {
            self.follow(chat).await?;
            return Ok(false);
        }
        timers.cancel_wakeup(plan.wakeup.clone()).await?;
        let mut state = plan.state;
        let wakeup = wakeup_id();
        state.set("wakeupId", Js::str(&*wakeup));
        state.set("firesAt", Js::str(iso_from_millis(now_millis())));
        self.write(chat, Some(state)).await?;
        timers.add_wakeup(message(chat, wakeup, &head), 0.0).await?;
        Ok(true)
    }

    /// Don't continue `chat`; false when it has no plan to.
    async fn cancel(&self, chat: &str) -> Result<bool, String> {
        let Some((_, plan)) = self.planned(chat).await? else { return Ok(false) };
        if plan.fired {
            return Ok(false);
        }
        if let Some(timers) = &self.timers {
            timers.cancel_wakeup(plan.wakeup).await?;
        }
        self.write(chat, None).await?;
        Ok(true)
    }

    fn cut_off(&self) -> std::sync::MutexGuard<'_, CutOff> {
        self.cut_off.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The timers, unless the settings turn them off.
    fn timers(&self) -> Option<&ChatTimers> {
        let on = |section: &str, key: &str| {
            let config = self.settings.snapshot()?.config;
            Some(config.prop(section).prop(key) == Js::Bool(true))
        };
        self.timers.as_ref().filter(|_| on("cron", "enabled") == Some(true))
    }

    fn enabled(&self) -> bool {
        let config = self.settings.snapshot().map(|open| open.config);
        config
            .is_some_and(|config| config.prop("chat").prop("restartAutoResume") != Js::Bool(false))
    }

    async fn plan(&self, chat: &str) -> Result<bool, String> {
        let Some(timers) = self.timers().filter(|_| self.enabled()) else { return Ok(false) };
        let id = chat.to_owned();
        let now = now_millis() as f64;
        let read = move |database: &Database| {
            cron::ensure_wakeups_table(database)?;
            let Some(head) = head(database, &id)? else { return Ok(None) };
            let kind = head.prop("metadata").prop("type");
            // Without a session there is nothing to continue.
            if text(&head, "status") != Some("failed")
                || head.prop("archived").truthy()
                || !(kind.is_nullish() || kind == Js::str("chat"))
                || !head.prop("sdkSessionId").truthy()
            {
                return Ok(None);
            }
            let turns = Js::parse(&get_turns_json(database, &id)?);
            let last = match &turns {
                Some(Js::Arr(turns)) => turns.last().map(|turn| turn.prop("timestamp")),
                _ => None,
            };
            let times = [last.unwrap_or(Js::Undef), head.prop("endTime"), head.prop("startTime")];
            let times: Vec<f64> = times.iter().filter_map(time).collect();
            if !recently_active(&times, now) {
                return Ok(None);
            }
            let earlier = Plan::of(&head);
            let wakeup = match &earlier {
                Some(plan) if !plan.fired => cron::get_wakeup(database, &plan.wakeup)?,
                _ => None,
            };
            Ok(Some((head, earlier, wakeup.map(|wakeup| wakeup.status))))
        };
        let Some((head, earlier, wakeup)) = self.chats.transaction(read).await? else {
            return Ok(false);
        };
        // That of an earlier start must not fire beside the new one.
        let waiting = wakeup.as_deref() == Some("pending");
        if let Some(plan) = earlier.as_ref().filter(|_| waiting) {
            timers.cancel_wakeup(plan.wakeup.clone()).await?;
        }
        let earlier = earlier.map(|plan| EarlierResume {
            attempt: plan.attempt,
            fired: plan.fired,
            wakeup_cancelled: waiting,
            wakeup_status: wakeup.filter(|_| !waiting),
        });
        let attempt = match resume_plan(earlier.as_ref()) {
            ResumePlan::Skip => return Ok(false),
            ResumePlan::Schedule(attempt) => attempt,
            ResumePlan::GiveUp(attempt) => {
                self.write(chat, None).await?;
                eprintln!("[coc-server] the chat {chat} was cut off {attempt} times in a row, so it does not continue");
                return Ok(false);
            }
        };
        let wakeup = wakeup_id();
        let state = Js::obj(vec![
            ("interruptedAt", Js::str(iso_from_millis(now as i64))),
            ("firesAt", Js::str(iso_from_millis((now + CONTINUE_AFTER_MS) as i64))),
            ("attempt", Js::Num(attempt)),
            ("wakeupId", Js::str(&*wakeup)),
        ]);
        self.write(chat, Some(state)).await?;
        timers.add_wakeup(message(chat, wakeup, &head), CONTINUE_AFTER_MS).await?;
        Ok(true)
    }

    async fn follow(&self, chat: &str) -> Result<(), String> {
        let Some((head, plan)) = self.planned(chat).await? else { return Ok(()) };
        let fires_at = time(&plan.state.prop("firesAt"));
        let status = text(&head, "status").unwrap_or_default();
        match resume_change(status, plan.fired, fires_at, now_millis() as f64) {
            ResumeChange::None => Ok(()),
            ResumeChange::Cancel => self.cancel(chat).await.map(drop),
            ResumeChange::Clear => self.write(chat, None).await,
            ResumeChange::MarkFired => {
                let mut state = plan.state;
                state.set("fired", Js::Bool(true));
                self.write(chat, Some(state)).await
            }
        }
    }

    /// The finished chats that still have a plan.
    async fn with_plans(&self) -> Result<Vec<String>, String> {
        let read = |database: &Database| {
            ids(
                database,
                "SELECT id FROM processes WHERE status IN ('completed', 'cancelled')
                    AND json_extract(metadata, '$.restartResume') IS NOT NULL",
            )
        };
        self.chats.transaction(read).await
    }

    async fn planned(&self, chat: &str) -> Result<Option<(Js, Plan)>, String> {
        let chat = chat.to_owned();
        let read = move |database: &Database| {
            let head = head(database, &chat)?;
            Ok(head.and_then(|head| Plan::of(&head).map(|plan| (head, plan))))
        };
        self.chats.transaction(read).await
    }

    /// Store the plan `state`, or that there is none. A chat that ended well in
    /// the meantime gets none, and its wake-up goes.
    async fn write(&self, chat: &str, state: Option<Js>) -> Result<(), String> {
        let id = chat.to_owned();
        let wakeup = state.as_ref().map(|state| state.prop("wakeupId").js_string());
        let write = move |database: &Database| {
            let Some(head) = head(database, &id)? else { return Ok(false) };
            let over = matches!(text(&head, "status"), Some("completed" | "cancelled"));
            let refused = over && state.is_some();
            let mut metadata = head.prop("metadata");
            match state.filter(|_| !over) {
                Some(state) => metadata.set(PLAN, state),
                None if metadata.get(PLAN).is_some() => metadata.remove(PLAN),
                None => return Ok(refused),
            }
            update(database, &id, vec![("metadata", metadata)])?;
            Ok(refused)
        };
        let refused = self.chats.transaction(write).await?;
        match (wakeup, &self.timers) {
            (Some(wakeup), Some(timers)) if refused => timers.cancel_wakeup(wakeup).await,
            _ => Ok(()),
        }
    }
}

/// The plan to continue a chat.
struct Plan {
    state: Js,
    wakeup: String,
    attempt: f64,
    fired: bool,
}

impl Plan {
    fn of(head: &Js) -> Option<Self> {
        let state = head.prop("metadata").prop(PLAN);
        let (Js::Str(wakeup), Js::Str(_), Js::Num(attempt)) =
            (state.prop("wakeupId"), state.prop("firesAt"), state.prop("attempt"))
        else {
            return None;
        };
        Some(Self { wakeup, attempt, fired: state.prop("fired").truthy(), state })
    }
}

fn wakeup_id() -> String {
    let id = random_uuid().replace('-', "");
    format!("restart-resume_{}", &id[..16])
}

/// The wake-up that has `chat` continue.
fn message(chat: &str, id: String, head: &Js) -> WakeupRecord {
    let workspace = head.prop("metadata").prop("workspaceId");
    WakeupRecord {
        id,
        process_id: chat.to_owned(),
        prompt: CONTINUE.to_owned(),
        model: None,
        status: "pending".to_owned(),
        // Set when it is added.
        created_at: String::new(),
        fires_at: String::new(),
        fired_at: None,
        failure_reason: None,
        workspace_id: match workspace {
            Js::Str(workspace) => Some(workspace),
            _ => None,
        },
    }
}

/// Settle every chat that is still marked as running: the ones that failed so,
/// which can continue, and how many there were.
fn settle_chats(database: &Database, continued: &HashSet<String>) -> Stored<(Vec<String>, usize)> {
    let running =
        ids(database, "SELECT id FROM processes WHERE status IN ('running', 'cancelling')")?;
    let mut failed = Vec::new();
    for chat in &running {
        let goes_on = database.transaction(|| settle_chat(database, chat, continued))?;
        if goes_on {
            failed.push(chat.clone());
        }
    }
    Ok((failed, running.len()))
}

/// Whether `chat` failed and can continue.
fn settle_chat(database: &Database, chat: &str, continued: &HashSet<String>) -> Stored<bool> {
    let Some(head) = head(database, chat)? else { return Ok(false) };
    let mut metadata = head.prop("metadata");
    let mut compaction = metadata.prop("compaction");
    let compacting = text(&compaction, "state") == Some("running");
    let status = Status::parse(text(&head, "status").unwrap_or_default());
    let prior = Status::parse(text(&compaction, "priorStatus").unwrap_or_default());
    let queued = matches!(status, Status::Running) && continued.contains(chat);
    let settled = restart_recovery(&status, compacting, &prior, queued);
    let status = settled.status.name().unwrap_or("failed");
    let now = iso_from_millis(now_millis());
    if compacting {
        compaction.set("state", Js::str("failed"));
        compaction.set("error", Js::str("Compaction interrupted by server restart"));
        compaction.set("completedAt", Js::str(now));
        metadata.set("compaction", compaction);
        update(database, chat, vec![("status", Js::str(status)), ("metadata", metadata)])?;
        return Ok(false);
    }
    let (empty, reason) = match status {
        "cancelled" => (String::new(), "Process cancelled"),
        _ => (format!("Error: {ORPHANED}"), ORPHANED),
    };
    end_reply(database, chat, &empty, reason, &now)?;
    let mut fields = vec![("status", Js::str(status))];
    if status != "queued" {
        fields.push(("endTime", Js::str(&*now)));
    }
    if status == "failed" {
        fields.push(("error", Js::str(ORPHANED)));
    }
    update(database, chat, fields)?;
    Ok(settled.resume)
}

/// Commands that chats left running are only known while the server runs, so
/// no chat has any now.
fn drop_status_lines(database: &Database) -> Stored<()> {
    let with_line = "SELECT id FROM processes WHERE status NOT IN ('running', 'cancelling')
        AND json_extract(metadata, '$.liveStatus.text') IS NOT NULL";
    for chat in ids(database, with_line)? {
        database.transaction(|| write_status_line(database, &chat, &json!([])))?;
    }
    Ok(())
}

/// The chats of `intent` that failed because the last run was stopped, marked
/// so.
fn interrupted(database: &Database, intent: &Json) -> Stored<Vec<String>> {
    let requested_at = intent.get("requestedAt").and_then(Json::as_str);
    let known: HashSet<String> = match Js::parse(&get_workspaces_json(database)?) {
        Some(Js::Arr(all)) => {
            all.iter().map(|workspace| workspace.prop("id").js_string()).collect()
        }
        _ => HashSet::new(),
    };
    let runs = intent.get("runs").and_then(Json::as_array).unwrap_or(&[]);
    let mut interrupted = Vec::new();
    for run in runs {
        let Some(chat) = run.get("processId").and_then(Json::as_str) else { continue };
        let process = head(database, chat)?.map(|head| RestartProcess {
            archived: head.prop("archived").truthy(),
            workspace_id: text(&head.prop("metadata"), "workspaceId").map(str::to_owned),
            status: text(&head, "status").unwrap_or_default().to_owned(),
            end_time: text(&head, "endTime")
                .map_or(EndTime::Missing, |end| EndTime::Text(end.to_owned())),
            error: text(&head, "error").map(str::to_owned),
        });
        let classify = |exists| classify_restart_run(run, process.as_ref(), requested_at, exists);
        let mut verdict = classify(None);
        if let RestartVerdict::CheckWorkspace(workspace) = &verdict {
            // The work of a sandbox that was removed is discarded.
            let sandbox = workspace.starts_with(SANDBOX_PREFIX);
            verdict = classify(Some(!sandbox || known.contains(workspace)));
        }
        let RestartVerdict::Interrupted { error } = verdict else { continue };
        if let Some(error) = error {
            update(database, chat, vec![("error", Js::str(error))])?;
        }
        interrupted.push(chat.to_owned());
    }
    Ok(interrupted)
}

fn text<'a>(value: &'a Js, key: &str) -> Option<&'a str> {
    match value.get(key) {
        Some(Js::Str(text)) => Some(text),
        _ => None,
    }
}

fn time(value: &Js) -> Option<f64> {
    match value {
        Js::Str(text) if !text.is_empty() => Some(date_parse(text)).filter(|at| at.is_finite()),
        _ => None,
    }
}

fn ids(database: &Database, query: &str) -> Stored<Vec<String>> {
    let rows = database.prepare(query).all(&Parameters::default())?;
    let id = |row: &coc_native_core::sqlite::Row| match row.get("id") {
        Some(SqlValue::Text(id)) => Some(id.clone()),
        _ => None,
    };
    Ok(rows.iter().filter_map(id).collect())
}

#[cfg(test)]
mod tests;
