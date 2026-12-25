//! The rows of `chat_queue`: a task of the queue and a finished chat's record
//! as `QueueTask`s, whose `details` are the row itself. Was `serializeTaskSummary`
//! of coc's `server/routes/queue-shared.ts` and `processToHistorySummary` of
//! `server/shared/process-history-mapper.ts`, which Node still uses.

use coc_api::v1::queue_item::Kind;
use coc_api::v1::{PauseMarker, QueueItem, QueueScope, QueueTask};
use coc_native_core::canvas::js::{utf16_len, utf16_prefix};
use coc_native_core::executors::normalize_chat_mode;
use coc_native_core::ralph::json::Js;
use coc_native_core::repos::pr_review_state::date_parse;
use coc_native_core::schedules::iso_from_ms;
use coc_native_core::shared_reference::is_style;
use coc_native_core::store::job_modes::ChatJob;
use serde_json::Value;

use crate::json::json_struct;
use crate::chat_messages::values::{number, object, string, text, timestamp, Read};
use crate::chats::{display_title, Entry};

/// UTF-16 units of a prompt and an error a row shows.
const PROMPT_LENGTH: usize = 200;
const ERROR_LENGTH: usize = 500;
/// UTF-16 units of the prompt a chat's record shows in a list.
const PREVIEW_LENGTH: usize = 57;
/// The prefix of the chat a queue task runs in.
pub const QUEUE_PREFIX: &str = "queue_";

/// `text` cut to `length` UTF-16 units, the last an ellipsis.
fn cut(value: Js, length: usize) -> Js {
    let Js::Str(text) = value else { return Js::Undef };
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.len() <= length {
        return Js::Str(text);
    }
    Js::Str(String::from_utf16_lossy(&units[..length - 1]) + "…")
}

/// The first of `values` that is a string (`text`) or a number.
fn first_of(values: [Js; 2], text: bool) -> Js {
    let fits = |value: &Js| matches!((value, text), (Js::Str(_), true) | (Js::Num(_), false));
    values.into_iter().find(fits).unwrap_or(Js::Undef)
}

/// A task without its result, its config and most of its payload.
pub fn summary(task: &Js) -> Js {
    let (payload, config) = (task.prop("payload"), task.prop("config"));
    let images = match payload.prop("images") {
        Js::Arr(images) => Js::Num(images.len() as f64),
        _ => Some(payload.prop("imagesCount")).filter(|n| !n.is_nullish()).unwrap_or(Js::Num(0.0)),
    };
    let has_images = images.to_number() > 0.0 || payload.prop("imagesFilePath").truthy();
    let given = |record: &Js, key: &str| record.get(key).cloned().filter(|v| *v != Js::Undef);
    let mut slim = Js::obj(vec![
        ("mode", payload.prop("mode")),
        ("kind", payload.prop("kind")),
        ("prompt", cut(payload.prop("prompt"), PROMPT_LENGTH)),
        ("promptContent", cut(payload.prop("promptContent"), PROMPT_LENGTH)),
        ("planFilePath", payload.prop("planFilePath")),
        ("filePath", payload.prop("filePath")),
        ("trigger", payload.prop("trigger")),
        ("workingDirectory", payload.prop("workingDirectory")),
        ("workspaceId", payload.prop("workspaceId")),
        ("scheduleId", payload.prop("scheduleId")),
        ("workItemId", payload.prop("workItemId")),
        ("timeoutMs", payload.prop("timeoutMs")),
        ("imagesCount", images),
        ("hasImages", Js::Bool(has_images)),
        ("provider", payload.prop("provider")),
    ]);
    if let Some(path) = given(&payload.prop("data"), "originalTaskPath") {
        slim.set("data", Js::obj(vec![("originalTaskPath", path)]));
    }
    let context = payload.prop("context");
    let mut shown = Js::obj(vec![]);
    for key in ["files", "browserMode", "taskGeneration", "autoProviderRouting"] {
        if let Some(value) = given(&context, key) {
            shown.set(key, value);
        }
    }
    if !shown.js_entries().is_empty() {
        slim.set("context", shown);
    }
    let set = |key: &str| Some(task.prop(key)).filter(|v| !v.is_nullish()).unwrap_or(Js::Undef);
    Js::obj(vec![
        ("id", task.prop("id")),
        ("repoId", task.prop("repoId")),
        ("folderPath", task.prop("folderPath")),
        ("type", task.prop("type")),
        ("priority", task.prop("priority")),
        ("status", task.prop("status")),
        ("createdAt", task.prop("createdAt")),
        ("startedAt", task.prop("startedAt")),
        ("completedAt", task.prop("completedAt")),
        ("payload", slim),
        ("displayName", task.prop("displayName")),
        ("customTitle", first_of([task.prop("customTitle"), payload.prop("customTitle")], true)),
        ("lastMessagePreview", task.prop("lastMessagePreview")),
        ("title", task.prop("title")),
        ("provider", first_of([payload.prop("provider"), Js::Undef], true)),
        ("model", first_of([config.prop("model"), payload.prop("model")], true)),
        (
            "reasoningEffort",
            first_of([config.prop("reasoningEffort"), payload.prop("reasoningEffort")], true),
        ),
        ("timeoutMs", first_of([config.prop("timeoutMs"), payload.prop("timeoutMs")], false)),
        ("processId", task.prop("processId")),
        ("error", cut(task.prop("error"), ERROR_LENGTH)),
        ("retryCount", task.prop("retryCount")),
        ("frozen", set("frozen")),
        ("frozenUntil", set("frozenUntil")),
        ("admitted", set("admitted")),
    ])
}

