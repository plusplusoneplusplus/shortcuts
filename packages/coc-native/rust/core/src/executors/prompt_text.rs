//! The prompt text a queued task carries and the selected-skills directive
//! (was the pure half of coc `server/executors/prompt-builder.ts`).

use super::chat_mode::has_context;
use super::{as_str, get, is_present, js_string, js_trim, truthy};
use crate::forge_queue::build_follow_prompt_text;
use crate::forge_skills::node_path;
use serde_json::Value as Json;
use std::path::Path;

/// `findContextFileSuffix(planFilePath)`: points at a `CONTEXT.md` beside
/// the plan file when one exists.
pub fn find_context_file_suffix(plan_file_path: Option<&str>) -> Option<String> {
    let plan = plan_file_path.filter(|p| !p.is_empty())?;
    let context_path = node_path::join(&[&node_path::dirname(plan), "CONTEXT.md"]);
    Path::new(&context_path).exists().then(|| {
        format!("See context details in {}", coc_base::paths::to_native_path(&context_path))
    })
}

/// `a || b`: the first truthy value, else the last.
fn or<'a>(a: Option<&'a Json>, b: Option<&'a Json>) -> Option<&'a Json> {
    if truthy(a) {
        a
    } else {
        b
    }
}

/// `extractPrompt(task)`: the user-facing prompt of a queued task.
pub fn extract_prompt(task: Option<&Json>) -> String {
    let payload = get(task, "payload");
    let display_name = get(task, "displayName");
    match as_str(get(payload, "kind")) {
        Some("run-script") => {
            return format!("Run script: `{}`", js_string(get(payload, "script")))
        }
        Some("dream-run") => {
            let trigger = if as_str(get(payload, "trigger")) == Some("idle") {
                "idle-triggered"
            } else {
                "manual"
            };
            return format!(
                "Run {trigger} Dreams analysis for workspace {}",
                js_string(get(payload, "workspaceId"))
            );
        }
        Some("chat") => {}
        _ => {
            return match display_name.filter(|v| truthy(Some(v))) {
                Some(name) => js_string(Some(name)),
                None => format!("Queue task: {}", js_string(get(task, "type"))),
            };
        }
    }

    let chat_message = Json::String("Chat message".into());
    let prompt = js_string(or(or(get(payload, "prompt"), display_name), Some(&chat_message)));
    if has_context(payload, "taskGeneration") || has_context(payload, "resolveComments") {
        return prompt;
    }
    let ctx = get(payload, "context");
    if has_context(payload, "commitChat") {
        let commit = get(ctx, "commitChat");
        let mut parts =
            vec![format!("I'm asking about git commit {}.", js_string(get(commit, "commitHash")))];
        if truthy(get(commit, "commitMessage")) {
            parts.push(format!("Commit message: {}", js_string(get(commit, "commitMessage"))));
        }
        parts.push(format!("\n{prompt}"));
        return parts.join("\n");
    }
    if has_context(payload, "pullRequestChat") {
        let pr = get(ctx, "pullRequestChat");
        let label = if is_present(get(pr, "prNumber")) {
            format!("#{}", js_string(get(pr, "prNumber")))
        } else {
            js_string(get(pr, "prId"))
        };
        let mut parts = vec![format!("I'm asking about pull request {label}.")];
        if truthy(get(pr, "prTitle")) {
            parts.push(format!("PR title: {}", js_string(get(pr, "prTitle"))));
        }
        parts.push(format!("\n{prompt}"));
        return parts.join("\n");
    }
    if let Some(files) = get(ctx, "files").and_then(Json::as_array).filter(|f| !f.is_empty()) {
        let prompt_file = files.first().filter(|f| truthy(Some(f))).map(|f| js_string(Some(f)));
        let plan_file = files.get(1).filter(|f| !f.is_null()).map(|f| js_string(Some(f)));
        let additional = get(ctx, "blocks").and_then(Json::as_array).map(|blocks| {
            blocks
                .iter()
                .map(|b| match get(Some(b), "content") {
                    None | Some(Json::Null) => String::new(),
                    content => js_string(content),
                })
                .collect::<Vec<_>>()
                .join("\n\n")
        });
        let suffix = find_context_file_suffix(plan_file.as_deref());
        let base = match &prompt_file {
            Some(file) => build_follow_prompt_text(
                None,
                Some(file),
                plan_file.as_deref(),
                additional.as_deref(),
            ),
            None => build_follow_prompt_text(
                Some(&prompt),
                None,
                plan_file.as_deref(),
                additional.as_deref(),
            ),
        };
        return match suffix {
            Some(suffix) => format!("{base}\n\n{suffix}"),
            None => base,
        };
    }
    prompt
}

