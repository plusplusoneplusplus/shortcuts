//! The Codex service's side of one turn: the exec-style events
//! [`super::turn`] produces, read into the reply text, CoC tool events and
//! `ToolCall` records, checklist snapshots and the turn's token usage. Sans
//! IO: the caller passes the clock, runs the actions in order, and does the
//! one async step, the file-change diff enrichment (which reads the working
//! tree), when an [`ExecAction::Enrich`] asks for it.
//!
//! Ported from `CodexSDKService.runTurn`'s stream loop, `handleCodexToolItem`,
//! `emitCodexTodoList` and `addCodexUsage` (`codex-sdk-service.ts`).
//!
//! Deviations from the TypeScript, all for input the app-server never sends:
//! - a non-string, non-number `error.message` / `message` reads as absent
//!   (TypeScript would show `[object Object]`);
//! - an `agent_message` whose `text` is an object or array is not reply text;
//! - checklist snapshots are kept per turn. TypeScript kept them for the
//!   service's lifetime, so an unchanged list under a reused item id was
//!   never shown again in a later turn.

use std::collections::{HashMap, HashSet};

use super::items::{self, Outcome, ToolItem};
use crate::agent_turn::text_blocks::separate_text_block;
use crate::transcripts::json::{write_js_number, Json};

/// One thing for the caller to do, in order.
#[derive(Debug, Clone, PartialEq)]
pub enum ExecAction {
    /// `thread.started`: the thread id (the caller reports it once).
    SessionId(String),
    /// The first event arrived (or the stream ended quietly): report the
    /// tool inventory as unavailable. Sent once.
    Inventory,
    /// Reply text, already part of [`ExecTurn::response`].
    Chunk(String),
    /// A `ToolEvent` as JSON text.
    Tool(String),
    /// A finished file change: enrich these `changes` (JSON array text) with
    /// their diffs and pass the parameters to [`ExecTurn::enriched`] before
    /// the next event.
    Enrich(String),
    /// The turn failed with this message.
    Fail(String),
}

#[derive(Debug, Clone)]
struct ToolRecord {
    id: String,
    name: String,
    status: &'static str,
    start_ms: f64,
    end_ms: Option<f64>,
    args: Json,
    outcome: Option<Outcome>,
}

/// Token counts summed over the turn (`TokenUsage`).
#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct Usage {
    input: f64,
    output: f64,
    cache_read: f64,
    turns: f64,
    /// `(tokenLimit, currentTokens)`, set together when the model's context
    /// window is known.
    context: Option<(f64, f64)>,
}

/// One Codex turn as the service reads it.
#[derive(Debug, Default)]
pub struct ExecTurn {
    context_window: Option<f64>,
    inventory_sent: bool,
    chunks: Vec<String>,
    /// Reply text already streamed per `agent_message` item id.
    streamed: HashMap<String, String>,
    tools: Vec<ToolRecord>,
    tool_index: HashMap<String, usize>,
    started: HashSet<String>,
    completed: HashSet<String>,
    todo_snapshots: HashMap<String, String>,
    usage: Option<Usage>,
    /// A finished file change waiting for its enriched parameters.
    pending: Option<ToolItem>,
}

impl ExecTurn {
    /// `context_window`: the model's known context window (`tokenLimit`), or
    /// `None` to leave the context meter unset.
    pub fn new(context_window: Option<f64>) -> Self {
        Self { context_window, ..Self::default() }
    }

    /// The reply so far.
    pub fn response(&self) -> String {
        self.chunks.concat()
    }

    /// Tool calls started and not yet finished (the idle watchdog waits on
    /// them instead of timing out).
    pub fn active_tool_count(&self) -> usize {
        self.started.len() - self.completed.len()
    }

    /// Whether a file change is waiting for [`Self::enriched`].
    pub fn awaiting_enrichment(&self) -> bool {
        self.pending.is_some()
    }

