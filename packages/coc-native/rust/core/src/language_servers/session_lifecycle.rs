//! The lifecycle of one language-server session (was the bookkeeping half of
//! coc's `server/language-servers/session.ts`): the user-facing state and
//! every transition of it, the restart budget and its doubling backoff,
//! failure texts with host paths and environment values scrubbed, `$/progress`
//! tracking, document references for the idle stop, and the priming document.
//!
//! It is sans-IO. The caller owns the process (`connection`), the timers and
//! the promises, tells this struct what happened, and applies what it
//! answers: a new state to publish, a delay to wait, a document to close.
//!
//! The state is an ordered object: a key keeps the position it was first set
//! in, and a key set to `undefined` stays in place without a value, exactly
//! as `{ ...state, ...patch }` behaved.

use std::collections::HashSet;

use regex::Regex;

use super::uri_mapping::{is_absolute, PathFlavor};
use crate::transcripts::json::Json;

/// Requests answered from a loaded project rather than from a document named
/// in the request: only these are worth priming for.
const PRIME_BEFORE_REQUESTS: [&str; 1] = ["workspace/symbol"];

pub const DEFAULT_MAX_RESTARTS: f64 = 3.0;
pub const DEFAULT_RESTART_BACKOFF_MS: f64 = 1_000.0;

/// The concise state shown next to the editor.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionStatus {
    Disabled,
    Unavailable,
    Starting,
    Indexing,
    Ready,
    Reconnecting,
    Timeout,
    Failed,
}

impl SessionStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Disabled => "disabled",
            Self::Unavailable => "unavailable",
            Self::Starting => "starting",
            Self::Indexing => "indexing",
            Self::Ready => "ready",
            Self::Reconnecting => "reconnecting",
            Self::Timeout => "timeout",
            Self::Failed => "failed",
        }
    }
}

/// What the session was started with; the launch fields change on every
/// re-preparation.
#[derive(Clone, Debug, Default)]
pub struct LifecycleOptions {
    pub definition_id: String,
    pub display_name: String,
    pub runtime_label: Option<String>,
    pub root_path: String,
    pub command: String,
    pub command_label: Option<String>,
    pub unavailable_detail: Option<String>,
    pub recovery_command: Option<String>,
    pub max_restarts: Option<f64>,
    pub restart_backoff_ms: Option<f64>,
    /// Use `path.win32` rules for the host path checks.
    pub win32: bool,
}

/// What a process exit leads to.
#[derive(Clone, Debug, PartialEq)]
pub enum ExitOutcome {
    /// Nothing holds the session: it is idle now.
    Disabled,
    /// Restart after this many milliseconds.
    Restart(f64),
    /// The restart budget is spent.
    Failed,
}

/// A `$/progress` token: JavaScript `Set` identity, so `1` and `"1"` differ.
#[derive(Clone, Debug, PartialEq)]
enum Token {
    Str(String),
    Num(f64),
}

/// One session's lifecycle.
#[derive(Debug)]
pub struct SessionLifecycle {
    state: Vec<(String, Option<Json>)>,
    status: SessionStatus,
    root_path: String,
    command: String,
    command_label: Option<String>,
    unavailable_detail: Option<String>,
    recovery_command: Option<String>,
    max_restarts: f64,
    restart_backoff_ms: f64,
    win32: bool,
    restarts: f64,
    generation: f64,
    reached_ready: bool,
    last_crash_detail: Option<String>,
    progress_tokens: Vec<Token>,
    open_documents: HashSet<String>,
    primed_uri: Option<String>,
    references: u32,
}

fn str_json(value: &str) -> Option<Json> {
    Some(Json::Str(value.to_owned()))
}

fn opt_json(value: Option<&str>) -> Option<Json> {
    value.map(|v| Json::Str(v.to_owned()))
}

