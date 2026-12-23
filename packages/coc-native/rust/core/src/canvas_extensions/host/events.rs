//! A conversation's process output as the Copilot CLI's session events
//! (`user.message`, `assistant.*`, `tool.execution_*`, `session.idle`,
//! `session.error`), in the order the CLI emits them, and the answers to
//! `session.sendAndWait` from the same stream. Sans IO: every step returns
//! its [`Effect`]s.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use super::{now_iso, obj, str, uuid};
use crate::transcripts::json::Json;

/// What a step asks the host to do, in order.
#[derive(Clone, Debug, PartialEq)]
pub enum Effect {
    /// Send this `session.event` payload to the extension.
    Emit(Json),
    /// Run the extension's hooks of this type; they only observe.
    Hook(&'static str, Json),
    /// Answer the `session.sendAndWait` request with this id.
    Settle(String, Json),
}

/// The end of a turn, for requests still waiting for their delivery.
#[derive(Debug)]
struct Completion {
    snapshot: Json,
    result: Json,
}

#[derive(Debug)]
struct Waiter {
    request: String,
    /// The delivered message: its user-turn index (below 0 when it waits
    /// behind a running turn) and its text.
    delivery: Option<(f64, String)>,
    /// Turns that ended before the delivery was known.
    ended: Vec<Arc<Completion>>,
}

/// One conversation's event chain.
#[derive(Debug, Default)]
pub struct SessionEvents {
    last_id: Option<String>,
    turn_id: Option<String>,
    message_id: Option<String>,
    text: String,
    streamed: bool,
    announced_tools: bool,
    running_tools: HashSet<String>,
    tools_settled: bool,
    last_message: Option<Json>,
    tool_args: HashMap<String, (String, Json)>,
    waiters: Vec<Waiter>,
    out: Vec<Effect>,
}

impl SessionEvents {
    /// One process output event. `snapshot` is the conversation as read for
    /// `message-queued`, `token-usage` and `complete`.
    pub fn output(&mut self, event: &Json, snapshot: Option<&Json>) -> Vec<Effect> {
        match event.get("type").and_then(Json::as_str) {
            Some("message-queued") => self.message_queued(event, snapshot),
            Some("chunk") => {
                if let Some(content) = text_of(event, "content") {
                    self.begin_segment(true);
                    self.streamed = true;
                    self.text.push_str(content);
                    let message_id = str(self.message_id.as_deref().unwrap_or_default());
                    let data = obj([("messageId", message_id), ("deltaContent", str(content))]);
                    self.send("assistant.message_delta", data, true);
                }
            }
            Some("tool-start") => self.tool_start(event),
            Some("tool-complete") => self.tool_end(event, true),
            Some("tool-failed") => self.tool_end(event, false),
            Some("token-usage") => {
                if let Some(usage) = event.get("tokenUsage").filter(|usage| usage.is_object()) {
                    let model = snapshot.and_then(|s| s.get("model")).cloned();
                    let mut data = vec![("model".to_owned(), model.unwrap_or(str("unknown")))];
                    for key in
                        ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"]
                    {
                        if let Some(value) = usage.get(key) {
                            data.push((key.to_owned(), value.clone()));
                        }
                    }
                    self.send("assistant.usage", Json::Obj(data), true);
                }
            }
            Some("complete") => {
                self.complete(event.get("status").and_then(Json::as_str), snapshot);
            }
            _ => {}
        }
        std::mem::take(&mut self.out)
    }

    /// A host event (tool and command requests) in this event chain.
    pub fn publish(&mut self, kind: &str, data: Json, ephemeral: bool) -> Vec<Effect> {
        self.send(kind, data, ephemeral);
        std::mem::take(&mut self.out)
    }

    /// `request` waits for the turn answering a message. Registered before
    /// the message is sent, so a fast turn cannot settle unobserved.
    pub fn wait_for_reply(&mut self, request: String) {
        self.waiters.push(Waiter { request, delivery: None, ended: Vec::new() });
    }

    /// The message `request` waits on was delivered.
    pub fn delivered(&mut self, request: &str, turn_index: f64, content: String) -> Vec<Effect> {
        let Some(waiter) = self.waiters.iter_mut().find(|w| w.request == request) else {
            return Vec::new();
        };
        let ended = std::mem::take(&mut waiter.ended);
        let delivery = (turn_index, content);
        let answer = ended.iter().find(|c| answered(&delivery, &c.snapshot));
        let answer = answer.map(|completion| completion.result.clone());
        waiter.delivery = Some(delivery);
        match answer {
            Some(result) => {
                self.forget(request);
                vec![Effect::Settle(request.to_owned(), result)]
            }
            None => Vec::new(),
        }
    }

