//! Stored chats as the `Chat`s `ChatService` answers with. Was `toChat`,
//! `load` and `chatDetailToProto` in coc's `server/rpc/chat-service.ts` and
//! `chat-detail.ts`, which Node still uses for its other methods and streams.
//! What only Node knows (queue, running commands, pull request badges, run
//! location) is not set here: see `services/chat_reads.rs`.

use std::collections::{HashMap, HashSet};

use coc_api::v1::{
    Attachment, AutoCompact, Chat, ChatBotControl, ChatCompaction, ChatKind, ChatListDetail,
    ChatMode, ChatNote, ChatResolution, ChatState, Checklist, ChecklistItem, ChecklistItemStatus,
    ModelChoice, QueuedMessage, RestartResume, UsageLimit,
};
use coc_native_core::processes::auto_compact::read_auto_compact;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::repos::pr_review_state::date_parse;
use coc_native_core::shared_chat::chat_display_title;
use coc_native_core::transcripts::json::Json;
use coc_native_core::{shared_helpers, shared_runtime};
use prost_types::Timestamp;
use regress::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;

use crate::chat_messages::values::{
    date_if_set, int32, is_true, items, number, object, rounded, slice, string, text,
    text_or_empty, timestamp, Millis, Read,
};
use crate::chat_messages::{image_attachment, json_struct, open_question, units, visible};
use crate::services::Answer;

/// The workspace of chats outside any project or repo.
pub const GLOBAL_WORKSPACE: &str = "global-workspace-00";
/// UTF-16 units of the last message a row shows.
const PREVIEW_LENGTH: usize = 200;

/// The tools an AI keeps its checklist with.
static CHECKLIST_TOOL: LazyLock<Regex> = LazyLock::new(|| {
    let names = "update_checklist|TodoWrite|todo_list|update_todos|TaskCreate|TaskUpdate";
    Regex::new(&format!(r"(?:^|__|-)(?:{names})$")).expect("a pattern")
});

/// What a chat's row needs of its workspace.
#[derive(Default)]
pub struct Workspace {
    /// The project's file, for a project's workspace.
    pub group: Option<Js>,
    /// When each chat was last seen.
    pub seen: HashMap<String, String>,
}

/// A stored chat, from the chat index or from its whole record.
pub struct Entry<'a> {
    record: &'a Js,
    /// The record is the whole chat, with its metadata.
    whole: bool,
    pub id: &'a str,
    pub workspace: &'a str,
    status: &'a str,
    started: Option<Millis>,
    ended: Option<Millis>,
    active: Option<Millis>,
    /// `{ resolved, at }`: the chat's own mark.
    resolution: Option<&'a Js>,
    waiting: bool,
}

impl<'a> Entry<'a> {
    /// `record`: an entry of the store's chat index.
    pub fn listed(record: &'a Js) -> Read<Self> {
        let count = |key| number(record, key).unwrap_or(0.0) > 0.0;
        let waiting = count("pendingAskUserCount") || count("openDecisionCount");
        let active = date_if_set(record, "activityAt")?;
        let (workspace, resolution) = (text(record, "workspaceId"), object(record, "resolution"));
        Self::of(record, false, workspace, active, resolution, waiting)
    }

    /// `record`: the store's domain JSON of the chat.
    pub fn whole(record: &'a Js) -> Read<Self> {
        let metadata = record.get("metadata");
        let resolution = metadata.and_then(|metadata| metadata.get("threadResolution"));
        let resolution = resolution.filter(|mark| mark.truthy());
        let active = match date_if_set(record, "lastEventAt")? {
            None => date_if_set(record, "startTime")?,
            active => active,
        };
        let workspace = metadata.map_or(Ok(""), |metadata| text_or_empty(metadata, "workspaceId"));
        // Once a turn ends, only questions posted to stay are still open.
        let running = matches!(text(record, "status"), "running" | "cancelling");
        let open = |question: &Js| running || question.prop("detached").truthy();
        let waiting = items(record, "pendingAskUser")?.iter().any(open);
        Self::of(record, true, workspace?, active, resolution, waiting)
    }