/// The selected skill names, deduplicated in first-seen order, without
/// blank ones.
fn unique_skills(selected: Option<&Json>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for skill in selected.and_then(Json::as_array).into_iter().flatten() {
        if let Some(name) = skill.as_str().filter(|s| !js_trim(s).is_empty()) {
            if !out.iter().any(|seen| seen == name) {
                out.push(name.to_owned());
            }
        }
    }
    out
}

/// The Ralph grilling directive, which goes before the user's message on every
/// grilling turn and never into the system message: where the skill is, and
/// the goal block the server parses. `goal_folders` is the notes/Plans folder
/// and the folders in it, for where the goal file goes; without it the
/// directive names no file.
pub fn ralph_grill_directive(goal_folders: Option<&Json>) -> String {
    let base = "Load and follow the `ultra-ralph` skill, `grill` section. The skill file is at ~/.coc/skills/ultra-ralph/SKILL.md.\n\nMachine contract (parser-required): After gathering answers and before ending, emit exactly one plain-text goal spec block starting with `## Goal`.";
    let Some(place) = goal_folders else { return base.to_owned() };
    let root = as_str(get(Some(place), "tasksRoot")).unwrap_or_default().replace('\\', "/");
    let folders = get(Some(place), "existingFolders").and_then(Json::as_array);
    let folders: Vec<&str> = folders
        .into_iter()
        .flatten()
        .filter_map(Json::as_str)
        .filter(|folder| *folder != "archive" && !folder.starts_with("archive/"))
        .collect();
    let folders = if folders.is_empty() { "(none yet)".to_owned() } else { folders.join(", ") };
    format!(
        "{base}\n\nGoal file: persist the final goal spec as a file at `{root}/<chosen-folder>/<descriptive-name>.goal.md` so it appears in the Notes tab and can be opened and edited manually. Pick the most relevant existing folder or create a new kebab-case one (≤3 words). Existing folders: {folders}. Do not write the goal file into the repository working tree."
    )
}

/// `resolveSelectedSkillReferences(selectedSkills, skillDirectories,
/// disabledSkills)`: `[{ name, skillFilePath }]`, the first directory
/// holding `<name>/SKILL.md` winning.
pub fn resolve_selected_skill_references(
    selected: Option<&Json>,
    directories: Option<&Json>,
    disabled: Option<&Json>,
) -> Json {
    let dirs: Vec<String> = directories
        .and_then(Json::as_array)
        .map(|d| d.iter().map(|v| js_string(Some(v))).collect())
        .unwrap_or_default();
    let skills = unique_skills(selected);
    if skills.is_empty() || dirs.is_empty() {
        return Json::Array(Vec::new());
    }
    let disabled: Vec<&str> = disabled
        .and_then(Json::as_array)
        .map(|d| d.iter().filter_map(Json::as_str).collect())
        .unwrap_or_default();
    let mut references = Vec::new();
    for name in skills {
        if disabled.contains(&name.as_str()) {
            continue;
        }
        for dir in &dirs {
            let path = node_path::join(&[dir, &name, "SKILL.md"]);
            if Path::new(&path).exists() {
                references.push(serde_json::json!({ "name": name, "skillFilePath": path }));
                break;
            }
        }
    }
    Json::Array(references)
}

/// `prependSelectedSkillsDirective(prompt, selectedSkills, references)`.
pub fn prepend_selected_skills_directive(
    prompt: &str,
    selected: Option<&Json>,
    references: Option<&Json>,
) -> String {
    let skills = unique_skills(selected);
    if skills.is_empty() {
        return prompt.to_owned();
    }
    let mut lines = vec![
        "<selected_skills>".to_owned(),
        format!("The user explicitly selected these skills: {}.", skills.join(", ")),
    ];
    if let Some(refs) = references.and_then(Json::as_array).filter(|r| !r.is_empty()) {
        lines.push(
            "Load the selected skill instructions from these SKILL.md files before proceeding:"
                .into(),
        );
        for r in refs {
            lines.push(format!(
                "- {}: {}",
                js_string(get(Some(r), "name")),
                js_string(get(Some(r), "skillFilePath"))
            ));
        }
    }
    lines.push("Apply the selected skill(s) to the request that follows.".into());
    lines.push("</selected_skills>".into());
    format!("{}\n\n{prompt}", lines.join("\n"))
}
