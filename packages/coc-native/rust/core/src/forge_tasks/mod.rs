//! Pure text logic behind forge's `src/tasks`: task file names, the AI prompts
//! for plan generation, discovery prompt and reply parsing, and the candidate
//! paths in a "created ..." reply. YAML frontmatter, the scanner, task
//! operations and every fs read stay in TypeScript. Paths arrive already
//! converted to forward slashes by the caller.

use std::sync::LazyLock;

use regress::Regex;
use serde_json::{Map, Value};

use crate::forge_utils::{is_js_whitespace, js_trim};

const SAVED_PLAN_LINK_RULE: &str = "- When linking a saved plan in your reply, use its exact absolute file path as the Markdown link destination. Do NOT rewrite it as a repository-relative path or add ../ segments. Use forward slashes and angle brackets: `[plan](<FULL_PATH>)` (replace FULL_PATH with the saved file path).";
const MAX_CONTENT_LENGTH: usize = 2000;

const COMMON_DOC_TYPES: [&str; 24] = [
    "plan",
    "spec",
    "test",
    "notes",
    "todo",
    "readme",
    "design",
    "impl",
    "implementation",
    "review",
    "checklist",
    "requirements",
    "analysis",
    "research",
    "summary",
    "log",
    "draft",
    "final",
    "v1",
    "v2",
    "v3",
    "old",
    "new",
    "backup",
];

/// `[baseName, docType]` of a task file name; `docType` is the suffix before `.md`.
pub fn parse_file_name(file_name: &str) -> (String, Option<String>) {
    let bytes = file_name.as_bytes();
    let without_md = if bytes.len() >= 3 && bytes[bytes.len() - 3..].eq_ignore_ascii_case(b".md") {
        &file_name[..file_name.len() - 3]
    } else {
        file_name
    };
    let parts: Vec<&str> = without_md.split('.').collect();
    if parts.len() >= 2 {
        let last = parts[parts.len() - 1];
        let lower = last.to_lowercase();
        let version = lower.len() > 1
            && lower.starts_with('v')
            && lower[1..].bytes().all(|b| b.is_ascii_digit());
        if COMMON_DOC_TYPES.contains(&lower.as_str()) || version {
            return (parts[..parts.len() - 1].join("."), Some(last.to_string()));
        }
    }
    (without_md.to_string(), None)
}

/// Invalid file name characters and whitespace to single hyphens, no edge hyphens.
pub fn sanitize_file_name(name: &str) -> String {
    // Each run of invalid characters, hyphens and whitespace becomes one hyphen.
    let mut out = String::new();
    let mut in_run = false;
    for c in name.chars() {
        let separator = matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' | '-')
            || is_js_whitespace(c);
        if separator {
            if !in_run {
                out.push('-');
            }
            in_run = true;
        } else {
            out.push(c);
            in_run = false;
        }
    }
    let out = out.strip_prefix('-').unwrap_or(&out);
    let out = out.strip_suffix('-').unwrap_or(out);
    out.to_string()
}

fn truncated(text: &str) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.len() > MAX_CONTENT_LENGTH {
        // A cut through a surrogate pair becomes U+FFFD; JS would keep a lone surrogate.
        format!("{}\n...(truncated)", String::from_utf16_lossy(&units[..MAX_CONTENT_LENGTH]))
    } else {
        text.to_string()
    }
}

fn named(name: Option<&str>) -> Option<&str> {
    name.filter(|n| !js_trim(n).is_empty())
}

fn important_section(target_path: &str, filename_lines: &[String], extra_lines: &[&str]) -> String {
    let filename_part = if filename_lines.is_empty() {
        String::new()
    } else {
        format!("\n{}", filename_lines.join("\n"))
    };
    let extra_part = if extra_lines.is_empty() {
        String::new()
    } else {
        let numbered: Vec<String> = extra_lines
            .iter()
            .enumerate()
            .map(|(i, line)| format!("{}. {}", i + 2, line))
            .collect();
        format!("\n{}", numbered.join("\n"))
    };
    format!(
        "**IMPORTANT: Output Location Requirement**\n1. You MUST save the file to this EXACT directory: {target_path}{filename_part}\n- Do NOT save to any other location\n- Do NOT use your session state or any other directory\n{SAVED_PLAN_LINK_RULE}{extra_part}"
    )
}