impl SessionLifecycle {
    pub fn new(options: LifecycleOptions) -> Self {
        let state = vec![
            ("status".to_owned(), str_json("disabled")),
            ("definitionId".to_owned(), str_json(&options.definition_id)),
            ("displayName".to_owned(), str_json(&options.display_name)),
            ("restarts".to_owned(), Some(Json::Num(0.0))),
            ("generation".to_owned(), Some(Json::Num(0.0))),
            ("runtime".to_owned(), opt_json(options.runtime_label.as_deref())),
        ];
        Self {
            state,
            status: SessionStatus::Disabled,
            root_path: options.root_path,
            command: options.command,
            command_label: options.command_label,
            unavailable_detail: options.unavailable_detail,
            recovery_command: options.recovery_command,
            max_restarts: options.max_restarts.unwrap_or(DEFAULT_MAX_RESTARTS),
            restart_backoff_ms: options.restart_backoff_ms.unwrap_or(DEFAULT_RESTART_BACKOFF_MS),
            win32: options.win32,
            restarts: 0.0,
            generation: 0.0,
            reached_ready: false,
            last_crash_detail: None,
            progress_tokens: Vec::new(),
            open_documents: HashSet::new(),
            primed_uri: None,
            references: 0,
        }
    }

    // ------------------------------------------------------------- reads

    pub fn status(&self) -> SessionStatus {
        self.status
    }

    /// The state as an object; keys set to `undefined` are left out.
    pub fn state(&self) -> Json {
        Json::Obj(
            self.state
                .iter()
                .filter_map(|(key, value)| value.clone().map(|value| (key.clone(), value)))
                .collect(),
        )
    }

    /// Every key of the state in order, `None` for one set to `undefined`.
    pub fn state_entries(&self) -> &[(String, Option<Json>)] {
        &self.state
    }

    pub fn references(&self) -> u32 {
        self.references
    }

    pub fn restarts(&self) -> f64 {
        self.restarts
    }

    /// Handshakes completed so far.
    pub fn generation(&self) -> f64 {
        self.generation
    }

    pub fn last_crash_detail(&self) -> Option<&str> {
        self.last_crash_detail.as_deref()
    }

    /// Ready or indexing; the caller adds "and a connection is live".
    pub fn is_live_status(&self) -> bool {
        matches!(self.status, SessionStatus::Ready | SessionStatus::Indexing)
    }

    // ------------------------------------------------------------ state

    fn set(&mut self, key: &str, value: Option<Json>) {
        if key == "status" {
            if let Some(Json::Str(status)) = &value {
                self.status = parse_status(status).unwrap_or(self.status);
            }
        }
        match self.state.iter_mut().find(|(k, _)| k == key) {
            Some(entry) => entry.1 = value,
            None => self.state.push((key.to_owned(), value)),
        }
    }

    fn set_status(&mut self, status: SessionStatus) {
        self.set("status", str_json(status.as_str()));
    }

    /// The registrations changed (`setState({ dynamicRegistrations })`).
    pub fn set_registrations(&mut self, registrations: Json) {
        self.set("dynamicRegistrations", Some(registrations));
    }

    fn clear_capabilities(&mut self) {
        self.set("capabilities", None);
        self.set("dynamicRegistrations", Some(Json::Arr(Vec::new())));
    }

    // ------------------------------------------------------- references

    /// One more document holds the session.
    pub fn attach(&mut self) {
        self.references += 1;
    }

    /// One document let go; true when nothing holds the session any more, so
    /// the idle stop should be scheduled.
    pub fn release(&mut self) -> bool {
        self.references = self.references.saturating_sub(1);
        self.references == 0
    }

    /// A restart timer fired: restart only while something holds the session.
    pub fn restart_due(&self) -> bool {
        self.references > 0
    }

    /// The idle timer fired: stop only while nothing holds the session.
    pub fn idle_due(&self) -> bool {
        self.references == 0
    }

