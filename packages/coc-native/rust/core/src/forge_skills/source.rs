//! forge's `detectSource` and `resolveClawHubToGitHub`: what a skills source
//! string names (GitHub URL, ClawHub URL or local path), with the old messages.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::remote::Remote;
use super::{
    find_github_repos, is_local_path, node_fs, node_path, parse_clawhub_url, parse_github_url,
};
use crate::forge_utils::js_trim;

pub const AMBIGUOUS: &str =
    "Could not determine source type. Use full GitHub URL or absolute/relative path.";
pub const INVALID_GITHUB_URL: &str =
    "Invalid GitHub URL. Expected: https://github.com/owner/repo/tree/branch/path";
pub const INVALID_CLAWHUB_URL: &str = "Invalid ClawHub URL. Expected: clawhub.ai/owner/skill-name";
pub const CLAWHUB_NO_GITHUB_URL: &str = "Could not find GitHub repository for this ClawHub skill. Please provide the GitHub URL directly.";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitHubSource {
    pub owner: String,
    pub repo: String,
    pub branch: String,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClawHubSource {
    pub owner: String,
    pub slug: String,
}

/// `ParsedSource`: `type` is `github`, `local`, `bundled` or `clawhub`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedSource {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub github: Option<GitHubSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clawhub: Option<ClawHubSource>,
}

impl ParsedSource {
    /// A `ParsedSource` from its JSON text.
    pub fn from_json(json: &str) -> Result<Self, String> {
        serde_json::from_str(json).map_err(|e| format!("invalid source: {e}"))
    }

    fn github(github: GitHubSource) -> Self {
        ParsedSource {
            kind: "github".into(),
            github: Some(github),
            local_path: None,
            clawhub: None,
        }
    }
}

/// `{ success: true, source }` or `{ success: false, error }`.
pub type DetectResult = Result<ParsedSource, String>;

pub fn detect_result_json(result: &DetectResult) -> Value {
    match result {
        Ok(source) => json!({ "success": true, "source": source }),
        Err(error) => json!({ "success": false, "error": error }),
    }
}

fn starts_with_host(input: &str, host: &str) -> bool {
    input.starts_with(&format!("https://{host}"))
        || input.starts_with(&format!("http://{host}"))
        || input.starts_with(host)
}

/// `resolveLocalPath`: `~` expanded against `home`, relative paths resolved
/// against the workspace root (else `cwd`), then normalized.
fn resolve_local_path(input: &str, workspace_root: Option<&str>, cwd: &str, home: &str) -> String {
    let mut resolved = input.to_owned();
    if let Some(rest) = resolved.strip_prefix('~') {
        resolved = node_path::join(&[home, rest]);
    }
    if !node_path::is_absolute(&resolved) {
        let base = workspace_root.filter(|w| !w.is_empty()).unwrap_or(cwd);
        resolved = node_path::resolve(cwd, &[base, &resolved]);
    }
    node_path::normalize(&resolved)
}

/// `detectSource(input, workspaceRoot)`; `cwd` and `home` stand for
/// `process.cwd()` and `os.homedir()`.
pub fn detect_source(
    input: &str,
    workspace_root: Option<&str>,
    cwd: &str,
    home: &str,
) -> DetectResult {
    let trimmed = js_trim(input);
    if trimmed.is_empty() {
        return Err(AMBIGUOUS.into());
    }
    if starts_with_host(trimmed, "clawhub.ai") {
        let [owner, slug] = parse_clawhub_url(trimmed).ok_or(INVALID_CLAWHUB_URL)?;
        return Ok(ParsedSource {
            kind: "clawhub".into(),
            github: None,
            local_path: None,
            clawhub: Some(ClawHubSource { owner, slug }),
        });
    }
    if starts_with_host(trimmed, "github.com") {
        let [owner, repo, branch, path] = parse_github_url(trimmed).ok_or(INVALID_GITHUB_URL)?;
        return Ok(ParsedSource::github(GitHubSource { owner, repo, branch, path }));
    }
    if is_local_path(trimmed) {
        let resolved = resolve_local_path(trimmed, workspace_root, cwd, home);
        if !node_fs::exists(&resolved) {
            return Err(format!("Path not found: {trimmed}"));
        }
        return Ok(ParsedSource {
            kind: "local".into(),
            github: None,
            local_path: Some(resolved),
            clawhub: None,
        });
    }
    Err(AMBIGUOUS.into())
}

/// `resolveClawHubToGitHub(source)`: the ClawHub page's GitHub repository,
/// preferring one named like the skill.
pub fn resolve_clawhub_to_github(source: &ParsedSource, remote: &dyn Remote) -> DetectResult {
    let Some(ClawHubSource { owner, slug }) = &source.clawhub else {
        return Err(INVALID_CLAWHUB_URL.into());
    };
    let html = remote
        .download(&format!("https://clawhub.ai/{owner}/{slug}"))
        .map_err(|error| format!("Failed to fetch ClawHub page: {error}"))?;
    let matches = find_github_repos(&html);
    let wanted = slug.to_lowercase();
    let best = matches
        .iter()
        .find(|[_, repo]| repo.to_lowercase() == wanted)
        .or_else(|| matches.first())
        .ok_or(CLAWHUB_NO_GITHUB_URL)?;
    Ok(ParsedSource::github(GitHubSource {
        owner: best[0].clone(),
        repo: best[1].clone(),
        branch: "main".into(),
        path: String::new(),
    }))
}
