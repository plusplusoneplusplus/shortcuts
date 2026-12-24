//! Stored conversation turns as the messages `ChatService` answers with: text
//! and tool calls in timeline order, with stable part ids. Was the mapping in
//! coc's `server/rpc/chat-service.ts` (`turnsToMessages`, `turnToMessage`),
//! which Node still uses for its streams, and its helpers there and in
//! coc-api. A stored value that can't be read is an error that names it.

mod file_edits;
mod steer;
mod tools;
mod turns;
pub mod values;

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use base64::prelude::{Engine, BASE64_STANDARD};
use coc_api::v1::part::Kind;
use coc_api::v1::{
    Attachment, Compaction, CompactionPhase, CompactionSource, ContextKind, Message, Part,
    ProjectAccess, Question, RelatedChat, Role, ThreadResult, ToolCall, ToolCallStatus, Usage,
};
use coc_native_core::comments::page::node_base64_decode;
use coc_native_core::language_servers::uri_mapping::decode_uri_component;
use coc_native_core::llm_tools::{run_ready, Host, HostFuture, ToolError};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::project_access;
use coc_native_core::shared_chat::{
    attached_file_blocks, visible_prompt_text, visible_prompt_text_with_context,
};
use coc_native_core::{shared_reference, shared_runtime};
use prost_types::Timestamp;
use regress::Regex;

pub use steer::{has_strayed_steer, turn_index};
use steer::{is_user, sections};
pub use tools::{add_file_edits, limit_outputs};
pub use turns::{token_usage, turn as whole_turn};
pub use values::{date, timestamp, Read};
use values::{
    date_or_epoch, int32, is_true, items, number, produced_at, rounded, slice, string, text,
    text_of, text_or_empty, unreadable, Millis,
};

const COMPACTION_RESULT: &str = "Context compacted";
/// The argument that says best what a call is about, first one set.
const TITLES: [&str; 8] =
    ["description", "path", "filePath", "file_path", "command", "pattern", "query", "url"];

static DATA_URL: LazyLock<Regex> =
    LazyLock::new(|| Regex::with_flags(r"^data:([^;,]+)(;base64)?,(.*)$", "s").expect("a pattern"));
static REMOVED: LazyLock<Regex> =
    LazyLock::new(|| Regex::with_flags(r"removed\s+([\d,]+)\s+message", "i").expect("a pattern"));
static FREED: LazyLock<Regex> =
    LazyLock::new(|| Regex::with_flags(r"freed\s+~?([\d,]+)\s+token", "i").expect("a pattern"));

/// The `askUser` operations ask nothing of the server.
struct NoHost;

impl Host for NoHost {
    fn call<'a>(&'a self, op: &'a str, _args: Vec<Js>) -> HostFuture<'a> {
        Box::pin(async move { Err(ToolError::new(format!("{op} is not available here"))) })
    }
}

fn ask_user(op: &str, args: Vec<(&str, Js)>) -> Read<Js> {
    let result = run_ready(op, &Js::obj(args), &Js::Undef, &NoHost);
    result.and_then(Result::ok).ok_or_else(|| unreadable("askUserAnswers"))
}

/// What a message needs of its chat.
pub struct Chat<'a> {
    pub id: &'a str,
    /// The open questions.
    questions: &'a [Js],
    /// The answers given to posted cards (`metadata.askUserAnswers`).
    answers: Vec<Js>,
}

impl<'a> Chat<'a> {
    /// `process` as the store's domain JSON has it.
    pub fn of(id: &'a str, process: &'a Js) -> Read<Self> {
        let notes = process.get("metadata").and_then(|metadata| metadata.get("askUserAnswers"));
        let answers = match notes {
            Some(Js::Arr(notes)) => {
                notes.iter().filter(|note| string(note, "questionId").is_some()).cloned().collect()
            }
            _ => Vec::new(),
        };
        Ok(Self { id, questions: items(process, "pendingAskUser")?, answers })
    }

    /// The questions answered on the chat's cards.
    pub fn answered_cards(&self) -> Read<Vec<Question>> {
        let cards =
            ask_user("askUser.answeredCards", vec![("notes", Js::Arr(self.answers.clone()))])?;
        let Js::Arr(cards) = cards else { return Err(unreadable("askUserAnswers")) };
        cards.iter().map(answered_question).collect()
    }

