//! An ACP client connection to an agent child process: the shared
//! [`crate::jsonrpc_stdio`] connection with ACP's [`Protocol`].
//!
//! Lines are `\n`-terminated and trimmed; stderr keeps its last
//! [`STDERR_TAIL_CHARS`] for the exit message (`agent process exited (code
//! 3): <stderr>`); agent→client requests are the caller's to answer.

use std::io;

use super::wire::{self, Inbound, RpcError};
use crate::child_process;
use crate::jsonrpc_stdio::{self, Classified, Framing, Protocol, StderrCapture};
use crate::transcripts::turns::js_trim;

pub use crate::jsonrpc_stdio::connection::DRAIN_GRACE;

/// Stderr kept for the exit message, in UTF-16 code units.
pub const STDERR_TAIL_CHARS: usize = 4096;
/// The close reason [`AcpConnection::dispose`] gives.
pub const DISPOSED_REASON: &str = "connection disposed";

/// The Agent Client Protocol (v1).
pub struct Acp;

impl Protocol for Acp {
    type Params = String;
    type Outcome = Result<String, RpcError>;
    const NAME: &'static str = "acp";
    const FRAMING: Framing = Framing::Trimmed;
    const STDERR: StderrCapture = StderrCapture::Tail(STDERR_TAIL_CHARS);
    const DISPOSED_REASON: &'static str = DISPOSED_REASON;

    fn classify(line: &str) -> Option<Classified<String, Result<String, RpcError>>> {
        Some(match wire::parse_line(line)? {
            Inbound::Notification { method, params } => Classified::Notification { method, params },
            Inbound::Request { id, method, params } => {
                Classified::Request { id, method, params, refusal: None }
            }
            Inbound::Response { id, outcome } => Classified::Response { id, outcome },
        })
    }

    fn spawn_failure(command: &str, error: &io::Error) -> String {
        format!(
            "failed to start '{command}': {}",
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
            format!("agent process exited ({how})")
        } else {
            format!("agent process exited ({how}): {stderr}")
        }
    }
}

/// How to start the agent.
pub type AcpSpawnOptions = jsonrpc_stdio::SpawnOptions;
/// One thing the agent did; answer a `Request` with
/// [`AcpConnection::respond`] or [`AcpConnection::respond_error`].
pub type AcpEvent = jsonrpc_stdio::Event<String, Result<String, RpcError>>;
/// Why a call could not be made.
pub type AcpError = jsonrpc_stdio::CallError;
/// A live ACP connection. Dropping it disposes it.
pub type AcpConnection = jsonrpc_stdio::Connection<Acp>;
