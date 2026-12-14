//! The `devtunnel` CLI: where it is, what its failures mean, what
//! `port list` says, and the create / reuse / rebind reconciliation that keeps
//! exactly one HTTP binding on the active CoC port.
//!
//! Ported from `packages/devtunnel/src/cli.ts` (which ported the host side of
//! `scripts/config-devtunnel.ps1`). Ports are `f64` throughout, as the
//! JavaScript numbers they were.

use std::path::Path;
use std::sync::OnceLock;

use regress::Regex;

use super::js::{self, bounded_detail, js_trim, number_string, regex, test};
use crate::transcripts::json::Json;

/// The Windows CLI executable name.
pub const DEVTUNNEL_EXE_WIN: &str = "devtunnel.exe";
/// The POSIX CLI name.
pub const DEVTUNNEL_EXE_POSIX: &str = "devtunnel";
/// Cap on raw CLI output kept in a failure's `detail` (UTF-16 code units).
pub const MAX_DETAIL_CHARS: usize = 2000;

/// The normalized failure taxonomy shared by reconcile and host lifecycle.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErrorCategory {
    CliMissing,
    Unauthenticated,
    NotOwned,
    MultipleHttpPorts,
    ReconcileFailed,
    UrlTimeout,
    UnexpectedExit,
    HostDisconnected,
}

impl ErrorCategory {
    pub const ALL: [ErrorCategory; 8] = [
        Self::CliMissing,
        Self::Unauthenticated,
        Self::NotOwned,
        Self::MultipleHttpPorts,
        Self::ReconcileFailed,
        Self::UrlTimeout,
        Self::UnexpectedExit,
        Self::HostDisconnected,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::CliMissing => "cli-missing",
            Self::Unauthenticated => "unauthenticated",
            Self::NotOwned => "not-owned",
            Self::MultipleHttpPorts => "multiple-http-ports",
            Self::ReconcileFailed => "reconcile-failed",
            Self::UrlTimeout => "url-timeout",
            Self::UnexpectedExit => "unexpected-exit",
            Self::HostDisconnected => "host-disconnected",
        }
    }

    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|category| category.as_str() == name)
    }

    /// Concise, secret-free default guidance (`defaultDevTunnelMessage`).
    pub fn default_message(self) -> &'static str {
        match self {
            Self::CliMissing => "The devtunnel CLI was not found on PATH or in ~/.coc/bin. Install it, then retry.",
            Self::Unauthenticated => "The devtunnel CLI is not signed in. Run \"devtunnel user login\", then retry.",
            Self::NotOwned => "This tunnel ID is owned by another account or is not accessible. Log in as its owner or choose a different tunnel ID.",
            Self::MultipleHttpPorts => "This tunnel has multiple HTTP ports. Remove the extra ports or recreate the tunnel, then retry.",
            Self::ReconcileFailed => "Configuring the dev tunnel failed. See the desktop log for details, then retry.",
            Self::UrlTimeout => "Timed out waiting for the tunnel public URL.",
            Self::UnexpectedExit => "The dev tunnel host process exited unexpectedly.",
            Self::HostDisconnected => "The dev tunnel host lost its connection to the Dev Tunnels service.",
        }
    }
}

/// The captured result of one `devtunnel` invocation.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CliResult {
    /// Process exit code; `-1` when the process never produced one.
    pub exit_code: f64,
    pub stdout: String,
    pub stderr: String,
    /// Present when the process could not be spawned, timed out, or was
    /// killed by a signal (Node's `execFile` error).
    pub spawn_error: Option<SpawnError>,
}

/// Why a command produced no exit code: Node's `code` (`ENOENT`, `EACCES`, …;
/// absent for a timeout or a signal) and a message.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SpawnError {
    pub code: Option<String>,
    pub message: String,
}

