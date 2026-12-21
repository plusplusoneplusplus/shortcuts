//! A client connection to `claude --input-format stream-json --output-format
//! stream-json`: the shared [`crate::jsonrpc_stdio`] connection with the
//! Claude Code CLI's [`Protocol`].
//!
//! One JSON object per line, both ways. The Claude Agent SDK is a thin layer
//! over this protocol, so CoC speaks it directly:
//!
//! - client→CLI requests are `{"request_id","type":"control_request",
//!   "request":{"subtype":<method>,…params}}` and their answers arrive as
//!   `{"type":"control_response","response":{"subtype":"success"|"error",
//!   "request_id",…}}`;
//! - CLI→client requests (`can_use_tool`, `hook_callback`, `mcp_message`) are
//!   `control_request`s too, answered with a `control_response`;
//! - everything else (`system`, `assistant`, `user`, `result`,
//!   `stream_event`, `control_cancel_request`, …) is an event named by its
//!   `type`, with the whole message as its params;
//! - [`ClaudeConnection::notify`] writes its params as the line (a `user`
//!   message, for one).
//!
//! Stderr keeps its last [`STDERR_TAIL_CHARS`] for the exit message, which
//! reads like the SDK's (`Claude Code process exited with code 1`).

use std::io;

use crate::child_process;
use crate::jsonrpc_stdio::wire::{as_string, json_string, parse_object, RawObject};
use crate::jsonrpc_stdio::{self, Classified, Framing, Protocol, StderrCapture};
use crate::transcripts::turns::js_trim;

/// Stderr kept for the exit message, in UTF-16 code units.
pub const STDERR_TAIL_CHARS: usize = 8192;
/// The close reason [`ClaudeConnection::dispose`] gives.
pub const DISPOSED_REASON: &str = "Claude Code process closed";
/// What the SDK always passes before its option flags.
pub const STREAM_JSON_ARGS: [&str; 5] =
    ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json"];
const UNKNOWN_ERROR_MESSAGE: &str = "Unknown Claude Code error";

/// The Claude Code CLI's stream-json control protocol.
pub struct ClaudeCli;

impl Protocol for ClaudeCli {
    type Params = String;
    /// The `response` object of a success, or the `error` text of a failure.
    type Outcome = Result<String, String>;
    const NAME: &'static str = "claude";
    const FRAMING: Framing = Framing::Trimmed;
    const STDERR: StderrCapture = StderrCapture::Tail(STDERR_TAIL_CHARS);
    const DISPOSED_REASON: &'static str = DISPOSED_REASON;

    fn classify(line: &str) -> Option<Classified<String, Result<String, String>>> {
        let message = parse_object(line)?;
        let kind = message.get("type").and_then(as_string)?;
        match kind.as_str() {
            "control_request" => {
                let id = request_id(&message, "request_id")?;
                let request = message.get("request")?;
                let request = parse_object(request.get())?;
                let method = request.get("subtype").and_then(as_string)?;
                let params = message.get("request").map(|r| r.get().to_owned())?;
                Some(Classified::Request { id, method, params, refusal: None })
            }
            "control_response" => {
                let response = parse_object(message.get("response")?.get())?;
                // Older CLIs put `request_id` beside `response`.
                let id = response
                    .get("request_id")
                    .or_else(|| message.get("request_id"))
                    .and_then(as_string)?;
                let id = id.parse::<f64>().ok()?;
                let outcome =
                    if response.get("subtype").and_then(as_string).as_deref() == Some("error") {
                        Err(response
                            .get("error")
                            .and_then(as_string)
                            .filter(|text| !text.is_empty())
                            .unwrap_or_else(|| UNKNOWN_ERROR_MESSAGE.to_owned()))
                    } else {
                        Ok(match response.get("response") {
                            Some(raw) if raw.get().starts_with('{') => raw.get().to_owned(),
                            _ => "{}".to_owned(),
                        })
                    };
                Some(Classified::Response { id, outcome })
            }
            _ => Some(Classified::Notification { method: kind, params: line.to_owned() }),
        }
    }

    fn spawn_failure(command: &str, error: &io::Error) -> String {
        format!(
            "Failed to spawn Claude Code process: {}",
            child_process::spawn_error_message(command, error)
        )
    }

    fn exit_reason(code: Option<i32>, signal: Option<&str>, stderr: &str) -> String {
        let how = match (signal, code) {
            (Some(signal), _) => format!("terminated by signal {signal}"),
            (None, Some(code)) => format!("exited with code {code}"),
            (None, None) => "exited with code null".to_owned(),
        };
        let stderr = js_trim(stderr);
        if stderr.is_empty() {
            format!("Claude Code process {how}")
        } else {
            format!("Claude Code process {how}\nstderr: {stderr}")
        }
    }

    fn request_line(id: u32, method: &str, params: Option<&str>) -> String {
        format!(
            "{{\"request_id\":\"{id}\",\"type\":\"control_request\",\"request\":{}}}\n",
            with_subtype(method, params)
        )
    }

    fn notification_line(_method: &str, params: Option<&str>) -> String {
        format!("{}\n", params.unwrap_or("{}"))
    }

    fn result_line(id: &str, result: &str) -> String {
        format!(
            "{{\"type\":\"control_response\",\"response\":{{\"subtype\":\"success\",\"request_id\":{id},\"response\":{result}}}}}\n"
        )
    }

    fn error_line(id: &str, _code: f64, message: &str) -> String {
        format!(
            "{{\"type\":\"control_response\",\"response\":{{\"subtype\":\"error\",\"request_id\":{id},\"error\":{}}}}}\n",
            json_string(message)
        )
    }
}

