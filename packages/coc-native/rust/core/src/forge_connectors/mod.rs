//! Pure text logic behind forge's `src/connectors`: `devtunnel port list` and
//! `devtunnel connect` output parsing, the devtunnel command error summary and
//! the ssh connector's stderr rules and delay text. Process spawning, health
//! polling, timers and connection state stay in TypeScript.

use std::sync::LazyLock;

use regress::Regex;
use serde_json::Value;

use crate::forge_utils::{is_js_whitespace, js_trim};

fn re(pattern: &str, flags: &str) -> Regex {
    Regex::with_flags(pattern, flags).expect("valid forge connectors regex")
}

fn test(regex: &Regex, text: &str) -> bool {
    regex.find(text).is_some()
}

static PORT_WORD: LazyLock<Regex> = LazyLock::new(|| re("port", "i"));
static PROTOCOL_WORD: LazyLock<Regex> = LazyLock::new(|| re("protocol", "i"));
static PORT_URI: LazyLock<Regex> = LazyLock::new(|| re(r"Port\s+URI", "i"));
static SEPARATOR_LINE: LazyLock<Regex> = LazyLock::new(|| re(r"^[-\s|+]+$", ""));
static LEADING_PORT: LazyLock<Regex> = LazyLock::new(|| re(r"^(\d{1,5})\b", ""));
static KNOWN_PROTOCOL: LazyLock<Regex> = LazyLock::new(|| re(r"\b(https?|tcp|ssh)\b", "i"));
static FORWARD_FROM: LazyLock<Regex> =
    LazyLock::new(|| re(r"forwarding from .*?:(\d{1,5})\s+to host port\s+(\d{1,5})", "i"));
static FORWARD_TO: LazyLock<Regex> =
    LazyLock::new(|| re(r"forwarding port\s+(\d{1,5})\s+to local port\s+(\d{1,5})", "i"));
static AUTH_ERROR: LazyLock<Regex> =
    LazyLock::new(|| re(r"login|auth|sign in|unauthori[sz]ed|forbidden", "i"));
static TUNNEL_GONE: LazyLock<Regex> =
    LazyLock::new(|| re(r"tunnel not found|request not permitted|unauthorized tunnel access", "i"));
static PERMANENT_SSH: LazyLock<Regex> = LazyLock::new(|| {
    re(
        "Permission denied|Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|Too many authentication failures|Bad configuration option|bad configuration options|Unsupported option|Bad owner or permissions|no such identity",
        "i",
    )
});

struct PortRow {
    port: f64,
    protocol: String,
    port_uri: Option<String>,
}

fn is_integer(value: f64) -> bool {
    value.is_finite() && value.fract() == 0.0
}

fn string_to_number(text: &str) -> f64 {
    let t = js_trim(text);
    if t.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(digits) = t.strip_prefix(prefix) {
            return u64::from_str_radix(digits, radix).map_or(f64::NAN, |n| n as f64);
        }
    }
    match t {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    let plain =
        t.bytes().all(|b| b.is_ascii_digit() || matches!(b, b'.' | b'e' | b'E' | b'+' | b'-'));
    if plain {
        t.parse().unwrap_or(f64::NAN)
    } else {
        f64::NAN
    }
}

fn join_values(items: &[Value]) -> String {
    items.iter().map(js_string).collect::<Vec<_>>().join(",")
}

fn js_string(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Array(items) => join_values(items),
        Value::Object(_) => "[object Object]".into(),
        other => other.to_string(),
    }
}

fn to_number(value: &Value) -> f64 {
    match value {
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => string_to_number(s),
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::Null => 0.0,
        Value::Array(items) => string_to_number(&join_values(items)),
        Value::Object(_) => f64::NAN,
    }
}

fn parse_json_rows(output: &str) -> Option<Vec<PortRow>> {
    let parsed: Value = serde_json::from_str(output).ok()?;
    let rows = match &parsed {
        Value::Array(rows) => rows,
        Value::Object(map) => match map.get("ports") {
            Some(Value::Array(rows)) => rows,
            _ => return None,
        },
        _ => return None,
    };
    let first = |item: &serde_json::Map<String, Value>, keys: &[&str]| -> Option<Value> {
        keys.iter().filter_map(|key| item.get(*key)).find(|value| !value.is_null()).cloned()
    };
    Some(
        rows.iter()
            .filter_map(|row| {
                let item = row.as_object()?;
                let port = first(item, &["port", "portNumber", "number"])
                    .map_or(f64::NAN, |value| to_number(&value));
                let protocol = match first(item, &["protocol", "protocols"]) {
                    Some(Value::Array(items)) => join_values(&items),
                    Some(Value::String(text)) => text,
                    _ => String::new(),
                };
                let port_uri = match item.get("portUri") {
                    Some(Value::String(uri)) => Some(uri.clone()),
                    _ => match item.get("uri") {
                        Some(Value::String(uri)) => Some(uri.clone()),
                        _ => None,
                    },
                };
                (is_integer(port) && port > 0.0 && !protocol.is_empty()).then_some(PortRow {
                    port,
                    protocol,
                    port_uri,
                })
            })
            .collect(),
    )
}

fn split_lines(output: &str) -> impl Iterator<Item = &str> {
    output.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line))
}

