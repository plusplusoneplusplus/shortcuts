//! The value rules of a group file's fields: ids, names, paths, URLs, model
//! choices, sandbox setup and notification switches. The `parse_*` functions
//! read stored or caller JSON tolerantly; junk reads as absent.

use std::sync::LazyLock;

use regress::Regex;

use super::GroupError;
use crate::devtunnel::js::{utf16_len, utf16_prefix};
use crate::forge_utils::js_trim;
use crate::ralph::json::Js;

/// Prefix of every group workspace id.
pub const GROUP_ID_PREFIX: &str = "group-";
/// Longest per-member description accepted on write.
pub const DESCRIPTION_MAX: usize = 280;
/// Longest project instructions accepted on write.
pub const INSTRUCTIONS_MAX: usize = 16_000;
/// Longest project name accepted, in code points.
pub const NAME_MAX: usize = 100;
/// Most files a project can pin.
pub const PINNED_FILES_MAX: usize = 50;
/// Most pinned threads a project keeps.
pub const PINNED_THREADS_MAX: usize = 500;
/// The id slug is a folder name, so it stays short.
const SLUG_MAX: usize = 48;
const BRANCH_MAX: usize = 200;

/// `/^group-[a-z0-9][a-z0-9-]*$/`.
pub fn is_group_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix(GROUP_ID_PREFIX) else { return false };
    let slug = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    rest.bytes().next().is_some_and(slug) && rest.bytes().all(|b| slug(b) || b == b'-')
}

/// `/^env_[0-9a-f]{6,64}$/`.
pub fn is_environment_id(value: &str) -> bool {
    value.strip_prefix("env_").is_some_and(|hex| {
        (6..=64).contains(&hex.len())
            && hex.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

/// Icon and color keys: `/^[a-z][a-z0-9-]{0,31}$/`.
pub fn is_appearance_key(value: &str) -> bool {
    value.len() <= 32
        && value.bytes().next().is_some_and(|b| b.is_ascii_lowercase())
        && value.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// A branch name git accepts as a ref and cannot read as an option.
pub fn is_safe_branch_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= BRANCH_MAX
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || b"._/-".contains(&b))
        && !value.starts_with('-')
        && !value.contains("..")
        && !value.starts_with('/')
        && !value.ends_with('/')
        && !value.ends_with(".lock")
}

/// `/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,99}$/`.
fn is_model_value(value: &str) -> bool {
    value.len() <= 100
        && value.bytes().next().is_some_and(|b| b.is_ascii_alphanumeric())
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:/@+-".contains(&b))
}

/// The folder-safe slug of a project name; `repo-group` when nothing is left.
pub fn slugify(name: &str) -> String {
    let mut slug = String::new();
    for c in name.to_lowercase().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            slug.push(c);
        } else if !slug.is_empty() && !slug.ends_with('-') {
            slug.push('-');
        }
    }
    slug.truncate(SLUG_MAX);
    let slug = slug.trim_end_matches('-');
    if slug.is_empty() {
        "repo-group".into()
    } else {
        slug.into()
    }
}

/// The trimmed project name; empty and over-long names are refused.
pub fn normalize_name(name: &str) -> Result<String, GroupError> {
    let trimmed = js_trim(name);
    if trimmed.is_empty() {
        return GroupError::invalid("Project name must not be empty");
    }
    if trimmed.chars().count() > NAME_MAX {
        return GroupError::invalid(format!("Project name must be at most {NAME_MAX} characters"));
    }
    Ok(trimmed.to_owned())
}

/// `Date.parse(value)` for ISO dates and date-times (a date-time without an
/// offset is local time); NaN for anything else.
pub fn date_parse(value: &str) -> f64 {
    if let Some(ms) = crate::providers::util::millis(value) {
        return ms as f64;
    }
    if let Ok(date) = value.parse::<jiff::civil::Date>() {
        if value.len() == 10 {
            return date
                .to_zoned(jiff::tz::TimeZone::UTC)
                .map_or(f64::NAN, |z| z.timestamp().as_millisecond() as f64);
        }
    }
    value
        .parse::<jiff::civil::DateTime>()
        .ok()
        .filter(|_| value.contains('T'))
        .and_then(|dt| dt.to_zoned(jiff::tz::TimeZone::system()).ok())
        .map_or(f64::NAN, |z| z.timestamp().as_millisecond() as f64)
}

/// A stored project file path: forward slashes, no empty, `.` or `..`
/// segments. `None` when it is not a plain relative path.
pub fn normalize_file_path(value: &str) -> Option<String> {
    if value.contains('\0') {
        return None;
    }
    let forward = value.replace('\\', "/");
    let parts: Vec<&str> = forward.split('/').filter(|p| !p.is_empty() && *p != ".").collect();
    let drive = |p: &str| p.len() == 2 && p.ends_with(':') && p.as_bytes()[0].is_ascii_alphabetic();
    if parts.is_empty() || parts.contains(&"..") || drive(parts[0]) {
        return None;
    }
    Some(parts.join("/"))
}

