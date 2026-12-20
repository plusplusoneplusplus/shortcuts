//! Pure logic behind forge's `src/review`: review statistics, the overall
//! assessment, AI findings parsing and the review prompt. The session state
//! machine, SDK call, ids and timestamps stay in TypeScript.

use std::collections::HashMap;
use std::sync::LazyLock;

use regress::Regex;
use serde_json::{Map, Value};

use crate::forge_utils::js_trim;

const SEVERITIES: [&str; 4] = ["error", "warning", "info", "suggestion"];
const CATEGORIES: [&str; 9] = [
    "bug",
    "security",
    "performance",
    "style",
    "maintainability",
    "correctness",
    "documentation",
    "testing",
    "general",
];
const FINDING_KEYS: [&str; 5] = ["findings", "comments", "issues", "results", "violations"];

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// Present and neither `null` nor `undefined`, like `??`.
fn defined<'a>(object: &'a Map<String, Value>, key: &str) -> Option<&'a Value> {
    object.get(key).filter(|v| !v.is_null())
}

/// `String(value)` for the value kinds JSON can carry.
fn js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".to_string(),
        Some(Value::Null) => "null".to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|v| if v.is_null() { String::new() } else { js_string(Some(v)) })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_string(),
        Some(other) => other.to_string(),
    }
}

/// Counters that keep first-seen order, the way a JS object does for string keys.
#[derive(Default)]
struct Counts {
    order: Vec<String>,
    index: HashMap<String, usize>,
    values: Vec<u64>,
}

impl Counts {
    fn bump(&mut self, key: String) {
        if let Some(&at) = self.index.get(&key) {
            self.values[at] += 1;
        } else {
            self.index.insert(key.clone(), self.order.len());
            self.order.push(key);
            self.values.push(1);
        }
    }

    fn json(&self) -> String {
        let fields: Vec<String> = self
            .order
            .iter()
            .zip(&self.values)
            .map(|(key, count)| format!("{}:{}", Value::String(key.clone()), count))
            .collect();
        format!("{{{}}}", fields.join(","))
    }
}

/// `ReviewStats` as JSON text so `byCategory` and `byRule` keep their order.
/// Comments with an unknown severity count towards the total only.
pub fn compute_stats(comments: &[Value]) -> String {
    let mut by_severity = [0u64; 4];
    let mut by_category = Counts::default();
    let mut by_rule = Counts::default();
    for comment in comments {
        let object = comment.as_object();
        let field = |name: &str| object.and_then(|o| o.get(name));
        if let Some(Value::String(severity)) = field("severity") {
            if let Some(at) = SEVERITIES.iter().position(|s| s == severity) {
                by_severity[at] += 1;
            }
        }
        by_category.bump(js_string(field("category")));
        if let Some(rule) = field("rule").filter(|r| truthy(r)) {
            by_rule.bump(js_string(Some(rule)));
        }
    }
    format!(
        "{{\"totalComments\":{},\"bySeverity\":{{\"error\":{},\"warning\":{},\"info\":{},\"suggestion\":{}}},\"byCategory\":{},\"byRule\":{}}}",
        comments.len(),
        by_severity[0],
        by_severity[1],
        by_severity[2],
        by_severity[3],
        by_category.json(),
        by_rule.json(),
    )
}

pub fn derive_assessment(errors: f64, warnings: f64) -> &'static str {
    if errors > 0.0 {
        "fail"
    } else if warnings > 0.0 {
        "needs-attention"
    } else {
        "pass"
    }
}

static FENCE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"```(?:json)?\s*\n?([\s\S]*?)\n?\s*```").expect("valid fence pattern")
});
static JSON_SPAN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(\[[\s\S]*\]|\{[\s\S]*\})").expect("valid JSON span pattern"));

/// Parsed JSON from an AI reply that may use fences or prose; `None` when nothing parses.
pub fn extract_json(text: &str) -> Option<Value> {
    if let Ok(value) = serde_json::from_str(js_trim(text)) {
        return Some(value);
    }
    for found in FENCE.find_iter(text) {
        let Some(body) = found.group(1) else { continue };
        if let Ok(value) = serde_json::from_str(js_trim(&text[body])) {
            return Some(value);
        }
    }
    let span = JSON_SPAN.find(text)?.group(1)?;
    serde_json::from_str(&text[span]).ok()
}

fn lowered(raw: Option<&Value>) -> Result<Option<String>, String> {
    let Some(raw) = raw.filter(|r| truthy(r)) else { return Ok(None) };
    let Value::String(text) = raw else {
        return Err("raw.toLowerCase is not a function".to_string());
    };
    Ok(Some(js_trim(&text.to_lowercase()).to_string()))
}

fn normalize_severity(raw: Option<&Value>) -> Result<&'static str, String> {
    let Some(lower) = lowered(raw)? else { return Ok("info") };
    if let Some(known) = SEVERITIES.iter().find(|s| **s == lower) {
        return Ok(known);
    }
    Ok(match lower.as_str() {
        "critical" | "high" => "error",
        "medium" => "warning",
        _ => "info",
    })
}