    fn of(
        record: &'a Js,
        whole: bool,
        workspace: &'a str,
        active: Option<Millis>,
        resolution: Option<&'a Js>,
        waiting: bool,
    ) -> Read<Self> {
        Ok(Self {
            record,
            whole,
            id: string(record, "id").ok_or(Answer::Decline)?,
            workspace,
            status: text(record, "status"),
            started: date_if_set(record, "startTime")?,
            ended: date_if_set(record, "endTime")?,
            active,
            resolution,
            waiting,
        })
    }

    pub fn archived(&self) -> bool {
        self.record.prop("archived").truthy()
    }

    pub fn pinned(&self) -> bool {
        self.record.prop("pinnedAt").truthy()
    }

    /// `Date.parse(pinnedAt) || 0`.
    pub fn pinned_at(&self) -> Millis {
        let at = string(self.record, "pinnedAt").map_or(f64::NAN, date_parse);
        if at.is_nan() {
            0.0
        } else {
            at
        }
    }

    /// `runs_commands`: a command the chat's agent started still runs after
    /// its turn ended.
    fn state(&self, group: Option<&Js>, runs_commands: bool) -> ChatState {
        if self.waiting {
            return ChatState::NeedsYou;
        }
        if runs_commands || is_working(self.status) {
            return ChatState::Working;
        }
        let mark = self.resolution.or_else(|| thread_mark(group, self.id));
        let done = resolved_until(mark, group)
            .is_some_and(|until| self.active.is_none_or(|active| active <= date_parse(until)));
        match self.status {
            _ if done => ChatState::Done,
            "failed" => ChatState::Failed,
            _ => ChatState::Idle,
        }
    }

    /// Finished and not seen since it ended. A chat's seen stamp is its end
    /// time when it was read.
    fn unread(&self, seen: Option<&str>) -> bool {
        let finished = matches!(self.status, "completed" | "failed");
        let Some(ended) = self.ended.filter(|_| finished && !self.archived()) else { return false };
        match seen.filter(|seen| !seen.is_empty()) {
            Some(seen) => string(self.record, "endTime") != Some(seen) && date_parse(seen) != ended,
            None => true,
        }
    }

    /// The chat as a list shows it.
    pub fn row(&self, workspace: &Workspace, runs_commands: bool) -> Read<Chat> {
        let record = self.record;
        let group = workspace.group.as_ref();
        let in_project = is_group_id(self.workspace);
        let orchestrator = group.map_or("", |group| text(group, "orchestratorProcessId"));
        let kind = match in_project {
            false => ChatKind::Chat,
            true if orchestrator == self.id => ChatKind::ProjectChat,
            true => ChatKind::Thread,
        };
        let parent = match text(record, "parentProcessId") {
            _ if kind != ChatKind::Thread => "",
            "" => orchestrator,
            parent => parent,
        };
        let own_title = text(record, "customTitle");
        let title = match group {
            Some(group) if kind == ChatKind::ProjectChat && own_title.is_empty() => {
                format!("{} project chat", group.prop("name").js_string())
            }
            _ => display_title(record),
        };
        let elsewhere = !in_project && self.workspace != GLOBAL_WORKSPACE;
        let compaction = object(record, "metadata").and_then(|data| object(data, "compaction"));
        let compaction = compaction.or_else(|| object(record, "compaction"));
        Ok(Chat {
            id: self.id.to_owned(),
            kind: kind as i32,
            state: self.state(group, runs_commands) as i32,
            title: if title.is_empty() { "Untitled chat".to_owned() } else { title },
            project_id: if in_project { self.workspace.to_owned() } else { String::new() },
            parent_chat_id: parent.to_owned(),
            repo_id: if elsewhere { self.workspace.to_owned() } else { String::new() },
            pinned: self.pinned(),
            unread: self.unread(workspace.seen.get(self.id).map(String::as_str)),
            preview: slice(&visible(text(record, "lastMessagePreview")), PREVIEW_LENGTH)?
                .to_owned(),
            created_at: self.started.map(timestamp),
            updated_at: self.active.map(timestamp),
            archived: self.archived(),
            compaction: compaction.map(chat_compaction).transpose()?,
            detail: None,
            ..Default::default()
        })
    }