/// A task with its config and all of its payload but the images.
pub fn whole(task: &Js) -> Js {
    let mut payload = task.prop("payload");
    let row = summary(task);
    for key in ["images", "imagesFilePath"] {
        payload.remove(key);
    }
    for key in ["imagesCount", "hasImages"] {
        payload.set(key, row.prop("payload").prop(key));
    }
    let mut whole = Js::obj(vec![]);
    for (key, value) in row.js_entries() {
        match key.as_str() {
            "payload" => {
                whole.set("payload", payload.clone());
                whole.set("config", task.prop("config"));
            }
            "error" => {
                whole.set("result", task.prop("result"));
                whole.set("error", task.prop("error"));
            }
            "admitted" => {}
            key => whole.set(key, value.clone()),
        }
    }
    whole
}

/// The chat a task runs: its own, or the conversation a follow-up continues.
/// `payload_first`: what the payload names wins.
fn chat_of(task: &Js, payload_first: bool) -> String {
    let (own, continued) = (task.prop("processId"), task.prop("payload").prop("processId"));
    let order = if payload_first { [continued, own] } else { [own, continued] };
    let named = order.into_iter().find_map(|id| match id {
        Js::Str(id) if !id.trim().is_empty() => Some(id),
        _ => None,
    });
    named.unwrap_or_else(|| format!("{QUEUE_PREFIX}{}", text(task, "id")))
}

/// Whose bot controls a task's chat, as far as the task says.
pub struct BotClaim {
    pub chat: String,
    pub repo: String,
    /// The task's own claim, while no chat was made for it.
    pub waiting: Option<Js>,
}

/// A task or pause marker of the queue, read under its lock.
pub struct Row {
    pub row: Js,
    /// The chat it runs.
    pub chat: String,
    pub marker: bool,
    pub bot: Option<BotClaim>,
    /// For the mode of a chat task.
    pub job: Option<ChatJob>,
}

impl Row {
    pub fn of(item: &Js) -> Self {
        if string(item, "kind") == Some("pause-marker") {
            let row = Js::Obj(item.spread_entries());
            return Self { row, chat: String::new(), marker: true, bot: None, job: None };
        }
        let payload = item.prop("payload");
        let is_chat = text(item, "type") == "chat";
        let repo = text(item, "repoId");
        let own_chat = is_chat
            && text(&payload, "kind") == "chat"
            && !repo.is_empty()
            && text(&payload, "workspaceId") == repo;
        let waiting = text(item, "status") == "queued" && !payload.prop("processId").truthy();
        let bot = own_chat.then(|| BotClaim {
            chat: chat_of(item, true),
            repo: repo.to_owned(),
            waiting: item.get("botControl").filter(|_| waiting).cloned(),
        });
        let job = is_chat.then(|| ChatJob {
            process_id: chat_of(item, true),
            owner: string(&payload, "workspaceId").or(string(item, "repoId")).map(str::to_owned),
            ralph: matches!(payload.prop("context").prop("ralph"), Js::Obj(_) | Js::Arr(_)),
            mode: string(&payload, "mode").map(str::to_owned),
        });
        Self { row: summary(item), chat: chat_of(item, false), marker: false, bot, job }
    }