    /// Stop waiting; true when `request` was still waiting.
    pub fn forget(&mut self, request: &str) -> bool {
        let before = self.waiters.len();
        self.waiters.retain(|waiter| waiter.request != request);
        self.waiters.len() < before
    }

    fn message_queued(&mut self, event: &Json, snapshot: Option<&Json>) {
        let index = event.get("turnIndex").filter(|index| matches!(index, Json::Num(_)));
        let content = index
            .and_then(|index| {
                turns(snapshot)
                    .iter()
                    .find(|turn| is_role(turn, "user") && turn.get("turnIndex") == Some(index))
            })
            .and_then(|turn| turn.get("content").and_then(Json::as_str))
            .unwrap_or_default();
        self.out.push(Effect::Hook("userPromptSubmitted", obj([("prompt", str(content))])));
        let steered = event.get("delivered").and_then(Json::as_str) == Some("steered");
        let delivery = match (steered, &self.turn_id) {
            (true, _) => "steering",
            (false, Some(_)) => "queued",
            (false, None) => "idle",
        };
        let data = obj([("content", str(content)), ("delivery", str(delivery))]);
        self.send("user.message", data, false);
    }

    fn tool_start(&mut self, event: &Json) {
        let (Some(id), Some(name)) = (text_of(event, "toolCallId"), text_of(event, "toolName"))
        else {
            return;
        };
        let args = match event.get("parameters") {
            None | Some(Json::Null) => obj([]),
            Some(args) => args.clone(),
        };
        let parent = text_of(event, "parentToolCallId");
        self.begin_segment(false);
        if parent.is_none() && !self.announced_tools {
            self.announced_tools = true;
            let request =
                obj([("toolCallId", str(id)), ("name", str(name)), ("arguments", args.clone())]);
            self.message(Some(request));
        }
        self.running_tools.insert(id.to_owned());
        if parent.is_none() {
            self.tool_args.insert(id.to_owned(), (name.to_owned(), args.clone()));
            let input =
                obj([("toolCallId", str(id)), ("toolName", str(name)), ("toolArgs", args.clone())]);
            self.out.push(Effect::Hook("preToolUse", input));
        }
        let mut data = vec![
            ("toolCallId".to_owned(), str(id)),
            ("toolName".to_owned(), str(name)),
            ("arguments".to_owned(), args),
        ];
        self.push_turn(&mut data);
        push_str(&mut data, "parentToolCallId", parent);
        self.send("tool.execution_start", Json::Obj(data), false);
    }

    fn tool_end(&mut self, event: &Json, success: bool) {
        let Some(id) = text_of(event, "toolCallId") else { return };
        let parent = text_of(event, "parentToolCallId");
        let result = event.get("result").and_then(Json::as_str).unwrap_or_default();
        let error = event.get("error").and_then(Json::as_str).unwrap_or("Tool failed");
        self.running_tools.remove(id);
        if parent.is_none() {
            self.tools_settled = true;
        }
        if let Some((name, args)) = self.tool_args.remove(id) {
            let mut input = vec![
                ("toolCallId".to_owned(), str(id)),
                ("toolName".to_owned(), str(&name)),
                ("toolArgs".to_owned(), args),
            ];
            let hook = if success {
                let result =
                    obj([("resultType", str("success")), ("textResultForLlm", str(result))]);
                input.push(("toolResult".to_owned(), result));
                "postToolUse"
            } else {
                input.push(("error".to_owned(), str(error)));
                "postToolUseFailure"
            };
            self.out.push(Effect::Hook(hook, Json::Obj(input)));
        }
        let mut data =
            vec![("toolCallId".to_owned(), str(id)), ("success".to_owned(), Json::Bool(success))];
        self.push_turn(&mut data);
        data.push(if success {
            ("result".to_owned(), obj([("content", str(result))]))
        } else {
            ("error".to_owned(), obj([("message", str(error))]))
        });
        push_str(&mut data, "parentToolCallId", parent);
        self.send("tool.execution_complete", Json::Obj(data), false);
    }

