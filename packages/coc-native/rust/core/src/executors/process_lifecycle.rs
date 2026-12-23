//! The pure half of coc's `server/executors/process-lifecycle-runner.ts`:
//! the status a finished or failed turn settles in, the token fields of a
//! finished turn, the `.plan.md` a conversation created, the plan path
//! guard, the dream run ids a result names and a failed follow-up's error.
//! coc keeps the store reads and writes, the queue, the callbacks and the
//! events.

use super::{as_str, get, js_string, js_trim, truthy};
use serde_json::{Map, Value as Json};

/// Statuses a process never leaves.
pub const TERMINAL_STATUSES: [&str; 3] = ["completed", "failed", "cancelled"];

/// Whether a status is terminal.
pub fn is_terminal_status(status: &str) -> bool {
    TERMINAL_STATUSES.contains(&status)
}

/// How a turn ended.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Outcome {
    Success,
    Failure,
}

/// The status a turn settles in, or `None` when the process is already in a
/// terminal one (it is left alone). A requested stop (or a `cancelling`
/// process) settles as `cancelled`; otherwise `completed` or `failed`.
pub fn settled_status(
    outcome: Outcome,
    current: Option<&str>,
    cancel_requested: bool,
) -> Option<&'static str> {
    let current = current.unwrap_or("");
    if is_terminal_status(current) {
        return None;
    }
    if cancel_requested || current == "cancelling" {
        return Some("cancelled");
    }
    Some(match outcome {
        Outcome::Success => "completed",
        Outcome::Failure => "failed",
    })
}

/// The number `a + b` gives in JavaScript for the token fields: `null` is 0,
/// absent is `NaN`.
fn num(value: Option<&Json>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Json::Null) => 0.0,
        Some(Json::Bool(b)) => f64::from(u8::from(*b)),
        Some(Json::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(_) => f64::NAN,
    }
}

/// `a ?? b` on optional JSON values.
fn nullish<'a>(a: Option<&'a Json>, b: Option<&'a Json>) -> Option<&'a Json> {
    match a {
        None | Some(Json::Null) => b,
        some => some,
    }
}

/// A JavaScript number as JSON: whole numbers as integers (as
/// `JSON.stringify` writes them), `NaN` and infinities as `null`.
fn number(n: f64) -> Json {
    if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
        return Json::from(n as i64);
    }
    serde_json::Number::from_f64(n).map_or(Json::Null, Json::Number)
}

/// `(prev?.[key] ?? 0) + usage[key]`.
fn sum(prev: Option<&Json>, usage: Option<&Json>, key: &str) -> Json {
    let prev = nullish(get(prev, key), None).map_or(0.0, |v| num(Some(v)));
    number(prev + num(get(usage, key)))
}

/// The session and cumulative token fields a finished turn writes, from the
/// process as stored (`current`) and the turn's usage. Keys that the
/// TypeScript left out (`undefined`) are absent; `null` is kept. Inside
/// `cumulativeTokenUsage` an absent key is a key the TypeScript set to
/// `undefined`.
pub fn token_updates(current: Option<&Json>, usage: Option<&Json>) -> Map<String, Json> {
    let usage = usage.filter(|u| truthy(Some(u)));
    let mut out = Map::new();
    for key in [
        "tokenLimit",
        "currentTokens",
        "systemTokens",
        "toolDefinitionsTokens",
        "conversationTokens",
    ] {
        if let Some(value) = nullish(get(usage, key), get(current, key)) {
            out.insert(key.to_owned(), value.clone());
        }
    }
    let prev = get(current, "cumulativeTokenUsage");
    let cumulative = match usage {
        None => prev.cloned(),
        Some(_) => {
            let mut c = Map::new();
            for key in [
                "inputTokens",
                "outputTokens",
                "cacheReadTokens",
                "cacheWriteTokens",
                "totalTokens",
                "turnCount",
            ] {
                c.insert(key.to_owned(), sum(prev, usage, key));
            }
            for key in ["cost", "actualUsdCost", "duration"] {
                let value = match get(usage, key) {
                    Some(_) => Some(sum(prev, usage, key)),
                    None => get(prev, key).cloned(),
                };
                if let Some(value) = value {
                    c.insert(key.to_owned(), value);
                }
            }
            for key in [
                "tokenLimit",
                "currentTokens",
                "systemTokens",
                "toolDefinitionsTokens",
                "conversationTokens",
            ] {
                if let Some(value) = nullish(get(usage, key), get(prev, key)) {
                    c.insert(key.to_owned(), value.clone());
                }
            }
            Some(Json::Object(c))
        }
    };
    if let Some(cumulative) = cumulative.filter(|c| truthy(Some(c))) {
        out.insert("cumulativeTokenUsage".to_owned(), cumulative);
    }
    out
}

