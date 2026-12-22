//! forge's `scanForSkills`: the skills a GitHub location (through `gh` when it
//! is installed, else the REST API) or a local folder holds.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::remote::{decode_base64_text, Remote};
use super::source::{GitHubSource, ParsedSource};
use super::{extract_description_from_markdown, node_fs, node_path};

pub const SKILL_FILE: &str = "SKILL.md";
const NO_SKILLS: &str = "No valid skills found at this location.";

/// `DiscoveredSkill`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredSkill {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub already_exists: Option<bool>,
}

impl DiscoveredSkill {
    /// A `DiscoveredSkill[]` from its JSON text.
    pub fn list_from_json(json: &str) -> Result<Vec<Self>, String> {
        serde_json::from_str(json).map_err(|e| format!("invalid skills: {e}"))
    }
}

/// `ScanResult`: the skills, or why there are none.
pub type ScanResult = Result<Vec<DiscoveredSkill>, String>;

pub fn scan_result_json(result: &ScanResult) -> Value {
    match result {
        Ok(skills) => json!({ "success": true, "skills": skills }),
        Err(error) => json!({ "success": false, "error": error, "skills": [] }),
    }
}

/// `${value}` of a JSON value as JavaScript would print it.
pub(crate) fn js_text(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) => "null".into(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|v| if v.is_null() { String::new() } else { js_text(Some(v)) })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
        Some(other) => other.to_string(),
    }
}

pub(crate) fn is_type(item: &Value, kind: &str) -> bool {
    item.get("type").and_then(Value::as_str) == Some(kind)
}

fn is_skill_file(parsed: &Value) -> bool {
    parsed.get("name").and_then(Value::as_str) == Some(SKILL_FILE)
}

/// The text of a contents API answer's truthy `content`.
fn description_of(parsed: &Value) -> Option<String> {
    match parsed.get("content") {
        Some(Value::String(content)) if !content.is_empty() => {
            extract_description_from_markdown(&decode_base64_text(content))
        }
        _ => None,
    }
}

/// `scanForSkills(source, installPath)`.
pub fn scan_for_skills(
    source: &ParsedSource,
    install_path: &str,
    remote: &dyn Remote,
) -> ScanResult {
    match (source.kind.as_str(), &source.github, &source.local_path) {
        ("github", Some(github), _) => {
            if remote.gh_available() {
                scan_github_with_gh(github, install_path, remote)
            } else {
                scan_github_with_http(github, install_path, remote)
            }
        }
        ("local", _, Some(local)) if !local.is_empty() => scan_local(local, install_path),
        _ => Err("Invalid source configuration".into()),
    }
}

fn skill(
    name: String,
    description: Option<String>,
    path: String,
    install_path: &str,
) -> DiscoveredSkill {
    let already_exists = node_fs::exists(&node_path::join(&[install_path, &name]));
    DiscoveredSkill { name, description, path, already_exists: Some(already_exists) }
}

fn root_skill_name(repo_path: &str, github: &GitHubSource) -> String {
    let base = node_path::basename(repo_path);
    if base.is_empty() {
        github.repo.clone()
    } else {
        base
    }
}

fn gh_command(github: &GitHubSource, path: &str) -> String {
    format!("gh api repos/{}/{}/contents/{path}?ref={}", github.owner, github.repo, github.branch)
}

fn api_url(github: &GitHubSource, path: &str) -> String {
    format!(
        "https://api.github.com/repos/{}/{}/contents/{path}?ref={}",
        github.owner, github.repo, github.branch
    )
}

fn gh_json(remote: &dyn Remote, command: &str) -> Result<Option<Value>, String> {
    let stdout = remote.exec(command)?;
    Ok(serde_json::from_str(&stdout).ok().filter(|v: &Value| !v.is_null()))
}

fn gh_description(github: &GitHubSource, skill_path: &str, remote: &dyn Remote) -> Option<String> {
    let command = gh_command(github, &format!("{skill_path}/{SKILL_FILE}"));
    gh_json(remote, &command).ok().flatten().as_ref().and_then(description_of)
}

fn http_description(
    github: &GitHubSource,
    skill_path: &str,
    remote: &dyn Remote,
) -> Option<String> {
    let url = api_url(github, &format!("{skill_path}/{SKILL_FILE}"));
    remote.get_json(&url).ok().as_ref().and_then(description_of)
}

fn items_of(parsed: Value) -> Vec<Value> {
    match parsed {
        Value::Array(items) => items,
        other => vec![other],
    }
}

