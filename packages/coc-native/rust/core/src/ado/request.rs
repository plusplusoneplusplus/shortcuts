//! `VsoClient` and the URL handling of `azure-devops-node-api` and
//! typed-rest-client, so a call with the same parameters and the same server
//! location data produces the same URL, `Accept` header and body:
//!
//! - [`negotiate_api_version`] is `VsoClient.autoNegotiateApiVersion`.
//! - [`replace_route_values`] is `VsoClient.replaceRouteValues`, including
//!   `{*wildcard}` names, `{{`/`}}` escapes and dropped empty segments.
//! - [`query_string`] is `VsoClient.queryParamsToString`: nested objects as
//!   `a.b=`, arrays joined with `,`, keys and values `encodeURIComponent`ed.
//! - [`resolve_url`] is `url.resolve(baseUrl, path.join(basePath, relative))`,
//!   with `path.join`'s normalization and legacy `url.parse` auto-escaping.
//! - [`pretty_json`] is `JSON.stringify(body, null, 2)`, typed-rest-client's
//!   request body.

use crate::github::request::{encode_uri_component, js_to_string};
use crate::transcripts::json::{write_js_number, write_js_string, Json};

/// JavaScript truthiness of a JSON value (`undefined` is `None`).
pub fn truthy(value: Option<&Json>) -> bool {
    match value {
        None | Some(Json::Null) => false,
        Some(Json::Bool(b)) => *b,
        Some(Json::Num(n)) => *n != 0.0 && !n.is_nan(),
        Some(Json::Str(s)) => !s.is_empty(),
        Some(Json::Arr(_)) | Some(Json::Obj(_)) => true,
    }
}

/// `+value` (unary plus) for a JSON value; `undefined` is `None`.
pub fn js_to_number(value: Option<&Json>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Json::Null) => 0.0,
        Some(Json::Bool(b)) => f64::from(u8::from(*b)),
        Some(Json::Num(n)) => *n,
        Some(Json::Str(s)) => string_to_number(s),
        Some(Json::Arr(items)) => match items.as_slice() {
            [] => 0.0,
            [only] => string_to_number(&js_to_string(only)),
            _ => f64::NAN,
        },
        Some(Json::Obj(_)) => f64::NAN,
    }
}

/// `Number(string)` for the decimal forms version strings use.
fn string_to_number(value: &str) -> f64 {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return 0.0;
    }
    let valid = trimmed.bytes().all(|b| b.is_ascii_digit() || b"+-.eE".contains(&b));
    if valid {
        trimmed.parse::<f64>().unwrap_or(f64::NAN)
    } else {
        f64::NAN
    }
}

/// `String(value)`, with `undefined` for a missing value.
fn js_string(value: Option<&Json>) -> String {
    value.map(js_to_string).unwrap_or_else(|| "undefined".to_string())
}

/// `===` between two JSON values (`undefined` is `None`).
fn strict_equals(left: Option<&Json>, right: Option<&Json>) -> bool {
    match (left, right) {
        (None, None) => true,
        (Some(Json::Null), Some(Json::Null)) => true,
        (Some(Json::Bool(a)), Some(Json::Bool(b))) => a == b,
        (Some(Json::Num(a)), Some(Json::Num(b))) => a == b,
        (Some(Json::Str(a)), Some(Json::Str(b))) => a == b,
        _ => false,
    }
}

/// The first match of `(\d+(\.\d+)?)(-preview(\.(\d+))?)?`.
struct RequestedVersion {
    version: String,
    preview: bool,
    resource: Option<String>,
}

fn parse_requested(requested: &str) -> Option<RequestedVersion> {
    let bytes = requested.as_bytes();
    let start = bytes.iter().position(u8::is_ascii_digit)?;
    let digits = |from: usize| bytes[from..].iter().take_while(|b| b.is_ascii_digit()).count();
    let mut end = start + digits(start);
    if bytes.get(end) == Some(&b'.') && digits(end + 1) > 0 {
        end += 1 + digits(end + 1);
    }
    let version = requested[start..end].to_string();
    let rest = &requested[end..];
    let Some(after) = rest.strip_prefix("-preview") else {
        return Some(RequestedVersion { version, preview: false, resource: None });
    };
    let resource = after.strip_prefix('.').and_then(|tail| {
        let count = tail.bytes().take_while(u8::is_ascii_digit).count();
        (count > 0).then(|| tail[..count].to_string())
    });
    Some(RequestedVersion { version, preview: true, resource })
}

