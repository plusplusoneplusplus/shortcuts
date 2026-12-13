//! Pieces every provider store shares: the Claude/Codex entry key, status
//! from one credential, the best of several credentials, and JSON files read
//! and rewritten the way `JSON.parse` / `JSON.stringify` handle them.

use std::fs;
use std::io::{self, Write};
use std::path::Path;

use sha2::{Digest, Sha256};

use crate::transcripts::js_trim;
use crate::transcripts::json::{write_js_number, write_js_string, Json};

/// Tokens this close to expiry are reported as expired (matches the Copilot reader).
const EXPIRY_SKEW_MS: f64 = 60_000.0;

/// `Number.MAX_SAFE_INTEGER`: an unknown expiry sorts as the latest.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// Auth status for one MCP server, as `McpServerAuthStatus` spells it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuthStatus {
    Authenticated,
    Expired,
    NotRequired,
    Unknown,
}

impl AuthStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            AuthStatus::Authenticated => "authenticated",
            AuthStatus::Expired => "expired",
            AuthStatus::NotRequired => "not-required",
            AuthStatus::Unknown => "unknown",
        }
    }
}

/// `McpServerAuthInfo`: `expires_at` is in wall-clock seconds.
#[derive(Clone, Debug, PartialEq)]
pub struct AuthInfo {
    pub status: AuthStatus,
    pub expires_at: Option<f64>,
    pub has_refresh_token: Option<bool>,
}

impl AuthInfo {
    pub fn of(status: AuthStatus) -> Self {
        AuthInfo { status, expires_at: None, has_refresh_token: None }
    }
}

/// Status plus the access token when it is still valid.
#[derive(Clone, Debug, PartialEq)]
pub struct CachedAuth {
    pub info: AuthInfo,
    pub access_token: Option<String>,
}

impl CachedAuth {
    pub fn of(status: AuthStatus) -> Self {
        CachedAuth { info: AuthInfo::of(status), access_token: None }
    }
}

/// One stored credential, normalised across providers. `expires_at_ms` is
/// the raw stored value (`None` when the field is absent), so the comparisons
/// below can coerce it the way JavaScript did.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct TokenCandidate {
    pub access_token: Option<String>,
    pub refresh_token: Option<String>,
    pub expires_at_ms: Option<Json>,
}

impl TokenCandidate {
    /// Fields read off any JSON value, `undefined` for a non-object.
    pub(crate) fn from_fields(
        value: Option<&Json>,
        access: &str,
        refresh: &str,
        expires: &str,
    ) -> Self {
        let field = |key: &str| value.and_then(|v| v.get(key));
        TokenCandidate {
            access_token: field(access).and_then(Json::as_str).map(str::to_owned),
            refresh_token: field(refresh).and_then(Json::as_str).map(str::to_owned),
            expires_at_ms: field(expires).cloned(),
        }
    }

    fn has_access_token(&self) -> bool {
        self.access_token.as_deref().is_some_and(|t| !t.is_empty())
    }
}

/// The entry key Claude Code and Codex share: `<name>|<first 16 hex of
/// sha256(JSON {type, url, headers})>`. Headers are in `Object.entries`
/// order, which is the order `JSON.stringify` writes them in.
pub fn mcp_server_store_key(
    name: &str,
    kind: &str,
    url: &str,
    headers: &[(String, String)],
) -> String {
    let mut payload = String::from("{\"type\":");
    write_js_string(&mut payload, kind);
    payload.push_str(",\"url\":");
    write_js_string(&mut payload, url);
    payload.push_str(",\"headers\":{");
    for (index, (key, value)) in headers.iter().enumerate() {
        if index > 0 {
            payload.push(',');
        }
        write_js_string(&mut payload, key);
        payload.push(':');
        write_js_string(&mut payload, value);
    }
    payload.push_str("}}");
    let digest = Sha256::digest(payload.as_bytes());
    let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    format!("{name}|{}", &hex[..16])
}

