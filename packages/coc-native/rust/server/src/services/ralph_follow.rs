//! What follows a Ralph task when the queue is this process's: the next
//! iteration, the final check and its repair, a loop for its gaps, the
//! questions for the user, the result of a pull request, or the end of the
//! session. For `node` this is `enqueueRalphNextIteration` and
//! `settleInterruptedRalphTask` of coc's `server/queue/queue-executor-bridge.ts`;
//! what to do is decided in core's `ralph::run`.
//!
//! [`RalphFollow`] is the queue's runner of Ralph tasks. It has another runner
//! do the work and then, before the task ends, does what follows. So the next
//! task waits by the time this one is over, and one that a crash cut off is
//! still a running task, which the next start takes up.
//!
//! It asks Node for the limit of loops first (`ralph-policy`): when Node is
//! gone, this process ends too, and nothing may be written that nobody hears
//! of. Node puts tasks in its queue first (`ralph-enqueue`) and tells whatever
//! waits for a session that it ended (`ralph-ended`) or asks
//! (`ralph-awaiting-input`); see coc's `server/ralph/front-ralph.ts`.

use std::sync::Arc;

use async_trait::async_trait;
use coc_native_core::ralph::json::Js;
use coc_native_core::ralph::run::{self, RunError, RunHost};
use coc_native_core::ralph::session_store::{self, StoreError};
use coc_native_core::ralph::tasks::auto_routing_requested;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::get_turns_json;
use serde_json::json;
use tokio::runtime::Handle;
use tokio_util::sync::CancellationToken;

use super::chat_queue::{head, workspace_of};
use super::ralph_runs::{group_chats, is_folder, now, repo_limit, show_phase, units};
use super::ralph_starts::head_commit;
use crate::chat_database::ChatDatabase;
use crate::chat_messages::values::{slice, string, text};
use crate::rpc::{query_and_wait, send_event, RpcError, Upstream};
use crate::task_queues::TaskQueues;
use crate::turns::{Outcome, Runner, Turn};

const NAME_LENGTH: usize = 60;

/// The queue's runner of Ralph tasks: `others` do the work.
pub struct RalphFollow {
    pub node: Upstream,
    pub chats: ChatDatabase,
    pub queues: TaskQueues,
    pub others: Vec<Arc<dyn Runner>>,
}

/// Which step of a session a task is.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Kind {
    Iteration,
    Check,
    Submit,
}

fn ralph_of(payload: &Js) -> Js {
    payload.prop("context").prop("ralph")
}

fn kind(ralph: &Js) -> Kind {
    match () {
        () if ralph.prop("finalCheck").truthy() => Kind::Check,
        () if ralph.prop("submit").truthy() => Kind::Submit,
        () => Kind::Iteration,
    }
}

/// Whether the task asks the checker once more for its result.
fn is_repair(payload: &Js) -> bool {
    ralph_of(payload).prop("finalCheck").prop("repairTurn") == Js::Bool(true)
}

/// Whether something follows a task with this payload. A message in a Ralph
/// chat has its own life, unless it is a repair.
fn is_step(payload: &Js) -> bool {
    text(payload, "kind") == "chat"
        && text(payload, "mode") == "ralph"
        && (!payload.prop("processId").truthy() || is_repair(payload))
}

#[async_trait]
impl Runner for RalphFollow {
    fn takes(&self, turn: &Turn) -> bool {
        Js::parse(&turn.payload).is_some_and(|payload| is_step(&payload))
            && self.others.iter().any(|other| other.takes(turn))
    }

    async fn run(&self, turn: Turn, cancel: CancellationToken) -> Outcome {
        let Some(other) = self.others.iter().find(|other| other.takes(&turn)) else {
            return Outcome::Failed("No runner takes this task".into());
        };
        let outcome = other.run(turn.clone(), cancel.clone()).await;
        let stopped = cancel.is_cancelled() || outcome == Outcome::Cancelled;
        if let Err(error) = self.follow(&turn, &outcome, stopped).await {
            eprintln!("[Ralph] what follows task {} failed: {error}", turn.task_id);
        }
        outcome
    }
}