    /// The chat as `GetChat` answers it; `turns` are its newest.
    pub fn chat(&self, workspace: &Workspace, runs_commands: bool, turns: &[Js]) -> Read<Chat> {
        debug_assert!(self.whole);
        let record = self.record;
        let none = Js::Obj(Vec::new());
        let metadata = object(record, "metadata");
        let meta = metadata.unwrap_or(&none);
        let questions = items(record, "pendingAskUser")?;
        // Questions asked together share a batch; only the first waiting batch
        // can be answered.
        let batch = questions.first().map(|first| first.prop("batchId"));
        let batch = questions.iter().filter(|question| Some(question.prop("batchId")) == batch);
        let pending_questions = batch.map(open_question).collect::<Read<Vec<_>>>()?;
        Ok(Chat {
            model: model(meta, turns),
            pending_question: pending_questions.first().cloned(),
            pending_questions,
            mode: mode(meta.get("mode")) as i32,
            queued: items(record, "pendingMessages")?.iter().map(queued).collect::<Read<_>>()?,
            usage_limit: usage_limit(record, meta)?,
            context_percent: context_percent(record),
            metadata: metadata.map(|metadata| {
                let mut shown = metadata.clone();
                shown.remove("botControl");
                json_struct(&shown)
            }),
            note: string(meta, "notePath").filter(|path| !path.is_empty()).map(|path| ChatNote {
                path: path.to_owned(),
                title: text(meta, "noteTitle").to_owned(),
            }),
            auto_compact: auto_compact(meta)?,
            restart_resume: restart_resume(meta)?,
            checklist: checklist(turns)?,
            ..self.row(workspace, runs_commands)?
        })
    }

    /// `Chat.detail` of a list row: the raw data behind it.
    pub fn detail(&self) -> Read<ChatListDetail> {
        let record = self.record;
        let own = |key: &str| text(record, key).to_owned();
        let time = |key: &str| date_if_set(record, key).map(|at| at.map(timestamp));
        let count = |key: &str| int32(number(record, key).unwrap_or(0.0));
        let resolution = self.resolution.map(|mark| -> Read<_> {
            let at = date_if_set(mark, "at")?.map(timestamp);
            Ok(ChatResolution { resolved: is_true(mark, "resolved"), at })
        });
        Ok(ChatListDetail {
            r#type: own("type"),
            status: own("status"),
            ended_at: time("endTime")?,
            error: own("error"),
            pinned_at: time("pinnedAt")?,
            bot_control: object(record, "botControl").map(|bot| ChatBotControl {
                state: text(bot, "state").to_owned(),
                source: text(bot, "source").to_owned(),
                controller_label: text(bot, "controllerLabel").to_owned(),
                external_thread_url: text(bot, "externalThreadUrl").to_owned(),
            }),
            prompt_preview: own("promptPreview"),
            custom_title: own("customTitle"),
            last_message_preview: own("lastMessagePreview"),
            parent_process_id: own("parentProcessId"),
            generated_title: own("title"),
            last_event_at: time("lastEventAt")?,
            activity_at: time("activityAt")?,
            last_reply_preview: own("lastReplyPreview"),
            live_status: own("liveStatus"),
            last_output_at: time("lastOutputAt")?,
            compaction: object(record, "compaction").map(chat_compaction).transpose()?,
            resolution: resolution.transpose()?,
            pending_question_count: count("pendingAskUserCount")?,
            open_decision_count: count("openDecisionCount")?,
            workspace_id: own("workspaceId"),
            duration_ms: number(record, "duration"),
            usage_limit_retry_at: retry_at(record)?,
            ..Default::default()
        })
    }
}