/// `asPlanFilePath`: a string that is an absolute POSIX path or starts with
/// a Windows drive (`C:/`, `C:\`).
pub fn as_plan_file_path(value: Option<&Json>) -> Option<&str> {
    let text = as_str(value)?;
    let b = text.as_bytes();
    let drive =
        b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && matches!(b[2], b'/' | b'\\');
    (text.starts_with('/') || drive).then_some(text)
}

fn is_line_terminator(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// The text after `prefix` on each line that starts with it and has at least
/// one more character (`/^prefix(.+)$/gm`).
fn line_tails<'a>(text: &'a str, prefix: &'a str) -> impl Iterator<Item = &'a str> + 'a {
    text.split(is_line_terminator)
        .filter_map(move |line| line.strip_prefix(prefix).filter(|rest| !rest.is_empty()))
}

/// The paths an `apply_patch` result names: `Added N file(s): a, b` (first
/// match) and `add: <path>` lines.
fn apply_patch_result_paths(result: &str) -> Vec<String> {
    let mut paths = Vec::new();
    const HEAD: &str = "Added ";
    const TAIL: &str = " file(s): ";
    let mut from = 0;
    while let Some(i) = result[from..].find(HEAD) {
        let at = from + i + HEAD.len();
        let digits = result[at..].bytes().take_while(u8::is_ascii_digit).count();
        let rest = &result[at + digits..];
        if digits > 0 && rest.starts_with(TAIL) {
            let list = &rest[TAIL.len()..];
            let list = &list[..list.find(is_line_terminator).unwrap_or(list.len())];
            if !list.is_empty() {
                paths.extend(
                    list.split(',').map(js_trim).filter(|p| !p.is_empty()).map(str::to_owned),
                );
                break;
            }
        }
        from = from + i + 1;
    }
    for rest in line_tails(result, "add:") {
        let path = js_trim(rest);
        if !path.is_empty() {
            paths.push(path.to_owned());
        }
    }
    paths
}

const CREATE_TOOL_NAMES: [&str; 4] = ["create", "write_file", "create_file", "apply_patch"];

/// `scanTurnsForPlanFile` over the `toolCall`s of the conversation's
/// `tool-complete` timeline items, in order: the first `.plan.md` a file
/// creating tool wrote.
pub fn scan_for_plan_file(tool_calls: &[Json]) -> Option<String> {
    for call in tool_calls {
        let call = Some(call);
        let name =
            [get(call, "toolName"), get(call, "name")].into_iter().find(|v| truthy(*v)).flatten();
        let Some(name) = name.and_then(Json::as_str).filter(|n| CREATE_TOOL_NAMES.contains(n))
        else {
            continue;
        };
        if name == "apply_patch" {
            let mut paths =
                as_str(get(call, "result")).map(apply_patch_result_paths).unwrap_or_default();
            if let Some(diff) = as_str(get(get(call, "args"), "diff")) {
                paths.extend(line_tails(diff, "*** Add File: ").map(|p| js_trim(p).to_owned()));
            }
            if let Some(plan) = paths.into_iter().find(|p| p.ends_with(".plan.md")) {
                return Some(plan);
            }
            continue;
        }
        let args = get(call, "args");
        let value =
            [get(args, "path"), get(args, "filePath")].into_iter().find(|v| truthy(*v)).flatten();
        let path = value.map_or_else(String::new, |v| js_string(Some(v)));
        if path.ends_with(".plan.md") {
            return Some(path);
        }
    }
    None
}