    /// The turns as messages, in order. A message steered into a running reply
    /// sits where it arrived. Assistant messages with nothing in them (an
    /// empty streaming placeholder left behind) are left out.
    pub fn messages(&self, turns: &[Js]) -> Read<Vec<Message>> {
        let mut previous = HashMap::new();
        for (at, turn) in turns.iter().enumerate() {
            previous.insert(turn_index(turn)?, at.checked_sub(1).map(|at| &turns[at]));
        }
        let shown: Vec<&Js> = turns
            .iter()
            .filter(|turn| !is_true(turn, "displayOnly") || is_compaction_result(turn))
            .collect();
        let mut messages = Vec::new();
        let sections = sections(&shown)?;
        for (at, section) in sections.iter().enumerate() {
            let turn = &section.turn;
            // A section after a steer starts from the steered message.
            let prompt = match section.continued {
                true => at.checked_sub(1).map(|at| sections[at].turn.as_ref()),
                false => previous.get(&turn_index(turn)?).copied().flatten(),
            };
            let questions = if section.last { self.questions } else { &[] };
            let mut message = self.message(turn, questions, prompt)?;
            message.id.clone_from(&section.id);
            let empty = message.parts.is_empty() && !message.streaming;
            if empty && message.role == Role::Assistant as i32 {
                continue;
            }
            messages.push(message);
        }
        Ok(messages)
    }

    /// One turn as a message. `previous`: the turn before it, whose time is
    /// the start of a reply stored without a timeline.
    pub fn turn_message(&self, turn: &Js, previous: Option<&Js>) -> Read<Message> {
        self.message(turn, self.questions, previous)
    }

    /// The turn with its answered `ask_user` calls showing their answers.
    pub fn answered<'t>(&self, turn: &'t Js) -> Read<Cow<'t, Js>> {
        if self.answers.is_empty() || string(turn, "role") != Some("assistant") {
            return Ok(Cow::Borrowed(turn));
        }
        let mut out = Cow::Borrowed(turn);
        for (list, in_item) in [("timeline", true), ("toolCalls", false)] {
            for (at, item) in items(turn, list)?.iter().enumerate() {
                let call = if in_item { item.get("toolCall") } else { Some(item) };
                let Some(result) = call.map(|call| self.answered_result(call)).transpose()? else {
                    continue;
                };
                let Js::Str(_) = result else { continue };
                let mut place = field_mut(out.to_mut(), list).and_then(|items| match items {
                    Js::Arr(items) => items.get_mut(at),
                    _ => None,
                });
                if in_item {
                    place = place.and_then(|item| field_mut(item, "toolCall"));
                }
                place.ok_or_else(|| unreadable(list))?.set("result", result);
            }
        }
        Ok(out)
    }

    fn answered_result(&self, call: &Js) -> Read<Js> {
        if !asks(text(call, "name")) {
            return Ok(Js::Undef);
        }
        let notes = Js::Arr(self.answers.clone());
        ask_user("askUser.answeredResult", vec![("result", call.prop("result")), ("notes", notes)])
    }

    fn message(&self, stored: &Js, questions: &[Js], previous: Option<&Js>) -> Read<Message> {
        let turn = self.answered(stored)?;
        let answered = matches!(turn, Cow::Owned(_));
        let turn = turn.as_ref();
        let (user, index) = (is_user(turn), turn_index(turn)?);
        let timeline = items(turn, "timeline")?;
        let mut parts = Parts::default();
        if !user && !timeline.is_empty() {
            parts.add_timeline(timeline)?;
        } else if is_compaction_result(turn) {
            parts.list.push(command_compaction(turn, index)?);
        } else if user {
            let content = units(text(turn, "content"));
            let context = units(text(turn, "attachmentContext"));
            parts.add_text(
                &String::from_utf16_lossy(&visible_prompt_text_with_context(&content, &context)),
                None,
            );
        } else {
            parts.add_text(&plain_failure(text(turn, "content"))?, None);
        }
        let mut parts = parts.list;

        let mut asked = HashSet::new();
        for question in questions {
            if number(question, "turnIndex") == Some(f64::from(index)) {
                let shown = open_question(question)?;
                asked.insert(shown.id.clone());
                parts.push(question_part(shown));
            }
        }
        if answered {
            answered_questions(turn, &mut asked, &mut parts)?;
        }
        if !user {
            let calls = timeline.iter().filter_map(|item| item.get("toolCall"));
            let denied = calls.filter(|call| string(call, "approvalOutcome") == Some("deny"));
            let denied = denied.map(|call| Ok(format!("tool-{}", text_of(call, "id")?)));
            tools::add_meanings(&mut parts, &denied.collect::<Read<_>>()?);
        }
        let created_at = match user {
            true => date(turn, "timestamp")?,
            false => started_at(turn, timeline, previous)?,
        };
        Ok(Message {
            id: format!("t{index}"),
            chat_id: self.id.to_owned(),
            role: if user { Role::User } else { Role::Assistant } as i32,
            parts,
            created_at: created_at.map(timestamp),
            streaming: is_true(turn, "streaming"),
            attachments: if user { attachments(turn)? } else { Vec::new() },
            usage: if user { None } else { usage(turn)? },
            related_chat: if user { related_chat(turn)? } else { None },
            thread_results: if user { thread_results(turn)? } else { Vec::new() },
            ..Default::default()
        })
    }
}