fn parse_text_rows(output: &str) -> Vec<PortRow> {
    let lines: Vec<&str> = split_lines(output).collect();
    // The "Port URI" column offset in UTF-16 units, as JS `match.index`.
    let mut uri_col_start: Option<usize> = None;
    for raw in &lines {
        if test(&PORT_WORD, raw) && test(&PROTOCOL_WORD, raw) {
            if let Some(found) = PORT_URI.find(raw) {
                uri_col_start = Some(raw[..found.start()].encode_utf16().count());
            }
            break;
        }
    }

    let mut rows = Vec::new();
    for raw in lines {
        let line = js_trim(raw);
        if line.is_empty()
            || test(&SEPARATOR_LINE, line)
            || (test(&PORT_WORD, line) && test(&PROTOCOL_WORD, line))
        {
            continue;
        }
        let Some(leading) = LEADING_PORT.find(line) else { continue };
        let port: f64 =
            line[leading.group(1).unwrap_or(leading.range())].parse().unwrap_or(f64::NAN);
        if !is_integer(port) || port <= 0.0 || port > 65535.0 {
            continue;
        }
        let rest = js_trim(&line[leading.end()..]);
        let protocol = match KNOWN_PROTOCOL.find(rest) {
            Some(hit) => rest[hit.range()].to_string(),
            None => rest.split(is_js_whitespace).next().unwrap_or("").to_string(),
        }
        .to_lowercase();

        let mut port_uri = None;
        if let Some(start) = uri_col_start {
            let units: Vec<u16> = raw.encode_utf16().collect();
            if units.len() > start {
                let tail = String::from_utf16_lossy(&units[start..]);
                let candidate = js_trim(&tail);
                if candidate.starts_with("https://") {
                    port_uri = candidate.split(is_js_whitespace).next().map(str::to_string);
                }
            }
        }
        if !protocol.is_empty() {
            rows.push(PortRow { port, protocol, port_uri });
        }
    }
    rows
}

/// `Ok((port, publicUrl))`, or `Err((code, message))` with the forge error code.
pub fn parse_http_port_info(
    output: &str,
) -> Result<(f64, Option<String>), (&'static str, &'static str)> {
    let trimmed = js_trim(output);
    if trimmed.is_empty() {
        return Err(("unparsable-output", "devtunnel port list returned no output"));
    }
    let rows = parse_json_rows(trimmed).unwrap_or_else(|| parse_text_rows(trimmed));
    if rows.is_empty() {
        return Err(("unparsable-output", "Unable to parse devtunnel port list output"));
    }
    let http_rows: Vec<&PortRow> = rows
        .iter()
        .filter(|row| {
            row.protocol
                .split(|c: char| c == ',' || is_js_whitespace(c))
                .any(|p| p.to_lowercase() == "http")
        })
        .collect();
    let mut ports: Vec<f64> = Vec::new();
    for row in &http_rows {
        if !ports.contains(&row.port) {
            ports.push(row.port);
        }
    }
    match ports.as_slice() {
        [] => Err(("zero-http-ports", "No HTTP ports are configured for this DevTunnel")),
        [port] => Ok((
            *port,
            http_rows.iter().find_map(|row| row.port_uri.clone().filter(|u| !u.is_empty())),
        )),
        _ => Err(("multiple-http-ports", "Multiple HTTP ports are configured for this DevTunnel")),
    }
}

fn valid_port(text: &str) -> Option<u32> {
    let port: u32 = text.parse().ok()?;
    (1..=65535).contains(&port).then_some(port)
}

/// The local port `devtunnel connect` forwards `host_port` to.
pub fn parse_forwarded_port(output: &str, host_port: f64) -> Option<u32> {
    if output.is_empty() || !is_integer(host_port) {
        return None;
    }
    for line in split_lines(output) {
        for (regex, local_group, host_group) in [(&*FORWARD_FROM, 1, 2), (&*FORWARD_TO, 2, 1)] {
            if let Some(found) = regex.find(line) {
                let host: f64 = line[found.group(host_group)?].parse().ok()?;
                if host == host_port {
                    if let Some(local) = valid_port(&line[found.group(local_group)?]) {
                        return Some(local);
                    }
                }
            }
        }
    }
    None
}

/// One-line summary of a failed `devtunnel` command.
pub fn classify_command_error(
    code: Option<&str>,
    message: &str,
    stdout: &str,
    stderr: &str,
) -> String {
    if code == Some("ENOENT") {
        return "devtunnel CLI is not installed or not on PATH".into();
    }
    let text = format!("{message}\n{stdout}\n{stderr}");
    if test(&AUTH_ERROR, &text) {
        return "devtunnel CLI is not authenticated".into();
    }
    let trimmed = js_trim(&text);
    if trimmed.is_empty() {
        "devtunnel command failed".into()
    } else {
        trimmed.to_string()
    }
}

/// Last non-blank stderr line, trimmed.
pub fn last_stderr_line(text: &str) -> Option<String> {
    split_lines(text).map(js_trim).filter(|line| !line.is_empty()).last().map(str::to_string)
}

/// A `devtunnel` failure no retry can fix without the user: the CLI is
/// missing or signed out, or the tunnel is gone or belongs to another account.
/// `message` is the summary [`classify_command_error`] gave.
pub fn is_permanent_devtunnel_error(message: &str) -> bool {
    message == "devtunnel CLI is not installed or not on PATH"
        || message == "devtunnel CLI is not authenticated"
        || test(&TUNNEL_GONE, message)
}

/// ssh output no retry can fix without the user changing keys or config.
pub fn is_permanent_ssh_error(text: &str) -> bool {
    test(&PERMANENT_SSH, text)
}

/// `45s` under a minute, else minutes with one decimal when not whole.
pub fn format_delay(ms: f64) -> String {
    if ms < 60_000.0 {
        return format!("{}s", (ms / 1000.0 + 0.5).floor());
    }
    let minutes = ms / 60_000.0;
    if is_integer(minutes) {
        format!("{minutes}m")
    } else {
        format!("{:.1}m", (minutes * 10.0 + 0.5).floor() / 10.0)
    }
}