/// `!transport || transport === 'http' || transport === 'sse'`.
pub(crate) fn is_remote_transport(transport: Option<&str>) -> bool {
    matches!(transport, None | Some("") | Some("http") | Some("sse"))
}

/// Status for one stored credential whose expiry is in epoch milliseconds.
pub fn auth_info_from_token(token: Option<&TokenCandidate>, now_ms: f64) -> CachedAuth {
    let Some(token) = token.filter(|t| t.has_access_token()) else {
        return CachedAuth::of(AuthStatus::Unknown);
    };
    let has_refresh_token = token.refresh_token.as_deref().is_some_and(|t| !t.is_empty());
    let expires_at = match &token.expires_at_ms {
        Some(Json::Num(ms)) => Some((ms / 1000.0).floor()),
        _ => None,
    };
    let expired = token
        .expires_at_ms
        .as_ref()
        .is_some_and(|value| js_to_number(value) <= now_ms + EXPIRY_SKEW_MS);
    if expired {
        return CachedAuth {
            info: AuthInfo {
                status: AuthStatus::Expired,
                expires_at,
                has_refresh_token: Some(has_refresh_token),
            },
            access_token: None,
        };
    }
    CachedAuth {
        info: AuthInfo {
            status: AuthStatus::Authenticated,
            expires_at,
            has_refresh_token: Some(has_refresh_token),
        },
        access_token: token.access_token.clone(),
    }
}

/// Of several candidate credentials, prefer one with a token, then the latest
/// expiry (an unknown expiry counts as latest); ties keep the first.
pub fn pick_best(candidates: Vec<TokenCandidate>) -> Option<TokenCandidate> {
    let expiry = |c: &TokenCandidate| match &c.expires_at_ms {
        None | Some(Json::Null) => MAX_SAFE_INTEGER,
        Some(value) => js_to_number(value),
    };
    let mut best: Option<TokenCandidate> = None;
    for candidate in candidates {
        let better = match &best {
            None => true,
            Some(current) => {
                let by_token =
                    candidate.has_access_token() as i8 - current.has_access_token() as i8;
                // `b - a` in the comparator: NaN compares as a tie, as V8's sort does.
                by_token > 0 || (by_token == 0 && expiry(&candidate) > expiry(current))
            }
        };
        if better {
            best = Some(candidate);
        }
    }
    best
}

/// `readJsonObject`: the file parsed as a non-array object, else `None`.
pub fn read_json_object(file: &Path) -> Option<Json> {
    let bytes = fs::read(file).ok()?;
    Json::parse(&String::from_utf8_lossy(&bytes)).filter(Json::is_object)
}

/// Replace a credentials file atomically, keeping it private to the user:
/// `JSON.stringify(value)` into `.<name>.<pid>.tmp` beside it (mode 0600 when
/// created), then rename over the target.
pub fn write_json_object(file: &Path, value: &Json) -> io::Result<()> {
    let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = file
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(format!(".{name}.{}.tmp", std::process::id()));
    let text = js_stringify(value);
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut handle = options.open(&tmp)?;
    handle.write_all(text.as_bytes())?;
    drop(handle);
    fs::rename(&tmp, file)
}

/// `JSON.stringify` of a value `JSON.parse` produced: integer-like keys move
/// to the front in ascending order, as V8 enumerates them.
pub(crate) fn js_stringify(value: &Json) -> String {
    let mut out = String::new();
    write_js_ordered(value, &mut out);
    out
}

fn write_js_ordered(value: &Json, out: &mut String) {
    match value {
        Json::Arr(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_js_ordered(item, out);
            }
            out.push(']');
        }
        Json::Obj(entries) => {
            let mut indexed: Vec<(u32, &(String, Json))> =
                entries.iter().filter_map(|e| array_index(&e.0).map(|i| (i, e))).collect();
            indexed.sort_by_key(|(i, _)| *i);
            let named = entries.iter().filter(|e| array_index(&e.0).is_none());
            out.push('{');
            for (index, (key, item)) in indexed.into_iter().map(|(_, e)| e).chain(named).enumerate()
            {
                if index > 0 {
                    out.push(',');
                }
                write_js_string(out, key);
                out.push(':');
                write_js_ordered(item, out);
            }
            out.push('}');
        }
        other => other.write(out),
    }
}

