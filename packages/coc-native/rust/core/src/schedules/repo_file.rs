//! A repo-defined schedule file (`.github/schedules/<stem>.yaml`) to a
//! schedule entry with `source: 'repo'`.
//!
//! IDs are `repo:` plus the file name without its extension, so they never
//! collide with user schedule IDs (`sch_...`). Repo schedules start paused;
//! only a machine-local override activates one.

use super::repo_on::parse_on_block;
use super::{iso_from_ms, js_string, truthy};
use crate::transcripts::json::Json;

/// What a parsed schedule file yields.
#[derive(Clone, Debug, PartialEq)]
pub enum RepoScheduleFile {
    /// The schedule entry, keys in the order the TypeScript loader wrote them.
    /// `cron`, `targetType`'s default and the other optional fields are
    /// omitted when absent; the caller adds the API trigger.
    Entry(Json),
    /// Not a schedule (not a map, or no name): skipped silently.
    Ignored,
    /// Top-level `cron:` or `events:` instead of an `on:` block.
    TopLevelTriggers,
    /// The `on:` block is invalid.
    InvalidOn(String),
}

/// `path.extname`: the last `.` and what follows, unless the name has no
/// other character before it.
fn stem(file: &str) -> &str {
    match file.rfind('.') {
        Some(dot) if file[..dot].chars().any(|c| c != '.') => &file[..dot],
        _ => file,
    }
}

/// `'repo:' + path.basename(file, path.extname(file))`.
pub fn repo_schedule_id(file: &str) -> String {
    format!("repo:{}", stem(file))
}

/// `normalizeChatMode`: legacy `plan` and `sentinel` read as `ask`.
fn chat_mode(value: Option<&Json>) -> Option<&'static str> {
    match value.and_then(Json::as_str)? {
        "ask" | "plan" | "sentinel" => Some("ask"),
        "autopilot" => Some("autopilot"),
        "ralph" => Some("ralph"),
        _ => None,
    }
}

fn chat_provider(value: Option<&Json>) -> Option<&str> {
    value
        .and_then(Json::as_str)
        .filter(|provider| matches!(*provider, "copilot" | "codex" | "claude" | "freehand"))
}

fn defined_or(value: Option<&Json>, fallback: &str) -> Json {
    match value {
        None | Some(Json::Null) => Json::Str(fallback.to_owned()),
        Some(value) => value.clone(),
    }
}

/// Turn one parsed file into an entry. `status` is the machine-local
/// override (`null` for none) and `now_ms` the load time for `createdAt`.
pub fn repo_schedule_from_file(
    file: &str,
    parsed: &Json,
    status: &Json,
    now_ms: f64,
) -> Result<RepoScheduleFile, String> {
    let Json::Obj(_) = parsed else {
        return Ok(RepoScheduleFile::Ignored);
    };
    let get = |key: &str| parsed.get(key);
    if !truthy(get("name")) {
        return Ok(RepoScheduleFile::Ignored);
    }
    if get("cron").is_some() || get("events").is_some() {
        return Ok(RepoScheduleFile::TopLevelTriggers);
    }
    let triggers = match parse_on_block(get("on").unwrap_or(&Json::Null)) {
        Ok(triggers) => triggers,
        Err(error) => return Ok(RepoScheduleFile::InvalidOn(error)),
    };
    let text = |key: &str| truthy(get(key)).then(|| Json::Str(js_string(get(key).unwrap())));
    let mut entry = vec![
        ("id".to_owned(), Json::Str(repo_schedule_id(file))),
        ("name".to_owned(), Json::Str(js_string(get("name").unwrap()))),
        ("target".to_owned(), text("target").unwrap_or(Json::Str(String::new()))),
    ];
    if let Some(cron) = triggers.cron {
        entry.push(("cron".to_owned(), Json::Str(cron)));
    }
    if !triggers.events.is_empty() {
        entry.push(("events".to_owned(), Json::Arr(triggers.events)));
    }
    let params = match get("params") {
        Some(params @ Json::Obj(_)) => params.clone(),
        _ => Json::Obj(Vec::new()),
    };
    entry.push(("params".to_owned(), params));
    entry.push(("onFailure".to_owned(), defined_or(get("onFailure"), "notify")));
    entry.push(("status".to_owned(), defined_or(Some(status), "paused")));
    entry.push(("createdAt".to_owned(), Json::Str(iso_from_ms(now_ms)?)));
    entry.push(("targetType".to_owned(), defined_or(get("targetType"), "prompt")));
    if let Some(folder) = text("outputFolder") {
        entry.push(("outputFolder".to_owned(), folder));
    }
    if let Some(model) = text("model") {
        entry.push(("model".to_owned(), model));
    }
    entry.push((
        "mode".to_owned(),
        Json::Str(chat_mode(get("mode")).unwrap_or("autopilot").to_owned()),
    ));
    if let Some(provider) = chat_provider(get("provider")) {
        entry.push(("provider".to_owned(), Json::Str(provider.to_owned())));
    }
    if get("chatPolicy").and_then(Json::as_str) == Some("one-per-item") {
        entry.push(("chatPolicy".to_owned(), Json::Str("one-per-item".to_owned())));
    }
    entry.push(("source".to_owned(), Json::Str("repo".to_owned())));
    Ok(RepoScheduleFile::Entry(Json::Obj(entry)))
}