/// `autoNegotiateApiVersion(location, requestedVersion)`. The result is what
/// follows `;api-version=`; `None` when the SDK would send no version.
pub fn negotiate_api_version(location: &Json, requested: &str) -> Option<String> {
    let released = js_to_number(location.get("releasedVersion"));
    let max = js_to_number(location.get("maxVersion"));
    let location_resource = js_to_number(location.get("resourceVersion"));
    let mut api_version = f64::NAN;
    let mut api_version_string = "undefined".to_string();
    if !requested.is_empty() {
        if let Some(parsed) = parse_requested(requested) {
            api_version = string_to_number(&parsed.version);
            api_version_string = parsed.version.clone();
            // `+"0"` is 0, which the SDK's truthiness checks treat as absent.
            let resource = parsed.resource.as_deref().map(string_to_number).filter(|r| *r != 0.0);
            let accepted = api_version <= released
                || (resource.is_none() && api_version <= max && parsed.preview)
                || resource.is_some_and(|r| api_version <= max && r <= location_resource);
            if accepted {
                return Some(requested.to_string());
            }
        }
    }
    let negotiated = if api_version < max {
        format!("{api_version_string}-preview")
    } else if strict_equals(location.get("maxVersion"), location.get("releasedVersion")) {
        // `createAcceptHeader` drops a falsy version.
        if !truthy(location.get("maxVersion")) {
            return None;
        }
        js_string(location.get("maxVersion"))
    } else {
        format!(
            "{}-preview.{}",
            js_string(location.get("maxVersion")),
            js_string(location.get("resourceVersion"))
        )
    };
    Some(negotiated)
}

/// `replaceRouteValues(routeTemplate, routeValues)`.
pub fn replace_route_values(template: &str, values: &[(String, Json)]) -> String {
    let lookup = |name: &str| values.iter().rev().find(|(k, _)| k == name).map(|(_, v)| v);
    let value_for = |name: &str| -> Option<String> {
        if let Some(value) = lookup(name).filter(|v| truthy(Some(v))) {
            return Some(encode_uri_component(&js_to_string(value)));
        }
        let stripped: String = name.chars().filter(char::is_ascii_alphanumeric).collect();
        lookup(&stripped)
            .filter(|v| truthy(Some(v)))
            .map(|value| encode_uri_component(&js_to_string(value)))
    };
    let chars: Vec<char> = template.chars().collect();
    let mut result = String::new();
    let mut part = String::new();
    let mut param = String::new();
    let mut inside = false;
    let mut index = 0;
    while index < chars.len() {
        let c = chars[index];
        if inside {
            if c == '}' {
                inside = false;
                if let Some(value) = value_for(&param) {
                    part.push_str(&value);
                }
                param.clear();
            } else {
                param.push(c);
            }
        } else if c == '/' {
            if !part.is_empty() {
                if !result.is_empty() {
                    result.push('/');
                }
                result.push_str(&part);
                part.clear();
            }
        } else if c == '{' {
            if chars.get(index + 1) == Some(&'{') {
                part.push(c);
                index += 1;
            } else {
                inside = true;
            }
        } else if c == '}' {
            part.push(c);
            if chars.get(index + 1) == Some(&'}') {
                index += 1;
            }
        } else {
            part.push(c);
        }
        index += 1;
    }
    if !part.is_empty() {
        if !result.is_empty() {
            result.push('/');
        }
        result.push_str(&part);
    }
    result
}

fn strip_trailing_dot(prefix: &str) -> &str {
    prefix.strip_suffix('.').unwrap_or(prefix)
}

/// `queryParamsToStringHelper(queryParams, prefix)`. Dates arrive as their
/// `toUTCString()` text, which the TypeScript side substitutes.
fn query_helper(value: &Json, prefix: &str, out: &mut String) {
    match value {
        Json::Null => {}
        Json::Str(text) if text.is_empty() => {}
        Json::Arr(items) if items.is_empty() => {}
        Json::Arr(items) => {
            let joined: Vec<String> = items.iter().map(js_to_string).collect();
            out.push_str(strip_trailing_dot(prefix));
            out.push('=');
            out.push_str(&encode_uri_component(&joined.join(",")));
            out.push('&');
        }
        _ => {
            let start = out.len();
            if let Json::Obj(entries) = value {
                for (key, item) in entries {
                    let nested = format!("{prefix}{}.", encode_uri_component(key));
                    query_helper(item, &nested, out);
                }
            }
            if out.len() == start && !prefix.is_empty() {
                out.push_str(strip_trailing_dot(prefix));
                out.push('=');
                out.push_str(&encode_uri_component(&js_to_string(value)));
                out.push('&');
            }
        }
    }
}