impl RalphFollow {
    async fn follow(&self, turn: &Turn, outcome: &Outcome, stopped: bool) -> Result<(), String> {
        let task = self.queues.read(Some(turn.queue), |queue| queue.tasks.task(&turn.task_id).cloned());
        // A task that is gone was taken out by the user.
        let Some(task) = task.into_iter().flatten().next() else { return Ok(()) };
        let policy = query_and_wait(&self.node, "ralph-policy", &json!({})).await;
        let policy = policy.map_err(|error| error.to_string())?;
        let gap_loops = policy["maxGapFixLoops"].as_f64().ok_or("Node named no limit of loops")?;
        let database = self.chats.get().ok_or("the chat database is not open")?;
        let data_dir = self.chats.data_dir().ok_or("the data folder is not known")?;
        let work = Work {
            host: Host {
                node: self.node.clone(),
                on: Handle::current(),
                queue: turn.queue,
                database,
                data_dir: data_dir.to_string_lossy().into_owned(),
                now: now(),
                task,
                chat: turn.process_id.clone(),
            },
            gap_loops,
        };
        let outcome = outcome.clone();
        // The steps ask Node in between and touch files: on a thread of its own.
        let done = tokio::task::spawn_blocking(move || work.run(&outcome, stopped)).await;
        done.unwrap_or_else(|error| Err(error.to_string()))
    }
}

/// One finished task and what its session's steps need.
struct Work {
    host: Host,
    gap_loops: f64,
}

/// The answer the turn gave: a first turn's result has it, a repair's is the
/// last message of the chat.
fn reply(database: &Database, chat: &str, repair: bool, result: Option<&str>) -> Result<String, String> {
    if !repair {
        let result = result.and_then(Js::parse).unwrap_or(Js::Undef);
        return Ok(text(&result, "response").to_owned());
    }
    let turns = get_turns_json(database, chat).map_err(|error| error.to_string())?;
    let Some(Js::Arr(turns)) = Js::parse(&turns) else { return Ok(String::new()) };
    let last = turns.iter().rfind(|turn| text(turn, "role") == "assistant");
    Ok(last.map_or("", |turn| text(turn, "content")).to_owned())
}

/// What a session's later tasks keep of the task's context, besides Ralph's.
fn carried(context: &Js) -> Js {
    let mut kept = Js::obj(vec![]);
    for key in ["scheduleId", "scheduleRunId", "scheduleParams"] {
        if context.prop(key).truthy() {
            kept.set(key, context.prop(key));
        }
    }
    if auto_routing_requested(context) {
        kept.set("autoProviderRouting", context.prop("autoProviderRouting"));
    }
    match &kept {
        Js::Obj(entries) if entries.is_empty() => Js::Undef,
        _ => kept,
    }
}

fn or(value: Js, default: f64) -> Js {
    if value.is_nullish() { Js::Num(default) } else { value }
}

impl Work {
    fn run(mut self, outcome: &Outcome, stopped: bool) -> Result<(), String> {
        let payload = self.host.task.prop("payload");
        let (repo, session) = (payload.prop("workspaceId"), ralph_of(&payload).prop("sessionId"));
        let unsafe_id = |id: &Js| id.truthy() && !is_folder(&id.js_string());
        if unsafe_id(&repo) || unsafe_id(&session) {
            return Err("the task names no session".into());
        }
        let chat = head(&self.host.database, &self.host.chat).map_err(|_| "its chat can't be read")?;
        let status = chat.as_ref().map_or("", |chat| text(chat, "status"));
        let own = chat.as_ref().is_some_and(|chat| repo == Js::Str(workspace_of(chat)));
        // The user can also fail a task that hangs: that is no stop.
        let stopped = stopped && text(&self.host.task, "status") != "failed"
            || own && status == "cancelled";
        match outcome {
            Outcome::Done(result) if !stopped => match status {
                "cancelled" | "failed" => Ok(()),
                _ => self.go_on(&payload, result.as_deref()),
            },
            _ => self.interrupted(&payload, stopped),
        }
    }