fn field_mut<'a>(value: &'a mut Js, key: &str) -> Option<&'a mut Js> {
    match value {
        Js::Obj(fields) => fields.iter_mut().find(|(name, _)| name == key).map(|(_, v)| v),
        _ => None,
    }
}

pub fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

/// A user turn's text without the blocks the server put in it.
pub fn visible(content: &str) -> String {
    String::from_utf16_lossy(&visible_prompt_text(&units(content)))
}

/// A failure in words a person understands.
fn plain_failure(content: &str) -> Read<Cow<'_, str>> {
    // What its pattern looks for; compiling it for every text is slow.
    if !content.to_ascii_lowercase().contains("working directory") {
        return Ok(Cow::Borrowed(content));
    }
    match shared_runtime::call("plainChatFailure", &serde_json::json!([content])) {
        Ok(serde_json::Value::String(text)) => Ok(Cow::Owned(text)),
        _ => Err(unreadable("content")),
    }
}

fn is_tool(name: &str, tool: &str) -> bool {
    name.strip_suffix(tool)
        .is_some_and(|before| before.is_empty() || before.ends_with("__") || before.ends_with('-'))
}

/// `add_project_repo` posts one question of its own (a project access card).
fn asks_for_access(name: &str) -> bool {
    is_tool(name, "add_project_repo")
}

fn asks(name: &str) -> bool {
    is_tool(name, "ask_user") || asks_for_access(name)
}

/// Whether a display-only turn is a /compact run's result.
fn is_compaction_result(turn: &Js) -> bool {
    string(turn, "role") == Some("assistant")
        && is_true(turn, "displayOnly")
        && text(turn, "content").starts_with(COMPACTION_RESULT)
}

/// When a reply started: its first timeline entry's time, else the prompt it
/// answers, else the turn's own time, which is when it was last written.
fn started_at(turn: &Js, timeline: &[Js], previous: Option<&Js>) -> Read<Option<Millis>> {
    let mut earliest: Option<Millis> = None;
    for item in timeline {
        let ms = date_or_epoch(item, "timestamp")?;
        if ms > 0.0 && earliest.is_none_or(|earliest| ms < earliest) {
            earliest = Some(ms);
        }
    }
    match (earliest, previous.filter(|turn| is_user(turn))) {
        (Some(earliest), _) => Ok(Some(earliest)),
        (None, Some(prompt)) => date(prompt, "timestamp"),
        (None, None) => date(turn, "timestamp"),
    }
}

#[derive(Default)]
struct Parts {
    list: Vec<Part>,
    texts: usize,
}

impl Parts {
    fn add_text(&mut self, text: &str, at: Option<Millis>) {
        if let Some(Part { kind: Some(Kind::Text(last)), .. }) = self.list.last_mut() {
            last.push_str(text);
        } else if !text.is_empty() {
            self.texts += 1;
            self.list.push(Part {
                id: format!("text-{}", self.texts),
                created_at: at.and_then(produced_at),
                kind: Some(Kind::Text(text.to_owned())),
            });
        }
    }