impl CliResult {
    /// `stdout + "\n" + stderr`, what every classifier reads.
    pub fn combined(&self) -> String {
        format!("{}\n{}", self.stdout, self.stderr)
    }

    fn succeeded(&self) -> bool {
        self.exit_code == 0.0
    }
}

/// The outcome of reconciling the tunnel's HTTP binding.
#[derive(Clone, Debug, PartialEq)]
pub enum ConfigureResult {
    Ok { port: f64 },
    Failed { category: ErrorCategory, message: String, detail: Option<String> },
}

impl ConfigureResult {
    fn failed(category: ErrorCategory, result: &CliResult, message: Option<String>) -> Self {
        Self::Failed {
            category,
            message: message.unwrap_or_else(|| category.default_message().to_owned()),
            detail: Some(bounded_detail(&result.combined(), MAX_DETAIL_CHARS)),
        }
    }

    /// The `cli-missing` result for a CLI that could not be found at all.
    pub fn cli_missing() -> Self {
        Self::Failed {
            category: ErrorCategory::CliMissing,
            message: ErrorCategory::CliMissing.default_message().to_owned(),
            detail: None,
        }
    }
}

struct Patterns {
    not_owned: Regex,
    auth: Regex,
    already_exists: Regex,
    separator_line: Regex,
    port: Regex,
    protocol: Regex,
    leading_port: Regex,
    known_protocol: Regex,
    whitespace: Regex,
    protocol_list: Regex,
}

fn patterns() -> &'static Patterns {
    static PATTERNS: OnceLock<Patterns> = OnceLock::new();
    PATTERNS.get_or_init(|| Patterns {
        // `not-owned` is checked before `unauthenticated` because
        // "unauthorized tunnel access" also trips the broader auth pattern.
        not_owned: regex(r"(?:tunnel not found|request not permitted|unauthorized tunnel access)", "i"),
        auth: regex(
            r"(?:not logged in|not authenticated|login required|log in|\blogin\b|unauthenticated|unauthorized|\b401\b|forbidden)",
            "i",
        ),
        already_exists: regex(r"(?:already exists|conflict with existing entity)", "i"),
        separator_line: regex(r"^[-\s|+]+$", ""),
        port: regex("port", "i"),
        protocol: regex("protocol", "i"),
        leading_port: regex(r"^(\d{1,5})\b", ""),
        known_protocol: regex(r"\b(https?|tcp|ssh)\b", "i"),
        whitespace: regex(r"\s+", ""),
        protocol_list: regex(r"[,\s]+", ""),
    })
}

/// Every place the CLI is looked for, in order: each `PATH` directory, then
/// `~/.coc/bin`. `windows` picks `devtunnel.exe` and the `;` delimiter.
/// Paths are joined the way Node's `path.join` joins them on this host.
pub fn cli_candidates(path_value: &str, home_dir: &str, windows: bool) -> Vec<String> {
    let name = if windows { DEVTUNNEL_EXE_WIN } else { DEVTUNNEL_EXE_POSIX };
    let delimiter = if windows { ';' } else { ':' };
    let mut candidates: Vec<String> = path_value
        .split(delimiter)
        .map(js_trim)
        .filter(|dir| !dir.is_empty())
        .map(|dir| node_path_join(&[dir, name]))
        .collect();
    candidates.push(node_path_join(&[home_dir, ".coc", "bin", name]));
    candidates
}

/// Resolve the CLI from `PATH`, then `~/.coc/bin`; `None` when it is not
/// installed (`cli-missing`). Never installs it.
pub fn resolve_cli_path(
    path_value: &str,
    home_dir: &str,
    windows: bool,
    file_exists: impl Fn(&str) -> bool,
) -> Option<String> {
    cli_candidates(path_value, home_dir, windows)
        .into_iter()
        .find(|candidate| file_exists(candidate))
}

/// `fs.statSync(path).isFile()`, the default existence check.
pub fn is_file(path: &str) -> bool {
    Path::new(path).is_file()
}

