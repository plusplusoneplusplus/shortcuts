//! A client connection to `codex app-server --listen stdio://`: the shared
//! [`crate::jsonrpc_stdio`] connection with Codex's [`Protocol`].
//!
//! Lines are framed as Node's `readline` framed them; server→client requests
//! (approvals, user input, dynamic tools) are refused at once, since CoC runs
//! Codex with approvals off and registers no dynamic tools; stderr is kept up
//! to [`STDERR_CAPTURE_CHARS`] and the exit message carries its last
//! [`STDERR_MESSAGE_CHARS`].

use std::io;

use super::wire::{self, Outcome, Params};
use crate::child_process;
use crate::jsonrpc_stdio::{self, Classified, Framing, Protocol, StderrCapture};
use crate::transcripts::turns::js_trim;

/// Stderr captured for the exit message, in UTF-16 code units: chunks are
/// appended while fewer are held.
pub const STDERR_CAPTURE_CHARS: usize = 8192;
/// How much of the trimmed stderr the exit message carries.
pub const STDERR_MESSAGE_CHARS: usize = 500;
/// The close reason [`CodexAppServerConnection::dispose`] gives.
pub const DISPOSED_REASON: &str = "Codex app-server closed";
/// What follows the caller's prefix arguments.
pub const APP_SERVER_ARGS: [&str; 3] = ["app-server", "--listen", "stdio://"];

/// The `codex app-server` JSON-RPC protocol.
pub struct CodexAppServer;

impl Protocol for CodexAppServer {
    type Params = Params;
    type Outcome = Outcome;
    const NAME: &'static str = "codex";
    const FRAMING: Framing = Framing::Readline;
    const STDERR: StderrCapture = StderrCapture::Head(STDERR_CAPTURE_CHARS);
    const DISPOSED_REASON: &'static str = DISPOSED_REASON;

    fn classify(line: &str) -> Option<Classified<Params, Outcome>> {
        wire::classify(line)
    }

    /// Node's spawn `error` message: `spawn <command> ENOENT`.
    fn spawn_failure(command: &str, error: &io::Error) -> String {
        child_process::spawn_error_message(command, error)
    }

    fn exit_reason(code: Option<i32>, _signal: Option<&str>, stderr: &str) -> String {
        let mut reason = String::from("Codex app-server exited");
        if let Some(code) = code {
            reason.push_str(&format!(" (exit code {code})"));
        }
        let stderr = js_trim(stderr);
        if !stderr.is_empty() {
            reason.push_str(": ");
            reason.push_str(utf16_tail(stderr, STDERR_MESSAGE_CHARS));
        }
        reason
    }
}

/// The last `limit` UTF-16 units of `text` (`.slice(-limit)`), never
/// splitting a character.
fn utf16_tail(text: &str, limit: usize) -> &str {
    let mut units = 0;
    for (index, ch) in text.char_indices().rev() {
        units += ch.len_utf16();
        if units > limit {
            return &text[index + ch.len_utf8()..];
        }
    }
    text
}

/// How to launch `codex` so that `command [...prefix_args, app-server,
/// --listen, stdio://]` runs the app-server.
#[derive(Clone, Debug, Default)]
pub struct CodexAppServerSpawnOptions {
    pub command: String,
    pub prefix_args: Vec<String>,
    /// The whole environment; `None` inherits this process's.
    pub env: Option<Vec<(String, String)>>,
}

impl CodexAppServerSpawnOptions {
    pub fn to_spawn_options(&self) -> jsonrpc_stdio::SpawnOptions {
        let mut args = self.prefix_args.clone();
        args.extend(APP_SERVER_ARGS.iter().map(|arg| (*arg).to_owned()));
        jsonrpc_stdio::SpawnOptions {
            command: self.command.clone(),
            args,
            cwd: None,
            env: self.env.clone(),
        }
    }
}

/// One thing the app-server did. A `Request` was already refused.
pub type CodexAppServerEvent = jsonrpc_stdio::Event<Params, Outcome>;
/// A live app-server connection. Dropping it disposes it.
pub type CodexAppServerConnection = jsonrpc_stdio::Connection<CodexAppServer>;