    /// Put a part in place of the one with its id, or at the end.
    fn put(&mut self, at: Option<usize>, part: Part) {
        match at {
            Some(at) => self.list[at] = part,
            None => self.list.push(part),
        }
    }

    fn add_timeline(&mut self, timeline: &[Js]) -> Read<()> {
        let mut calls: HashMap<&str, usize> = HashMap::new();
        let mut call_args: HashMap<&str, &Js> = HashMap::new();
        for item in timeline {
            let kind = text(item, "type");
            let at = date_or_epoch(item, "timestamp")?;
            if kind == "content" {
                let content = text_or_empty(item, "content")?;
                if !content.is_empty() {
                    self.add_text(&plain_failure(content)?, Some(at));
                }
            } else if let (true, Some(event)) = (kind == "compaction", item.get("compaction")) {
                let id = format!("compaction-{}", text_of(event, "id")?);
                let earlier = self.list.iter().position(|part| part.id == id);
                // The compaction keeps the time it started.
                let started = earlier.and_then(|at| self.list[at].created_at);
                let created_at = started.or_else(|| produced_at(at));
                let kind = Some(Kind::Compaction(provider_compaction(event, at)?));
                self.put(earlier, Part { id, created_at, kind });
            } else if matches!(kind, "tool-start" | "tool-complete" | "tool-failed") {
                let Some(call) = item.get("toolCall") else { continue };
                let id = text_of(call, "id")?;
                // A tool can also take plain text (a patch).
                let args = call.get("args").unwrap_or(&Js::Undef);
                let empty = match args {
                    Js::Obj(fields) => fields.is_empty(),
                    Js::Arr(items) => items.is_empty(),
                    Js::Str(text) => text.is_empty(),
                    _ => true,
                };
                let earlier = calls.get(id).copied();
                // Copilot's finished rows carry no arguments: keep the ones
                // the call started with.
                let started = call_args.get(id).filter(|_| empty && earlier.is_some());
                let part = tool_part(id, call, started.copied().unwrap_or(args))?;
                if !empty {
                    call_args.insert(id, args);
                }
                // A call's time is when it started.
                let created_at = earlier
                    .and_then(|at| self.list[at].created_at)
                    .or(produced_at(date_or_epoch(call, "startTime")?))
                    .or_else(|| produced_at(at));
                calls.entry(id).or_insert(self.list.len());
                self.put(earlier, Part { created_at, ..part });
            }
        }
        Ok(())
    }
}

fn tool_part(id: &str, call: &Js, args: &Js) -> Read<Part> {
    let title = TITLES.iter().find_map(|key| string(args, key).filter(|text| !text.is_empty()));
    let status = match text(call, "status") {
        "completed" => ToolCallStatus::Succeeded,
        "failed" => ToolCallStatus::Failed,
        _ => ToolCallStatus::Running,
    };
    let said = |key: &str| call.get(key).filter(|value| !value.is_nullish());
    let output = match said("error").or_else(|| said("result")) {
        None => String::new(),
        Some(Js::Str(text)) => text.clone(),
        Some(value) => value.to_json(),
    };
    Ok(Part {
        id: format!("tool-{id}"),
        created_at: None,
        kind: Some(Kind::ToolCall(ToolCall {
            name: text_of(call, "name")?.to_owned(),
            title: slice(title.unwrap_or_default(), 200).into_owned(),
            input_json: if args.is_nullish() { "{}".to_owned() } else { args.to_json() },
            output,
            status: status as i32,
            ..Default::default()
        })),
    })
}

fn provider_compaction(event: &Js, at: Millis) -> Read<Compaction> {
    let phase = match text(event, "phase") {
        "started" => CompactionPhase::Started,
        "completed" => CompactionPhase::Done,
        "failed" => CompactionPhase::Failed,
        _ => CompactionPhase::Unspecified,
    };
    Ok(Compaction {
        id: text_of(event, "id")?.to_owned(),
        phase: phase as i32,
        source: CompactionSource::Provider as i32,
        trigger: text_or_empty(event, "trigger")?.to_owned(),
        tokens_before: number(event, "tokensBefore").map(rounded),
        tokens_after: number(event, "tokensAfter").map(rounded),
        at: Some(timestamp(at)),
        error: text_or_empty(event, "error")?.to_owned(),
        ..Default::default()
    })
}