/// Node's `path.join` for this host: POSIX rules, or win32 rules on Windows.
pub fn node_path_join(parts: &[&str]) -> String {
    let joined = parts
        .iter()
        .filter(|part| !part.is_empty())
        .copied()
        .collect::<Vec<_>>()
        .join(if cfg!(windows) { "\\" } else { "/" });
    if joined.is_empty() {
        return ".".into();
    }
    if cfg!(windows) {
        normalize_win32(&joined)
    } else {
        normalize_posix(&joined)
    }
}

fn normalize_segments(path: &str, separators: &[char], absolute: bool) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for segment in path.split(|c| separators.contains(&c)) {
        match segment {
            "" | "." => {}
            ".." => {
                if out.last().is_some_and(|last| last != "..") {
                    out.pop();
                } else if !absolute {
                    out.push("..".into());
                }
            }
            other => out.push(other.to_owned()),
        }
    }
    out
}

/// `path.posix.normalize`.
fn normalize_posix(path: &str) -> String {
    let absolute = path.starts_with('/');
    let trailing = path.ends_with('/');
    let mut out = normalize_segments(path, &['/'], absolute).join("/");
    if out.is_empty() && !absolute {
        out.push('.');
    }
    if !out.is_empty() && trailing {
        out.push('/');
    }
    if absolute {
        format!("/{out}")
    } else {
        out
    }
}

/// `path.win32.normalize` for the drive-letter and relative paths a `PATH`
/// holds; UNC roots keep their leading `\\`.
fn normalize_win32(path: &str) -> String {
    let unified = path.replace('/', "\\");
    let (prefix, rest) = if unified.len() >= 2 && unified.as_bytes()[1] == b':' {
        unified.split_at(2)
    } else if let Some(stripped) = unified.strip_prefix("\\\\") {
        ("\\\\", stripped)
    } else {
        ("", unified.as_str())
    };
    let absolute = rest.starts_with('\\') || prefix == "\\\\";
    let trailing = rest.ends_with('\\');
    let mut out = normalize_segments(rest, &['\\'], absolute).join("\\");
    if out.is_empty() && !absolute && prefix.is_empty() {
        out.push('.');
    }
    if !out.is_empty() && trailing {
        out.push('\\');
    }
    let root = if absolute && prefix != "\\\\" { "\\" } else { "" };
    format!("{prefix}{root}{out}")
}

/// The per-call management timeout: `COC_DEVTUNNEL_CLI_TIMEOUT_SEC` when it is
/// a positive integer, else 30 s. Never applies to `devtunnel host`.
pub fn resolve_cli_timeout_ms(raw: Option<&str>) -> f64 {
    super::timing::DurationSetting::CliTimeout.resolve_ms(raw)
}

/// Classify an auth / ownership / missing-CLI signal; `None` when nothing
/// well-known shows (the caller decides whether a non-zero exit failed).
pub fn classify(result: &CliResult) -> Option<ErrorCategory> {
    if result.spawn_error.as_ref().and_then(|error| error.code.as_deref()) == Some("ENOENT") {
        return Some(ErrorCategory::CliMissing);
    }
    let text = result.combined();
    let p = patterns();
    if test(&p.not_owned, &text) {
        return Some(ErrorCategory::NotOwned);
    }
    if test(&p.auth, &text) {
        return Some(ErrorCategory::Unauthenticated);
    }
    None
}

struct PortRow {
    port: f64,
    protocol: String,
}