    /// Puts back counters and a status recorded elsewhere, without
    /// publishing anything; golden replays start from recorded sessions.
    pub fn restore(&mut self, status: SessionStatus, restarts: f64, reached_ready: bool) {
        self.set_status(status);
        self.restarts = restarts;
        self.reached_ready = reached_ready;
    }

    /// A user-initiated restart clears the backoff budget.
    pub fn reset_restarts(&mut self) {
        self.restarts = 0.0;
    }

    // ----------------------------------------------------------- launch

    /// The executable and toolchain were resolved again before a start.
    /// Silent: the caller publishes nothing for it.
    pub fn prepared(
        &mut self,
        command: String,
        runtime_label: Option<String>,
        command_label: Option<String>,
        unavailable_detail: Option<String>,
        recovery_command: Option<String>,
    ) {
        self.command = command;
        self.command_label = command_label;
        self.unavailable_detail = unavailable_detail;
        self.recovery_command = recovery_command;
        self.set("runtime", opt_json(runtime_label.as_deref()));
        self.set("recoveryCommand", None);
    }

    /// A process start is about to be attempted at `now` (an ISO time).
    pub fn begin_launch(&mut self, now: &str) {
        let status =
            if self.restarts > 0.0 { SessionStatus::Reconnecting } else { SessionStatus::Starting };
        self.set_status(status);
        let detail = opt_json(self.last_crash_detail.as_deref());
        self.set("detail", detail);
        self.set("lastAttemptAt", str_json(now));
        // A new process knows no documents, primed or editor-owned.
        self.open_documents.clear();
        self.primed_uri = None;
    }

    /// The process could not be spawned. `code` is Node's (`ENOENT`, ...).
    /// A missing executable is configuration, not a crash.
    pub fn spawn_failed(&mut self, code: Option<&str>, message: &str, stderr: &str) {
        self.progress_tokens.clear();
        let missing = code == Some("ENOENT");
        let status = if missing { SessionStatus::Unavailable } else { SessionStatus::Failed };
        let detail = if missing {
            let label = self.command_label.as_deref().unwrap_or(&self.command);
            let mut parts = vec![format!("Executable not found: {label}")];
            if let Some(extra) = self.unavailable_detail.as_deref().filter(|d| !d.is_empty()) {
                parts.push(extra.to_owned());
            }
            parts.join(". ")
        } else {
            self.describe_failure("Language server could not start", Some(message), stderr)
        };
        self.set_status(status);
        self.set("detail", Some(Json::Str(detail)));
        self.clear_capabilities();
        let recovery = if missing { opt_json(self.recovery_command.as_deref()) } else { None };
        self.set("recoveryCommand", recovery);
    }

    /// `initialize` answered. `result` is the answer (`None` for
    /// `undefined`); `registrations` the set the server built meanwhile.
    pub fn handshake_succeeded(&mut self, result: Option<&Json>, registrations: Json) {
        self.restarts = 0.0;
        self.generation += 1.0;
        self.reached_ready = true;
        self.last_crash_detail = None;
        let status = if self.progress_tokens.is_empty() {
            SessionStatus::Ready
        } else {
            SessionStatus::Indexing
        };
        let capabilities = match result.and_then(|r| r.get("capabilities")) {
            None | Some(Json::Null) => Json::Obj(Vec::new()),
            Some(value) => value.clone(),
        };
        let server_info = result.and_then(|r| r.get("serverInfo"));
        let server_name = server_info.and_then(|info| info.get("name")).cloned();
        let server_version = server_info.and_then(|info| info.get("version")).cloned();
        self.set_status(status);
        self.set("detail", None);
        self.set("capabilities", Some(capabilities));
        self.set("dynamicRegistrations", Some(registrations));
        self.set("serverName", server_name);
        self.set("serverVersion", server_version);
        self.set("recoveryCommand", None);
        self.set("restarts", Some(Json::Num(0.0)));
        self.set("generation", Some(Json::Num(self.generation)));
    }