fn is_working(status: &str) -> bool {
    matches!(status, "running" | "cancelling" | "queued")
}

fn thread_mark<'a>(group: Option<&'a Js>, chat: &str) -> Option<&'a Js> {
    group?.get("threadMarks")?.get(chat).filter(|mark| mark.truthy())
}

/// A chat whose last activity is no later than this is done: its resolve
/// mark's time, or when the project adopted it for one without a mark.
fn resolved_until<'a>(mark: Option<&'a Js>, group: Option<&'a Js>) -> Option<&'a str> {
    let until = match mark {
        Some(mark) if mark.prop("resolved").truthy() => string(mark, "at"),
        Some(_) => None,
        None => group.and_then(|group| string(group, "adoptedAt")),
    };
    until.filter(|until| !until.is_empty())
}

/// Which chats a list keeps.
pub struct Listed {
    pub include_done: bool,
    pub include_archived: bool,
    pub pinned_only: bool,
}

impl Listed {
    /// The ids of the chats this list may show, judged from the store's lean
    /// heads; `None` when it may show all of them. A chat whose metadata could
    /// change its state is kept.
    pub fn ids(
        &self,
        heads: &Js,
        group: Option<&Js>,
        running: &HashSet<String>,
    ) -> Read<Option<Vec<String>>> {
        let Js::Arr(heads) = heads else { return Err(Answer::Decline) };
        let mut ids = Vec::with_capacity(heads.len());
        for head in heads {
            let Js::Arr(head) = head else { return Err(Answer::Decline) };
            let [Js::Str(id), _, status, archived, pinned, started, _, last_event, _, marks] =
                head.as_slice()
            else {
                return Err(Answer::Decline);
            };
            let time = |value: &Js| match value {
                Js::Str(text) if !text.is_empty() => Some(date_parse(text)),
                _ => None,
            };
            let status = if let Js::Str(status) = status { status } else { "" };
            let active = time(last_event).or_else(|| time(started)).unwrap_or(f64::NAN);
            let done = || {
                let marked = *marks == Js::Num(1.0) || running.contains(id) || is_working(status);
                !marked
                    && resolved_until(thread_mark(group, id), group)
                        .is_some_and(|until| active <= date_parse(until))
            };
            let dropped = (archived.truthy() && !self.include_archived)
                || (self.pinned_only && !pinned.truthy())
                || (!self.include_done && done());
            if !dropped {
                ids.push(id.clone());
            }
        }
        Ok(Some(ids).filter(|ids| ids.len() < heads.len()))
    }
}

fn display_title(record: &Js) -> String {
    let [custom, title, prompt] =
        ["customTitle", "title", "promptPreview"].map(|key| units(text(record, key)));
    String::from_utf16_lossy(&chat_display_title(&custom, &title, &prompt))
}

fn mode(value: Option<&Js>) -> ChatMode {
    match value {
        Some(Js::Str(mode)) if mode == "ask" => ChatMode::Ask,
        Some(Js::Str(mode)) if mode == "autopilot" => ChatMode::Autopilot,
        Some(Js::Str(mode)) if mode == "ralph" => ChatMode::Ralph,
        _ => ChatMode::Unspecified,
    }
}

