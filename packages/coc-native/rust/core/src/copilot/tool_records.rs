//! The tool calls of one Copilot request, sans IO: the `ToolCall` records the
//! turn returns and the `ToolEvent`s it reports while it runs.
//!
//! Ported from coc's agent `SessionTelemetry` (`session-telemetry.ts`) and the
//! permission notes `RequestRunner` keeps on a call. Records carry times in
//! epoch milliseconds. The caller reads image files ([`ToolRecords::image_path`]).

use crate::schedules::js_trim;
use crate::tool_result::serialize_with_images;
use crate::transcripts::json::Json;

const UNKNOWN: &str = "(unknown)";

/// What a permission prompt for a call asked and got.
#[derive(Clone, Debug)]
struct Permission {
    kind: Json,
    resource: Option<Json>,
    operation: Option<Json>,
    approved: bool,
    /// The decision's kind, when it was not an approval.
    reason: Option<String>,
    at: f64,
}

#[derive(Clone, Debug)]
struct Record {
    id: String,
    name: String,
    status: &'static str,
    start: f64,
    end: Option<f64>,
    args: Json,
    result: Option<Json>,
    error: Option<String>,
    parent: Option<String>,
    progress: Option<String>,
    permission: Option<Permission>,
}

/// A call started and not finished yet.
#[derive(Clone, Debug)]
struct Active {
    id: String,
    name: String,
    start: f64,
}

/// The calls of one request, in the order they started.
#[derive(Clone, Debug, Default)]
pub struct ToolRecords {
    active: Vec<Active>,
    calls: Vec<Record>,
}

/// A finished call as the CLI reports it.
#[derive(Clone, Debug, Default)]
pub struct ToolOutcome<'a> {
    pub success: bool,
    /// The event's `data.result`.
    pub result: Option<&'a Json>,
    /// The event's `data.error.message`.
    pub error: Option<&'a str>,
    pub parent_id: Option<&'a str>,
    /// The image a `view` call showed, as a data URL; it replaces the result.
    pub image: Option<String>,
}

fn given(value: Option<&str>) -> Option<&str> {
    value.filter(|value| !value.is_empty())
}

impl ToolRecords {
    /// The turn runs again (on another model): calls of the first try stay
    /// recorded but none of them is running.
    pub fn restart(&mut self) {
        self.active.clear();
    }

    /// How many calls are running (they keep the idle timer quiet).
    pub fn active_count(&self) -> usize {
        self.active.len()
    }

    /// `name(id, 12ms)` for each running call, for the log.
    pub fn active_descriptions(&self, now: f64) -> Vec<String> {
        self.active.iter().map(|a| format!("{}({}, {}ms)", a.name, a.id, now - a.start)).collect()
    }

    /// `tool.execution_start`: record the call; answers its `tool-start` event.
    pub fn start(
        &mut self,
        id: Option<&str>,
        name: Option<&str>,
        parent_id: Option<&str>,
        arguments: Option<&Json>,
        now: f64,
    ) -> Json {
        let id = given(id).unwrap_or(UNKNOWN);
        let name = given(name).unwrap_or(UNKNOWN);
        let active = Active { id: id.to_owned(), name: name.to_owned(), start: now };
        match self.active.iter_mut().find(|a| a.id == id) {
            Some(slot) => *slot = active,
            None => self.active.push(active),
        }
        let record = Record {
            id: if id == UNKNOWN {
                let random = uuid::Uuid::new_v4().simple().to_string();
                format!("tool-{now}-{}", &random[..6])
            } else {
                id.to_owned()
            },
            name: if name == UNKNOWN { "unknown".to_owned() } else { name.to_owned() },
            status: "running",
            start: now,
            end: None,
            args: match arguments {
                None | Some(Json::Null) => Json::Obj(Vec::new()),
                Some(arguments) => arguments.clone(),
            },
            result: None,
            error: None,
            parent: given(parent_id).map(str::to_owned),
            progress: None,
            permission: None,
        };
        let event = event(
            "tool-start",
            &record.id,
            Some(&record.name),
            record.parent.as_deref(),
            [("parameters", Some(record.args.clone()))],
        );
        self.put(record);
        event
    }