pub fn build_create_task_prompt(description: &str, target_path: &str) -> String {
    let important = important_section(
        target_path,
        &["- Create a single .plan.md file or multiple .plan.md files (if applicable)".to_string()],
        &["You MUST NOT implement the task, you are only responsible for creating the plan files."],
    );
    format!("Can you draft plan(s) for the given user's ask: {description}\n\n{important}")
}

fn folder_list(existing: &[String]) -> String {
    let kept: Vec<&str> = existing
        .iter()
        .map(String::as_str)
        .filter(|f| *f != "archive" && !f.starts_with("archive/"))
        .collect();
    if kept.is_empty() {
        "(none yet)".to_string()
    } else {
        kept.join(", ")
    }
}

/// `auto_folder` is `(tasksRoot, existingFolders)`; it replaces the fixed save path.
pub fn build_create_task_prompt_with_name(
    name: Option<&str>,
    description: &str,
    target_path: &str,
    auto_folder: Option<(&str, &[String])>,
) -> String {
    let description_part = if description.is_empty() {
        String::new()
    } else {
        format!("\n\nDescription: {description}")
    };

    if let Some((tasks_root, existing)) = auto_folder {
        let folders = folder_list(existing);
        let rules = "Rules: pick the most relevant folder or create a new one (kebab-case, ≤3 words); do not save to the tasks root directly.";
        return if let Some(name) = named(name) {
            let desc_line =
                if description.is_empty() { String::new() } else { format!("\n{description}") };
            format!("Create a task plan document for: {name}{desc_line}\n\n<rule>\nSave location: {tasks_root}/<chosen-folder>/{name}.plan.md\nFolder options: {folders}\n{rules}\n{SAVED_PLAN_LINK_RULE}\n</rule>")
        } else {
            let desc = if description.is_empty() { "(General task)" } else { description };
            format!("Create a task plan document for: {desc}\n\n<rule>\nSave location: {tasks_root}/<chosen-folder>/<descriptive-name>.plan.md\nFolder options: {folders}\n{rules}\n{SAVED_PLAN_LINK_RULE}\n</rule>")
        };
    }

    if let Some(name) = named(name) {
        let filename_lines = [
            format!("- Full file path: {target_path}/{name}.plan.md"),
            format!("- The file MUST be created at: {target_path}/{name}.plan.md"),
        ];
        let important = important_section(target_path, &filename_lines, &[]);
        format!("Create a task document for: {name}{description_part}\n\nGenerate a comprehensive markdown task document with:\n- Clear title and description\n- Acceptance criteria\n- Subtasks (if applicable)\n- Notes section\n\n{important}")
    } else {
        let filename_lines = [
            format!("- Example: {target_path}/your-generated-name.plan.md"),
            format!("- The file MUST be created directly under: {target_path}/"),
        ];
        let important = important_section(target_path, &filename_lines, &[]);
        let description_part = if description_part.is_empty() {
            "\n\n(General task)".to_string()
        } else {
            description_part
        };
        format!("Create a task document based on this description:{description_part}\n\nGenerate a comprehensive markdown task document with:\n- Clear title and description\n- Acceptance criteria\n- Subtasks (if applicable)\n- Notes section\n\nChoose an appropriate filename based on the task content.\nThe filename should be in kebab-case, descriptive, and end with .plan.md (e.g., \"oauth2-authentication.plan.md\").\n\n{important}")
    }
}

pub struct SelectedContext<'a> {
    pub description: Option<&'a str>,
    pub plan_content: Option<&'a str>,
    pub spec_content: Option<&'a str>,
    pub related_files: Option<&'a [String]>,
}