static URL_WITH_PATH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::with_flags(r"^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)@([^/?#:]*)[^/?#]*\/([^/?#]*)", "i")
        .expect("valid pattern")
});
static URL_USER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::with_flags(r"^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)@", "i").expect("valid pattern")
});
static VISUAL_STUDIO: LazyLock<Regex> = LazyLock::new(|| {
    Regex::with_flags(r"^([^.]+)\.visualstudio\.com$", "i").expect("valid pattern")
});
static URL_CREDENTIALS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::with_flags(r"\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@", "i").expect("valid pattern")
});

/// True when a repo URL carries credentials: a password anywhere, or a user
/// name on http(s) other than the organization in an Azure DevOps clone URL.
pub fn url_has_credentials(url: &str) -> bool {
    let url = js_trim(url);
    let Some(m) = URL_WITH_PATH.find(url).or_else(|| URL_USER.find(url)) else { return false };
    let group = |i: usize| m.group(i).map_or("", |r| &url[r]);
    let (scheme, user, host, first) = (group(1), group(2), group(3), group(4));
    if user.contains(':') {
        return true;
    }
    if scheme.eq_ignore_ascii_case("ssh") {
        return false;
    }
    let org = if host.to_lowercase() == "dev.azure.com" {
        Some(first)
    } else {
        VISUAL_STUDIO.find(host).and_then(|m| m.group(1)).map(|r| &host[r])
    };
    match org.filter(|org| !org.is_empty()) {
        Some(org) => user.to_lowercase() != org.to_lowercase(),
        None => true,
    }
}

/// Replaces the user name and password of any URL inside `text` with `***`.
pub fn redact_url_credentials(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    for m in URL_CREDENTIALS.find_iter(text) {
        out.push_str(&text[at..m.start()]);
        out.push_str(m.group(1).map_or("", |r| &text[r]));
        out.push_str("***@");
        at = m.end();
    }
    out.push_str(&text[at..]);
    out
}

/// The string value of `raw[key]`, if it is a string.
pub(super) fn string_of(raw: &Js, key: &str) -> Option<String> {
    match raw.get(key) {
        Some(Js::Str(s)) => Some(s.clone()),
        _ => None,
    }
}

/// `[...new Set(items)]`.
pub(super) fn dedupe(items: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for item in items {
        if !out.contains(&item) {
            out.push(item);
        }
    }
    out
}

pub(super) fn strings(items: impl IntoIterator<Item = String>) -> Js {
    Js::Arr(items.into_iter().map(Js::Str).collect())
}

/// `Js::Undef` for an empty object.
pub(super) fn non_empty(entries: Vec<(String, Js)>) -> Js {
    if entries.is_empty() {
        Js::Undef
    } else {
        Js::Obj(entries)
    }
}

/// A provider/model/effort pick, or `Undef` when it picks nothing.
pub fn parse_model_choice(raw: &Js) -> Js {
    if !matches!(raw, Js::Obj(_)) {
        return Js::Undef;
    }
    let auto = raw.prop("autoProviderRouting") == Js::Bool(true);
    let pick = |key: &str| string_of(raw, key).filter(|v| is_model_value(v));
    let routed = |key: &str| if auto { None } else { pick(key) };
    let provider = routed("provider");
    if !auto && provider.is_none() {
        return Js::Undef;
    }
    let mut out = Vec::new();
    for (key, value) in [
        ("provider", provider),
        ("model", routed("model")),
        ("reasoningEffort", routed("reasoningEffort")),
        ("effortTier", pick("effortTier")),
    ] {
        if let Some(value) = value {
            out.push((key.to_owned(), Js::Str(value)));
        }
    }
    if auto {
        out.push(("autoProviderRouting".into(), Js::Bool(true)));
    }
    Js::Obj(out)
}

pub(super) fn parse_models(raw: &Js) -> Js {
    let mut out = Vec::new();
    if matches!(raw, Js::Obj(_)) {
        for role in ["orchestrator", "threads"] {
            let choice = parse_model_choice(&raw.prop(role));
            if choice != Js::Undef {
                out.push((role.to_owned(), choice));
            }
        }
    }
    non_empty(out)
}

pub(super) fn parse_notifications(raw: &Js) -> Js {
    let mut out = Vec::new();
    for key in ["needsInput", "projectChat", "threads"] {
        if let Some(value @ Js::Bool(_)) = raw.get(key) {
            out.push((key.to_owned(), value.clone()));
        }
    }
    non_empty(out)
}

