//! `@octokit/endpoint`'s `merge` + `parse`, plus `@octokit/auth-token`'s
//! header, for the route shapes CoC uses.
//!
//! Given the same route and parameters, [`prepare`] yields the method, URL,
//! headers and body Octokit would send:
//!
//! - `method`, `baseUrl`, `url`, `headers`, `request` and `mediaType` are
//!   options, never parameters. `headers` keys are lowercased and override the
//!   defaults.
//! - `{var}` path segments are RFC 6570 simple expansion (`encodeURIComponent`
//!   plus `!'()*`); literal parts keep `encodeURI` semantics.
//! - `GET`/`HEAD` append the remaining parameters as a query in caller order,
//!   each value `encodeURIComponent(String(value))`, except `q`, whose `+`
//!   separators stay literal.
//! - Other methods send the remaining parameters as a JSON body (or `data` as
//!   is) with `content-type: application/json; charset=utf-8`; `PATCH`/`PUT`
//!   without parameters send an empty body, which `fetch` labels
//!   `text/plain;charset=UTF-8`.

use super::endpoints::resolve_route;
use crate::transcripts::json::{write_js_number, Json};

/// What every request carries unless its parameters override it.
#[derive(Clone, Debug)]
pub struct RequestDefaults {
    /// `https://api.github.com`, or `https://<host>/api/v3` for Enterprise.
    pub base_url: String,
    pub user_agent: String,
    /// The access token. The `authorization` header is derived from it the way
    /// `@octokit/auth-token` does: `bearer` for a JWT, `token` otherwise.
    pub token: Option<String>,
}

pub const DEFAULT_BASE_URL: &str = "https://api.github.com";
pub const DEFAULT_ACCEPT: &str = "application/vnd.github.v3+json";
pub const JSON_CONTENT_TYPE: &str = "application/json; charset=utf-8";

impl Default for RequestDefaults {
    fn default() -> Self {
        Self {
            base_url: DEFAULT_BASE_URL.to_string(),
            user_agent: default_user_agent(),
            token: None,
        }
    }
}

/// `coc-native/<version>`: GitHub rejects requests without a user agent.
pub fn default_user_agent() -> String {
    format!("coc-native/{}", env!("CARGO_PKG_VERSION"))
}

/// One request, ready for the wire.
#[derive(Clone, Debug, PartialEq)]
pub struct PreparedRequest {
    pub method: String,
    pub url: String,
    /// Lowercase names, defaults first, in insertion order.
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
}

impl PreparedRequest {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
    }

    /// The copy a `RequestError` carries: the token after the scheme and
    /// `client_secret` / `access_token` query values are redacted.
    pub fn redacted(&self) -> PreparedRequest {
        let headers = self
            .headers
            .iter()
            .map(|(name, value)| {
                if name == "authorization" {
                    (name.clone(), redact_authorization(value))
                } else {
                    (name.clone(), value.clone())
                }
            })
            .collect();
        PreparedRequest {
            method: self.method.clone(),
            url: redact_query_secret(
                &redact_query_secret(&self.url, "client_secret"),
                "access_token",
            ),
            headers,
            body: self.body.clone(),
        }
    }
}

const OPTION_KEYS: &[&str] = &["method", "baseUrl", "url", "headers", "request", "mediaType"];

