//! A client connection to `copilot --headless --no-auto-update --stdio`: the
//! shared [`crate::jsonrpc_stdio`] connection with the Copilot CLI's
//! [`Protocol`].
//!
//! Messages are `Content-Length` framed both ways (the CLI speaks
//! `vscode-jsonrpc`); CLI→client requests (user input, tool and permission
//! hooks, session APIs) are the caller's to answer; stderr keeps its last
//! [`STDERR_TAIL_CHARS`] for the exit message, which reads like the Copilot
//! SDK's (`CLI server exited with code 1\nstderr: …`).

use std::io;

use crate::child_process;
use crate::jsonrpc_stdio::wire::{parse_message, Inbound, RpcError};
use crate::jsonrpc_stdio::{self, Classified, Framing, Protocol, StderrCapture};
use crate::transcripts::turns::js_trim;

/// Stderr kept for the exit message, in UTF-16 code units (the SDK's
/// `stderrBuffer.trim().slice(-8192)`).
pub const STDERR_TAIL_CHARS: usize = 8192;
/// The close reason [`CopilotConnection::dispose`] gives.
pub const DISPOSED_REASON: &str = "Copilot CLI connection closed";
/// What follows the caller's prefix arguments.
pub const HEADLESS_ARGS: [&str; 3] = ["--headless", "--no-auto-update", "--stdio"];
const UNKNOWN_ERROR_MESSAGE: &str = "Unknown Copilot CLI error";

/// The Copilot CLI's headless JSON-RPC protocol.
pub struct CopilotCli;

impl Protocol for CopilotCli {
    type Params = String;
    type Outcome = Result<String, RpcError>;
    const NAME: &'static str = "copilot";
    const FRAMING: Framing = Framing::ContentLength;
    const STDERR: StderrCapture = StderrCapture::Tail(STDERR_TAIL_CHARS);
    const DISPOSED_REASON: &'static str = DISPOSED_REASON;

    fn classify(body: &str) -> Option<Classified<String, Result<String, RpcError>>> {
        Some(match parse_message(body, UNKNOWN_ERROR_MESSAGE)? {
            Inbound::Notification { method, params } => Classified::Notification { method, params },
            Inbound::Request { id, method, params } => {
                Classified::Request { id, method, params, refusal: None }
            }
            Inbound::Response { id, outcome } => Classified::Response { id, outcome },
        })
    }

    fn spawn_failure(command: &str, error: &io::Error) -> String {
        format!(
            "Failed to start CLI server: {}",
            child_process::spawn_error_message(command, error)
        )
    }

    fn exit_reason(code: Option<i32>, signal: Option<&str>, stderr: &str) -> String {
        let how = match (signal, code) {
            (Some(signal), _) => format!("signal {signal}"),
            (None, Some(code)) => format!("code {code}"),
            (None, None) => "code null".to_owned(),
        };
        let stderr = js_trim(stderr);
        if stderr.is_empty() {
            format!("CLI server exited with {how}")
        } else {
            format!("CLI server exited with {how}\nstderr: {stderr}")
        }
    }
}

/// How to start the CLI: `command` and its prefix `args`, then
/// [`HEADLESS_ARGS`].
pub type CopilotSpawnOptions = jsonrpc_stdio::SpawnOptions;
/// One thing the CLI did; answer a `Request` with
/// [`CopilotConnection::respond`] or [`CopilotConnection::respond_error`].
pub type CopilotEvent = jsonrpc_stdio::Event<String, Result<String, RpcError>>;
/// Why a call could not be made.
pub type CopilotCallError = jsonrpc_stdio::CallError;
/// A live CLI connection. Dropping it disposes it.
pub type CopilotConnection = jsonrpc_stdio::Connection<CopilotCli>;
