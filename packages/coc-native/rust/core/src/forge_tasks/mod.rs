//! Forge's `src/tasks` behind the Tasks panel and plan generation: task file
//! names, the task tree scan (`scan`), the feature folder reads for
//! from-feature prompts (`feature`) and the AI prompts for plan generation.
//! YAML stays with the caller: the scan hands back each task's frontmatter
//! text and the feature reads hand back `related.yaml` as text. Prompt paths
//! arrive already converted to forward slashes by the caller.

mod feature;
mod scan;

pub use feature::{read_feature_folder, FeatureFolderFiles, FeatureReadError};
pub use scan::{
    frontmatter_of, group_documents, is_context_file, read_frontmatter, scan_archive_folder,
    scan_documents, scan_task_hierarchy, ScannedTaskDocument, ScannedTaskFolder, ScannedTaskGroup,
};

use crate::forge_utils::js_trim;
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