    pub fn is_type(&self, kind: &str) -> bool {
        text(&self.row, "type") == kind
    }
}

/// A row as a `QueueTask`; `position` is -1 for one that does not wait.
pub fn queue_task(row: &Js, position: i32) -> QueueTask {
    let owned = |key: &str| text(row, key).to_owned();
    let is_true = |key: &str| row.get(key) == Some(&Js::Bool(true));
    QueueTask {
        id: owned("id"),
        chat_id: owned("processId"),
        repo_id: owned("repoId"),
        r#type: owned("type"),
        priority: owned("priority"),
        status: owned("status"),
        created_at: number(row, "createdAt").map(timestamp),
        display_name: owned("displayName"),
        frozen: is_true("frozen"),
        frozen_until: number(row, "frozenUntil").map(timestamp),
        admitted: is_true("admitted"),
        position,
        details: Some(json_struct(row)),
        ..Default::default()
    }
}

pub fn queue_item(row: &Row, position: i32) -> QueueItem {
    let kind = match row.marker {
        true => Kind::PauseMarker(PauseMarker {
            id: text(&row.row, "id").to_owned(),
            created_at: number(&row.row, "createdAt").map(timestamp),
            duration_hours: number(&row.row, "durationHours").unwrap_or(0.0),
            scope: match text(&row.row, "scope") {
                "autopilot" => QueueScope::Autopilot,
                "all" => QueueScope::All,
                _ => QueueScope::Unspecified,
            } as i32,
            after_index: -1,
        }),
        false => Kind::Task(queue_task(&row.row, position)),
    };
    QueueItem { kind: Some(kind) }
}

/// The bot control a reader may see of a chat's record or a waiting task.
pub fn bot_control(entry: &Entry) -> Option<Js> {
    let bot = entry.bot_control(true)?;
    Some(Js::obj(vec![
        ("state", Js::str(bot.state)),
        ("source", Js::str(bot.source)),
        ("controllerLabel", Js::str(bot.controller_label)),
    ]))
}

/// The payload of a dream, from what its chat keeps.
fn dream(chat: &Js) -> Vec<(&'static str, Js)> {
    let metadata = chat.prop("metadata");
    let Some(dream) = object(&metadata, "dream") else { return Vec::new() };
    let result = string(chat, "result").and_then(Js::parse).unwrap_or(Js::Undef);
    let processes = result.prop("processes");
    let mut links = Js::obj(vec![]);
    for key in ["analyzerProcessId", "criticProcessId"] {
        let own = string(dream, key).filter(|id| !id.is_empty());
        if let Some(id) = own.or(string(&processes, key)).or(string(dream, key)) {
            links.set(key, Js::str(id));
        }
    }
    let mut payload = vec![
        ("kind", Js::str("dream-run")),
        ("trigger", dream.prop("trigger")),
        ("provider", metadata.prop("provider")),
        ("model", metadata.prop("model")),
        ("reasoningEffort", metadata.prop("reasoningEffort")),
        ("timeoutMs", dream.prop("timeoutMs")),
    ];
    if links.js_entries().iter().any(|(_, id)| id.truthy()) {
        payload.push(("processes", links));
    }
    payload
}

/// A finished chat's record as a row of the history.
pub fn finished(chat: &Js, shows_bot: bool) -> Read<Js> {
    let entry = Entry::whole(chat)?;
    let metadata = chat.prop("metadata");
    let title = display_title(chat);
    let mut payload = Js::obj(vec![
        ("mode", metadata.prop("mode")),
        ("pipelineName", metadata.prop("pipelineName")),
        ("workItemId", metadata.prop("workItemId")),
    ]);
    for (key, value) in dream(chat) {
        payload.set(key, value);
    }
    let ended = string(chat, "endTime").filter(|ended| !ended.is_empty());
    let provider = match text(&metadata, "provider") {
        provider @ ("codex" | "claude" | "freehand") => provider,
        _ => "copilot",
    };
    let bot = if shows_bot { bot_control(&entry) } else { None };
    Ok(Js::obj(vec![
        ("id", Js::str(entry.id.strip_prefix(QUEUE_PREFIX).unwrap_or(entry.id))),
        ("processId", Js::str(entry.id)),
        ("status", chat.prop("status")),
        ("type", chat.prop("type")),
        ("displayName", Js::str(if title.is_empty() { entry.id.to_owned() } else { title })),
        ("botControl", bot.unwrap_or(Js::Undef)),
        ("completedAt", ended.map_or(Js::Null, |ended| Js::Num(date_parse(ended)))),
        ("error", chat.prop("error")),
        ("repoId", Js::str(entry.workspace)),
        ("prompt", chat.prop("fullPrompt")),
        ("promptPreview", chat.prop("promptPreview")),
        ("payload", payload),
        ("customTitle", chat.prop("customTitle")),
        ("lastMessagePreview", chat.prop("lastMessagePreview")),
        ("title", chat.prop("title")),
        ("provider", Js::str(provider)),
    ]))
}