/// The one part of a /compact result, with the counts in "Context compacted —
/// removed N messages, freed ~M tokens".
fn command_compaction(turn: &Js, index: i32) -> Read<Part> {
    let content = text(turn, "content");
    let count = |pattern: &Regex| {
        let digits = pattern.find(content)?.group(1).map(|range| &content[range])?;
        // `Number('')` is 0.
        let digits = digits.replace(',', "");
        Some(if digits.is_empty() {
            Ok(0)
        } else {
            digits.parse().map_err(|_| unreadable("content"))
        })
    };
    Ok(Part {
        id: "compaction".to_owned(),
        created_at: None,
        kind: Some(Kind::Compaction(Compaction {
            id: format!("t{index}"),
            phase: CompactionPhase::Done as i32,
            source: CompactionSource::Command as i32,
            messages_removed: count(&REMOVED).transpose()?,
            tokens_removed: count(&FREED).transpose()?,
            at: date(turn, "timestamp")?.map(timestamp),
            summary: text_or_empty(turn, "compactionSummary")?.to_owned(),
            ..Default::default()
        })),
    })
}

fn question_part(question: Question) -> Part {
    Part {
        id: format!("question-{}", question.id),
        created_at: None,
        kind: Some(Kind::Question(question)),
    }
}

/// What a project access card asks to add.
fn access(approval: &Js) -> Read<ProjectAccess> {
    let kind = match text(approval, "item") {
        "folder" => ContextKind::Folder,
        "github" => ContextKind::Github,
        "ado" => ContextKind::Ado,
        "git" => ContextKind::Git,
        _ => ContextKind::Unspecified,
    };
    Ok(ProjectAccess {
        kind: kind as i32,
        name: text_of(approval, "name")?.to_owned(),
        location: text_of(approval, "location")?.to_owned(),
        machine: text_or_empty(approval, "machine")?.to_owned(),
        branch: text_or_empty(approval, "branch")?.to_owned(),
        read_only: is_true(approval, "readOnly"),
        project_name: text_of(approval, "projectName")?.to_owned(),
    })
}

/// The approval stored with a question or a call's result, if it has one.
fn approval(value: &Js) -> Option<&Js> {
    value.get("approval").filter(|a| string(a, "kind") == Some("project-access"))
}

pub fn open_question(question: &Js) -> Read<Question> {
    let kind = text(question, "type");
    let asked = text_of(question, "question")?;
    let sensitive = kind == "sensitive-input";
    let yes_no = kind == "yes-no" || kind == "confirm";
    let options = match () {
        () if sensitive => Vec::new(),
        () if yes_no => vec!["Yes".to_owned(), "No".to_owned()],
        () => {
            let label = |option: &Js| match text_or_empty(option, "label")? {
                "" => text_of(option, "value").map(str::to_owned),
                label => Ok(label.to_owned()),
            };
            items(question, "options")?.iter().map(label).collect::<Read<_>>()?
        }
    };
    let select = kind == "select" || kind == "multi-select";
    let recommended = match question.get("recommended").filter(|value| !value.is_nullish()) {
        Some(Js::Num(n)) if select => int32("recommended", *n)?,
        Some(_) if select => return Err(unreadable("recommended")),
        _ => -1,
    };
    Ok(Question {
        id: text_of(question, "questionId")?.to_owned(),
        text: match sensitive {
            true => format!("{asked}\n\nOpen this question in the desktop app."),
            false => asked.to_owned(),
        },
        recommended,
        allow_text: !sensitive && (kind == "text" || kind == "textarea" || options.is_empty()),
        options,
        multiple: kind == "multi-select",
        project_access: approval(question).map(access).transpose()?,
        option_descriptions: match kind {
            "select" | "multi-select" => {
                let options = items(question, "options")?.iter();
                options
                    .map(|o| text_or_empty(o, "description").map(str::to_owned))
                    .collect::<Read<_>>()?
            }
            _ => Vec::new(),
        },
        batch_id: text(question, "batchId").to_owned(),
        ..Default::default()
    })
}