    fn go_on(&mut self, payload: &Js, result: Option<&str>) -> Result<(), String> {
        let (context, ralph) = (payload.prop("context"), ralph_of(payload));
        let (repo, session) = (payload.prop("workspaceId"), ralph.prop("sessionId"));
        let host = &mut self.host;
        let reply = reply(&host.database, &host.chat, is_repair(payload), result)?;
        let auto = auto_routing_requested(&context);
        let mut job = Js::obj(vec![
            ("responseText", Js::Str(reply)),
            ("processId", Js::str(&*host.chat)),
            ("workspaceId", repo.clone()),
            ("sessionId", session.clone()),
            ("dataDir", Js::str(&*host.data_dir)),
            ("workingDirectory", payload.prop("workingDirectory")),
            ("folderPath", payload.prop("folderPath")),
            ("provider", if auto { Js::Undef } else { payload.prop("provider") }),
            ("repoId", host.task.prop("repoId")),
            ("existingTaskConfig", host.task.prop("config")),
        ]);
        let mut add = |entries: Vec<(&str, Js)>| {
            entries.into_iter().for_each(|(key, value)| job.set(key, value));
        };
        let id = host.task.prop("id");
        let kind = kind(&ralph);
        if kind != Kind::Iteration && !(repo.truthy() && session.truthy()) {
            return Ok(());
        }
        match kind {
            Kind::Iteration => add(vec![
                ("kind", Js::str("iteration")),
                ("completedTaskId", id),
                ("originalGoal", ralph.prop("originalGoal")),
                ("currentIteration", ralph.prop("currentIteration")),
                ("maxIterations", ralph.prop("maxIterations")),
                ("iterationStartMs", host.task.prop("startedAt")),
                ("ralphCtx", ralph),
                ("existingPayloadContext", context),
            ]),
            Kind::Submit => add(vec![
                ("kind", Js::str("submit")),
                ("taskId", id),
                ("submitIndex", or(ralph.prop("submit").prop("submitIndex"), 1.0)),
            ]),
            Kind::Check => {
                let check = ralph.prop("finalCheck");
                let index = or(check.prop("checkIndex"), 1.0);
                let of_loop = or(check.prop("loopIndex"), 1.0);
                let source = or(check.prop("sourceIteration"), 0.0);
                let running = Js::obj(vec![
                    ("status", Js::str("running")),
                    ("loopIndex", of_loop.clone()),
                    ("sourceIteration", source.clone()),
                    ("processId", Js::str(&*host.chat)),
                ]);
                let repo = repo.js_string();
                if let Err(error) = host.save_check(&repo, &session, &index, running) {
                    host.log("debug", format!("[Ralph/FinalCheck] {}", error.message));
                }
                let limit = repo_limit(&host.data_dir, &repo);
                add(vec![
                    ("kind", Js::str("finalCheck")),
                    ("taskId", id),
                    ("checkIndex", index),
                    ("loopIndex", of_loop),
                    ("sourceIteration", source),
                    ("maxGapFixLoops", Js::Num(self.gap_loops)),
                    ("additionalIterations", Js::Num(limit)),
                    ("extraContext", carried(&context)),
                ]);
            }
        }
        let now = host.now.clone();
        run::run(host, &job, &now).map_err(|error| match error {
            RunError::Store(error) => error.message,
            RunError::Host => "Node did not hear that the session ended".into(),
        })
    }