/// A request id as the JSON text to answer with (a string, or a number's text).
fn request_id(message: &RawObject, key: &str) -> Option<String> {
    let raw = message.get(key)?;
    match as_string(raw) {
        Some(text) => Some(json_string(&text)),
        None if raw.get().starts_with(|c: char| c == '-' || c.is_ascii_digit()) => {
            Some(raw.get().to_owned())
        }
        None => None,
    }
}

/// `{"subtype":<method>,…params}`; params that are not an object add nothing.
fn with_subtype(method: &str, params: Option<&str>) -> String {
    let subtype = format!("{{\"subtype\":{}", json_string(method));
    match params.map(str::trim) {
        Some(object) if object.starts_with('{') => {
            let rest = object[1..].trim_start();
            if rest.starts_with('}') {
                format!("{subtype}}}")
            } else {
                format!("{subtype},{rest}")
            }
        }
        _ => format!("{subtype}}}"),
    }
}

/// How to start the CLI: `command` and its args (the caller passes
/// [`STREAM_JSON_ARGS`] and its option flags).
pub type ClaudeSpawnOptions = jsonrpc_stdio::SpawnOptions;
/// One thing the CLI did; answer a `Request` with
/// [`ClaudeConnection::respond`] or [`ClaudeConnection::respond_error`].
pub type ClaudeEvent = jsonrpc_stdio::Event<String, Result<String, String>>;
/// Why a call could not be made.
pub type ClaudeCallError = jsonrpc_stdio::CallError;
/// A live CLI connection. Dropping it disposes it.
pub type ClaudeConnection = jsonrpc_stdio::Connection<ClaudeCli>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_control_requests_with_the_method_as_subtype() {
        assert_eq!(
            ClaudeCli::request_line(3, "initialize", Some("{\"hooks\":{}}")),
            "{\"request_id\":\"3\",\"type\":\"control_request\",\"request\":{\"subtype\":\"initialize\",\"hooks\":{}}}\n"
        );
        assert_eq!(
            ClaudeCli::request_line(4, "interrupt", Some(" { } ")),
            "{\"request_id\":\"4\",\"type\":\"control_request\",\"request\":{\"subtype\":\"interrupt\"}}\n"
        );
        assert_eq!(
            ClaudeCli::request_line(5, "get_context_usage", None),
            "{\"request_id\":\"5\",\"type\":\"control_request\",\"request\":{\"subtype\":\"get_context_usage\"}}\n"
        );
    }

    #[test]
    fn writes_messages_and_answers() {
        assert_eq!(
            ClaudeCli::notification_line("user", Some("{\"type\":\"user\"}")),
            "{\"type\":\"user\"}\n"
        );
        assert_eq!(
            ClaudeCli::result_line("\"r-1\"", "{\"behavior\":\"allow\"}"),
            "{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"request_id\":\"r-1\",\"response\":{\"behavior\":\"allow\"}}}\n"
        );
        assert_eq!(
            ClaudeCli::error_line("\"r-2\"", 0.0, "no \"way\""),
            "{\"type\":\"control_response\",\"response\":{\"subtype\":\"error\",\"request_id\":\"r-2\",\"error\":\"no \\\"way\\\"\"}}\n"
        );
    }

    #[test]
    fn classifies_cli_requests_responses_and_messages() {
        let request = r#"{"type":"control_request","request_id":"abc","request":{"subtype":"can_use_tool","tool_name":"Bash"}}"#;
        assert_eq!(
            ClaudeCli::classify(request),
            Some(Classified::Request {
                id: "\"abc\"".into(),
                method: "can_use_tool".into(),
                params: r#"{"subtype":"can_use_tool","tool_name":"Bash"}"#.into(),
                refusal: None,
            })
        );
        let ok = r#"{"type":"control_response","response":{"subtype":"success","request_id":"7","response":{"models":[]}}}"#;
        assert_eq!(
            ClaudeCli::classify(ok),
            Some(Classified::Response { id: 7.0, outcome: Ok("{\"models\":[]}".into()) })
        );
        let empty =
            r#"{"type":"control_response","response":{"subtype":"success","request_id":"8"}}"#;
        assert_eq!(
            ClaudeCli::classify(empty),
            Some(Classified::Response { id: 8.0, outcome: Ok("{}".into()) })
        );
        let old = r#"{"type":"control_response","request_id":"9","response":{"subtype":"error","error":"bad"}}"#;
        assert_eq!(
            ClaudeCli::classify(old),
            Some(Classified::Response { id: 9.0, outcome: Err("bad".into()) })
        );
        let blank =
            r#"{"type":"control_response","response":{"subtype":"error","request_id":"10"}}"#;
        assert_eq!(
            ClaudeCli::classify(blank),
            Some(Classified::Response { id: 10.0, outcome: Err(UNKNOWN_ERROR_MESSAGE.into()) })
        );
        let result = r#"{"type":"result","subtype":"success"}"#;
        assert_eq!(
            ClaudeCli::classify(result),
            Some(Classified::Notification { method: "result".into(), params: result.into() })
        );
        // Not ours: a response to an id we never send, junk, untyped objects.
        assert_eq!(
            ClaudeCli::classify(r#"{"type":"control_response","response":{"request_id":"x"}}"#),
            None
        );
        assert_eq!(ClaudeCli::classify("not json"), None);
        assert_eq!(ClaudeCli::classify("{\"a\":1}"), None);
    }

    #[test]
    fn exit_reasons_read_like_the_sdk() {
        assert_eq!(
            ClaudeCli::exit_reason(Some(1), None, ""),
            "Claude Code process exited with code 1"
        );
        assert_eq!(
            ClaudeCli::exit_reason(None, Some("SIGKILL"), " boom \n"),
            "Claude Code process terminated by signal SIGKILL\nstderr: boom"
        );
    }
}