    /// Model output after tool results belongs to a new assistant turn, as
    /// in the CLI.
    fn begin_segment(&mut self, content: bool) {
        if self.turn_id.is_some() && self.tools_settled && self.running_tools.is_empty() {
            self.end_turn();
        }
        if self.turn_id.is_none() {
            let id = uuid();
            self.turn_id = Some(id.clone());
            self.send("assistant.turn_start", obj([("turnId", str(&id))]), false);
        }
        if content && self.message_id.is_none() {
            self.message_id = Some(uuid());
        }
    }

    fn message(&mut self, tool_request: Option<Json>) {
        let id = self.message_id.take().unwrap_or_else(uuid);
        let content = std::mem::take(&mut self.text);
        let mut data =
            vec![("messageId".to_owned(), str(&id)), ("content".to_owned(), Json::Str(content))];
        self.push_turn(&mut data);
        if let Some(request) = tool_request {
            data.push(("toolRequests".to_owned(), Json::Arr(vec![request])));
        }
        self.last_message = Some(self.send("assistant.message", Json::Obj(data), false));
    }

    fn end_turn(&mut self) {
        let Some(id) = self.turn_id.take() else { return };
        self.send("assistant.turn_end", obj([("turnId", str(&id))]), false);
        self.message_id = None;
        self.text.clear();
        self.announced_tools = false;
        self.tools_settled = false;
        self.running_tools.clear();
    }

    fn complete(&mut self, status: Option<&str>, snapshot: Option<&Json>) {
        // Providers that do not stream still finish with the assistant
        // turn's stored text.
        if !self.streamed && !self.announced_tools {
            let last = turns(snapshot).iter().rev().find(|turn| is_role(turn, "assistant"));
            self.text = last
                .and_then(|turn| turn.get("content").and_then(Json::as_str))
                .unwrap_or_default()
                .to_owned();
        }
        if self.turn_id.is_some() || !self.text.is_empty() {
            self.begin_segment(false);
            self.message(None);
            self.end_turn();
        }
        let failed = status == Some("failed");
        let aborted = status == Some("cancelled");
        if failed {
            let message = str("The conversation turn failed");
            let data = obj([("errorType", str("turn")), ("message", message)]);
            self.send("session.error", data, false);
        }
        let reason = match (aborted, failed) {
            (true, _) => "aborted",
            (_, true) => "error",
            _ => "end_turn",
        };
        self.out.push(Effect::Hook("agentStop", obj([("stopReason", str(reason))])));
        let ending = || if aborted { obj([("aborted", Json::Bool(true))]) } else { obj([]) };
        self.send("assistant.idle", ending(), true);
        let idle = self.send("session.idle", ending(), true);
        let response = self.last_message.take();
        self.streamed = false;
        if snapshot.and_then(|s| s.get("status")).and_then(Json::as_str) == Some("running") {
            return;
        }
        let mut result = Vec::new();
        if let Some(response) = response {
            result.push(("response".to_owned(), response));
        }
        if aborted {
            result.push(("aborted".to_owned(), Json::Bool(true)));
        }
        let idle_id = idle.get("id").cloned().unwrap_or(Json::Null);
        result.push(("completionEventId".to_owned(), idle_id));
        if self.waiters.is_empty() {
            return;
        }
        let completion = Arc::new(Completion {
            snapshot: snapshot.cloned().unwrap_or(Json::Null),
            result: Json::Obj(result),
        });
        let out = &mut self.out;
        self.waiters.retain_mut(|waiter| match &waiter.delivery {
            None => {
                waiter.ended.push(Arc::clone(&completion));
                true
            }
            Some(delivery) if answered(delivery, &completion.snapshot) => {
                out.push(Effect::Settle(waiter.request.clone(), completion.result.clone()));
                false
            }
            Some(_) => true,
        });
    }

    fn push_turn(&self, data: &mut Vec<(String, Json)>) {
        push_str(data, "turnId", self.turn_id.as_deref());
    }

    fn send(&mut self, kind: &str, data: Json, ephemeral: bool) -> Json {
        let id = uuid();
        let mut event = vec![
            ("id".to_owned(), str(&id)),
            ("timestamp".to_owned(), Json::Str(now_iso())),
            ("parentId".to_owned(), self.last_id.as_deref().map_or(Json::Null, str)),
        ];
        if ephemeral {
            event.push(("ephemeral".to_owned(), Json::Bool(true)));
        } else {
            self.last_id = Some(id);
        }
        event.push(("type".to_owned(), str(kind)));
        event.push(("data".to_owned(), data));
        let event = Json::Obj(event);
        self.out.push(Effect::Emit(event.clone()));
        event
    }
}

fn push_str(data: &mut Vec<(String, Json)>, key: &str, value: Option<&str>) {
    if let Some(value) = value {
        data.push((key.to_owned(), str(value)));
    }
}

/// A non-empty string member.
fn text_of<'a>(event: &'a Json, key: &str) -> Option<&'a str> {
    event.get(key).and_then(Json::as_str).filter(|text| !text.is_empty())
}