pub fn build_create_from_feature_prompt(
    context: &SelectedContext,
    focus: &str,
    name: Option<&str>,
    target_path: &str,
) -> String {
    let mut context_text = String::new();
    if let Some(description) = context.description.filter(|d| !d.is_empty()) {
        context_text.push_str(&format!("Feature Description:\n{description}\n\n"));
    }
    if let Some(plan) = context.plan_content.filter(|d| !d.is_empty()) {
        context_text.push_str(&format!("Plan Document:\n{}\n\n", truncated(plan)));
    }
    if let Some(spec) = context.spec_content.filter(|d| !d.is_empty()) {
        context_text.push_str(&format!("Spec Document:\n{}\n\n", truncated(spec)));
    }
    if let Some(files) = context.related_files.filter(|f| !f.is_empty()) {
        let listed: Vec<&str> = files.iter().take(20).map(String::as_str).collect();
        context_text.push_str(&format!("Related Source Files:\n{}\n\n", listed.join("\n")));
    }

    let filename_lines: Vec<String> = if let Some(name) = named(name) {
        vec![
            format!("- Full file path: {target_path}/{name}.plan.md"),
            format!("- The file MUST be created at: {target_path}/{name}.plan.md"),
        ]
    } else {
        vec![
            format!("- The file should be a .plan.md file (e.g., \"{target_path}/feature-plan.plan.md\")"),
            "- Choose an appropriate filename based on the task content".to_string(),
            "- The filename should be in kebab-case, descriptive, and end with .plan.md".to_string(),
            format!("- The file MUST be created directly under: {target_path}/"),
        ]
    };
    let important = important_section(target_path, &filename_lines, &[]);
    let focus = if focus.is_empty() { "Create an implementation task" } else { focus };
    format!(
        "Can you draft a plan given User's ask: {focus}\n\nContext:\n{context_text}\n\n{important}"
    )
}

const DEEP_PREFIX: &str = "Use go-deep skill when available.";

pub fn apply_deep_mode_prefix(prompt: &str) -> String {
    if prompt.starts_with(DEEP_PREFIX) {
        prompt.to_string()
    } else {
        format!("{DEEP_PREFIX}\n\n{prompt}")
    }
}

pub fn build_auto_folder_location_block(tasks_root: &str, existing: &[String]) -> String {
    let folders = folder_list(existing);
    format!("- Save location: `{tasks_root}/<chosen-folder>/<descriptive-name>.plan.md`\n- Existing folder options: {folders}\n- Pick the most relevant folder or create a new one (kebab-case, ≤3 words); do not save to the root directory directly.\n{SAVED_PLAN_LINK_RULE}")
}

/// `auto_folder` is `(tasksRoot, existingFolders)` and is used only with a non-empty root.
pub fn build_plan_generation_system_prompt(
    target_path: &str,
    auto_folder: Option<(&str, &[String])>,
) -> String {
    let location = match auto_folder {
        Some((root, existing)) if !root.is_empty() => {
            build_auto_folder_location_block(root, existing)
        }
        _ => format!(
            "- Save the file to this EXACT directory: `{target_path}`\n{SAVED_PLAN_LINK_RULE}"
        ),
    };
    format!("You are a plan generator. Your sole responsibility is to produce a .plan.md file(s).\n\n## Output Rules\n{location}\n- File names MUST be kebab-case and end with `.plan.md` (e.g. `oauth2-authentication.plan.md`).\n- You MUST NOT implement the plan. Only create the plan document.\n- Do NOT save files to your session state or any directory other than the specified target.\n\n## Plan Document Structure\nThe plan file should include:\n- A clear title (H1)\n- Problem statement and proposed approach\n- Acceptance criteria\n- Subtasks broken into actionable items\n- Notes or open questions (if any)")
}

/// A model reply with its markdown code fence removed.
pub fn clean_ai_response(response: &str) -> String {
    let mut cleaned = js_trim(response);
    if let Some(rest) = cleaned.strip_prefix("```markdown") {
        cleaned = rest;
    } else if let Some(rest) = cleaned.strip_prefix("```md") {
        cleaned = rest;
    } else if let Some(rest) = cleaned.strip_prefix("```") {
        cleaned = rest;
    }
    if let Some(rest) = cleaned.strip_suffix("```") {
        cleaned = rest;
    }
    js_trim(cleaned).to_string()
}