/// The dream run ids a result's `processes` names, when the metadata has a
/// `dream` object to put them on: `(analyzerProcessId, criticProcessId)`,
/// non-empty strings only, `None` when neither is set.
pub fn dream_process_ids(
    dream: Option<&Json>,
    processes: Option<&Json>,
) -> Option<(Option<String>, Option<String>)> {
    if !dream.is_some_and(Json::is_object) || !processes.is_some_and(Json::is_object) {
        return None;
    }
    let id = |key| as_str(get(processes, key)).filter(|s| !s.is_empty()).map(str::to_owned);
    let ids = (id("analyzerProcessId"), id("criticProcessId"));
    (ids.0.is_some() || ids.1.is_some()).then_some(ids)
}

/// The error of a follow-up whose process ended `failed` or `cancelled`: its
/// stored error, else `Follow-up request <status>`.
pub fn follow_up_failure(status: Option<&str>, error: Option<&Json>) -> Option<String> {
    let status = status.filter(|s| matches!(*s, "failed" | "cancelled"))?;
    Some(match error {
        None | Some(Json::Null) => format!("Follow-up request {status}"),
        Some(e) => js_string(Some(e)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn settles_by_outcome_and_stop() {
        assert_eq!(settled_status(Outcome::Success, Some("running"), false), Some("completed"));
        assert_eq!(settled_status(Outcome::Failure, None, false), Some("failed"));
        assert_eq!(settled_status(Outcome::Failure, Some("cancelling"), false), Some("cancelled"));
        assert_eq!(settled_status(Outcome::Success, Some("running"), true), Some("cancelled"));
        assert_eq!(settled_status(Outcome::Success, Some("failed"), true), None);
    }

    #[test]
    fn finds_plan_files() {
        let calls = [
            json!({"name": "view", "args": {"path": "/a.plan.md"}}),
            json!({"name": "apply_patch", "args": {"diff": "*** Add File: /b.plan.md"}, "result": "add: /c.md"}),
        ];
        assert_eq!(scan_for_plan_file(&calls).as_deref(), Some("/b.plan.md"));
        assert_eq!(
            apply_patch_result_paths("Added 2 file(s): a, b\nadd:  c "),
            vec!["a".to_owned(), "b".to_owned(), "c".to_owned()]
        );
        assert_eq!(scan_for_plan_file(&[json!({"toolName": "create", "args": {"path": 7}})]), None);
    }

    #[test]
    fn plan_path_shape() {
        assert_eq!(as_plan_file_path(Some(&json!("C:\\x"))), Some("C:\\x"));
        assert_eq!(as_plan_file_path(Some(&json!("C:"))), None);
        assert_eq!(as_plan_file_path(Some(&json!(1))), None);
    }

    #[test]
    fn sums_cumulative_usage() {
        let current =
            json!({"tokenLimit": 5, "cumulativeTokenUsage": {"inputTokens": 1, "cost": 0.5}});
        let usage = json!({"inputTokens": 2, "outputTokens": 1, "cacheReadTokens": 0, "cacheWriteTokens": 0,
            "totalTokens": 3, "turnCount": 1, "cost": 0.25});
        let out = token_updates(Some(&current), Some(&usage));
        assert_eq!(out["tokenLimit"], json!(5));
        assert_eq!(out["cumulativeTokenUsage"]["inputTokens"], json!(3));
        assert_eq!(out["cumulativeTokenUsage"]["cost"], json!(0.75));
        assert!(token_updates(Some(&json!({})), None).is_empty());
    }

    #[test]
    fn follow_up_errors() {
        assert_eq!(
            follow_up_failure(Some("failed"), None).as_deref(),
            Some("Follow-up request failed")
        );
        assert_eq!(follow_up_failure(Some("cancelled"), Some(&json!("x"))).as_deref(), Some("x"));
        assert_eq!(follow_up_failure(Some("completed"), None), None);
        assert_eq!(
            dream_process_ids(Some(&json!({})), Some(&json!({"criticProcessId": "c"}))),
            Some((None, Some("c".into())))
        );
        assert_eq!(
            dream_process_ids(Some(&json!([])), Some(&json!({"criticProcessId": "c"}))),
            None
        );
    }
}
