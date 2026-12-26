//! What is around a later message of a chat: the follow-ups of coc's
//! `server/executors/process-lifecycle-runner.ts`, `followUpOnServer` of
//! `server/executors/follow-up-executor.ts`, and what
//! `server/queue/queue-executor-bridge.ts` does with a message that waited in
//! its chat and with the answers to a chat's questions.
//!
//! What follows the turn (the messages that waited, the compaction, the cron or
//! the watch that sent the message) is [`crate::turn_after`]'s.

use coc_native_core::executors::chat_image::{cleanup_temp_dir, AttachmentRef};
use coc_native_core::executors::normalize_chat_mode_or_ask;
use coc_native_core::executors::process_lifecycle::{follow_up_failure, is_terminal_status};
use coc_native_core::processes::chat_rules;
use coc_native_core::store::conversation::claim_turn_index;
use coc_native_core::store::process_ops::{
    append_turn_at, edit_pending_messages, PendingMessageEdit,
};

use super::*;
use crate::turn_after::{
    user_turn_of, waiting, waiting_model, waiting_request, waiting_turn, was_steered_already,
};
use crate::turn_end::active_session;
use crate::turn_prompt::{answers_text, GIVEN};

const STALE_FIX: &str = "Outdated PR auto-fix request skipped";
const REMOVED: &str = "Pending message removed";
const CANNOT_RESUME: &str =
    "We couldn't resume this conversation with your answer. Start a new turn to continue.";

/// What stands in the database before the turn.
enum Ready {
    Turn { payload: Js, metadata: Js, tools: InventoryTurn },
    Done(Option<&'static str>),
}

impl Started {
    /// A message of a chat that is there already.
    pub(super) fn later(&self) -> bool {
        let payload = self.task.prop("payload");
        text(&payload, "kind") == "chat" && !text(&payload, "processId").is_empty()
    }
}

impl Inner {
    /// Do what comes before the turn of a later message.
    pub(super) async fn begin_later(&self, started: &Started) -> Result<Start, String> {
        let payload = started.task.prop("payload");
        let waited = payload.prop("deferredMessage");
        if let (Some(after), Some(message)) = (&self.after, string(&waited, "id")) {
            if after.drop_stale_fix(started.queue, &started.chat, message).await {
                return Ok(Start::Done(Some(STALE_FIX)));
            }
        }
        let _held = self.locks.hold(&started.chat).await;
        if !self.still_runs(started) {
            return Ok(Start::Stopped);
        }
        let (database, chat) = (self.database()?, started.chat.clone());
        let ready = blocking(&database, "the start of a chat's turn", move |database| {
            ensure_tool_inventory_table(database)?;
            // A rule that fails keeps what was stored up to there.
            database.transaction(|| ready(database, &chat, payload))
        });
        let (payload, metadata, tools) = match ready.await?? {
            Ready::Turn { payload, metadata, tools } => (payload, metadata, tools),
            Ready::Done(result) => return Ok(Start::Done(result)),
        };
        let changes = vec![("processId", Js::str(&*started.chat)), ("payload", payload.clone())];
        self.queues.make(started.queue, "amendTask", &[Js::str(&*started.id), Js::obj(changes)])?;
        let chat = started.chat.clone();
        let metadata = Some(metadata);
        Ok(Start::Turn(Box::new(Begun { chat, ended: None, tools, payload, metadata })))
    }

    /// Settle a chat whose later message failed before its turn began.
    pub(super) async fn fail_later(&self, started: &Started, message: &str) -> Result<(), String> {
        let failed = self.fail_turn(started, message, false).await;
        if let Some(after) = &self.after {
            after.never_ran(&started.task.prop("payload")).await;
        }
        failed.map(drop)
    }

    /// Settle the chat of a later message whose turn ended, and say how its
    /// task did.
    pub(super) async fn end_later(&self, started: &Started, end: End) -> Value {
        let error = match end {
            End::Cancelled => return cancelled(),
            End::Done { .. } => None,
            End::Failed { message } => Some(message.unwrap_or_else(|| TURN_FAILED.to_owned())),
        };
        let settled = match &error {
            Some(message) => self.fail_turn(started, message, true).await,
            None => self.settle_answers(started).await,
        };
        // A failure that the turn stored is in the chat only.
        match settled {
            Ok(stored) => match stored.or(error) {
                Some(message) => failed(&message),
                None => done(None),
            },
            Err(problem) => {
                eprintln!("[coc-server] could not record the end of a chat's turn: {problem}");
                failed(&error.unwrap_or(problem))
            }
        }
    }