    /// A step that failed or was stopped ends its session, unless the session
    /// has gone on without it.
    fn interrupted(&mut self, payload: &Js, stopped: bool) -> Result<(), String> {
        let ralph = ralph_of(payload);
        let (repo, session) = (payload.prop("workspaceId"), ralph.prop("sessionId"));
        if text(&self.host.task, "type") != "chat"
            || !repo.truthy()
            || !session.truthy()
            || kind(&ralph) == Kind::Submit
            || text(&ralph, "phase") == "grilling"
        {
            return Ok(());
        }
        let host = &mut self.host;
        let message = |error: StoreError| error.message;
        let of = |op: &str, args: Vec<(&str, Js)>| {
            let mut all = vec![("op", Js::str(op)), ("ws", repo.clone()), ("sid", session.clone())];
            all.extend(args);
            Js::obj(all)
        };
        let record = host.store(&of("readSessionRecord", vec![])).map_err(message)?;
        let iteration = or(ralph.prop("currentIteration"), 1.0);
        let check = Some(ralph.prop("finalCheck")).filter(Js::truthy);
        if is_past(&record, &iteration) {
            return Ok(());
        }
        let open = check.as_ref().filter(|_| !record.prop("completion").truthy());
        if open.is_some_and(|check| {
            !is_current(&record, check, &host.task.prop("id"), &host.chat, is_repair(payload))
        }) {
            return Ok(());
        }
        let reason = match (stopped, &check) {
            (true, _) => "user-stopped",
            (false, Some(_)) => "final-check-failed",
            (false, None) => "iteration-failed",
        };
        let source = check.as_ref().map_or(Js::Undef, |check| check.prop("sourceIteration"));
        let completion = Js::obj(vec![
            ("reason", Js::str(reason)),
            ("processId", Js::str(&*host.chat)),
            ("totalIterations", if source.is_nullish() { iteration } else { source }),
            ("completedAt", Js::str(&*host.now)),
        ]);
        let saved = of("recordCompletion", vec![("completion", completion)]);
        let completion = host.store(&saved).map_err(message)?.prop("completion");
        if let Some(check) = open {
            let failed = Js::obj(vec![
                ("status", Js::str("failed")),
                ("completedAt", completion.prop("completedAt")),
            ]);
            // The end of the session counts even when this can't be written.
            let index = check.prop("checkIndex");
            if let Err(error) = host.save_check(&repo.js_string(), &session, &index, failed) {
                host.log("warn", format!("[Ralph] Failed to save a cut-off check: {}", error.message));
            }
        }
        let ended = Js::obj(vec![
            ("workspaceId", repo.clone()),
            ("sessionId", session.clone()),
            ("processId", completion.prop("processId")),
            ("totalIterations", completion.prop("totalIterations")),
            ("reason", completion.prop("reason")),
        ]);
        host.publish_complete(ended).map_err(|_| "Node did not hear that the session ended".into())
    }
}

/// Whether a late result can't end the session any more: it is paused, was
/// stopped, or is at a later iteration.
fn is_past(record: &Js, iteration: &Js) -> bool {
    ["awaiting-input", "grilling"].contains(&text(record, "phase"))
        || text(record, "terminalReason") == "USER_STOPPED"
        || record.truthy()
            && record.prop("currentIteration").to_number() > iteration.to_number()
}

/// Whether `check` is the session's latest and still open, and `task` in
/// `chat` is what it waits for: the checker, or its one repair.
fn is_current(record: &Js, check: &Js, task: &Js, chat: &str, repair: bool) -> bool {
    let Js::Arr(checks) = record.prop("finalChecks") else { return false };
    let is_it = |saved: &Js| saved.prop("checkIndex").strict_eq(&check.prop("checkIndex"));
    let Some(saved) = checks.last().filter(|last| is_it(last)) else { return false };
    let same = |key: &str| saved.prop(key).strict_eq(&check.prop(key));
    ["queued", "running"].contains(&text(saved, "status"))
        && same("sourceIteration")
        && same("loopIndex")
        && string(saved, "processId").is_none_or(|known| known.is_empty() || known == chat)
        && match repair {
            true => saved.prop("repairAttempted").truthy(),
            false => saved.prop("taskId").strict_eq(task),
        }
}

/// `text` as the queue shows it.
fn display_name(text: &str) -> String {
    match units(text) > NAME_LENGTH {
        true => format!("{}...", slice(text, NAME_LENGTH - 3)),
        false => text.to_owned(),
    }
}

