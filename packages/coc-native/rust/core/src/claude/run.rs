//! When a Claude Code run ends, by the Claude Agent SDK's rule: a `result`
//! with the session idle. Until then the CLI may still ask for permissions or
//! run hooks, so its stdin stays open.
//!
//! Sans IO: the caller passes every message line and runs the one timer (the
//! ceiling on a session that stays busy after its `result`).

use crate::jsonrpc_stdio::wire::{as_string, is_null, parse_object, RawObject};
use crate::schedules::js_trim;

/// Message types that are protocol plumbing, not for the caller.
const HIDDEN_TYPES: [&str; 5] = [
    "control_request",
    "control_response",
    "control_cancel_request",
    "keep_alive",
    "transcript_mirror",
];

/// What to do with the busy-session timer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ceiling {
    Keep,
    /// Start it, or start it over.
    Arm,
    Clear,
}

/// What a message means for the caller.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RunStep {
    /// Whether the caller gets the message.
    pub deliver: bool,
    pub ceiling: Ceiling,
}

/// One query's run state, across the turns it carries.
#[derive(Debug, Default)]
pub struct ClaudeRun {
    /// The CLI may call back (permission prompts, hooks), so `idle` counts.
    bidirectional: bool,
    result_received: bool,
    ended: bool,
    /// The last `session_state_changed` state; `None` before the first.
    session_state: Option<String>,
    last_error: Option<String>,
}

impl ClaudeRun {
    pub fn new(bidirectional: bool) -> Self {
        Self { bidirectional, ..Self::default() }
    }

    pub fn ended(&self) -> bool {
        self.ended
    }

    /// A user message was written: a new run starts. Clears the timer.
    pub fn input(&mut self) {
        self.ended = false;
        self.result_received = false;
    }

    /// The busy-session timer fired.
    pub fn expire(&mut self) {
        self.ended = true;
    }

    /// One message line the CLI wrote.
    pub fn message(&mut self, line: &str) -> RunStep {
        let Some(message) = parse_object(line) else {
            return RunStep { deliver: true, ceiling: Ceiling::Keep };
        };
        let field = |key: &str| message.get(key).and_then(as_string);
        let kind = field("type").unwrap_or_default();
        if HIDDEN_TYPES.contains(&kind.as_str()) {
            return RunStep { deliver: false, ceiling: Ceiling::Keep };
        }
        let mut deliver = true;
        let ceiling = if kind == "result" {
            self.last_error =
                if is_true(&message, "is_error") { error_text(&message) } else { None };
            self.result_received = true;
            if self.bidirectional && !self.idle() {
                self.arm()
            } else {
                self.end()
            }
        } else if kind == "system" && field("subtype").as_deref() == Some("session_state_changed") {
            deliver = !is_true(&message, "sdk_host_only");
            self.session_state = message.get("state").map(|raw| as_string(raw).unwrap_or_default());
            match self.session_state.as_deref() {
                Some("idle") if self.result_received => self.end(),
                Some("idle") => Ceiling::Keep,
                state => {
                    self.ended = false;
                    if state == Some("requires_action") {
                        Ceiling::Clear
                    } else if self.result_received {
                        Ceiling::Arm
                    } else {
                        Ceiling::Keep
                    }
                }
            }
        } else {
            self.last_error = None;
            let of_the_main_agent = message.get("parent_tool_use_id").is_some_and(is_null);
            if matches!(kind.as_str(), "assistant" | "stream_event") && of_the_main_agent {
                self.ended = false;
                Ceiling::Clear
            } else {
                Ceiling::Keep
            }
        };
        RunStep { deliver, ceiling }
    }

    /// The error a query ends with when the CLI exits for `reason`; `None`
    /// for a clean exit.
    pub fn exit_error(&self, reason: &str) -> Option<String> {
        if reason.split('\n').next() == Some("Claude Code process exited with code 0") {
            return None;
        }
        Some(match &self.last_error {
            Some(text) => format!("Claude Code returned an error result: {text}"),
            None => reason.to_owned(),
        })
    }

    fn idle(&self) -> bool {
        matches!(self.session_state.as_deref(), None | Some("idle"))
    }

    fn end(&mut self) -> Ceiling {
        if self.ended {
            return Ceiling::Keep;
        }
        self.ended = true;
        Ceiling::Clear
    }

    fn arm(&self) -> Ceiling {
        if self.ended {
            Ceiling::Clear
        } else {
            Ceiling::Arm
        }
    }
}

fn is_true(message: &RawObject, key: &str) -> bool {
    message.get(key).is_some_and(|raw| raw.get() == "true")
}

/// The text of an error `result`, as the SDK reports it.
fn error_text(message: &RawObject) -> Option<String> {
    let text = if message.get("subtype").and_then(as_string).as_deref() == Some("success") {
        message.get("result").and_then(as_string)?
    } else {
        let errors: Vec<serde_json::Value> =
            serde_json::from_str(message.get("errors")?.get()).ok()?;
        let errors = errors.iter().filter_map(|error| error.as_str()).map(js_trim);
        errors.filter(|error| !error.is_empty()).collect::<Vec<_>>().join("; ")
    };
    (!text.is_empty()).then_some(text)
}