fn escape_regex(text: &str) -> String {
    let mut out = String::new();
    for c in text.chars() {
        if ".*+?^${}()|[]\\".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

static CREATED_VERB: LazyLock<Regex> = LazyLock::new(|| {
    Regex::with_flags(
        r#"(?:created|wrote|saved|generated)[^`\n]*?((?:[A-Za-z]:)?[/\\][^\s`"']+\.md)"#,
        "gi",
    )
    .expect("valid regex")
});
static BACKTICKED: LazyLock<Regex> =
    LazyLock::new(|| Regex::with_flags(r"`([^`]+\.md)`", "g").expect("valid regex"));

/// Markdown paths named in a reply, in the order the old TS tried them: after a
/// create verb, in backticks, then anything under `target_folder`.
pub fn created_file_candidates(response: &str, target_folder: &str) -> Vec<String> {
    let in_folder =
        Regex::with_flags(&format!(r#"({}[^\s`"']+\.md)"#, escape_regex(target_folder)), "gi");
    let mut candidates = Vec::new();
    let patterns = [Some(&*CREATED_VERB), Some(&*BACKTICKED), in_folder.as_ref().ok()];
    for pattern in patterns.into_iter().flatten() {
        for found in pattern.find_iter(response) {
            if let Some(range) = found.group(1) {
                candidates.push(response[range].to_string());
            }
        }
    }
    candidates
}

/// Items from an AI discovery reply as JSON text; `[]` when it does not parse.
pub fn parse_discovery_response(response: &str) -> String {
    let parsed = (|| {
        let mut cleaned = js_trim(response);
        if let Some(rest) = cleaned.strip_prefix("```json") {
            cleaned = rest;
        } else if let Some(rest) = cleaned.strip_prefix("```") {
            cleaned = rest;
        }
        if let Some(rest) = cleaned.strip_suffix("```") {
            cleaned = rest;
        }
        let value: Value = serde_json::from_str(js_trim(cleaned)).ok()?;
        let Value::Array(items) = value else { return None };
        let kept: Vec<Value> = items
            .into_iter()
            .filter_map(|item| {
                let object = item.as_object()?;
                let name = object.get("name").filter(|n| n.is_string())?;
                let kind = object.get("type")?.as_str()?;
                if kind != "file" && kind != "commit" {
                    return None;
                }
                let present = |key: &str| object.get(key).filter(|v| !v.is_null()).cloned();
                let mut out = Map::new();
                out.insert("name".into(), name.clone());
                if let Some(path) = present("path") {
                    out.insert("path".into(), path);
                }
                out.insert("type".into(), Value::String(kind.to_string()));
                out.insert(
                    "category".into(),
                    present("category").unwrap_or_else(|| {
                        Value::String(if kind == "commit" { "commit" } else { "source" }.into())
                    }),
                );
                let relevance = object
                    .get("relevance")
                    .filter(|v| v.is_number())
                    .cloned()
                    .unwrap_or_else(|| Value::from(50));
                out.insert("relevance".into(), relevance);
                out.insert(
                    "reason".into(),
                    present("reason").unwrap_or_else(|| Value::String(String::new())),
                );
                if let Some(hash) = present("hash") {
                    out.insert("hash".into(), hash);
                }
                Some(Value::Object(out))
            })
            .collect();
        Some(Value::Array(kept))
    })();
    parsed.unwrap_or_else(|| Value::Array(Vec::new())).to_string()
}

pub struct DiscoveryScope {
    pub include_source_files: bool,
    pub include_docs: bool,
    pub include_config_files: bool,
    pub include_git_history: bool,
    pub max_commits: String,
}

/// `max_commits` arrives already rendered the way JS template strings print a number.
pub fn build_discovery_prompt(
    feature_description: &str,
    keywords: &[String],
    scope: &DiscoveryScope,
    workspace_root: &str,
) -> String {
    let mut parts: Vec<String> = Vec::new();
    if scope.include_source_files {
        parts.push("source code files".into());
    }
    if scope.include_docs {
        parts.push("documentation files".into());
    }
    if scope.include_config_files {
        parts.push("configuration files".into());
    }
    if scope.include_git_history {
        parts.push(format!("recent git commits (up to {})", scope.max_commits));
    }
    let keywords_section = if keywords.is_empty() {
        String::new()
    } else {
        format!("\nKeywords to guide the search: {}", keywords.join(", "))
    };
    let scope_text =
        if parts.is_empty() { "source code files".to_string() } else { parts.join(", ") };
    format!("Discover files and commits related to this feature in the workspace at \"{workspace_root}\".\n\nFeature description: {feature_description}{keywords_section}\n\nSearch scope: {scope_text}\n\nFor each related item found, return a JSON array with objects containing:\n- \"name\": display name\n- \"path\": file path relative to workspace root (for files) or null (for commits)\n- \"type\": \"file\" or \"commit\"\n- \"category\": one of \"source\", \"test\", \"doc\", \"config\", \"commit\"\n- \"relevance\": 0-100 score\n- \"reason\": one-sentence explanation of relevance\n- \"hash\": commit hash (for commits only, null for files)\n\nReturn ONLY the JSON array, no other text.")
}