    /// Read one exec-style event. `now_ms` stamps tool-call records.
    pub fn push(&mut self, event: &Json, now_ms: f64) -> Vec<ExecAction> {
        let mut out = Vec::new();
        let kind = event.get("type").and_then(Json::as_str).unwrap_or("");
        if kind == "thread.started" {
            if let Some(id) = event.get("thread_id").and_then(Json::as_str) {
                out.push(ExecAction::SessionId(id.to_owned()));
            }
        }
        self.inventory(&mut out);
        match kind {
            "turn.completed" => self.add_usage(event.get("usage")),
            "turn.failed" => out.push(ExecAction::Fail(
                message(event.get("error").and_then(|error| error.get("message")))
                    .unwrap_or_else(|| "Codex turn failed".into()),
            )),
            "error" => out.push(ExecAction::Fail(
                message(event.get("message")).unwrap_or_else(|| "Codex stream error".into()),
            )),
            "item.started" => self.tool_item(event.get("item"), Phase::Started, now_ms, &mut out),
            "item.updated" => self.tool_item(event.get("item"), Phase::Updated, now_ms, &mut out),
            "agent_message.delta" => {
                let (Some(id), Some(delta)) = (
                    event.get("item_id").and_then(Json::as_str),
                    event.get("delta").and_then(Json::as_str),
                ) else {
                    return out;
                };
                let first = !self.streamed.contains_key(id);
                self.streamed.entry(id.to_owned()).or_default().push_str(delta);
                self.append(delta, first, &mut out);
            }
            "item.completed" => {
                let item = event.get("item");
                if let Some(text) = item.and_then(agent_message_text) {
                    let streamed = item
                        .and_then(|item| item.get("id"))
                        .and_then(id_string)
                        .and_then(|id| self.streamed.get(&id).cloned());
                    match streamed {
                        // Already streamed as deltas: only a tail they missed.
                        Some(streamed) => {
                            if text.len() > streamed.len() && text.starts_with(&streamed) {
                                self.append(&text[streamed.len()..], false, &mut out);
                            }
                        }
                        None => self.append(&text, true, &mut out),
                    }
                } else {
                    self.tool_item(item, Phase::Completed, now_ms, &mut out);
                }
            }
            _ => {}
        }
        out
    }

    /// The stream ended: report the inventory if no event did.
    pub fn finish(&mut self) -> Vec<ExecAction> {
        let mut out = Vec::new();
        self.inventory(&mut out);
        out
    }

    /// The enriched parameters (JSON object) for the file change an
    /// [`ExecAction::Enrich`] asked about. Without one pending, nothing.
    pub fn enriched(&mut self, parameters: Json, now_ms: f64) -> Vec<ExecAction> {
        let mut out = Vec::new();
        if let Some(mut tool) = self.pending.take() {
            tool.parameters = parameters;
            self.finish_tool(tool, now_ms, &mut out);
        }
        out
    }

    /// The turn's `TokenUsage` as JSON text, once any request reported usage.
    pub fn token_usage(&self) -> Option<String> {
        let usage = self.usage?;
        let mut fields = vec![
            ("inputTokens", usage.input),
            ("outputTokens", usage.output),
            ("cacheReadTokens", usage.cache_read),
            ("cacheWriteTokens", 0.0),
            ("totalTokens", usage.input + usage.output),
            ("turnCount", usage.turns),
        ];
        if let Some((limit, current)) = usage.context {
            fields.push(("tokenLimit", limit));
            fields.push(("currentTokens", current));
        }
        Some(
            Json::Obj(
                fields.into_iter().map(|(key, value)| (key.to_owned(), Json::Num(value))).collect(),
            )
            .stringify(),
        )
    }

    /// The turn's `ToolCall` records as a JSON array, in start order, with
    /// `startTime` / `endTime` in epoch milliseconds.
    pub fn tool_calls(&self) -> String {
        Json::Arr(self.tools.iter().map(record_json).collect()).stringify()
    }

    fn inventory(&mut self, out: &mut Vec<ExecAction>) {
        if !self.inventory_sent {
            self.inventory_sent = true;
            out.push(ExecAction::Inventory);
        }
    }

    fn append(&mut self, text: &str, new_block: bool, out: &mut Vec<ExecAction>) {
        let chunk = if new_block {
            separate_text_block(self.chunks.last().map(String::as_str), text)
        } else {
            text.to_owned()
        };
        self.chunks.push(chunk.clone());
        out.push(ExecAction::Chunk(chunk));
    }