    /// `initialize` failed (and the process is gone). `timeout` is a request
    /// deadline; `message` the error's text, when there was an error. Returns
    /// false when nothing changed: a spawn error already reported this
    /// attempt as unavailable.
    pub fn handshake_failed(&mut self, timeout: bool, message: Option<&str>, stderr: &str) -> bool {
        self.progress_tokens.clear();
        if self.status == SessionStatus::Unavailable {
            return false;
        }
        let rustup_missing = self.recovery_command.as_deref().is_some_and(|c| !c.is_empty())
            && rustup_missing_regex().is_match(stderr);
        let prefix = match &self.last_crash_detail {
            Some(crash) => format!("{crash}; restart failed"),
            None if timeout => "Language server initialization timed out".to_owned(),
            None => "Language server initialization failed".to_owned(),
        };
        let status = if rustup_missing {
            SessionStatus::Unavailable
        } else if timeout {
            SessionStatus::Timeout
        } else {
            SessionStatus::Failed
        };
        let detail = if rustup_missing {
            format!(
                "{}.",
                self.unavailable_detail.as_deref().unwrap_or("Required component is unavailable")
            )
        } else {
            self.describe_failure(&prefix, message, stderr)
        };
        self.set_status(status);
        self.set("detail", Some(Json::Str(detail)));
        let recovery =
            if rustup_missing { opt_json(self.recovery_command.as_deref()) } else { None };
        self.set("recoveryCommand", recovery);
        true
    }

    /// The process exited on its own (`how` is `exit code 1` or
    /// `signal SIGTERM`).
    pub fn process_exited(&mut self, how: &str, stderr: &str) -> ExitOutcome {
        self.progress_tokens.clear();
        let crash = if self.reached_ready {
            format!("Language server crashed ({how})")
        } else {
            format!("Language server exited during initialization ({how})")
        };
        self.last_crash_detail = Some(crash.clone());
        if self.references == 0 {
            self.set_status(SessionStatus::Disabled);
            self.set("detail", Some(Json::Str(format!("Language server stopped ({how})"))));
            self.clear_capabilities();
            return ExitOutcome::Disabled;
        }
        if self.restarts >= self.max_restarts {
            let detail =
                self.describe_failure(&format!("{crash} and did not recover"), None, stderr);
            self.set_status(SessionStatus::Failed);
            self.set("detail", Some(Json::Str(detail)));
            self.clear_capabilities();
            return ExitOutcome::Failed;
        }
        let delay = self.restart_backoff_ms * 2f64.powf(self.restarts);
        self.restarts += 1.0;
        self.set_status(SessionStatus::Reconnecting);
        self.set("detail", Some(Json::Str(format!("{crash}; restarting"))));
        self.clear_capabilities();
        self.set("restarts", Some(Json::Num(self.restarts)));
        ExitOutcome::Restart(delay)
    }

    /// The process was stopped on purpose.
    pub fn stopped(&mut self, detail: Option<&str>) {
        self.progress_tokens.clear();
        self.set_status(SessionStatus::Disabled);
        self.set("detail", opt_json(detail));
        self.clear_capabilities();
    }

    // --------------------------------------------------------- progress