/// What the chat was started or last switched with, else what its latest turn
/// ran on.
fn model(meta: &Js, turns: &[Js]) -> Option<ModelChoice> {
    let ran = |turn: &&Js| !text(turn, "model").is_empty() || !text(turn, "provider").is_empty();
    let last = turns.iter().rev().find(ran);
    let choice = |key: &str| match text(meta, key) {
        "" => last.map_or("", |turn| text(turn, key)).to_owned(),
        own => own.to_owned(),
    };
    let (provider, model) = (choice("provider"), choice("model"));
    (!provider.is_empty() || !model.is_empty()).then(|| ModelChoice {
        provider,
        model,
        effort: text(meta, "reasoningEffort").to_owned(),
        ..Default::default()
    })
}

/// A message sent while a turn ran, with its files' names, types and sizes:
/// the bytes stay with it until it is sent.
fn queued(message: &Js) -> Read<QueuedMessage> {
    let mut attachments = Vec::new();
    for (index, image) in items(message, "images")?.iter().enumerate() {
        let Js::Str(url) = image else { return Err(Answer::Decline) };
        attachments.extend(
            image_attachment(url, index)?.map(|image| Attachment { data: Vec::new(), ..image }),
        );
    }
    for file in items(message, "fileAttachmentMeta")? {
        if text(file, "category") != "image" {
            attachments.push(Attachment {
                name: text_or_empty(file, "name")?.to_owned(),
                mime_type: text_or_empty(file, "mimeType")?.to_owned(),
                size_bytes: rounded(number(file, "size").ok_or(Answer::Decline)?).max(0),
                ..Default::default()
            });
        }
    }
    Ok(QueuedMessage {
        id: text_or_empty(message, "id")?.to_owned(),
        text: visible(string(message, "content").ok_or(Answer::Decline)?),
        created_at: date_if_set(message, "createdAt")?.map(timestamp),
        mode: mode(message.get("mode")) as i32,
        attachments,
    })
}

/// A value for the helpers that take plain JSON.
fn plain(value: &Js) -> Value {
    serde_json::from_str(&value.to_json()).unwrap_or(Value::Null)
}

fn holds(operation: &str, args: Value) -> bool {
    shared_helpers::call(operation, &args).is_ok_and(|valid| valid == true)
}

fn usage_limit(record: &Js, meta: &Js) -> Read<Option<UsageLimit>> {
    let Some(state) = object(meta, "usageLimitRetry") else { return Ok(None) };
    if !holds("usageRetryValid", json!([plain(state)])) {
        return Ok(None);
    }
    let error = text(record, "error");
    Ok(Some(UsageLimit {
        resets_at: date_if_set(state, "resetsAt")?.map(timestamp),
        retry_at: date_if_set(state, "firesAt")?.map(timestamp),
        message: if error.is_empty() { "Usage limit reached" } else { error }.to_owned(),
        attempt: int32(number(state, "attempt").unwrap_or(0.0))?,
    }))
}

/// When a failed chat tries again after its usage limit resets.
fn retry_at(record: &Js) -> Read<Option<Timestamp>> {
    let Some(retry) = object(record, "usageLimitRetry") else { return Ok(None) };
    let is_date = date_parse(text(retry, "firesAt")).is_finite();
    let waits = holds("usageWaitValid", json!([text(record, "status"), plain(retry), is_date]));
    Ok(if waits { date_if_set(retry, "firesAt")?.map(timestamp) } else { None })
}

/// How full the model's context window is.
fn context_percent(record: &Js) -> i32 {
    let usage = object(record, "cumulativeTokenUsage");
    let tokens = |key: &str| usage.and_then(|usage| number(usage, key)).filter(|n| *n != 0.0);
    match (tokens("currentTokens"), tokens("tokenLimit")) {
        (Some(current), Some(limit)) => rounded(current / limit * 100.0).clamp(0, 100) as i32,
        _ => 0,
    }
}