    /// The file a running `view` call shows, when its result may be an image.
    pub fn image_path(&self, id: Option<&str>) -> Option<&str> {
        let id = given(id).unwrap_or(UNKNOWN);
        self.active.iter().find(|a| a.id == id && a.name == "view")?;
        given(self.call(id)?.args.get("path").and_then(Json::as_str))
    }

    /// `tool.execution_complete`: settle the call; answers its
    /// `tool-complete` or `tool-failed` event.
    pub fn complete(&mut self, id: Option<&str>, outcome: ToolOutcome<'_>, now: f64) -> Json {
        let id = given(id).unwrap_or(UNKNOWN);
        let tracked =
            self.active.iter().position(|a| a.id == id).map(|index| self.active.remove(index));
        let mut result = outcome.result.and_then(|result| {
            serialize_with_images(result)
                .map(Json::Str)
                .or_else(|| result.get("content").filter(|c| !matches!(c, Json::Null)).cloned())
        });
        let error = given(outcome.error).unwrap_or("Unknown error").to_owned();
        let parent = given(outcome.parent_id).map(str::to_owned);
        let mut event_parent = parent.clone();
        if let Some(call) = self.calls.iter_mut().find(|call| call.id == id) {
            if parent.is_some() {
                call.parent = parent;
            }
            event_parent.clone_from(&call.parent);
            call.status = if outcome.success { "completed" } else { "failed" };
            call.end = Some(now);
            // The end state wins: progress is only for a running call.
            call.progress = None;
            if outcome.success {
                if let Some(image) = outcome.image {
                    result = Some(Json::Str(image));
                }
                call.result.clone_from(&result);
            } else {
                call.error = Some(error.clone());
            }
        } else {
            // It started before this request was watching.
            self.put(Record {
                id: id.to_owned(),
                name: tracked.as_ref().map_or("unknown", |t| t.name.as_str()).to_owned(),
                status: "failed",
                start: tracked.as_ref().map_or(now, |t| t.start),
                end: Some(now),
                args: Json::Obj(Vec::new()),
                result: None,
                error: Some("Started outside observation window".to_owned()),
                parent,
                progress: None,
                permission: None,
            });
        }
        let name = tracked.as_ref().map(|t| t.name.as_str());
        if outcome.success {
            event("tool-complete", id, name, event_parent.as_deref(), [("result", result)])
        } else {
            let error = Some(Json::Str(error));
            event("tool-failed", id, name, event_parent.as_deref(), [("error", error)])
        }
    }

    /// `tool.execution_progress`: its `tool-progress` event, or nothing for an
    /// empty or repeated message or a call that is not running.
    pub fn progress(&mut self, id: &str, message: Option<&str>) -> Option<Json> {
        let message = given(message.map(js_trim))?.to_owned();
        let call = self.calls.iter_mut().find(|c| c.id == id && c.status == "running")?;
        if call.progress.as_deref() == Some(message.as_str()) {
            return None;
        }
        call.progress = Some(message.clone());
        Some(event(
            "tool-progress",
            &call.id,
            Some(&call.name),
            call.parent.as_deref(),
            [("progressMessage", Some(Json::Str(message)))],
        ))
    }

    /// Note on its call how the permission `request` was decided.
    pub fn permission(&mut self, request: &Json, decision: &str, now: f64) {
        let Some(id) = given(request.get("toolCallId").and_then(Json::as_str)) else { return };
        let Some(call) = self.calls.iter_mut().find(|call| call.id == id) else { return };
        let approved =
            matches!(decision, "approve-once" | "approve-for-session" | "approve-for-location");
        call.permission = Some(Permission {
            kind: request.get("kind").cloned().unwrap_or(Json::Null),
            resource: request.get("resource").cloned(),
            operation: request.get("operation").cloned(),
            approved,
            reason: (!approved).then(|| decision.to_owned()),
            at: now,
        });
    }