/// Build the request Octokit would send for `route` (`"pulls.list"`,
/// `"GET /repos/{owner}/{repo}/pulls/{pull_number}"`, or `"/graphql"`) and
/// `params` (an object, or `null` for none).
pub fn prepare(
    route: &str,
    params: &Json,
    defaults: &RequestDefaults,
) -> Result<PreparedRequest, String> {
    let (method, template) =
        resolve_route(route).ok_or_else(|| format!("unknown GitHub route `{route}`"))?;
    let entries: &[(String, Json)] = match params {
        Json::Obj(entries) => entries,
        Json::Null => &[],
        _ => return Err("GitHub request parameters must be an object".to_string()),
    };

    let mut headers: Vec<(String, String)> = vec![
        ("accept".to_string(), DEFAULT_ACCEPT.to_string()),
        ("user-agent".to_string(), defaults.user_agent.clone()),
    ];
    if let Some(Json::Obj(custom)) = params.get("headers") {
        for (name, value) in custom {
            set_header(&mut headers, &name.to_ascii_lowercase(), js_to_string(value));
        }
    }
    if let Some(token) = defaults.token.as_deref().filter(|t| !t.is_empty()) {
        set_header(&mut headers, "authorization", authorization_header(token));
    }

    // `:var` is Octokit's legacy spelling of `{var}`.
    let template = colon_vars_to_braces(&template);
    let parameters: Vec<&(String, Json)> =
        entries.iter().filter(|(key, _)| !OPTION_KEYS.contains(&key.as_str())).collect();
    let lookup = |name: &str| parameters.iter().rev().find(|(k, _)| k == name).map(|(_, v)| v);
    let (expanded, variable_names) = expand_template(&template, &lookup)?;
    let mut url = expanded;
    if !url.starts_with("http") {
        let base_url = match params.get("baseUrl") {
            Some(Json::Str(base)) => base.as_str(),
            _ => defaults.base_url.as_str(),
        };
        url = format!("{base_url}{url}");
    }

    let mut remaining: Vec<(String, Json)> = Vec::new();
    for (key, value) in parameters {
        if variable_names.iter().any(|name| name == key) {
            continue;
        }
        // A duplicate key keeps its first position and takes the last value,
        // as an object literal would.
        match remaining.iter_mut().find(|(k, _)| k == key) {
            Some(slot) => slot.1 = value.clone(),
            None => remaining.push((key.clone(), value.clone())),
        }
    }

    let mut body = None;
    if method == "GET" || method == "HEAD" {
        url = add_query_parameters(&url, &remaining);
    } else if let Some((_, data)) = remaining.iter().find(|(k, _)| k == "data") {
        body = Some(match data {
            Json::Obj(_) | Json::Arr(_) => data.stringify(),
            other => js_to_string(other),
        });
    } else if !remaining.is_empty() {
        body = Some(Json::Obj(remaining).stringify());
    }
    if body.is_some() && !headers.iter().any(|(n, _)| n == "content-type") {
        headers.push(("content-type".to_string(), JSON_CONTENT_TYPE.to_string()));
    }
    if body.is_none() && (method == "PATCH" || method == "PUT") {
        body = Some(String::new());
        // `fetch` labels a string body without a content type this way.
        headers.push(("content-type".to_string(), "text/plain;charset=UTF-8".to_string()));
    }

    Ok(PreparedRequest { method, url, headers, body })
}

fn set_header(headers: &mut Vec<(String, String)>, name: &str, value: String) {
    match headers.iter_mut().find(|(n, _)| n == name) {
        Some(slot) => slot.1 = value,
        None => headers.push((name.to_string(), value)),
    }
}

/// `@octokit/auth-token`'s `withAuthorizationPrefix`.
pub fn authorization_header(token: &str) -> String {
    if token.split('.').count() == 3 {
        format!("bearer {token}")
    } else {
        format!("token {token}")
    }
}

/// `authorization.replace(/(?<! ) .*$/, " [REDACTED]")`: everything from the
/// first space that is not preceded by another space.
fn redact_authorization(value: &str) -> String {
    let bytes = value.as_bytes();
    for (index, byte) in bytes.iter().enumerate() {
        if *byte == b' ' && (index == 0 || bytes[index - 1] != b' ') {
            return format!("{} [REDACTED]", &value[..index]);
        }
    }
    value.to_string()
}

/// `url.replace(/\b<name>=\w+/g, "<name>=[REDACTED]")`.
fn redact_query_secret(url: &str, name: &str) -> String {
    let is_word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    let bytes = url.as_bytes();
    let needle = format!("{name}=");
    let mut out = String::with_capacity(url.len());
    let mut copied = 0;
    let mut from = 0;
    while let Some(found) = url[from..].find(&needle) {
        let position = from + found;
        let value_start = position + needle.len();
        let value_len = bytes[value_start..].iter().take_while(|b| is_word(**b)).count();
        let boundary = position == 0 || !is_word(bytes[position - 1]);
        if boundary && value_len > 0 {
            out.push_str(&url[copied..value_start]);
            out.push_str("[REDACTED]");
            copied = value_start + value_len;
        }
        from = value_start + value_len;
        if from >= url.len() {
            break;
        }
    }
    out.push_str(&url[copied..]);
    out
}

fn colon_vars_to_braces(template: &str) -> String {
    // `/:([a-z]\w+)/g` -> `{$1}`
    let bytes = template.as_bytes();
    let mut out = String::with_capacity(template.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b':' {
            let start = index + 1;
            if start < bytes.len() && bytes[start].is_ascii_lowercase() {
                let len = bytes[start + 1..]
                    .iter()
                    .take_while(|b| b.is_ascii_alphanumeric() || **b == b'_')
                    .count();
                if len >= 1 {
                    out.push('{');
                    out.push_str(&template[start..start + 1 + len]);
                    out.push('}');
                    index = start + 1 + len;
                    continue;
                }
            }
        }
        let ch = template[index..].chars().next().expect("index is on a char boundary");
        out.push(ch);
        index += ch.len_utf8();
    }
    out
}

