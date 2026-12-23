//! `resolveTaskPrompt`: the resolved-prompt view of a queued task. The plan
//! and prompt files are read, then the prompt parts are joined.

use crate::canvas::js::to_js_string;
use crate::transcripts::json::Json;
use std::path::Path;

/// `fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : undefined`, with any
/// failure (a directory, no permission) as `None`.
fn read_if_exists(path: &str) -> Option<String> {
    if path.is_empty() {
        return None;
    }
    let bytes = std::fs::read(Path::new(path)).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

fn present(value: Option<&Json>) -> Option<&Json> {
    value.filter(|v| !matches!(v, Json::Null))
}

fn truthy(value: Option<&Json>) -> Option<&Json> {
    value.filter(|v| match v {
        Json::Null => false,
        Json::Bool(b) => *b,
        Json::Num(n) => *n != 0.0 && !n.is_nan(),
        Json::Str(s) => !s.is_empty(),
        Json::Arr(_) | Json::Obj(_) => true,
    })
}

/// The row `resolveTaskPrompt(taskId, { type, payload })` returned, keys in
/// its order. `payload` is the task payload (any non-object reads as `{}`).
pub fn resolve_task_prompt(task_id: &str, task_type: Option<&str>, payload: Option<&Json>) -> Json {
    let payload = payload.filter(|p| p.is_object());
    let field = |key: &str| payload.and_then(|p| p.get(key));
    let mut row: Vec<(String, Json)> = vec![("taskId".into(), Json::Str(task_id.into()))];
    if let Some(task_type) = task_type {
        row.push(("type".into(), Json::Str(task_type.into())));
    }

    let plan_file_path = present(field("planFilePath")).cloned().or_else(|| {
        match field("context").and_then(|c| c.get("files")).and_then(Json::as_array) {
            Some([Json::Str(first), ..]) => Some(Json::Str(first.clone())),
            _ => None,
        }
    });
    let mut plan_content: Option<String> = None;
    if let Some(path) = truthy(plan_file_path.as_ref()) {
        row.push(("planFilePath".into(), path.clone()));
        if let Json::Str(path) = path {
            if let Some(content) = read_if_exists(path) {
                row.push(("planFileContent".into(), Json::Str(content.clone())));
                plan_content = Some(content);
            }
        }
    }
    if let Some(path) = truthy(field("promptFilePath")) {
        row.push(("promptFilePath".into(), path.clone()));
        if let Json::Str(path) = path {
            if let Some(content) = read_if_exists(path) {
                row.push(("promptFileContent".into(), Json::Str(content)));
            }
        }
    }

    let mut parts: Vec<String> = Vec::new();
    if let Some(content) = plan_content.filter(|c| !c.is_empty()) {
        parts.push(format!("=== Plan File ===\n{content}"));
    }
    if let Some(extra) = truthy(field("additionalContext")) {
        parts.push(format!("=== Additional Context ===\n{}", to_js_string(extra)));
    }
    if let Some(content) = truthy(field("promptContent")) {
        parts.push(format!("=== Prompt Content ===\n{}", to_js_string(content)));
    } else if let Some(prompt) = truthy(field("prompt")) {
        parts.push(format!("=== Prompt ===\n{}", to_js_string(prompt)));
    } else if let Some(template) = truthy(field("promptTemplate")) {
        parts.push(format!("=== Prompt ===\n{}", to_js_string(template)));
    }
    if !parts.is_empty() {
        row.push(("resolvedPrompt".into(), Json::Str(parts.join("\n\n"))));
    }
    Json::Obj(row)
}
