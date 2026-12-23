//! A client connection to `codex app-server --listen stdio://`: the shared
//! [`crate::jsonrpc_stdio`] connection with Codex's [`Protocol`].
//!
//! Lines are framed as Node's `readline` framed them; server→client requests
//! (approvals, user input, dynamic tools) are refused at once, since CoC runs
//! Codex with approvals off and registers no dynamic tools; stderr is kept up
//! to [`STDERR_CAPTURE_CHARS`] and the exit message carries its last
//! [`STDERR_MESSAGE_CHARS`], led by the first error line when the tail cut
//! it off (a Node stack trace's tail alone doesn't say what went wrong).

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
/// How much of the first error line leads a cut stderr tail.
pub const STDERR_ERROR_LINE_CHARS: usize = 300;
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
            reason.push_str(&stderr_message(stderr));
        }
        reason
    }
}

/// The trimmed stderr's last [`STDERR_MESSAGE_CHARS`], led by its first
/// error line (`Error: ...`, `TypeError: ...`, `error: ...`) when the tail
/// starts after that line, as `<line> … <tail>`.
fn stderr_message(stderr: &str) -> String {
    let tail = utf16_tail(stderr, STDERR_MESSAGE_CHARS);
    let tail_start = stderr.len() - tail.len();
    let mut offset = 0;
    for line in stderr.split_inclusive('\n') {
        let line_end = offset + line.len();
        if line_end > tail_start {
            break;
        }
        let text = line.trim();
        if is_error_line(text) {
            return format!("{} … {tail}", utf16_head(text, STDERR_ERROR_LINE_CHARS));
        }
        offset = line_end;
    }
    tail.to_owned()
}

fn is_error_line(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    lower.starts_with("error")
        || line
            .split(':')
            .next()
            .is_some_and(|head| !head.is_empty() && !head.contains(' ') && head.ends_with("Error"))
}

/// The first `limit` UTF-16 units of `text`, never splitting a character.
fn utf16_head(text: &str, limit: usize) -> &str {
    let mut units = 0;
    for (index, ch) in text.char_indices() {
        units += ch.len_utf16();
        if units > limit {
            return &text[..index];
        }
    }
    text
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

/// [`CodexAppServer`] for [`super::client::CodexClient`], which answers the
/// approval requests of a thread started with an approval policy; every other
/// server→client request is still refused at once.
pub struct CodexClientProtocol;

impl Protocol for CodexClientProtocol {
    type Params = Params;
    type Outcome = Outcome;
    const NAME: &'static str = CodexAppServer::NAME;
    const FRAMING: Framing = CodexAppServer::FRAMING;
    const STDERR: StderrCapture = CodexAppServer::STDERR;
    const DISPOSED_REASON: &'static str = CodexAppServer::DISPOSED_REASON;

    fn classify(line: &str) -> Option<Classified<Params, Outcome>> {
        wire::classify_for_client(line)
    }

    fn spawn_failure(command: &str, error: &io::Error) -> String {
        CodexAppServer::spawn_failure(command, error)
    }

    fn exit_reason(code: Option<i32>, signal: Option<&str>, stderr: &str) -> String {
        CodexAppServer::exit_reason(code, signal, stderr)
    }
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
/// A live connection of the client, which answers approval requests.
pub type CodexClientConnection = jsonrpc_stdio::Connection<CodexClientProtocol>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_stderr_is_quoted_whole() {
        assert_eq!(stderr_message("boom"), "boom");
    }

    #[test]
    fn a_cut_tail_is_led_by_the_first_error_line() {
        let frames = "    at findCodexExecutable (codex.js:108:9)\n".repeat(20);
        let stderr = format!(
            "node:internal/modules/run_main:123\nError: Missing optional dependency @openai/codex-darwin-arm64. Reinstall Codex\n{frames}Node.js v24"
        );
        let message = stderr_message(&stderr);
        assert!(
            message.starts_with(
                "Error: Missing optional dependency @openai/codex-darwin-arm64. Reinstall Codex … "
            ),
            "{message}"
        );
        assert!(message.ends_with(utf16_tail(&stderr, STDERR_MESSAGE_CHARS)));
    }

    #[test]
    fn an_error_line_inside_the_tail_is_not_repeated() {
        let stderr = format!("{}\nTypeError: bad\n  at x", "a".repeat(600));
        assert_eq!(stderr_message(&stderr), utf16_tail(&stderr, STDERR_MESSAGE_CHARS));
    }

    #[test]
    fn without_an_error_line_only_the_tail_is_kept() {
        let stderr = format!("{}\n{}", "warn: slow ".repeat(30), "b".repeat(500));
        assert_eq!(stderr_message(&stderr), "b".repeat(500));
    }

    #[test]
    fn a_long_error_line_is_cut_at_its_head() {
        let stderr = format!("Error: {}\n{}", "é".repeat(400), "c".repeat(500));
        let message = stderr_message(&stderr);
        let (line, tail) = message.split_once(" … ").unwrap();
        assert_eq!(line.encode_utf16().count(), STDERR_ERROR_LINE_CHARS);
        assert_eq!(tail, "c".repeat(500));
    }

    #[test]
    fn error_lines() {
        assert!(is_error_line("Error: x"));
        assert!(is_error_line("error: unexpected argument"));
        assert!(is_error_line("TypeError: y"));
        assert!(!is_error_line("    at Error (x.js)"));
        assert!(!is_error_line("Some Error: z"));
    }
}