/// The task a chat's first turn came from, as far as the chat's record (not
/// its light head) still tells: coc's `processToTaskDetail`.
pub fn first_task(chat: &Js) -> Js {
    let metadata = chat.prop("metadata");
    let (id, kind) = (text(chat, "id"), text(chat, "type"));
    let title = display_title(chat);
    let mut payload = Js::obj(vec![
        ("kind", if kind == "dream-run" { Js::str(kind) } else { Js::Undef }),
        ("prompt", chat.prop("fullPrompt")),
        ("processId", Js::str(id)),
        ("workingDirectory", chat.prop("workingDirectory")),
        ("workspaceId", metadata.prop("workspaceId")),
        ("mode", metadata.prop("mode")),
        ("pipelineName", metadata.prop("pipelineName")),
        ("workItemId", metadata.prop("workItemId")),
        ("provider", metadata.prop("provider")),
    ]);
    // What a run of several chats, or a commit's chat, needs to go on as one.
    let mut context = Js::obj(vec![]);
    if let Some(ralph) = object(&metadata, "ralph") {
        context.set("ralph", ralph.clone());
        if let Some(group) = object(&metadata, "taskGroup") {
            context.set("taskGroup", group.clone());
        }
    }
    if let Some(commit) = object(&metadata, "commitChat").and_then(commit_context) {
        context.set("commitChat", commit);
    }
    if !context.js_entries().is_empty() {
        payload.set("context", context);
    }
    let dream = dream(chat);
    let timeout = dream.iter().find(|(key, _)| *key == "timeoutMs");
    let timeout = timeout.map_or(Js::Undef, |(_, timeout)| timeout.clone());
    let at = |key| match string(chat, key) {
        Some(at) if !at.is_empty() => Js::Num(date_parse(at)),
        _ => Js::Undef,
    };
    for (key, value) in dream {
        if !matches!(key, "kind" | "provider") {
            payload.set(key, value);
        }
    }
    Js::obj(vec![
        ("id", Js::str(id.strip_prefix(QUEUE_PREFIX).unwrap_or(id))),
        ("type", Js::str(if kind == "clarification" { "chat" } else { kind })),
        (
            "status",
            match text(chat, "status") {
                "cancelling" => Js::str("cancelled"),
                status => Js::str(status),
            },
        ),
        ("payload", payload),
        ("displayName", Js::str(if title.is_empty() { id.to_owned() } else { title })),
        ("processId", Js::str(id)),
        ("repoId", metadata.prop("workspaceId")),
        ("createdAt", at("startTime")),
        ("startedAt", at("startTime")),
        ("completedAt", at("endTime")),
        ("customTitle", chat.prop("customTitle")),
        ("lastMessagePreview", chat.prop("lastMessagePreview")),
        ("title", chat.prop("title")),
        ("error", chat.prop("error")),
        (
            "config",
            Js::obj(vec![
                ("model", metadata.prop("model")),
                ("reasoningEffort", metadata.prop("reasoningEffort")),
                ("timeoutMs", timeout),
            ]),
        ),
    ])
}

