//! What a restart left behind in the chats, when no Node server runs
//! (`without_node`): a chat whose turn was cut off is ended or waits again,
//! lines about commands that no longer run go away, and seconds later a chat
//! that was cut off is told to continue (coc's `finalize-orphaned-turn.ts`,
//! `restart-resume.ts` and the start in its `server/index.ts`).
//!
//! The plan to continue a chat is its `metadata.restartResume`, which pages
//! show; the message itself is one of its [`ChatPlans`].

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
use coc_native_core::sqlite::{Database, Error as SqliteError, Parameters};
use coc_native_core::store::process_ops::{get_turns_json, get_workspaces_json};
use coc_native_core::store::{cron, process};
use coc_native_core::transcripts::json::Json;
use serde_json::{json, Value};

use crate::chat_plans::{text, time, ChatPlans, Kind};
use crate::own_queues::OwnQueues;
use crate::queue_place::SANDBOX_PREFIX;
use crate::running_work::{end_reply, head, update, write_status_line};
use crate::stores::Stores;
use crate::turn_start::came_since;

const ORPHANED: &str = "Process orphaned by server restart";
/// The plans to continue a chat.
const PLANS: Kind = Kind {
    key: "restartResume",
    prefix: "restart-resume_",
    message: "Continue where you left off. The CoC server restarted during your last turn, so it stopped partway. Check the current state of files and commands before repeating work.",
};
/// Providers and connections to other servers are ready by then.
const CONTINUE_AFTER_MS: f64 = 10_000.0;

type Stored<T> = Result<T, SqliteError>;