    /// A `$/progress` notification. `live` is "a connection is running" and
    /// `current` "the notification came from it". Returns the request-timeout
    /// suspension to apply, if it changed, and whether the state changed.
    pub fn progress(
        &mut self,
        params: Option<&Json>,
        live: bool,
        current: bool,
    ) -> (Option<bool>, bool) {
        let Some(params @ Json::Obj(_)) = params else {
            return (None, false);
        };
        let token = match params.get("token") {
            Some(Json::Str(token)) => Token::Str(token.clone()),
            Some(Json::Num(token)) => Token::Num(*token),
            _ => return (None, false),
        };
        let kind = match params.get("value") {
            None | Some(Json::Null) | Some(Json::Bool(false)) => return (None, false),
            Some(Json::Num(n)) if *n == 0.0 => return (None, false),
            Some(Json::Str(s)) if s.is_empty() => return (None, false),
            Some(value) => value.get("kind").and_then(Json::as_str),
        };
        if kind == Some("begin") {
            let was_idle = self.progress_tokens.is_empty();
            if !self.progress_tokens.contains(&token) {
                self.progress_tokens.push(token);
            }
            if !was_idle {
                return (None, false);
            }
            if live && self.is_live_status() {
                self.set_status(SessionStatus::Indexing);
                return (Some(true), true);
            }
            return (Some(true), false);
        }
        if kind != Some("end") {
            return (None, false);
        }
        let Some(index) = self.progress_tokens.iter().position(|t| *t == token) else {
            return (None, false);
        };
        self.progress_tokens.remove(index);
        if !self.progress_tokens.is_empty() {
            return (None, false);
        }
        if current && self.status == SessionStatus::Indexing {
            self.set_status(SessionStatus::Ready);
            return (Some(false), true);
        }
        (Some(false), false)
    }

    // ---------------------------------------------------------- priming

    /// A notification is about to go to the server. Returns the priming
    /// document to close first: the editor's own document has to lead.
    pub fn note_notification(&mut self, method: &str, uri: Option<&str>) -> Option<String> {
        let uri = uri?;
        match method {
            "textDocument/didOpen" => {
                let close = self.primed_uri.take();
                self.open_documents.insert(uri.to_owned());
                close
            }
            "textDocument/didClose" => {
                self.open_documents.remove(uri);
                None
            }
            _ => None,
        }
    }

    /// True when `method` should go out with a priming document open, none is
    /// open yet, and the editor has nothing open.
    pub fn wants_prime(&self, method: &str) -> bool {
        PRIME_BEFORE_REQUESTS.contains(&method)
            && self.primed_uri.is_none()
            && self.open_documents.is_empty()
    }

    /// The priming document was opened.
    pub fn primed(&mut self, uri: String) {
        self.primed_uri = Some(uri);
    }

    // ---------------------------------------------------------- texts

    /// `prefix`, the error's message and the last three stderr lines, each
    /// scrubbed of host paths and environment values.
    pub fn describe_failure(&self, prefix: &str, message: Option<&str>, stderr: &str) -> String {
        let mut parts = vec![prefix.to_owned()];
        if let Some(message) = message {
            parts.push(self.sanitize(message));
        }
        let stderr = js_trim(stderr);
        if !stderr.is_empty() {
            let lines: Vec<&str> = stderr.split('\n').collect();
            let tail = lines[lines.len().saturating_sub(3)..].join(" ");
            parts.push(self.sanitize(&tail));
        }
        parts.join(": ")
    }

    /// Replaces the project root and an absolute command with their basenames,
    /// then `NAME=value` with `[environment value]` and other absolute paths
    /// with `[path]`.
    pub fn sanitize(&self, value: &str) -> String {
        let flavor = PathFlavor { win32: self.win32, cwd: "/" };
        let mut sanitized = value.to_owned();
        for secret in [&self.root_path, &self.command] {
            if is_absolute(flavor, secret) {
                sanitized = sanitized
                    .split(secret.as_str())
                    .collect::<Vec<_>>()
                    .join(&basename(self.win32, secret));
            }
        }
        let sanitized = environment_regex().replace_all(&sanitized, "[environment value]");
        path_regex().replace_all(&sanitized, "[path]").into_owned()
    }
}

/// The status a state string names.
pub fn parse_status(value: &str) -> Option<SessionStatus> {
    Some(match value {
        "disabled" => SessionStatus::Disabled,
        "unavailable" => SessionStatus::Unavailable,
        "starting" => SessionStatus::Starting,
        "indexing" => SessionStatus::Indexing,
        "ready" => SessionStatus::Ready,
        "reconnecting" => SessionStatus::Reconnecting,
        "timeout" => SessionStatus::Timeout,
        "failed" => SessionStatus::Failed,
        _ => return None,
    })
}