/// The turns of a conversation snapshot.
pub fn turns(snapshot: Option<&Json>) -> &[Json] {
    snapshot.and_then(|s| s.get("turns")).and_then(Json::as_array).unwrap_or_default()
}

pub fn is_role(turn: &Json, role: &str) -> bool {
    turn.get("role").and_then(Json::as_str) == Some(role)
}

fn index_of(turn: &Json) -> f64 {
    match turn.get("turnIndex") {
        Some(Json::Num(index)) => *index,
        _ => f64::NAN,
    }
}

/// A delivered message is answered once an assistant turn follows its user
/// turn.
fn answered((turn_index, content): &(f64, String), snapshot: &Json) -> bool {
    let turns = turns(Some(snapshot));
    let user_index = if *turn_index < 0.0 {
        let user = turns.iter().rev().find(|turn| {
            is_role(turn, "user") && turn.get("content").and_then(Json::as_str) == Some(content)
        });
        match user {
            Some(user) => index_of(user),
            None => return false,
        }
    } else {
        *turn_index
    };
    turns.iter().any(|turn| {
        is_role(turn, "assistant")
            && index_of(turn) > user_index
            && turn.get("streaming") != Some(&Json::Bool(true))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Chat {
        events: SessionEvents,
        turns: Vec<Json>,
        emitted: Vec<Json>,
        hooks: Vec<String>,
        settled: Vec<(String, Json)>,
    }

    impl Chat {
        fn add(&mut self, role: &str, content: &str) -> usize {
            let index = self.turns.len();
            self.turns.push(obj([
                ("role", str(role)),
                ("turnIndex", Json::Num(index as f64)),
                ("content", str(content)),
            ]));
            index
        }

        fn apply(&mut self, effects: Vec<Effect>) {
            for effect in effects {
                match effect {
                    Effect::Emit(event) => self.emitted.push(event),
                    Effect::Hook(kind, _) => self.hooks.push(kind.to_owned()),
                    Effect::Settle(request, result) => self.settled.push((request, result)),
                }
            }
        }

        fn output(&mut self, event: &str, status: &str) {
            let snapshot = obj([
                ("status", str(status)),
                ("model", str("model-a")),
                ("turns", Json::Arr(self.turns.clone())),
            ]);
            let effects = self.events.output(&Json::parse(event).unwrap(), Some(&snapshot));
            self.apply(effects);
        }

        /// One turn answering `prompt`, ending with `complete`.
        fn turn(&mut self, prompt: &str, answer: &str, end: &str) {
            let user = self.add("user", prompt);
            let queued = r#"{"type":"message-queued","delivered":"queued","turnIndex":"#;
            self.output(&format!("{queued}{user}}}"), "running");
            self.output(&format!(r#"{{"type":"chunk","content":"{answer}"}}"#), "running");
            self.add("assistant", answer);
            self.output(&format!(r#"{{"type":"complete","status":"{end}"}}"#), "completed");
        }

        fn kinds(&self) -> Vec<&str> {
            self.emitted.iter().filter_map(|e| e.get("type").and_then(Json::as_str)).collect()
        }

        fn data(&self, kind: &str, key: &str) -> Vec<&str> {
            self.emitted
                .iter()
                .filter(|e| e.get("type").and_then(Json::as_str) == Some(kind))
                .filter_map(|e| e.get("data").and_then(|d| d.get(key)).and_then(Json::as_str))
                .collect()
        }
    }

    #[test]
    fn chains_persisted_events_and_follows_later_turns() {
        let mut chat = Chat::default();
        chat.turn("one", "first", "completed");
        chat.turn("two", "second", "completed");
        assert_eq!(chat.data("user.message", "content"), ["one", "two"]);
        assert_eq!(chat.data("assistant.message", "content"), ["first", "second"]);
        assert_eq!(chat.data("assistant.message_delta", "deltaContent"), ["first", "second"]);
        let mut last = Json::Null;
        for event in chat.emitted.iter().filter(|e| e.get("ephemeral").is_none()) {
            assert_eq!(event.get("parentId"), Some(&last));
            last = event.get("id").unwrap().clone();
        }
        assert_eq!(chat.hooks[..2], ["userPromptSubmitted", "agentStop"]);
    }

    #[test]
    fn answers_send_and_wait_with_the_turn_after_the_delivered_message() {
        let mut chat = Chat::default();
        chat.events.wait_for_reply("r".into());
        // A turn already running when the message arrives must not answer it.
        chat.turn("someone else", "not yours", "completed");
        let effects = chat.events.delivered("r", -1.0, "mine".into());
        assert_eq!(effects, []);
        chat.turn("mine", "yours", "completed");
        let (request, result) = &chat.settled[0];
        assert_eq!(request, "r");
        let response = result.get("response").and_then(|r| r.get("data")).unwrap();
        assert_eq!(response.get("content"), Some(&str("yours")));
        let idle = chat.emitted.last().unwrap();
        assert_eq!(result.get("completionEventId"), idle.get("id"));
        assert!(!chat.events.forget("r"));
    }

    #[test]
    fn a_turn_that_ends_before_its_delivery_is_known_still_answers() {
        let mut chat = Chat::default();
        chat.events.wait_for_reply("r".into());
        chat.turn("fast", "done", "completed");
        assert!(chat.settled.is_empty());
        let effects = chat.events.delivered("r", 0.0, "fast".into());
        assert!(matches!(&effects[..], [Effect::Settle(request, _)] if request == "r"));
    }

    #[test]
    fn reports_cancelled_and_failed_turns() {
        let mut chat = Chat::default();
        chat.events.wait_for_reply("r".into());
        chat.events.delivered("r", 0.0, "stop".into());
        chat.turn("stop", "", "cancelled");
        assert_eq!(chat.settled[0].1.get("aborted"), Some(&Json::Bool(true)));
        assert!(!chat.kinds().contains(&"session.error"));
        chat.turn("fail", "partial", "failed");
        assert!(chat.kinds().contains(&"session.error"));
        assert_eq!(chat.kinds().last(), Some(&"session.idle"));
    }

    #[test]
    fn splits_model_output_around_tool_calls() {
        let mut chat = Chat::default();
        for event in [
            r#"{"type":"tool-start","toolCallId":"a","toolName":"view","parameters":{}}"#,
            r#"{"type":"tool-start","toolCallId":"b","toolName":"grep"}"#,
            r#"{"type":"tool-start","toolCallId":"c","toolName":"sub","parentToolCallId":"b"}"#,
            r#"{"type":"tool-complete","toolCallId":"c","parentToolCallId":"b","result":"ok"}"#,
            r#"{"type":"tool-complete","toolCallId":"a","result":"ok"}"#,
            r#"{"type":"tool-failed","toolCallId":"b"}"#,
            r#"{"type":"chunk","content":"done"}"#,
            r#"{"type":"complete","status":"completed"}"#,
        ] {
            chat.output(event, "completed");
        }
        let persisted: Vec<&str> = chat
            .emitted
            .iter()
            .filter(|e| e.get("ephemeral").is_none())
            .filter_map(|e| e.get("type").and_then(Json::as_str))
            .collect();
        assert_eq!(
            persisted,
            [
                "assistant.turn_start",
                "assistant.message",
                "tool.execution_start",
                "tool.execution_start",
                "tool.execution_start",
                "tool.execution_complete",
                "tool.execution_complete",
                "tool.execution_complete",
                "assistant.turn_end",
                "assistant.turn_start",
                "assistant.message",
                "assistant.turn_end",
            ]
        );
        assert_eq!(
            chat.hooks,
            ["preToolUse", "preToolUse", "postToolUse", "postToolUseFailure", "agentStop"]
        );
        let requests = chat.emitted[1].get("data").and_then(|d| d.get("toolRequests")).unwrap();
        assert_eq!(requests.stringify(), r#"[{"toolCallId":"a","name":"view","arguments":{}}]"#);
    }

    #[test]
    fn a_provider_that_does_not_stream_finishes_with_the_stored_text() {
        let mut chat = Chat::default();
        chat.add("user", "q");
        chat.add("assistant", "stored");
        chat.output(r#"{"type":"complete","status":"completed"}"#, "completed");
        assert_eq!(chat.data("assistant.message", "content"), ["stored"]);
    }
}