    /// The `ToolCall` records, or `None` when no tool ran.
    pub fn to_json(&self) -> Option<Json> {
        (!self.calls.is_empty()).then(|| Json::Arr(self.calls.iter().map(record_json).collect()))
    }

    fn call(&self, id: &str) -> Option<&Record> {
        self.calls.iter().find(|call| call.id == id)
    }

    /// Like `Map.set`: a known id keeps its place.
    fn put(&mut self, record: Record) {
        match self.calls.iter_mut().find(|call| call.id == record.id) {
            Some(slot) => *slot = record,
            None => self.calls.push(record),
        }
    }
}

/// An object of the entries that have a value.
fn object<const N: usize>(entries: [(&str, Option<Json>); N]) -> Json {
    Json::Obj(entries.into_iter().filter_map(|(k, v)| Some((k.to_owned(), v?))).collect())
}

fn string(text: &str) -> Option<Json> {
    Some(Json::Str(text.to_owned()))
}

fn event(
    kind: &str,
    id: &str,
    name: Option<&str>,
    parent: Option<&str>,
    [(key, value)]: [(&str, Option<Json>); 1],
) -> Json {
    object([
        ("type", string(kind)),
        ("toolCallId", string(id)),
        ("toolName", name.and_then(string)),
        ("parentToolCallId", parent.and_then(string)),
        (key, value),
    ])
}