    fn add_usage(&mut self, usage: Option<&Json>) {
        let Some(usage) = usage.filter(|usage| !matches!(usage, Json::Null)) else {
            return;
        };
        let input = usage_number(usage.get("input_tokens"));
        let output = usage_number(usage.get("output_tokens"));
        let mut total = self.usage.unwrap_or_default();
        total.input += input;
        total.output += output;
        total.cache_read += usage_number(usage.get("cached_input_tokens"));
        total.turns += 1.0;
        if let Some(limit) = self.context_window {
            total.context = Some((limit, input + output));
        }
        self.usage = Some(total);
    }

    fn tool_item(
        &mut self,
        item: Option<&Json>,
        phase: Phase,
        now_ms: f64,
        out: &mut Vec<ExecAction>,
    ) {
        let Some(item) = item.filter(|item| !matches!(item, Json::Null)) else {
            return;
        };
        if items::is_todo_list(item) {
            let id = item.get("id").and_then(Json::as_str);
            if let (Some(id), Some(entries)) = (id, items::todo_items(item)) {
                self.todo_list(id, entries, now_ms, out);
            }
            return;
        }
        let completed = match phase {
            Phase::Started => false,
            Phase::Updated => items::is_terminal(item),
            Phase::Completed => true,
        };
        let Some(tool) = items::normalize(item, completed) else {
            return;
        };
        if !completed {
            self.start_tool(&tool, now_ms, out);
            return;
        }
        if self.completed.contains(&tool.id) {
            return;
        }
        if tool.enrich_changes {
            let changes = tool.parameters.get("changes").cloned().unwrap_or(Json::Arr(Vec::new()));
            out.push(ExecAction::Enrich(changes.stringify()));
            self.pending = Some(tool);
            return;
        }
        self.finish_tool(tool, now_ms, out);
    }

    fn start_tool(&mut self, tool: &ToolItem, now_ms: f64, out: &mut Vec<ExecAction>) {
        if self.started.contains(&tool.id) {
            if let Some(&index) = self.tool_index.get(&tool.id) {
                self.tools[index].args = tool.parameters.clone();
            }
            return;
        }
        self.started.insert(tool.id.clone());
        self.record(ToolRecord {
            id: tool.id.clone(),
            name: tool.tool_name.clone(),
            status: "running",
            start_ms: now_ms,
            end_ms: None,
            args: tool.parameters.clone(),
            outcome: None,
        });
        out.push(ExecAction::Tool(tool_event(
            "tool-start",
            &tool.id,
            &tool.tool_name,
            &[("parameters", tool.parameters.clone())],
        )));
    }

    fn finish_tool(&mut self, tool: ToolItem, now_ms: f64, out: &mut Vec<ExecAction>) {
        if self.completed.contains(&tool.id) {
            return;
        }
        if !self.started.contains(&tool.id) {
            self.start_tool(&tool, now_ms, out);
        }
        if let Some(&index) = self.tool_index.get(&tool.id) {
            let record = &mut self.tools[index];
            record.status = match tool.outcome {
                Outcome::Error(_) => "failed",
                Outcome::Result(_) => "completed",
            };
            record.end_ms = Some(now_ms);
            record.args = tool.parameters.clone();
            record.outcome = Some(tool.outcome.clone());
        }
        self.completed.insert(tool.id.clone());
        out.push(ExecAction::Tool(match tool.outcome {
            Outcome::Error(error) => {
                tool_event("tool-failed", &tool.id, &tool.tool_name, &[("error", Json::Str(error))])
            }
            Outcome::Result(result) => {
                let mut fields = vec![("parameters", tool.parameters)];
                if let Some(result) = result {
                    fields.push(("result", Json::Str(result)));
                }
                tool_event("tool-complete", &tool.id, &tool.tool_name, &fields)
            }
        }));
    }