fn parse_json_port_rows(output: &str) -> Option<Vec<PortRow>> {
    let parsed = Json::parse(output)?;
    let rows = match &parsed {
        Json::Arr(rows) => rows,
        Json::Obj(_) => match (parsed.get("ports"), parsed.get("items")) {
            (Some(Json::Arr(rows)), _) => rows,
            (_, Some(Json::Arr(rows))) => rows,
            _ => return None,
        },
        _ => return None,
    };
    let nullish = |value: Option<&Json>| matches!(value, None | Some(Json::Null));
    let first = |row: &'_ Json, keys: &[&str]| -> Option<Json> {
        keys.iter().map(|key| row.get(key)).find(|value| !nullish(*value)).flatten().cloned()
    };
    Some(
        rows.iter()
            .filter(|row| row.is_object())
            .filter_map(|row| {
                let port = first(row, &["portNumber", "port", "number"])
                    .map_or(f64::NAN, |value| js::to_number(&value));
                let protocol = match first(row, &["protocol", "protocols"]) {
                    Some(Json::Arr(items)) => js::join(&items),
                    Some(Json::Str(text)) => text,
                    _ => String::new(),
                };
                (js::is_integer(port) && port > 0.0 && !protocol.is_empty())
                    .then_some(PortRow { port, protocol })
            })
            .collect(),
    )
}

fn parse_text_port_rows(output: &str) -> Vec<PortRow> {
    let p = patterns();
    let mut rows = Vec::new();
    for raw_line in output.split('\n') {
        let line = js_trim(raw_line.strip_suffix('\r').unwrap_or(raw_line));
        // Skip blanks, table separators, and the "Port  Protocol ..." header.
        if line.is_empty()
            || test(&p.separator_line, line)
            || (test(&p.port, line) && test(&p.protocol, line))
        {
            continue;
        }
        let Some(leading) = p.leading_port.find(line) else { continue };
        let digits = &line[leading.range()];
        let port: f64 = digits.parse().unwrap_or(f64::NAN);
        if !js::is_integer(port) || port <= 0.0 || port > 65535.0 {
            continue;
        }
        let rest = js_trim(&line[leading.end()..]);
        let protocol = match p.known_protocol.find(rest) {
            Some(hit) => rest[hit.range()].to_owned(),
            None => js::split(&p.whitespace, rest).first().copied().unwrap_or_default().to_owned(),
        }
        .to_lowercase();
        if !protocol.is_empty() {
            rows.push(PortRow { port, protocol });
        }
    }
    rows
}

/// The unique HTTP port numbers in `devtunnel port list` output (JSON or
/// table), in order of appearance. Only the exact `http` protocol counts.
pub fn parse_http_ports(output: &str) -> Vec<f64> {
    let rows = parse_json_port_rows(output).unwrap_or_else(|| parse_text_port_rows(output));
    let p = patterns();
    let mut ports: Vec<f64> = Vec::new();
    for row in rows {
        let is_http = js::split(&p.protocol_list, &row.protocol)
            .iter()
            .any(|proto| proto.to_lowercase() == "http");
        if is_http && !ports.contains(&row.port) {
            ports.push(row.port);
        }
    }
    ports
}

/// The tunnel's single HTTP port from one `port list` result, or `None` when
/// the call failed or there is not exactly one (`readDevTunnelHttpPort`).
pub fn single_http_port(listed: &CliResult) -> Option<f64> {
    if !listed.succeeded() || listed.spawn_error.is_some() {
        return None;
    }
    match parse_http_ports(&listed.combined()).as_slice() {
        [port] => Some(*port),
        _ => None,
    }
}

/// What the reconciliation needs next.
#[derive(Clone, Debug, PartialEq)]
pub enum ReconcileStep {
    /// Run `devtunnel <args>` and call again with its result appended.
    Run(Vec<String>),
    Done(ConfigureResult),
}