fn normalize_category(raw: Option<&Value>) -> Result<&'static str, String> {
    let Some(lower) = lowered(raw)? else { return Ok("general") };
    if let Some(known) = CATEGORIES.iter().find(|c| **c == lower) {
        return Ok(known);
    }
    let has = |needle: &str| lower.contains(needle);
    Ok(if has("bug") || has("defect") {
        "bug"
    } else if has("secur") {
        "security"
    } else if has("perf") {
        "performance"
    } else if has("style") || has("format") {
        "style"
    } else if has("maintain") || has("readab") {
        "maintainability"
    } else if has("correct") {
        "correctness"
    } else if has("doc") {
        "documentation"
    } else if has("test") {
        "testing"
    } else {
        "general"
    })
}

/// One finding as the comment fields TypeScript still has to stamp with an id and times.
fn finding_input(raw: &Value) -> Result<Option<Value>, String> {
    let object = match raw {
        Value::Null => {
            return Err("Cannot read properties of null (reading 'filePath')".to_string())
        }
        Value::Object(object) => object,
        _ => return Ok(None),
    };
    let file_path = defined(object, "filePath").or_else(|| object.get("file"));
    let (Some(file_path), Some(description)) =
        (file_path.filter(|v| truthy(v)), object.get("description").filter(|v| truthy(v)))
    else {
        return Ok(None);
    };

    let mut input = Map::new();
    input.insert("filePath".into(), file_path.clone());
    input.insert("severity".into(), normalize_severity(object.get("severity"))?.into());
    input.insert("category".into(), normalize_category(object.get("category"))?.into());
    input.insert("description".into(), description.clone());
    if let Some(rule) = defined(object, "rule") {
        input.insert("rule".into(), rule.clone());
    }
    for key in ["ruleFile", "suggestion", "explanation", "codeSnippet"] {
        if let Some(value) = object.get(key) {
            input.insert(key.into(), value.clone());
        }
    }
    if let Some(line) = defined(object, "line") {
        let end = defined(object, "endLine").unwrap_or(line);
        let mut range = Map::new();
        range.insert("startLine".into(), line.clone());
        range.insert("endLine".into(), end.clone());
        input.insert("lineRange".into(), Value::Object(range));
    }
    Ok(Some(Value::Object(input)))
}

/// Comment inputs for every usable finding in an AI reply, as JSON text.
/// Errors where the TypeScript parser would have thrown on odd value types.
pub fn parse_findings(response: &str) -> Result<String, String> {
    let findings: Vec<Value> = match extract_json(response) {
        Some(parsed) if truthy(&parsed) => match parsed {
            Value::Array(items) => items,
            Value::Object(object) => {
                let listed = FINDING_KEYS
                    .iter()
                    .find_map(|key| object.get(*key).and_then(Value::as_array))
                    .cloned()
                    .unwrap_or_default();
                if listed.is_empty() && object.get("description").is_some_and(truthy) {
                    vec![Value::Object(object)]
                } else {
                    listed
                }
            }
            _ => Vec::new(),
        },
        _ => Vec::new(),
    };
    let mut inputs = Vec::new();
    for raw in &findings {
        if let Some(input) = finding_input(raw)? {
            inputs.push(input);
        }
    }
    Ok(Value::Array(inputs).to_string())
}

fn describe_source(source: &Value) -> String {
    let field = |name: &str| js_string(source.get(name));
    match source.get("kind").and_then(Value::as_str) {
        Some("commit") => format!("commit {} in {}", field("commitHash"), field("repositoryRoot")),
        Some("range") => format!(
            "range {}..{} in {}",
            field("baseRef"),
            field("headRef"),
            field("repositoryRoot")
        ),
        Some("working-tree") => {
            format!("{} working tree changes in {}", field("scope"), field("repositoryRoot"))
        }
        Some("pr") => {
            format!("pull request #{} in {}", field("pullRequestId"), field("repositoryRoot"))
        }
        Some("pr-iteration") => format!(
            "pull request #{} iteration {} in {}",
            field("pullRequestId"),
            field("iterationId"),
            field("repositoryRoot")
        ),
        _ => "undefined".to_string(),
    }
}

pub fn build_prompt(source: &Value, file_paths: &[String]) -> String {
    let mut parts: Vec<String> = vec![
        format!("Review the code changes from {}.", describe_source(source)),
        String::new(),
        "Analyze the diff for issues across all categories: bugs, security vulnerabilities, performance problems, style issues, maintainability concerns, correctness errors, missing documentation, and testing gaps.".into(),
        String::new(),
    ];
    if !file_paths.is_empty() {
        parts.push(format!("Focus only on these files: {}", file_paths.join(", ")));
        parts.push(String::new());
    }
    parts.extend(
        [
            "Return your findings as a JSON array where each finding has:",
            "- severity: \"error\" | \"warning\" | \"info\" | \"suggestion\"",
            "- category: \"bug\" | \"security\" | \"performance\" | \"style\" | \"maintainability\" | \"correctness\" | \"documentation\" | \"testing\" | \"general\"",
            "- filePath: the file path relative to the repository root",
            "- line: the line number (1-based)",
            "- endLine: optional end line for multi-line issues",
            "- description: clear description of the issue",
            "- suggestion: how to fix it (optional)",
            "- explanation: additional rationale (optional)",
            "- codeSnippet: relevant code (optional)",
            "",
            "If no issues found, return an empty array: []",
            "Maximize coverage diversity — look for different types of issues rather than many of the same kind.",
        ]
        .map(String::from),
    );
    parts.join("\n")
}