/// A canonical array index (`0` .. `2^32 - 2`), which V8 orders first.
fn array_index(key: &str) -> Option<u32> {
    if key.is_empty() || (key.len() > 1 && key.starts_with('0')) {
        return None;
    }
    if !key.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    key.parse::<u32>().ok().filter(|i| *i != u32::MAX)
}

/// JavaScript truthiness of a present value.
pub(crate) fn js_truthy(value: &Json) -> bool {
    match value {
        Json::Null => false,
        Json::Bool(b) => *b,
        Json::Num(n) => *n != 0.0 && !n.is_nan(),
        Json::Str(s) => !s.is_empty(),
        Json::Arr(_) | Json::Obj(_) => true,
    }
}

/// `ToNumber`, for the relational comparisons the TypeScript made on stored expiries.
pub(crate) fn js_to_number(value: &Json) -> f64 {
    match value {
        Json::Null => 0.0,
        Json::Bool(b) => f64::from(u8::from(*b)),
        Json::Num(n) => *n,
        Json::Str(s) => string_to_number(s),
        Json::Arr(_) => string_to_number(&js_to_string(value)),
        Json::Obj(_) => f64::NAN,
    }
}

fn js_to_string(value: &Json) -> String {
    match value {
        Json::Null => String::new(),
        Json::Bool(b) => b.to_string(),
        Json::Num(n) => {
            let mut out = String::new();
            if n.is_nan() {
                out.push_str("NaN");
            } else if n.is_infinite() {
                out.push_str(if *n > 0.0 { "Infinity" } else { "-Infinity" });
            } else {
                write_js_number(&mut out, *n);
            }
            out
        }
        Json::Str(s) => s.clone(),
        Json::Arr(items) => items
            .iter()
            .map(|item| if matches!(item, Json::Null) { String::new() } else { js_to_string(item) })
            .collect::<Vec<_>>()
            .join(","),
        Json::Obj(_) => "[object Object]".to_owned(),
    }
}

fn string_to_number(text: &str) -> f64 {
    let text = js_trim(text);
    if text.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(digits) = text.strip_prefix(prefix) {
            return match u128::from_str_radix(digits, radix) {
                Ok(v) if !digits.starts_with('+') => v as f64,
                _ => f64::NAN,
            };
        }
    }
    match text {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    if !text.bytes().all(|b| b.is_ascii_digit() || matches!(b, b'.' | b'e' | b'E' | b'+' | b'-')) {
        return f64::NAN;
    }
    text.parse::<f64>().unwrap_or(f64::NAN)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coerces_like_javascript() {
        let n = |text: &str| js_to_number(&Json::parse(text).unwrap());
        assert_eq!(n("null"), 0.0);
        assert_eq!(n("true"), 1.0);
        assert_eq!(n("\" 12 \""), 12.0);
        assert_eq!(n("\"\""), 0.0);
        assert_eq!(n("\"0x10\""), 16.0);
        assert!(n("\"inf\"").is_nan());
        assert!(n("\"12abc\"").is_nan());
        assert_eq!(n("[]"), 0.0);
        assert_eq!(n("[\"7\"]"), 7.0);
        assert!(n("[1,2]").is_nan());
        assert!(n("{}").is_nan());
    }

    #[test]
    fn stringify_moves_integer_keys_first() {
        let value = Json::parse(r#"{"b":1,"10":2,"a":{"2":true,"1":null},"01":3,"1":4}"#).unwrap();
        assert_eq!(js_stringify(&value), r#"{"1":4,"10":2,"b":1,"a":{"1":null,"2":true},"01":3}"#);
    }
}