/// A question of `askUser.answeredQuestions` or `askUser.answeredCards`.
fn answered_question(question: &Js) -> Read<Question> {
    let choice = matches!(text(question, "type"), "yes-no" | "confirm" | "select" | "multi-select");
    let texts = |key: &str| {
        let texts = items(question, key)?.iter().map(|text| match text {
            Js::Str(text) => Ok(text.clone()),
            _ => Err(unreadable(key)),
        });
        texts.collect::<Read<Vec<_>>>()
    };
    let chosen = items(question, "chosen")?.iter().map(|at| match at {
        Js::Num(at) => int32("chosen", *at),
        _ => Err(unreadable("chosen")),
    });
    Ok(Question {
        id: text_of(question, "questionId")?.to_owned(),
        text: text_of(question, "question")?.to_owned(),
        options: texts("options")?,
        recommended: -1,
        allow_text: !choice,
        answer: text(question, "answer").to_owned(),
        multiple: is_true(question, "multiple"),
        project_access: None,
        option_descriptions: texts("optionDescriptions")?,
        chosen: chosen.collect::<Read<_>>()?,
        typed: text(question, "typed").to_owned(),
        skipped: is_true(question, "skipped"),
        batch_id: text(question, "batchId").to_owned(),
    })
}

/// The answered questions of the turn's cards, read-only.
fn answered_questions(turn: &Js, asked: &mut HashSet<String>, parts: &mut Vec<Part>) -> Read<()> {
    let timeline = items(turn, "timeline")?;
    let calls: Vec<&Js> = match timeline.is_empty() {
        true => items(turn, "toolCalls")?.iter().collect(),
        false => timeline.iter().filter_map(|item| item.get("toolCall")).collect(),
    };
    let mut args: HashMap<&str, &Js> = HashMap::new();
    for call in calls {
        let id = text_of(call, "id")?;
        // The answers are on a call's finished row, which may lack its args.
        if let Some(own @ Js::Obj(fields)) = call.get("args") {
            if !fields.is_empty() {
                args.insert(id, own);
            }
        }
        let name = text(call, "name");
        if !asks(name) {
            continue;
        }
        let result = string(call, "result").and_then(Js::parse).unwrap_or(Js::Undef);
        let project = approval(&result).filter(|_| asks_for_access(name));
        let questions = match project {
            Some(approval) => {
                let option = |value: &str, label: &str| {
                    Js::obj(vec![("value", Js::str(value)), ("label", Js::str(label))])
                };
                let options = vec![option("allow", "Allow"), option("deny", "Don't Allow")];
                Js::Arr(vec![Js::obj(vec![
                    ("question", Js::Str(project_access::question(approval))),
                    ("type", Js::str("select")),
                    ("options", Js::Arr(options)),
                ])])
            }
            None => args
                .get(id)
                .copied()
                .or(call.get("args"))
                .map_or(Js::Undef, |a| a.prop("questions")),
        };
        let input = vec![("questions", questions), ("result", call.prop("result"))];
        let answered = ask_user("askUser.answeredQuestions", input)?;
        let Js::Arr(answered) = answered else { return Err(unreadable("questions")) };
        for question in &answered {
            let id = text_of(question, "questionId")?;
            if !asked.insert(id.to_owned()) {
                continue;
            }
            parts.push(question_part(Question {
                project_access: project.map(access).transpose()?,
                ..answered_question(question)?
            }));
        }
    }
    Ok(())
}

fn usage(turn: &Js) -> Read<Option<Usage>> {
    let Some(usage) = turn.get("tokenUsage").filter(|usage| usage.truthy()) else {
        return Ok(None);
    };
    let count = |key: &str| match usage.get(key) {
        None | Some(Js::Undef | Js::Null) => Ok(0),
        Some(Js::Num(n)) if n.is_finite() => Ok(rounded(*n)),
        Some(_) => Err(unreadable(key)),
    };
    Ok(Some(Usage {
        input_tokens: count("inputTokens")?,
        output_tokens: count("outputTokens")?,
        cached_tokens: count("cacheReadTokens")?,
        duration_ms: count("duration")?,
    }))
}