    /// Show `message` in the chat and fail it, unless its turn (`ran`) said how
    /// it ended. Answers the chat's failure (coc's `settleEarlyFailure`).
    async fn fail_turn(
        &self,
        started: &Started,
        message: &str,
        ran: bool,
    ) -> Result<Option<String>, String> {
        let (chat, message, answers) =
            (started.chat.clone(), message.to_owned(), started.answers());
        blocking(&self.database()?, "the failure of a chat's turn", move |database| {
            database.transaction(|| {
                let Some(known) = head(database, &chat)? else { return Ok(None) };
                match text(&known, "status") {
                    "failed" | "cancelled" => {}
                    status if ran && is_terminal_status(status) => {}
                    "cancelling" => {
                        let ended = vec![("status", Js::str("cancelled")), ("endTime", now_iso())];
                        update(database, &chat, ended)?;
                    }
                    _ => {
                        let turn = vec![
                            ("role", Js::str("assistant")),
                            ("content", Js::str(format!("Error: {message}"))),
                            ("timestamp", now_iso()),
                            ("timeline", Js::Arr(Vec::new())),
                        ];
                        add_turns(database, &chat, [Js::obj(turn)])?;
                        let ended = vec![
                            ("status", Js::str("failed")),
                            ("endTime", now_iso()),
                            ("error", Js::str(message)),
                        ];
                        update(database, &chat, ended)?;
                    }
                }
                used_answers(database, &chat, answers)
            })
        })
        .await
    }

    async fn settle_answers(&self, started: &Started) -> Result<Option<String>, String> {
        let (chat, answers) = (started.chat.clone(), started.answers());
        blocking(&self.database()?, "the end of a chat's turn", move |database| {
            database.transaction(|| used_answers(database, &chat, answers))
        })
        .await
    }

    /// A message that was stopped before the agent had it stops its chat.
    pub(super) async fn stopped(&self, started: &Started) {
        // A task that was made to fail keeps the chat's failure.
        let task = json!({ "queue": started.queue, "task": started.id });
        let now = self.task(&task).map(|now| text(&now.task, "status").to_owned());
        if now.is_some_and(|now| now != "cancelled") || !started.later() {
            return;
        }
        let chat = started.chat.clone();
        let stop = async {
            blocking(&self.database()?, "the stop of a chat", move |database| {
                database.transaction(|| {
                    let known = head(database, &chat)?;
                    if known.is_none_or(|chat| {
                        matches!(text(&chat, "status"), "cancelling" | "cancelled")
                    }) {
                        return Ok(());
                    }
                    let ended = vec![("status", Js::str("cancelled")), ("endTime", now_iso())];
                    update(database, &chat, ended)
                })
            })
            .await
        };
        if let Err(error) = stop.await {
            eprintln!("[coc-server] could not record the stop of a chat: {error}");
        }
    }