/// The checker's task again, as a message in its chat.
fn repair_task(task: &Js, chat: &str, prompt: &Js) -> Js {
    let payload = task.prop("payload");
    let context = payload.prop("context");
    let ralph = context.prop("ralph");
    let check = ralph.prop("finalCheck").spread(vec![("repairTurn", Js::Bool(true))]);
    let context = context.spread(vec![("ralph", ralph.spread(vec![("finalCheck", check)]))]);
    let payload = payload.spread(vec![
        ("prompt", prompt.clone()),
        ("processId", Js::str(chat)),
        ("context", context),
    ]);
    let or = |key: &str, default: Js| Some(task.prop(key)).filter(|v| !v.is_nullish()).unwrap_or(default);
    Js::obj(vec![
        ("processId", Js::str(chat)),
        ("type", or("type", Js::str("chat"))),
        ("priority", Js::str("normal")),
        ("repoId", task.prop("repoId")),
        ("folderPath", task.prop("folderPath")),
        ("config", or("config", Js::obj(vec![]))),
        ("payload", payload),
        ("displayName", Js::Str(display_name(&format!("Ralph final check result repair ({chat})")))),
    ])
}

/// What a session's steps need of this process and of Node. It blocks its
/// thread while Node answers.
struct Host {
    node: Upstream,
    on: Handle,
    /// The queue of the finished `task`, which ran in `chat`.
    queue: u64,
    database: Database,
    data_dir: String,
    now: String,
    task: Js,
    chat: String,
}

impl Host {
    fn ask(&self, query: &str, body: &serde_json::Value) -> Result<serde_json::Value, RpcError> {
        self.on.block_on(query_and_wait(&self.node, query, body))
    }

    fn save_check(&mut self, repo: &str, session: &Js, index: &Js, partial: Js) -> Result<Js, StoreError> {
        self.store(&Js::obj(vec![
            ("op", Js::str("upsertFinalCheckRecord")),
            ("ws", Js::str(repo)),
            ("sid", session.clone()),
            ("checkIndex", index.clone()),
            ("partial", partial),
        ]))
    }
}

/// `event` for Node, as JSON.
fn plain(event: &Js) -> serde_json::Value {
    let text = event.stringify().unwrap_or_default();
    serde_json::from_str(&text).unwrap_or_default()
}

impl RunHost for Host {
    fn store(&mut self, op: &Js) -> Result<Js, StoreError> {
        let answer = session_store::run(&self.data_dir, op, &self.now)?;
        if run::writes_record(op) {
            let (repo, session) = (op.prop("ws").js_string(), op.prop("sid").js_string());
            group_chats(&self.database, &self.data_dir, &repo, &session);
            let body = json!({ "workspaceId": repo, "sessionId": session });
            self.on.block_on(send_event(&self.node, "ralph-session-changed", &body));
        }
        Ok(answer)
    }

    fn log(&mut self, level: &'static str, message: String) {
        if level != "debug" {
            eprintln!("{message}");
        }
    }

    /// Into the queue of the finished task.
    fn enqueue(&mut self, task: Js) -> Result<Js, String> {
        let body = json!({ "task": task.stringify(), "queue": self.queue });
        let queued = self.ask("ralph-enqueue", &body).map_err(|error| error.to_string())?;
        if let Some(why) = queued["refused"].as_str() {
            return Err(why.to_owned());
        }
        queued["id"].as_str().map(Js::str).ok_or_else(|| "Node named no task".into())
    }

    fn publish_complete(&mut self, event: Js) -> Result<(), RunError> {
        if !event.prop("workspaceId").truthy() {
            return Ok(());
        }
        self.ask("ralph-ended", &plain(&event)).map(drop).map_err(|error| {
            eprintln!("[Ralph] Failed to tell Node that a session ended: {error}");
            RunError::Host
        })
    }