/// The record that the chat of a waiting `task` gets once it starts, as far as
/// the task tells it: coc's `queuedTaskToProcess`.
pub fn waiting_record(task: &Js) -> Js {
    let (payload, kind) = (task.prop("payload"), text(task, "type"));
    let first = |values: [Js; 2]| values.into_iter().find(|v| !v.is_nullish());
    let kind = if kind.is_empty() { "chat" } else { kind };
    let prompt = first([task.prop("displayName"), payload.prop("prompt")]);
    let prompt = prompt.map_or(String::new(), |prompt| prompt.js_string());
    let short = utf16_prefix(&prompt, PREVIEW_LENGTH);
    let is_long = utf16_len(&prompt) > PREVIEW_LENGTH;
    let context = payload.prop("context");
    let mode = string(&payload, "mode").map(Value::from);
    let is_chat = text(&payload, "kind") == "chat";
    let own_repo = string(task, "repoId").is_some_and(|repo| {
        !repo.is_empty() && string(&payload, "workspaceId") == Some(repo)
    });
    let is_bots = kind == "chat" && is_chat && own_repo && !payload.prop("processId").truthy();
    let bot = Some(task.prop("botControl")).filter(|bot| is_bots && bot.truthy());
    let commit = object(&context, "commitChat").filter(|_| is_chat).and_then(commit_context);
    let style = string(&payload, "chatStyle").filter(|style| {
        is_style(&style.encode_utf16().collect::<Vec<_>>(), false)
    });
    let browser = context.prop("browserMode") == Js::Bool(true);
    let metadata = Js::obj(vec![
        ("type", Js::str(kind)),
        ("queueTaskId", task.prop("id")),
        ("mode", Js::opt_str(normalize_chat_mode(mode.as_ref()))),
        ("workspaceId", payload.prop("workspaceId")),
        ("browserMode", if browser { Js::Bool(true) } else { Js::Undef }),
        ("botControl", bot.unwrap_or(Js::Undef)),
        ("commitChat", commit.unwrap_or(Js::Undef)),
        ("chatStyle", Js::opt_str(style)),
    ]);
    let created = number(task, "createdAt").and_then(|at| iso_from_ms(at).ok());
    let folder = first([task.prop("folderPath"), payload.prop("workingDirectory")]);
    Js::obj(vec![
        ("id", Js::Str(format!("{QUEUE_PREFIX}{}", text(task, "id")))),
        ("type", Js::str(kind)),
        ("status", task.prop("status")),
        ("promptPreview", Js::Str(if is_long { format!("{short}...") } else { short })),
        ("fullPrompt", Js::Str(prompt)),
        ("startTime", Js::opt_str(created.as_deref())),
        ("title", task.prop("displayName")),
        ("workingDirectory", folder.unwrap_or(Js::Undef)),
        ("metadata", metadata),
    ])
}

fn commit_context(commit: &Js) -> Option<Js> {
    let hash = text(commit, "commitHash").trim();
    let message = Some(text(commit, "commitMessage")).filter(|message| !message.trim().is_empty());
    (!hash.is_empty()).then(|| {
        let mut context = Js::obj(vec![("commitHash", Js::str(hash))]);
        if let Some(message) = message {
            context.set("commitMessage", Js::str(message));
        }
        context
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_long_text_ends_with_an_ellipsis() {
        assert_eq!(cut(Js::str("abcd"), 4), Js::str("abcd"));
        assert_eq!(cut(Js::str("abcde"), 4), Js::str("abc…"));
        // A cut through a surrogate pair leaves no half of it.
        assert_eq!(cut(Js::str("ab😀de"), 4), Js::str("ab\u{fffd}…"));
        assert_eq!(cut(Js::Num(1.0), 4), Js::Undef);
    }

    #[test]
    fn a_whole_task_shows_all_but_its_images() {
        let task = Js::parse(
            r#"{"id":"1","payload":{"prompt":"Hi","images":["data:a","data:b"],"extra":{"a":1}},"config":{"model":"m"},"result":{"ok":true},"admitted":true}"#,
        );
        let row = whole(&task.unwrap());
        assert_eq!(
            row.stringify().unwrap(),
            r#"{"id":"1","payload":{"prompt":"Hi","extra":{"a":1},"imagesCount":2,"hasImages":true},"config":{"model":"m"},"model":"m","result":{"ok":true}}"#
        );
    }

    #[test]
    fn a_follow_up_belongs_to_the_chat_it_continues() {
        let task = |text: &str| Js::parse(text).unwrap();
        assert_eq!(chat_of(&task(r#"{"id":"1"}"#), true), "queue_1");
        let follow_up = task(r#"{"id":"1","processId":"own","payload":{"processId":"chat"}}"#);
        assert_eq!(chat_of(&follow_up, true), "chat");
        assert_eq!(chat_of(&follow_up, false), "own");
    }
}