    /// Codex keeps its checklist in one `todo_list` item it updates as steps
    /// change. Each change becomes its own completed `todo_list` call carrying
    /// the whole list, so the dashboard's card can show the latest one.
    fn todo_list(&mut self, item_id: &str, entries: Json, now_ms: f64, out: &mut Vec<ExecAction>) {
        let snapshot = entries.stringify();
        if self.todo_snapshots.get(item_id) == Some(&snapshot) {
            return;
        }
        self.todo_snapshots.insert(item_id.to_owned(), snapshot);
        let id = format!("{item_id}:todo:{}", uuid::Uuid::new_v4());
        let parameters = Json::Obj(vec![("items".into(), entries)]);
        self.record(ToolRecord {
            id: id.clone(),
            name: "todo_list".into(),
            status: "completed",
            start_ms: now_ms,
            end_ms: Some(now_ms),
            args: parameters.clone(),
            outcome: Some(Outcome::Result(Some(String::new()))),
        });
        out.push(ExecAction::Tool(tool_event(
            "tool-start",
            &id,
            "todo_list",
            &[("parameters", parameters.clone())],
        )));
        out.push(ExecAction::Tool(tool_event(
            "tool-complete",
            &id,
            "todo_list",
            &[("parameters", parameters), ("result", Json::Str(String::new()))],
        )));
    }

    fn record(&mut self, record: ToolRecord) {
        self.tool_index.insert(record.id.clone(), self.tools.len());
        self.tools.push(record);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Started,
    Updated,
    Completed,
}

fn tool_event(kind: &str, id: &str, name: &str, fields: &[(&str, Json)]) -> String {
    let mut entries = vec![
        ("type".to_owned(), Json::Str(kind.into())),
        ("toolCallId".to_owned(), Json::Str(id.into())),
        ("toolName".to_owned(), Json::Str(name.into())),
    ];
    entries.extend(fields.iter().map(|(key, value)| ((*key).to_owned(), value.clone())));
    Json::Obj(entries).stringify()
}

fn record_json(record: &ToolRecord) -> Json {
    let mut fields = vec![
        ("id".to_owned(), Json::Str(record.id.clone())),
        ("name".to_owned(), Json::Str(record.name.clone())),
        ("status".to_owned(), Json::Str(record.status.into())),
        ("startTime".to_owned(), Json::Num(record.start_ms)),
    ];
    if let Some(end) = record.end_ms {
        fields.push(("endTime".to_owned(), Json::Num(end)));
    }
    fields.push(("args".to_owned(), record.args.clone()));
    match &record.outcome {
        Some(Outcome::Error(error)) => fields.push(("error".to_owned(), Json::Str(error.clone()))),
        Some(Outcome::Result(Some(result))) => {
            fields.push(("result".to_owned(), Json::Str(result.clone())))
        }
        Some(Outcome::Result(None)) | None => {}
    }
    Json::Obj(fields)
}

/// `typeof value === 'number' && Number.isFinite(value) ? value : 0`.
fn usage_number(value: Option<&Json>) -> f64 {
    match value {
        Some(Json::Num(number)) if number.is_finite() => *number,
        _ => 0.0,
    }
}

/// An error message as `new Error(message)` shows it; `None` when absent.
fn message(value: Option<&Json>) -> Option<String> {
    match value? {
        Json::Str(text) => Some(text.clone()),
        Json::Num(number) => Some(js_number(*number)),
        Json::Bool(flag) => Some(flag.to_string()),
        _ => None,
    }
}

/// A completed `agent_message` / `agentMessage` item's truthy `text`, as
/// `String(text)` reads it.
fn agent_message_text(item: &Json) -> Option<String> {
    let kind = item.get("type").and_then(Json::as_str)?;
    if kind != "agent_message" && kind != "agentMessage" {
        return None;
    }
    match item.get("text")? {
        Json::Str(text) if !text.is_empty() => Some(text.clone()),
        Json::Num(number) if *number != 0.0 && !number.is_nan() => Some(js_number(*number)),
        Json::Bool(true) => Some("true".into()),
        _ => None,
    }
}

/// A truthy id as `String(id)` reads it.
fn id_string(value: &Json) -> Option<String> {
    match value {
        Json::Str(text) if !text.is_empty() => Some(text.clone()),
        Json::Num(number) if *number != 0.0 && !number.is_nan() => Some(js_number(*number)),
        _ => None,
    }
}

fn js_number(value: f64) -> String {
    let mut out = String::new();
    write_js_number(&mut out, value);
    out
}

#[cfg(test)]
mod tests;