/// A user turn's attachments: every image, then every other file.
pub fn attachments(turn: &Js) -> Read<Vec<Attachment>> {
    let mut attachments = Vec::new();
    for (index, image) in items(turn, "images")?.iter().enumerate() {
        let Js::Str(url) = image else { continue };
        attachments.extend(image_attachment(url, index)?);
    }
    let content = text(turn, "content");
    let context = text(turn, "attachmentContext");
    let context = if !context.is_empty() && content.ends_with(context) { context } else { "" };
    for block in attached_file_blocks(&units(context)) {
        let mime_type = String::from_utf16_lossy(&block.file_type);
        attachments.push(Attachment {
            name: String::from_utf16_lossy(&block.name),
            // Blocks from before the type was recorded were text files.
            mime_type: if mime_type.is_empty() { "text/plain".to_owned() } else { mime_type },
            size_bytes: match block.size >= 0.0 {
                true => block.size as i64,
                false => String::from_utf16_lossy(&block.content).len() as i64,
            },
            ..Default::default()
        });
    }
    Ok(attachments)
}

/// An image a user turn stored as a data URL.
pub fn image_attachment(url: &str, index: usize) -> Read<Option<Attachment>> {
    let Some(found) = DATA_URL.find(url) else { return Ok(None) };
    let group = |n| found.group(n).map(|range| &url[range]);
    let mime_type = group(1).unwrap_or_default();
    let stored = group(3).unwrap_or_default();
    let data = match group(2) {
        // Well-formed almost always, and then the fast way.
        Some(_) => {
            BASE64_STANDARD.decode(stored).unwrap_or_else(|_| node_base64_decode(&units(stored)))
        }
        None => decode_uri_component(stored).ok_or_else(|| unreadable("images"))?.into_bytes(),
    };
    let kind = mime_type.split('/').nth(1).unwrap_or_default();
    let mut extension: String = kind.chars().filter(char::is_ascii_alphanumeric).collect();
    if extension.is_empty() {
        extension.push_str("img");
    }
    Ok(Some(Attachment {
        name: format!("image-{}.{extension}", index + 1),
        mime_type: mime_type.to_owned(),
        size_bytes: data.len() as i64,
        data,
        ..Default::default()
    }))
}

/// Ids on a message's attachments, and without their bytes when asked.
pub fn number_attachments(message: &mut Message, omit_data: bool) {
    for (index, attachment) in message.attachments.iter_mut().enumerate() {
        attachment.id = format!("a{}", index + 1);
        if omit_data {
            attachment.data.clear();
        }
    }
}

/// The chat that posted a user turn.
fn related_chat(turn: &Js) -> Read<Option<RelatedChat>> {
    let Some(source) = turn.get("turnSource").filter(|s| string(s, "source") == Some("chat"))
    else {
        return Ok(None);
    };
    let chat_id = text_or_empty(source, "chatId")?;
    let role = match text(source, "role") {
        "orchestrator" => "from_project_chat",
        _ => "from_thread",
    };
    let title = text_or_empty(source, "title")?.to_owned();
    Ok((!chat_id.is_empty()).then(|| RelatedChat {
        chat_id: chat_id.to_owned(),
        title,
        role: role.to_owned(),
    }))
}

/// The thread results a turn the server posted carries; none for a message a
/// person or another chat wrote.
fn thread_results(turn: &Js) -> Read<Vec<ThreadResult>> {
    static PREFIX: LazyLock<String> = LazyLock::new(|| {
        shared_reference::constants()["THREAD_RESULT_PREFIX"].as_str().unwrap_or_default().into()
    });
    let content = text(turn, "content");
    let from_chat = turn.get("turnSource").is_some_and(|s| string(s, "source") == Some("chat"));
    if from_chat || !content.contains(PREFIX.as_str()) {
        return Ok(Vec::new());
    }
    let Some(payload) = shared_reference::thread_json(&units(content)) else {
        return Ok(vec![tools::thread_result(&Js::Undef)]);
    };
    let payload =
        Js::parse(&String::from_utf16_lossy(&payload)).ok_or_else(|| unreadable("content"))?;
    Ok(match payload.get("results") {
        Some(Js::Arr(results)) => {
            let objects = results.iter().filter(|entry| matches!(entry, Js::Obj(_)));
            objects.map(tools::thread_result).collect()
        }
        _ => vec![tools::thread_result(&payload)],
    })
}

/// A pinned turn's mark on its message.
pub fn pinned_at(turn: &Js) -> Read<Option<Timestamp>> {
    Ok(date(turn, "pinnedAt")?.map(timestamp))
}