/// `queryParamsToString(queryParams)`: `?a=1&b=2`, or `""` when nothing is set.
pub fn query_string(params: &Json) -> String {
    let mut out = String::from("?");
    query_helper(params, "", &mut out);
    out.pop();
    out
}

/// `url.parse(baseUrl).pathname`: `/` when the URL has no path.
pub fn base_path(base_url: &str) -> String {
    let after_scheme = base_url.find("//").map(|i| i + 2).unwrap_or(0);
    let rest = &base_url[after_scheme..];
    let Some(slash) = rest.find('/') else {
        return "/".to_string();
    };
    let path = &rest[slash..];
    let end = path.find(['?', '#']).unwrap_or(path.len());
    path[..end].to_string()
}

/// `scheme://host[:port]` of `baseUrl`, host lowercased as `url.parse` does.
fn origin(base_url: &str) -> String {
    let after_scheme = base_url.find("//").map(|i| i + 2).unwrap_or(0);
    let rest = &base_url[after_scheme..];
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..end];
    let host = match authority.rfind('@') {
        Some(at) => &authority[at + 1..],
        None => authority,
    };
    format!("{}{}", base_url[..after_scheme].to_ascii_lowercase(), host.to_ascii_lowercase())
}

/// POSIX `path.join(base, relative)`.
pub fn path_join(base: &str, relative: &str) -> String {
    let joined = match (base.is_empty(), relative.is_empty()) {
        (true, true) => return ".".to_string(),
        (true, false) => relative.to_string(),
        (false, true) => base.to_string(),
        (false, false) => format!("{base}/{relative}"),
    };
    let absolute = joined.starts_with('/');
    let trailing = joined.ends_with('/');
    let mut segments: Vec<&str> = Vec::new();
    for segment in joined.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                if segments.last().is_some_and(|s| *s != "..") {
                    segments.pop();
                } else if !absolute {
                    segments.push("..");
                }
            }
            other => segments.push(other),
        }
    }
    let mut out = segments.join("/");
    if out.is_empty() && !absolute {
        out.push('.');
    }
    if trailing && !out.is_empty() {
        out.push('/');
    }
    if absolute {
        out.insert(0, '/');
    }
    out
}

/// The characters legacy `url.parse` escapes in a path and query.
fn auto_escape(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        match c {
            '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '"' | '\'' | '<' | '>' | '\\'
            | '^' | '`' | '{' | '|' | '}' => out.push_str(&format!("%{:02X}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

/// `url.resolve(baseUrl, path.join(basePath, relative))`.
pub fn resolve_url(base_url: &str, relative: &str) -> String {
    let joined = path_join(&base_path(base_url), relative);
    let path = if joined.starts_with('/') { joined } else { format!("/{joined}") };
    format!("{}{}", origin(base_url), auto_escape(&path))
}

/// `getRequestUrl(routeTemplate, area, resource, routeValues, queryParams)`.
pub fn request_url(
    base_url: &str,
    location: &Json,
    route_values: &[(String, Json)],
    query: Option<&Json>,
) -> String {
    let mut values = route_values.to_vec();
    for key in ["area", "resource"] {
        let current = values.iter().rev().find(|(k, _)| k == key).map(|(_, v)| v);
        if !truthy(current) {
            let source = if key == "area" { "area" } else { "resourceName" };
            values.push((key.to_string(), location.get(source).cloned().unwrap_or(Json::Null)));
        }
    }
    let template = location.get("routeTemplate").map(js_to_string).unwrap_or_default();
    let mut relative = replace_route_values(&template, &values);
    if let Some(query) = query {
        relative.push_str(&query_string(query));
    }
    resolve_url(base_url, &relative)
}

/// `JSON.stringify(value, null, 2)`.
pub fn pretty_json(value: &Json) -> String {
    let mut out = String::new();
    write_pretty(value, 0, &mut out);
    out
}

fn write_pretty(value: &Json, depth: usize, out: &mut String) {
    let indent = |out: &mut String, depth: usize| {
        out.push('\n');
        out.push_str(&"  ".repeat(depth));
    };
    match value {
        Json::Arr(items) if !items.is_empty() => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                indent(out, depth + 1);
                write_pretty(item, depth + 1, out);
            }
            indent(out, depth);
            out.push(']');
        }
        Json::Obj(entries) if !entries.is_empty() => {
            out.push('{');
            for (index, (key, item)) in entries.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                indent(out, depth + 1);
                write_js_string(out, key);
                out.push_str(": ");
                write_pretty(item, depth + 1, out);
            }
            indent(out, depth);
            out.push('}');
        }
        Json::Num(n) => write_js_number(out, *n),
        other => other.write(out),
    }
}