/// The reconciliation as a step machine. Given the results of the commands
/// run so far (in order), say what to run next or how it ended:
///
/// 1. `create <id>` — create or reuse (private: no anonymous access is ever
///    granted; "already exists" is fine).
/// 2. `port list <id>`.
/// 3. More than one HTTP port fails without touching any. One matching port
///    is reused. One stale port is deleted (`port delete <id> -p <old>`).
/// 4. `port create <id> -p <port> --protocol http`.
///
/// Sans-IO so the caller owns process execution (and tests can fake it).
pub fn reconcile_step(tunnel_id: &str, port: f64, results: &[CliResult]) -> ReconcileStep {
    let id = tunnel_id.to_owned();
    let port_text = number_string(port);
    let p = patterns();
    let already_exists = |result: &CliResult| test(&p.already_exists, &result.combined());
    let done = ReconcileStep::Done;
    let fail = |category, result: &CliResult, message: Option<String>| {
        ReconcileStep::Done(ConfigureResult::failed(category, result, message))
    };

    let Some(created) = results.first() else {
        return ReconcileStep::Run(vec!["create".into(), id]);
    };
    if let Some(category) = classify(created) {
        return fail(category, created, None);
    }
    if !created.succeeded() && !already_exists(created) {
        return fail(
            ErrorCategory::ReconcileFailed,
            created,
            Some(format!("Failed to create dev tunnel \"{tunnel_id}\".")),
        );
    }

    let Some(listed) = results.get(1) else {
        return ReconcileStep::Run(vec!["port".into(), "list".into(), id]);
    };
    if let Some(category) = classify(listed) {
        return fail(category, listed, None);
    }
    if !listed.succeeded() {
        return fail(
            ErrorCategory::ReconcileFailed,
            listed,
            Some(format!("Failed to list dev tunnel ports for \"{tunnel_id}\".")),
        );
    }
    let http_ports = parse_http_ports(&listed.combined());
    if http_ports.len() > 1 {
        let list =
            http_ports.iter().map(|port| number_string(*port)).collect::<Vec<_>>().join(", ");
        return done(ConfigureResult::Failed {
            category: ErrorCategory::MultipleHttpPorts,
            message: format!(
                "Dev tunnel \"{tunnel_id}\" has multiple HTTP ports ({list}). Remove the extra ports or recreate the tunnel, then retry."
            ),
            detail: Some(bounded_detail(&listed.combined(), MAX_DETAIL_CHARS)),
        });
    }

    let mut next = 2;
    if let Some(&existing) = http_ports.first() {
        if existing == port {
            return done(ConfigureResult::Ok { port });
        }
        let Some(deleted) = results.get(next) else {
            return ReconcileStep::Run(vec![
                "port".into(),
                "delete".into(),
                id,
                "-p".into(),
                number_string(existing),
            ]);
        };
        if let Some(category) = classify(deleted) {
            return fail(category, deleted, None);
        }
        if !deleted.succeeded() {
            return fail(
                ErrorCategory::ReconcileFailed,
                deleted,
                Some(format!(
                    "Failed to remove stale HTTP port {} from \"{tunnel_id}\".",
                    number_string(existing)
                )),
            );
        }
        next += 1;
    }

    let Some(bound) = results.get(next) else {
        return ReconcileStep::Run(vec![
            "port".into(),
            "create".into(),
            id,
            "-p".into(),
            port_text,
            "--protocol".into(),
            "http".into(),
        ]);
    };
    if let Some(category) = classify(bound) {
        return fail(category, bound, None);
    }
    if !bound.succeeded() && !already_exists(bound) {
        return fail(
            ErrorCategory::ReconcileFailed,
            bound,
            Some(format!("Failed to bind HTTP port {port_text} on \"{tunnel_id}\".")),
        );
    }
    done(ConfigureResult::Ok { port })
}

/// Drive [`reconcile_step`] to the end with `run` executing each command.
pub fn configure(
    tunnel_id: &str,
    port: f64,
    mut run: impl FnMut(&[String]) -> CliResult,
) -> ConfigureResult {
    let mut results = Vec::new();
    loop {
        match reconcile_step(tunnel_id, port, &results) {
            ReconcileStep::Run(args) => results.push(run(&args)),
            ReconcileStep::Done(result) => return result,
        }
    }
}