/// RFC 6570 simple expansion of `{name}` and `{a,b}`; literals keep
/// `encodeURI` semantics. Returns the URL and every variable name.
fn expand_template<'a>(
    template: &str,
    lookup: &dyn Fn(&str) -> Option<&'a Json>,
) -> Result<(String, Vec<String>), String> {
    let mut out = String::with_capacity(template.len());
    let mut names = Vec::new();
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        out.push_str(&encode_reserved(&rest[..open]));
        let after = &rest[open + 1..];
        let close =
            after.find('}').ok_or_else(|| format!("unterminated `{{` in route `{template}`"))?;
        let expression = &after[..close];
        if expression.starts_with(['+', '#', '.', '/', ';', '?', '&']) {
            return Err(format!("route operator `{expression}` is not supported"));
        }
        let mut values = Vec::new();
        for name in expression.split(',') {
            let name = name.trim_end_matches('*');
            names.push(name.to_string());
            match lookup(name) {
                None | Some(Json::Null) => {}
                Some(Json::Arr(items)) => {
                    let joined: Vec<String> = items
                        .iter()
                        .filter(|item| !matches!(item, Json::Null))
                        .map(|item| encode_unreserved(&js_to_string(item)))
                        .collect();
                    values.push(joined.join(","));
                }
                Some(Json::Obj(entries)) => {
                    let mut pairs = Vec::new();
                    for (key, value) in entries {
                        if !matches!(value, Json::Null) {
                            pairs.push(encode_unreserved(key));
                            pairs.push(encode_unreserved(&js_to_string(value)));
                        }
                    }
                    values.push(pairs.join(","));
                }
                Some(value) => values.push(encode_unreserved(&js_to_string(value))),
            }
        }
        out.push_str(&values.join(","));
        rest = &after[close + 1..];
    }
    out.push_str(&encode_reserved(rest));
    Ok((out, names))
}

/// `@octokit/endpoint`'s `addQueryParameters`.
fn add_query_parameters(url: &str, parameters: &[(String, Json)]) -> String {
    if parameters.is_empty() {
        return url.to_string();
    }
    let separator = if url.contains('?') { '&' } else { '?' };
    let pairs: Vec<String> = parameters
        .iter()
        .map(|(name, value)| {
            if name == "q" {
                let q = js_to_string(value);
                let parts: Vec<String> = q.split('+').map(encode_uri_component).collect();
                format!("q={}", parts.join("+"))
            } else {
                format!("{name}={}", encode_uri_component(&js_to_string(value)))
            }
        })
        .collect();
    format!("{url}{separator}{}", pairs.join("&"))
}

/// `String(value)` for a JSON value.
pub fn js_to_string(value: &Json) -> String {
    match value {
        Json::Null => "null".to_string(),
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
        // `Array.prototype.toString`: `null` and `undefined` items print empty.
        Json::Arr(items) => items
            .iter()
            .map(|item| if matches!(item, Json::Null) { String::new() } else { js_to_string(item) })
            .collect::<Vec<_>>()
            .join(","),
        Json::Obj(_) => "[object Object]".to_string(),
    }
}

fn percent_encode(value: &str, keep: impl Fn(u8) -> bool) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if keep(byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// `encodeURIComponent`.
pub fn encode_uri_component(value: &str) -> String {
    percent_encode(value, |b| b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b))
}

/// RFC 6570 unreserved: `encodeURIComponent` that also escapes `!'()*`.
pub fn encode_unreserved(value: &str) -> String {
    percent_encode(value, |b| b.is_ascii_alphanumeric() || b"-_.~".contains(&b))
}

/// `encodeURI` keeping `[` and `]` and existing `%XX` escapes.
fn encode_reserved(value: &str) -> String {
    let keep = |b: u8| b.is_ascii_alphanumeric() || b";,/?:@&=+$-_.!~*'()#[]".contains(&b);
    let bytes = value.as_bytes();
    let mut out = String::with_capacity(value.len());
    let mut index = 0;
    let mut start = 0;
    while index < bytes.len() {
        if bytes[index] == b'%'
            && index + 2 < bytes.len()
            && bytes[index + 1].is_ascii_hexdigit()
            && bytes[index + 2].is_ascii_hexdigit()
        {
            out.push_str(&percent_encode(&value[start..index], keep));
            out.push_str(&value[index..index + 3]);
            index += 3;
            start = index;
        } else {
            index += 1;
        }
    }
    out.push_str(&percent_encode(&value[start..], keep));
    out
}