    fn publish_awaiting_input(&mut self, event: Js) -> Result<(), String> {
        let told = self.ask("ralph-awaiting-input", &plain(&event));
        told.map(drop).map_err(|error| error.to_string())
    }

    fn mark_awaiting_input(&mut self, process_id: &Js) -> Result<(), String> {
        let chat = process_id.js_string();
        let changed = show_phase(&self.database, &chat, "awaiting-input");
        if changed.map_err(|_| "the chat can't be updated")? {
            let body = json!({ "chatId": chat, "change": "updated" });
            self.on.block_on(send_event(&self.node, "chat-changed", &body));
        }
        Ok(())
    }

    fn request_repair(&mut self, prompt: &Js) -> Result<bool, String> {
        self.enqueue(repair_task(&self.task, &self.chat, prompt)).map(|_| true)
    }

    fn head_sha(&mut self, cwd: &str) -> Option<String> {
        self.on.block_on(head_commit(cwd.to_owned()))
    }

    fn json_error(&mut self, raw: &str) -> String {
        let parsed = serde_json::from_str::<serde::de::IgnoredAny>(raw);
        parsed.err().map(|error| error.to_string()).unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn js(text: &str) -> Js {
        Js::parse(text).unwrap()
    }

    #[test]
    fn follows_steps_of_a_session_only() {
        let step = |rest: &str| is_step(&js(&format!(r#"{{"kind":"chat","mode":"ralph"{rest}}}"#)));
        assert!(step(""));
        assert!(!step(r#","processId":"p""#));
        assert!(step(r#","processId":"p","context":{"ralph":{"finalCheck":{"repairTurn":true}}}"#));
        assert!(!is_step(&js(r#"{"kind":"chat","mode":"ask"}"#)));
        assert_eq!(kind(&js(r#"{"submit":{"submitIndex":1}}"#)), Kind::Submit);
    }

    #[test]
    fn a_late_result_ends_nothing() {
        let past = |record: &str| is_past(&js(record), &Js::Num(2.0));
        assert!(!past(r#"{"phase":"executing","currentIteration":2}"#));
        assert!(past(r#"{"phase":"executing","currentIteration":3}"#));
        assert!(past(r#"{"phase":"awaiting-input","currentIteration":2}"#));
        assert!(past(r#"{"phase":"complete","terminalReason":"USER_STOPPED"}"#));
        assert!(!is_past(&Js::Undef, &Js::Num(2.0)));
    }

    #[test]
    fn only_the_open_check_ends_its_session() {
        let check = js(r#"{"checkIndex":2,"loopIndex":1,"sourceIteration":3}"#);
        let last = |rest: &str| {
            let saved = r#""checkIndex":2,"loopIndex":1,"sourceIteration":3,"taskId":"t""#;
            js(&format!(r#"{{"finalChecks":[{{"checkIndex":1}},{{{saved},{rest}}}]}}"#))
        };
        let current = |rest: &str, task: &str, repair: bool| {
            is_current(&last(rest), &check, &Js::str(task), "chat", repair)
        };
        assert!(current(r#""status":"queued""#, "t", false));
        assert!(current(r#""status":"running","processId":"chat""#, "t", false));
        assert!(!current(r#""status":"running","processId":"other""#, "t", false));
        assert!(!current(r#""status":"completed""#, "t", false));
        assert!(!current(r#""status":"running""#, "other", false));
        assert!(!current(r#""status":"running""#, "other", true));
        assert!(current(r#""status":"running","repairAttempted":true"#, "other", true));
        assert!(!is_current(&Js::Undef, &check, &Js::str("t"), "chat", false));
    }

    #[test]
    fn keeps_a_schedule_and_auto_routing() {
        assert_eq!(carried(&js(r#"{"ralph":{},"skills":["a"]}"#)), Js::Undef);
        let context = r#"{"scheduleId":"s","autoProviderRouting":{"requested":true},"ralph":{}}"#;
        let kept = r#"{"scheduleId":"s","autoProviderRouting":{"requested":true}}"#;
        assert_eq!(carried(&js(context)), js(kept));
    }
}