fn scan_github_with_gh(
    github: &GitHubSource,
    install_path: &str,
    remote: &dyn Remote,
) -> ScanResult {
    let repo_path = github.path.as_str();
    let listing = gh_json(remote, &gh_command(github, repo_path)).and_then(|parsed| {
        parsed.map(items_of).ok_or_else(|| "Failed to parse GitHub API response".to_owned())
    });
    let items = match listing {
        Ok(items) => items,
        Err(error) => {
            let check = gh_command(github, &format!("{repo_path}/{SKILL_FILE}"));
            if let Ok(Some(parsed)) = gh_json(remote, &check) {
                if is_skill_file(&parsed) {
                    let name = root_skill_name(repo_path, github);
                    let description = gh_description(github, repo_path, remote);
                    return Ok(vec![skill(name, description, repo_path.into(), install_path)]);
                }
            }
            return Err(format!("Failed to access GitHub repository: {error}"));
        }
    };
    let directories: Vec<String> = items
        .iter()
        .filter(|item| is_type(item, "dir"))
        .map(|item| js_text(item.get("name")))
        .collect();
    if items.iter().any(|item| is_type(item, "file") && is_skill_file(item)) {
        let name = root_skill_name(repo_path, github);
        let description = gh_description(github, repo_path, remote);
        return Ok(vec![skill(name, description, repo_path.into(), install_path)]);
    }
    let mut skills = Vec::new();
    for dir in directories {
        let skill_path =
            if repo_path.is_empty() { dir.clone() } else { format!("{repo_path}/{dir}") };
        let check = gh_command(github, &format!("{skill_path}/{SKILL_FILE}"));
        if let Ok(Some(parsed)) = gh_json(remote, &check) {
            if is_skill_file(&parsed) {
                let description = gh_description(github, &skill_path, remote);
                skills.push(skill(dir, description, skill_path, install_path));
            }
        }
    }
    if skills.is_empty() {
        return Err(NO_SKILLS.into());
    }
    Ok(skills)
}

fn scan_github_with_http(
    github: &GitHubSource,
    install_path: &str,
    remote: &dyn Remote,
) -> ScanResult {
    let repo_path = github.path.as_str();
    let listing = remote.get_json(&api_url(github, repo_path)).and_then(|parsed| match parsed {
        Value::Null => Err("Cannot read properties of null (reading 'name')".to_owned()),
        Value::Array(items) => Ok(Ok(items)),
        other if is_skill_file(&other) => Ok(Err(())),
        other => Ok(Ok(vec![other])),
    });
    let items = match listing {
        Ok(Ok(items)) => items,
        Ok(Err(())) => {
            // The path is the SKILL.md file itself.
            let name = root_skill_name(repo_path, github);
            let dir = node_path::dirname(repo_path);
            let description_path = if dir.is_empty() { repo_path.to_owned() } else { dir };
            let description = http_description(github, &description_path, remote);
            return Ok(vec![skill(name, description, repo_path.into(), install_path)]);
        }
        Err(error) => {
            let check = api_url(github, &format!("{repo_path}/{SKILL_FILE}"));
            if let Ok(parsed) = remote.get_json(&check) {
                if is_skill_file(&parsed) {
                    let name = root_skill_name(repo_path, github);
                    let description = http_description(github, repo_path, remote);
                    return Ok(vec![skill(name, description, repo_path.into(), install_path)]);
                }
            }
            return Err(format!(
                "Failed to access GitHub repository. The repository may be private or the path may not exist. Error: {error}"
            ));
        }
    };
    if items.iter().any(|item| is_type(item, "file") && is_skill_file(item)) {
        let name = root_skill_name(repo_path, github);
        let description = http_description(github, repo_path, remote);
        return Ok(vec![skill(name, description, repo_path.into(), install_path)]);
    }
    let mut skills = Vec::new();
    for item in items.iter().filter(|item| is_type(item, "dir")) {
        let dir = js_text(item.get("name"));
        let skill_path =
            if repo_path.is_empty() { dir.clone() } else { format!("{repo_path}/{dir}") };
        let check = api_url(github, &format!("{skill_path}/{SKILL_FILE}"));
        if let Ok(parsed) = remote.get_json(&check) {
            if is_skill_file(&parsed) {
                let description = http_description(github, &skill_path, remote);
                skills.push(skill(dir, description, skill_path, install_path));
            }
        }
    }
    if skills.is_empty() {
        return Err(NO_SKILLS.into());
    }
    Ok(skills)
}

fn local_description(skill_file: &str) -> Option<String> {
    node_fs::read_text(skill_file)
        .ok()
        .filter(|text| !text.is_empty())
        .and_then(|text| extract_description_from_markdown(&text))
}

fn scan_local(local_path: &str, install_path: &str) -> ScanResult {
    let skill_file = node_path::join(&[local_path, SKILL_FILE]);
    if node_fs::exists(&skill_file) {
        let name = node_path::basename(local_path);
        return Ok(vec![skill(
            name,
            local_description(&skill_file),
            local_path.into(),
            install_path,
        )]);
    }
    let Ok(entries) = node_fs::read_dir(local_path) else {
        return Err(format!("Failed to read directory: {local_path}"));
    };
    let mut skills = Vec::new();
    for entry in entries {
        let item_path = node_path::join(&[local_path, &entry.name]);
        if !node_fs::is_directory(&item_path) {
            continue;
        }
        let item_skill_file = node_path::join(&[&item_path, SKILL_FILE]);
        if node_fs::exists(&item_skill_file) {
            skills.push(skill(
                entry.name,
                local_description(&item_skill_file),
                item_path,
                install_path,
            ));
        }
    }
    if skills.is_empty() {
        return Err(NO_SKILLS.into());
    }
    Ok(skills)
}