fn auto_compact(meta: &Js) -> Read<Option<AutoCompact>> {
    let Some(state) = object(meta, "autoCompact") else { return Ok(None) };
    let holder = Json::parse(&Js::obj(vec![("autoCompact", state.clone())]).to_json());
    if read_auto_compact(holder.as_ref()).is_none() {
        return Ok(None);
    }
    let none = Js::Obj(Vec::new());
    let last = object(state, "lastResult").unwrap_or(&none);
    let paused = object(state, "paused").unwrap_or(&none);
    Ok(Some(AutoCompact {
        enabled: is_true(state, "enabled"),
        threshold_tokens: number(state, "thresholdTokens").unwrap_or(0.0) as i64,
        paused_reason: text_or_empty(paused, "reason")?.to_owned(),
        last_outcome: text_or_empty(last, "outcome")?.to_owned(),
        last_at: date_if_set(last, "at")?.map(timestamp),
        last_error: text_or_empty(last, "error")?.to_owned(),
    }))
}

fn restart_resume(meta: &Js) -> Read<Option<RestartResume>> {
    let Some(state) = object(meta, "restartResume") else { return Ok(None) };
    let valid = string(state, "wakeupId").is_some()
        && string(state, "firesAt").is_some()
        && matches!(state.get("attempt"), Some(Js::Num(_)));
    if !valid || state.prop("fired").truthy() {
        return Ok(None);
    }
    Ok(Some(RestartResume { resume_at: date_if_set(state, "firesAt")?.map(timestamp) }))
}

fn chat_compaction(run: &Js) -> Read<ChatCompaction> {
    let own = |key: &str| text(run, key).to_owned();
    Ok(ChatCompaction {
        state: own("state"),
        task_id: own("taskId"),
        prior_status: own("priorStatus"),
        started_at: date_if_set(run, "startedAt")?.map(timestamp),
        completed_at: date_if_set(run, "completedAt")?.map(timestamp),
        custom_instructions: own("customInstructions"),
        messages_removed: number(run, "messagesRemoved"),
        tokens_removed: number(run, "tokensRemoved"),
        error: own("error"),
        summary: own("summary"),
    })
}

/// The chat's current checklist, from the checklist calls of `turns` alone: a
/// page of turns can hold megabytes of tool output.
fn checklist(turns: &[Js]) -> Read<Option<Checklist>> {
    let mut found = false;
    let mut keeps = |call: &Js| {
        let kept = CHECKLIST_TOOL.find(text(call, "name")).is_some();
        found |= kept;
        kept
    };
    let mut calls = Vec::with_capacity(turns.len());
    for turn in turns {
        let timeline = items(turn, "timeline")?.iter().filter_map(|item| object(item, "toolCall"));
        let timeline: Vec<&Js> = timeline.collect();
        let stored = if timeline.is_empty() { items(turn, "toolCalls")? } else { &[] };
        let kept = timeline.into_iter().filter(|call| keeps(call));
        let kept: Vec<Value> = kept.map(|call| json!({ "toolCall": plain(call) })).collect();
        let stored: Vec<Value> = stored.iter().filter(|call| keeps(call)).map(plain).collect();
        calls.push(json!({ "role": text(turn, "role"), "timeline": kept, "toolCalls": stored }));
    }
    if !found {
        return Ok(None);
    }
    let list = shared_runtime::call("latestChecklist", &json!([calls]));
    let list = list.map_err(|_| Answer::Decline)?;
    let Some(steps) = list["steps"].as_array() else { return Ok(None) };
    let item = |step: &Value| {
        let status = match step["status"].as_str() {
            Some("done") => ChecklistItemStatus::Done,
            Some("in_progress") => ChecklistItemStatus::InProgress,
            Some("pending") => ChecklistItemStatus::Pending,
            _ => return Err(Answer::Decline),
        };
        let text = step["text"].as_str().ok_or(Answer::Decline)?.to_owned();
        Ok(ChecklistItem { text, status: status as i32 })
    };
    Ok(Some(Checklist {
        title: list["title"].as_str().unwrap_or_default().to_owned(),
        items: steps.iter().map(item).collect::<Read<_>>()?,
    }))
}