/// rustup's proxy reporting that the component is not there, in the wordings of
/// its releases so far.
fn rustup_missing_regex() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)(?:not installed|does not contain|unknown (?:proxy|binary))")
            .expect("valid regex")
    })
}

/// `/\b[A-Z_][A-Z0-9_]*=[^\s]+/g` with JavaScript's ASCII `\b` and `\s`.
fn environment_regex() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(&format!(r"(?-u:\b)[A-Z_][A-Z0-9_]*=[^{JS_SPACE}]+")).expect("valid regex")
    })
}

/// `/(?:[A-Za-z]:[\\/]|\/)(?:[^\s:;,.()[\]]+[\\/])+[^\s:;,.()[\]]*/g`.
fn path_regex() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(&format!(
            r"(?:[A-Za-z]:[\\/]|/)(?:[^{JS_SPACE}:;,.()\[\]]+[\\/])+[^{JS_SPACE}:;,.()\[\]]*"
        ))
        .expect("valid regex")
    })
}

/// JavaScript's `\s`, as the body of a regex class.
const JS_SPACE: &str = r"\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}";

fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

/// `String.prototype.trim`: JavaScript white space and line terminators.
fn js_trim(value: &str) -> &str {
    value.trim_matches(is_js_space)
}

/// `path.basename` for one flavour.
fn basename(win32: bool, value: &str) -> String {
    let is_sep = |c: char| c == '/' || (win32 && c == '\\');
    let mut trimmed = value.trim_end_matches(is_sep);
    if win32 {
        // A drive root (`C:`) has no basename.
        let bytes = trimmed.as_bytes();
        if bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            return String::new();
        }
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            trimmed = &trimmed[2..];
        }
    }
    match trimmed.rfind(is_sep) {
        Some(index) => trimmed[index + 1..].to_owned(),
        None => trimmed.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn basename_follows_node() {
        assert_eq!(basename(false, "/a/b/"), "b");
        assert_eq!(basename(true, "C:\\a\\b.exe"), "b.exe");
        assert_eq!(basename(true, "C:x"), "x");
    }

    #[test]
    fn sanitize_names_a_win32_root_by_its_basename() {
        let lifecycle = SessionLifecycle::new(LifecycleOptions {
            root_path: "D:\\work\\project".to_owned(),
            command: "demo-ls".to_owned(),
            win32: true,
            ..Default::default()
        });
        assert_eq!(
            lifecycle.sanitize("bad root D:\\work\\project/x KEY=v"),
            "bad root project/x [environment value]"
        );
    }

    #[test]
    fn a_missing_rustup_component_offers_the_install_command() {
        const COMMAND: &str = "rustup component add rust-analyzer";
        let failed = |stderr: &str| {
            let mut lifecycle = SessionLifecycle::new(LifecycleOptions {
                command: "rust-analyzer".to_owned(),
                recovery_command: Some(COMMAND.to_owned()),
                ..Default::default()
            });
            lifecycle.handshake_failed(false, Some("closed"), stderr);
            let recovery = lifecycle.state().get("recoveryCommand").cloned();
            (lifecycle.status, recovery)
        };
        for stderr in [
            "error: 'rust-analyzer' is not installed for the toolchain 'stable'",
            "error: Unknown binary 'rust-analyzer' in official toolchain 'stable-x86_64-unknown-linux-gnu'.",
            "error: Unknown binary 'rust-analyzer.exe' in official toolchain 'stable-x86_64-pc-windows-msvc'.",
        ] {
            let (status, recovery) = failed(stderr);
            assert!(status == SessionStatus::Unavailable, "{stderr}");
            assert_eq!(recovery, Some(Json::Str(COMMAND.to_owned())), "{stderr}");
        }
        assert!(failed("thread 'main' panicked").0 == SessionStatus::Failed);
    }
}