    /// Remove the folder that the files of the task's message were saved in,
    /// but not its images, which the chat still shows.
    pub(super) fn clean(&self, started: &Started) {
        let payload = to_value(&started.task.prop("payload"));
        let Some(dir) = payload["imageTempDir"].as_str() else { return };
        let files = payload["attachments"].as_array().into_iter().flatten();
        let files: Vec<AttachmentRef> = files
            .filter_map(|file| {
                Some(AttachmentRef { kind: file["type"].as_str(), path: file["path"].as_str()? })
            })
            .collect();
        let images = payload["images"].as_array().into_iter().flatten();
        let images: Vec<Option<&str>> = images.map(Value::as_str).collect();
        let cwd = std::env::current_dir().unwrap_or_default();
        if cleanup_temp_dir(&cwd.to_string_lossy(), dir, &files, &images) {
            eprintln!("[coc-server] could not list the files of a message to remove them");
        }
    }
}

impl Started {
    /// The message is the answers to the chat's questions.
    fn answers(&self) -> bool {
        self.later() && has_answers(&self.task.prop("payload"))
    }
}

fn has_answers(payload: &Js) -> bool {
    is_true(&payload.prop("context"), "askUserResume")
}

fn whole(database: &Database, chat: &str) -> Stored<Option<Js>> {
    Ok(get_process_json(database, chat)?.as_deref().and_then(Js::parse))
}

/// The chat's last message, when it says `text`.
fn last_user_turn(turns: &Js, text: &str) -> Option<Js> {
    let Js::Arr(turns) = turns else { return None };
    let last = turns.iter().rev().find(|turn| turn.prop("role") == Js::str("user"));
    last.filter(|turn| turn.prop("content") == Js::str(text)).cloned()
}

/// The stored answers without those the turn was given; its next turn has the
/// ones that came while it ran.
pub(crate) fn came_since(record: &Js) -> Js {
    let (Js::Arr(answers), Js::Num(given)) = (record.prop("answers"), record.prop(GIVEN)) else {
        return Js::Undef;
    };
    let rest: Vec<Js> = answers.into_iter().skip(given as usize).collect();
    if rest.is_empty() {
        return Js::Undef;
    }
    let mut record = record.spread(vec![("answers", Js::Arr(rest))]);
    record.remove(GIVEN);
    record
}

/// The answers were used, whatever came of them. Answers why the chat failed,
/// if it did (`followUpFailureError`).
fn used_answers(database: &Database, chat: &str, answers: bool) -> Stored<Option<String>> {
    if answers {
        let known = head(database, chat)?;
        let status = known.as_ref().map(|chat| chat.prop("status"));
        let record = known.map_or(Js::Undef, |chat| chat.prop("pendingAskUserAnswer"));
        let mut fields = vec![("pendingAskUserAnswer", came_since(&record))];
        if status == Some(Js::str("failed")) {
            fields.push(("error", Js::str(CANNOT_RESUME)));
        }
        update(database, chat, fields)?;
    }
    let known = head(database, chat)?;
    let status = known.as_ref().and_then(|chat| string(chat, "status"));
    let error = known.as_ref().map(|chat| to_value(&chat.prop("error")));
    Ok(follow_up_failure(status, error.filter(|error| !error.is_null()).as_ref()))
}

/// The metadata with the effort the turn runs with, `null` for none; `None`
/// when that is what it says.
pub(super) fn with_effort(metadata: &Js, effort: Js) -> Option<Js> {
    let known = metadata.prop("reasoningEffort");
    if known == effort || (known.is_nullish() && effort.is_nullish()) {
        return None;
    }
    let mut changed = typed(metadata);
    match effort.truthy() {
        true => changed.set("reasoningEffort", effort),
        false => changed.remove("reasoningEffort"),
    }
    Some(changed)
}

/// The metadata, which always has a type.
fn typed(metadata: &Js) -> Js {
    let mut typed = spread(metadata, Vec::new());
    if typed.prop("type").is_nullish() {
        typed.set("type", Js::str("chat"));
    }
    typed
}

/// Store that the chat runs, with the message, and how the message has it run.
/// The inner error is one for the user.
fn ready(database: &Database, id: &str, mut payload: Js) -> Stored<Result<Ready, String>> {
    macro_rules! rule {
        ($result:expr) => {
            match $result {
                Ok(value) => value,
                Err(error) => return Ok(Err(error.to_string())),
            }
        };
    }
    let Some(chat) = whole(database, id)? else {
        return Ok(Err(format!("Process not found: {id}")));
    };
    let answers = has_answers(&payload);
    if answers && !chat.prop("pendingAskUserAnswer").truthy() {
        // An earlier task used them.
        return Ok(Ok(Ready::Done(None)));
    }
    let now = iso_from_millis(now_millis());
    let append = |turn: Js| append_turn_at(database, id, turn, &now);
    let turns = chat.prop("conversationTurns");
    let cutoff = |turn: Option<i64>| turn.map_or(Js::Undef, |index| Js::Num(index as f64));

    let waited = payload.prop("deferredMessage");
    if waited.truthy() {
        let (message, request) = (waited.prop("id"), waiting_request(&waited));
        let known = user_turn_of(&turns, &request);
        let waits = waiting(&chat).iter().any(|other| other.prop("id") == message);
        if known.is_none() && !waits {
            return Ok(Ok(Ready::Done(Some(REMOVED))));
        }
        let steered = known.is_none() && was_steered_already(&turns, &waited);
        let index = match known {
            Some(turn) => turn.prop("turnIndex"),
            None if steered => Js::Undef,
            None => {
                let model = rule!(waiting_model(&chat, &waited));
                cutoff(append(waiting_turn(&chat, &waited, &request, &model))?)
            }
        };
        let gone = PendingMessageEdit::Remove(&message.js_string());
        edit_pending_messages(database, id, gone)?;
        if steered {
            return Ok(Ok(Ready::Done(Some(REMOVED))));
        }
        payload.set("historyCutoffTurnIndex", index);
        payload.set("relayRequestId", request);
    }

    update(database, id, vec![("status", Js::str("running"))])?;
    let source = chat_rules::automation_source(&payload.prop("context")).unwrap_or(Js::Undef);
    let user = |content: String, more: Vec<(&str, Js)>| {
        let turn = Js::obj(vec![
            ("role", Js::str("user")),
            ("content", Js::Str(content)),
            ("timestamp", Js::str(&*now)),
            ("timeline", Js::Arr(Vec::new())),
        ]);
        turn.spread(more)
    };
    let request = payload.prop("relayRequestId");
    if request.truthy() && !waited.truthy() {
        let index = match user_turn_of(&turns, &request) {
            Some(turn) => turn.prop("turnIndex"),
            None => {
                let images = sent_images(&to_value(&payload));
                let images: Vec<Js> = images.into_iter().map(Js::Str).collect();
                let more = vec![
                    ("relayRequestId", request.clone()),
                    ("turnSource", source.clone()),
                    ("images", if images.is_empty() { Js::Undef } else { Js::Arr(images) }),
                ];
                cutoff(append(user(text(&payload, "prompt").to_owned(), more))?)
            }
        };
        payload.set("historyCutoffTurnIndex", index);
    }
    if answers {
        let mut record = chat.prop("pendingAskUserAnswer");
        // Its turn was cut off by a restart: it has its message, and goes on
        // with the same answers.
        let again = matches!(record.prop(GIVEN), Js::Num(_));
        if !again {
            let given = match record.prop("answers") {
                Js::Arr(answers) => answers.len(),
                _ => 0,
            };
            record.set(GIVEN, Js::Num(given as f64));
            update(database, id, vec![("pendingAskUserAnswer", record.clone())])?;
        }
        let message = rule!(answers_text(record));
        let index = match last_user_turn(&turns, &message).filter(|_| again) {
            Some(turn) => turn.prop("turnIndex"),
            None => cutoff(append(user(message, Vec::new()))?),
        };
        payload.set("historyCutoffTurnIndex", index);
    }

    // The turn has the chat as it is now, without the choices of its message.
    let Some(chat) = whole(database, id)? else {
        return Ok(Err(format!("Process not found: {id}")));
    };
    let binding = rule!(active_session(&chat)).prop("provider");
    let asked = payload.prop("provider");
    let provider = known_provider(&asked).or(known_provider(&binding));
    let Some(provider) = provider else {
        let what = format!("chats of the provider '{}'", binding.js_string());
        return Ok(Err(needs_node(&what)));
    };
    let choices = match answers {
        true => {
            let own = to_value(&chat.prop("metadata").prop("mode"));
            (Js::str(normalize_chat_mode_or_ask(Some(&own))), Js::Undef)
        }
        false => (payload.prop("mode"), payload.prop("model")),
    };
    let modes = match record_choices(database, id, &chat, provider, choices)? {
        Ok(modes) => modes,
        Err(error) => return Ok(Err(error)),
    };
    if source.truthy() && !request.truthy() && !answers {
        let shown = json!({
            "mode": modes.now, "previousMode": modes.before, "process": to_value(&chat),
        });
        let directive = chat_mode::follow_up_display_block(Some(&shown));
        let content = chat_mode::prepend_directive(text(&payload, "prompt"), directive.as_deref());
        append(user(content, vec![("turnSource", source), ("provider", Js::str(provider))]))?;
    }
    let metadata = chat.prop("metadata");
    let index = claim_turn_index(database, id, false)? as f64;
    let tools = tools_of(id, text(&metadata, "workspaceId"), provider.to_owned(), index);
    rule!(begin_turn(database, &tools));
    Ok(Ok(Ready::Turn { payload, metadata, tools }))
}

struct Modes {
    before: &'static str,
    now: &'static str,
}

/// Keep the mode and the model of a message on its chat when it changes them
/// (coc's `recordTurnChoices`).
fn record_choices(
    database: &Database,
    id: &str,
    chat: &Js,
    provider: &str,
    (mode, model): (Js, Js),
) -> Stored<Result<Modes, String>> {
    let metadata = chat.prop("metadata");
    let normal = |mode: &Js| normalize_chat_mode_or_ask(Some(&to_value(mode)));
    let modes = Modes { before: normal(&metadata.prop("mode")), now: normal(&mode) };
    if !mode.truthy() {
        eprintln!("[coc-server] a message of the chat {id} has no mode; it runs in 'ask'.");
    }
    let own = match metadata.prop("model") {
        own @ Js::Str(_) => own,
        _ => Js::Undef,
    };
    let asked = if model.is_nullish() { own.clone() } else { model.clone() };
    // The model of this message is a choice; the chat's own is not.
    let resolve =
        if model.is_nullish() { models::resolve_for_provider } else { models::resolve_chosen };
    let resolved = match resolve(&Js::str(provider), &asked) {
        Ok(resolved) => resolved,
        Err(error) => return Ok(Err(error)),
    };
    if is_true(&resolved, "coerced") {
        eprintln!(
            "[coc-server] {provider} does not have the model '{}' of the chat {id}; its default is used.",
            text(&resolved, "requestedModel")
        );
    }
    let mut changed = typed(&metadata);
    let mut changes = false;
    if mode.truthy() && mode != Js::str(modes.before) {
        changed.set("previousMode", Js::str(modes.before));
        changed.set("mode", Js::str(modes.now));
        changes = true;
    }
    let runs = resolved.prop("model");
    if (model.truthy() || own.truthy()) && runs != metadata.prop("model") {
        changed.set("model", runs);
        changes = true;
    }
    if changes {
        update(database, id, vec![("metadata", changed)])?;
    }
    Ok(Ok(modes))
}