pub struct RestartRecovery {
    plans: ChatPlans,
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

/// The turn that hands `chat` (its record is `head`) the answers stored with it
/// (coc's `buildAskUserResumeTaskInput`).
pub(crate) fn answers_task(chat: &str, head: &Js) -> Js {
    let mut payload = Js::obj(vec![
        ("kind", Js::str("chat")),
        ("processId", Js::str(chat)),
        // The turn makes its message from the stored answers.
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
    Js::obj(vec![
        ("processId", Js::str(chat)),
        ("type", Js::str("chat")),
        ("priority", Js::str("normal")),
        ("payload", payload),
        ("config", Js::obj(vec![])),
        ("displayName", Js::str("Answer received")),
    ])
}

impl RestartRecovery {
    pub fn new(stores: &Stores, data_dir: &str) -> Option<Self> {
        Some(Self {
            plans: ChatPlans::new(stores, PLANS)?,
            data_dir: data_dir.to_owned(),
            cut_off: Mutex::default(),
        })
    }

    /// Settle the chats that the last run left in the middle of something.
    /// Those in `continued` have a task that goes on with them.
    pub fn settle(&self, continued: &HashSet<String>) -> Result<(), String> {
        let database = self.plans.chats.get().ok_or("the chat database is not open")?;
        let failed = |error: SqliteError| error.to_string();
        let (mut chats, settled) = settle_chats(&database, continued).map_err(failed)?;
        if settled > 0 {
            eprintln!("[coc-server] settled {settled} chat(s) that the restart cut off");
        }
        drop_status_lines(&database).map_err(failed)?;
        drop_all_secret_cards(&database).map_err(failed)?;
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
            let mut heads = Vec::new();
            for chat in process::chats_with_stored_answer(database)? {
                heads.extend(head(database, &chat)?.map(|head| (chat, head)));
            }
            Ok(heads)
        };
        let queued = queues.continued(true);
        for (chat, head) in self.plans.chats.transaction(read).await? {
            // A turn that was cut off goes on with the answers it was given.
            if queued.contains(&chat) && !came_since(&head.prop("pendingAskUserAnswer")).truthy() {
                continue;
            }
            queues.add(answers_task(&chat, &head)).await??;
        }
        Ok(())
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
        let Some(head) = self.plans.head(chat).await? else { return Ok(false) };
        let Some(plan) = self.waiting(&head) else { return Ok(false) };
        let Some(timers) = self.plans.timers() else { return Ok(false) };
        if text(&head, "status") != Some("failed") {
            self.follow(chat, &head).await?;
            return Ok(false);
        }
        self.plans.cancel_message(&plan).await?;
        self.plans.make(timers, chat, &head, plan, 0.0).await
    }

    /// Don't continue `chat`; false when it has no plan to.
    async fn cancel(&self, chat: &str) -> Result<bool, String> {
        let head = self.plans.head(chat).await?;
        let Some(plan) = head.and_then(|head| self.waiting(&head)) else { return Ok(false) };
        self.plans.cancel(chat, &plan).await?;
        Ok(true)
    }

    async fn follow(&self, chat: &str, head: &Js) -> Result<(), String> {
        let Some(mut plan) = self.plan_of(head) else { return Ok(()) };
        let (status, fired) = (text(head, "status").unwrap_or_default(), fired(&plan));
        let now = now_millis() as f64;
        match resume_change(status, fired, time(&plan.prop("firesAt")), now) {
            ResumeChange::None => Ok(()),
            ResumeChange::Cancel => self.plans.cancel(chat, &plan).await,
            ResumeChange::Clear => self.plans.write(chat, None).await.map(drop),
            ResumeChange::MarkFired => {
                plan.set("fired", Js::Bool(true));
                self.plans.write(chat, Some(plan)).await.map(drop)
            }
        }
    }

    fn plan_of(&self, head: &Js) -> Option<Js> {
        self.plans.of(head).filter(|plan| matches!(plan.prop("attempt"), Js::Num(_)))
    }

    /// The plan whose message is still to come.
    fn waiting(&self, head: &Js) -> Option<Js> {
        self.plan_of(head).filter(|plan| !fired(plan))
    }

    fn cut_off(&self) -> std::sync::MutexGuard<'_, CutOff> {
        self.cut_off.lock().unwrap_or_else(PoisonError::into_inner)
    }

    async fn plan(&self, chat: &str) -> Result<bool, String> {
        let on = self.plans.setting("chat", "restartAutoResume") != Js::Bool(false);
        let Some(timers) = self.plans.timers().filter(|_| on) else { return Ok(false) };
        let (id, now) = (chat.to_owned(), now_millis() as f64);
        let read = move |database: &Database| can_continue(database, &id, now);
        let Some(head) = self.plans.chats.transaction(read).await? else { return Ok(false) };
        let earlier = match self.plan_of(&head) {
            Some(plan) => Some(self.earlier(plan).await?),
            None => None,
        };
        let attempt = match resume_plan(earlier.as_ref()) {
            ResumePlan::Skip => return Ok(false),
            ResumePlan::Schedule(attempt) => attempt,
            ResumePlan::GiveUp(attempt) => {
                self.plans.write(chat, None).await?;
                eprintln!("[coc-server] the chat {chat} was cut off {attempt} times in a row, so it does not continue");
                return Ok(false);
            }
        };
        let plan = Js::obj(vec![
            ("interruptedAt", Js::str(iso_from_millis(now as i64))),
            ("attempt", Js::Num(attempt)),
        ]);
        self.plans.make(timers, chat, &head, plan, CONTINUE_AFTER_MS).await
    }

    /// The plan of an earlier start, whose message must not go beside the new
    /// one.
    async fn earlier(&self, plan: Js) -> Result<EarlierResume, String> {
        let (fired, id) = (fired(&plan), plan.prop("wakeupId").js_string());
        let read = move |database: &Database| {
            cron::ensure_wakeups_table(database)?;
            cron::get_wakeup(database, &id)
        };
        let wakeup = match fired {
            true => None,
            false => self.plans.chats.transaction(read).await?.map(|wakeup| wakeup.status),
        };
        let waiting = wakeup.as_deref() == Some("pending");
        if waiting {
            self.plans.cancel_message(&plan).await?;
        }
        Ok(EarlierResume {
            attempt: plan.prop("attempt").to_number(),
            fired,
            wakeup_cancelled: waiting,
            wakeup_status: wakeup.filter(|_| !waiting),
        })
    }

    /// `chat` changed: its plan may be over.
    pub async fn changed(&self, chat: &str) {
        let followed = match self.plans.head(chat).await {
            Ok(Some(head)) => self.follow(chat, &head).await,
            Ok(None) => Ok(()),
            Err(error) => Err(error),
        };
        if let Err(error) = followed {
            eprintln!("[coc-server] cannot update the plan to continue the chat {chat}: {error}");
        }
    }

    /// The finished chats that still have a plan.
    async fn with_plans(&self) -> Result<Vec<String>, String> {
        self.plans.chats.transaction(process::chats_with_restart_plan).await
    }
}

fn fired(plan: &Js) -> bool {
    plan.prop("fired").truthy()
}

/// The record of `chat`, when it failed and is recent enough to continue.
fn can_continue(database: &Database, chat: &str, now: f64) -> Stored<Option<Js>> {
    let Some(head) = head(database, chat)? else { return Ok(None) };
    let kind = head.prop("metadata").prop("type");
    // Without a session there is nothing to continue.
    if text(&head, "status") != Some("failed")
        || head.prop("archived").truthy()
        || !(kind.is_nullish() || kind == Js::str("chat"))
        || !head.prop("sdkSessionId").truthy()
    {
        return Ok(None);
    }
    let turns = Js::parse(&get_turns_json(database, chat)?);
    let last = match &turns {
        Some(Js::Arr(turns)) => turns.last().map(|turn| turn.prop("timestamp")),
        _ => None,
    };
    let times = [last.unwrap_or(Js::Undef), head.prop("endTime"), head.prop("startTime")];
    let times: Vec<f64> = times.iter().filter_map(time).collect();
    Ok(recently_active(&times, now).then_some(head))
}

/// Settle every chat that is still marked as running: the ones that failed so,
/// which can continue, and how many there were.
fn settle_chats(database: &Database, continued: &HashSet<String>) -> Stored<(Vec<String>, usize)> {
    let running = process::chats_marked_running(database)?;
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
    drop_secret_cards(database, chat, &head)?;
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

/// The same for every chat, whatever its status: no call of this run waits for
/// a card that an earlier run left. The stored cards are only looked at for
/// their type; nothing answered is read.
fn drop_all_secret_cards(database: &Database) -> Stored<()> {
    let sql = "SELECT id FROM processes WHERE json_valid(metadata) \
               AND json_extract(metadata, '$.__pendingAskUser') LIKE '%sensitive-input%'";
    let chats = database.prepare(sql).all(&Parameters::None)?;
    for row in chats {
        let Some(chat) = text_of(&row, "id") else { continue };
        database.transaction(|| match head(database, &chat)? {
            Some(head) => drop_secret_cards(database, &chat, &head),
            None => Ok(()),
        })?;
    }
    Ok(())
}

fn text_of(row: &coc_native_core::sqlite::Row, column: &str) -> Option<String> {
    match row.get(column) {
        Some(coc_native_core::sqlite::Value::Text(text)) => Some(text.clone()),
        _ => None,
    }
}

/// The cards that asked for a secret belong to a call that this restart cut
/// off, so nobody can answer them any more.
fn drop_secret_cards(database: &Database, chat: &str, head: &Js) -> Stored<()> {
    let Js::Arr(asked) = head.prop("pendingAskUser") else { return Ok(()) };
    let secret = |question: &Js| question.prop("type") == Js::str("sensitive-input");
    if asked.iter().any(secret) {
        let open: Vec<Js> = asked.into_iter().filter(|question| !secret(question)).collect();
        let open = if open.is_empty() { Js::Undef } else { Js::Arr(open) };
        update(database, chat, vec![("pendingAskUser", open)])?;
    }
    Ok(())
}

/// Commands that chats left running are only known while the server runs, so
/// no chat has any now.
fn drop_status_lines(database: &Database) -> Stored<()> {
    for chat in process::idle_chats_with_status_line(database)? {
        database.transaction(|| write_status_line(database, &chat, &json!([]), false))?;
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

#[cfg(test)]
mod tests;