fn record_json(call: &Record) -> Json {
    let permission = call.permission.as_ref();
    object([
        ("id", string(&call.id)),
        ("name", string(&call.name)),
        ("status", string(call.status)),
        ("startTime", Some(Json::Num(call.start))),
        ("endTime", call.end.map(Json::Num)),
        ("args", Some(call.args.clone())),
        ("result", call.result.clone()),
        ("error", call.error.as_deref().and_then(string)),
        ("parentToolCallId", call.parent.as_deref().and_then(string)),
        ("progressMessage", call.progress.as_deref().and_then(string)),
        (
            "permissionRequest",
            permission.map(|p| {
                object([
                    ("kind", Some(p.kind.clone())),
                    ("timestamp", Some(Json::Num(p.at))),
                    ("resource", p.resource.clone()),
                    ("operation", p.operation.clone()),
                ])
            }),
        ),
        (
            "permissionResult",
            permission.map(|p| {
                object([
                    ("approved", Some(Json::Bool(p.approved))),
                    ("timestamp", Some(Json::Num(p.at))),
                    ("reason", p.reason.as_deref().and_then(string)),
                ])
            }),
        ),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn json(text: &str) -> Json {
        Json::parse(text).unwrap()
    }

    fn done(result: &Json) -> ToolOutcome<'_> {
        ToolOutcome { success: true, result: Some(result), ..ToolOutcome::default() }
    }

    #[test]
    fn a_call_starts_reports_progress_once_and_completes() {
        let mut tools = ToolRecords::default();
        let args = json(r#"{"z":1,"command":"ls"}"#);
        assert_eq!(
            tools.start(Some("t"), Some("bash"), None, Some(&args), 5.0).stringify(),
            r#"{"type":"tool-start","toolCallId":"t","toolName":"bash","parameters":{"z":1,"command":"ls"}}"#
        );
        assert_eq!(tools.active_count(), 1);
        assert_eq!(tools.active_descriptions(9.0), ["bash(t, 4ms)"]);
        assert_eq!(
            tools.progress("t", Some(" half ")).unwrap().stringify(),
            r#"{"type":"tool-progress","toolCallId":"t","toolName":"bash","progressMessage":"half"}"#
        );
        assert!(tools.progress("t", Some("half")).is_none());
        assert!(tools.progress("t", Some("  ")).is_none());
        assert!(tools.progress("other", Some("x")).is_none());
        let result = json(r#"{"content":"a"}"#);
        assert_eq!(
            tools.complete(Some("t"), done(&result), 8.0).stringify(),
            r#"{"type":"tool-complete","toolCallId":"t","toolName":"bash","result":"a"}"#
        );
        assert_eq!(tools.active_count(), 0);
        assert!(tools.progress("t", Some("late")).is_none());
        assert_eq!(
            tools.to_json().unwrap().stringify(),
            r#"[{"id":"t","name":"bash","status":"completed","startTime":5,"endTime":8,"args":{"z":1,"command":"ls"},"result":"a"}]"#
        );
    }

    #[test]
    fn a_failure_keeps_its_message_and_parent() {
        let mut tools = ToolRecords::default();
        tools.start(Some("t"), Some("bash"), Some("p"), Some(&Json::Null), 1.0);
        let failed = ToolOutcome { error: Some("boom"), ..ToolOutcome::default() };
        assert_eq!(
            tools.complete(Some("t"), failed, 2.0).stringify(),
            r#"{"type":"tool-failed","toolCallId":"t","toolName":"bash","parentToolCallId":"p","error":"boom"}"#
        );
        assert_eq!(
            tools.to_json().unwrap().stringify(),
            r#"[{"id":"t","name":"bash","status":"failed","startTime":1,"endTime":2,"args":{},"error":"boom","parentToolCallId":"p"}]"#
        );
    }

    #[test]
    fn a_call_that_never_started_is_recorded_as_failed() {
        let mut tools = ToolRecords::default();
        assert!(tools.to_json().is_none());
        let event = tools.complete(Some("t"), ToolOutcome::default(), 2.0);
        assert_eq!(event.get("error").and_then(Json::as_str), Some("Unknown error"));
        assert_eq!(
            tools.to_json().unwrap().stringify(),
            r#"[{"id":"t","name":"unknown","status":"failed","startTime":2,"endTime":2,"args":{},"error":"Started outside observation window"}]"#
        );
    }

    #[test]
    fn a_nameless_call_gets_an_id_of_its_own() {
        let mut tools = ToolRecords::default();
        let event = tools.start(None, None, None, None, 7.0);
        let id = event.get("toolCallId").and_then(Json::as_str).unwrap().to_owned();
        assert!(id.starts_with("tool-7-") && id.len() == 13, "{id}");
        assert_eq!(event.get("toolName").and_then(Json::as_str), Some("unknown"));
        assert_eq!(tools.active_descriptions(7.0), ["(unknown)((unknown), 0ms)"]);
    }

    #[test]
    fn an_image_a_view_call_shows_replaces_its_text() {
        let mut tools = ToolRecords::default();
        let args = json(r#"{"path":"/a.png"}"#);
        tools.start(Some("v"), Some("view"), None, Some(&args), 1.0);
        tools.start(Some("b"), Some("bash"), None, Some(&args), 1.0);
        assert_eq!(tools.image_path(Some("v")), Some("/a.png"));
        assert_eq!(tools.image_path(Some("b")), None);
        let result = json(r#"{"content":"text"}"#);
        let outcome = ToolOutcome { image: Some("data:x".into()), ..done(&result) };
        let event = tools.complete(Some("v"), outcome, 2.0);
        assert_eq!(event.get("result").and_then(Json::as_str), Some("data:x"));
    }

    #[test]
    fn permissions_are_noted_on_their_call() {
        let mut tools = ToolRecords::default();
        tools.start(Some("t"), Some("bash"), None, None, 1.0);
        let request = json(r#"{"kind":"shell","toolCallId":"t","resource":"r"}"#);
        tools.permission(&request, "reject", 3.0);
        let calls = tools.to_json().unwrap().stringify();
        assert!(
            calls.contains(r#""permissionRequest":{"kind":"shell","timestamp":3,"resource":"r"}"#)
        );
        assert!(calls
            .contains(r#""permissionResult":{"approved":false,"timestamp":3,"reason":"reject"}"#));
        tools.permission(&request, "approve-once", 4.0);
        let calls = tools.to_json().unwrap().stringify();
        assert!(calls.contains(r#""permissionResult":{"approved":true,"timestamp":4}"#));
        // A call nobody saw start is left alone.
        tools.permission(&json(r#"{"kind":"shell","toolCallId":"x"}"#), "reject", 4.0);
        assert_eq!(tools.to_json().unwrap().as_array().unwrap().len(), 1);
    }
}