/// One member's sandbox setup, or `Undef` when it sets nothing.
pub fn parse_sandbox_setup_entry(raw: &Js) -> Js {
    if !matches!(raw, Js::Obj(_)) {
        return Js::Undef;
    }
    let mut out = Vec::new();
    let command = string_of(raw, "command").unwrap_or_default();
    let command = utf16_prefix(js_trim(&command), 2000);
    if !command.is_empty() {
        out.push(("command".to_owned(), Js::Str(command)));
    }
    if let Some(Js::Arr(items)) = raw.get("copy") {
        let mut copy = dedupe(items.iter().filter_map(|item| match item {
            Js::Str(s) => Some(js_trim(s).to_owned()).filter(|s| !s.is_empty()),
            _ => None,
        }));
        copy.truncate(50);
        if !copy.is_empty() {
            out.push(("copy".to_owned(), strings(copy)));
        }
    }
    non_empty(out)
}

pub(super) fn parse_run_on(raw: &Js) -> Js {
    match string_of(raw, "serverId").map(|id| js_trim(&id).to_owned()) {
        Some(id) if !id.is_empty() => Js::obj(vec![("serverId", Js::Str(id))]),
        _ => Js::Undef,
    }
}

/// Pinned file paths, normalized, deduplicated and capped; `None` when empty.
pub(super) fn parse_pinned_files(raw: &Js) -> Option<Vec<String>> {
    let Js::Arr(items) = raw else { return None };
    let mut parsed = dedupe(items.iter().filter_map(|item| match item {
        Js::Str(s) => normalize_file_path(s),
        _ => None,
    }));
    parsed.truncate(PINNED_FILES_MAX);
    (!parsed.is_empty()).then_some(parsed)
}

pub(super) fn parse_repo_pins(raw: &Js) -> Js {
    let Js::Obj(entries) = raw else { return Js::Undef };
    let mut out = Vec::new();
    let mut total = 0;
    for (key, value) in entries {
        if key.is_empty() || utf16_len(key) > 512 {
            continue;
        }
        let Some(mut pins) = parse_pinned_files(value) else { continue };
        pins.truncate(PINNED_FILES_MAX - total);
        if pins.is_empty() {
            continue;
        }
        total += pins.len();
        out.push((key.clone(), strings(pins)));
    }
    non_empty(out)
}

/// Remote repo entries. An entry linked to a workspace that is no longer a
/// member is dropped, a URL with credentials is never kept, and the first
/// entry per URL wins.
pub(super) fn parse_remote_repos(raw: &Js, members: &[String]) -> Js {
    let Js::Arr(items) = raw else { return Js::Undef };
    let mut seen: Vec<String> = Vec::new();
    let mut out = Vec::new();
    for item in items {
        let url = string_of(item, "url").map(|u| js_trim(&u).to_owned()).unwrap_or_default();
        if url.is_empty() || seen.contains(&url) || url_has_credentials(&url) {
            continue;
        }
        let workspace = string_of(item, "workspaceId").filter(|id| !id.is_empty());
        if workspace.as_ref().is_some_and(|id| !members.contains(id)) {
            continue;
        }
        let note = string_of(item, "note").map(|n| js_trim(&n).to_owned());
        let note = note.filter(|n| !n.is_empty()).map(|n| utf16_prefix(&n, DESCRIPTION_MAX));
        seen.push(url.clone());
        let mut entry = vec![("url", Js::Str(url))];
        if let Some(branch) = string_of(item, "branch").filter(|b| is_safe_branch_name(b)) {
            entry.push(("branch", Js::Str(branch)));
        }
        if let Some(id) = workspace {
            entry.push(("workspaceId", Js::Str(id)));
        } else {
            if item.prop("readOnly") == Js::Bool(true) {
                entry.push(("readOnly", Js::Bool(true)));
            }
            if let Some(note) = note {
                entry.push(("note", Js::Str(note)));
            }
        }
        out.push(Js::obj(entry));
    }
    if out.is_empty() {
        Js::Undef
    } else {
        Js::Arr(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_parse_like_javascript_iso() {
        assert_eq!(date_parse("2026-01-02T03:04:05.006Z"), 1_767_323_045_006.0);
        assert_eq!(date_parse("2026-01-02"), 1_767_312_000_000.0);
        assert!(date_parse("2026-01-02T03:04:05").is_finite());
        assert!(date_parse("soon").is_nan());
        assert!(date_parse("").is_nan());
    }

    #[test]
    fn redacts_every_url() {
        assert_eq!(
            redact_url_credentials("a https://u:p@h/x and SSH://git@h y"),
            "a https://***@h/x and SSH://***@h y"
        );
    }
}
