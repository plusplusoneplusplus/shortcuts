//! forge's `installSkills`: copy scanned skills into an install folder, from a
//! local folder or a GitHub location (REST API first, `gh` when that fails).

use serde::Serialize;
use serde_json::{json, Value};

use super::remote::{decode_base64_text, Remote};
use super::scanner::{is_type, js_text, DiscoveredSkill};
use super::source::{GitHubSource, ParsedSource};
use super::{node_fs, node_path};

/// `InstallDetail`; `action` is `installed`, `replaced`, `skipped` or `failed`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct InstallDetail {
    pub name: String,
    pub success: bool,
    pub action: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

impl InstallDetail {
    pub fn done(name: &str, action: &'static str) -> Self {
        InstallDetail { name: name.into(), success: true, action, reason: None }
    }
    pub fn skipped(name: &str, reason: &str) -> Self {
        InstallDetail {
            name: name.into(),
            success: true,
            action: "skipped",
            reason: Some(reason.into()),
        }
    }
    pub fn failed(name: &str, reason: String) -> Self {
        InstallDetail { name: name.into(), success: false, action: "failed", reason: Some(reason) }
    }
}

/// `InstallResult`: counts plus one detail per skill, in order.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct InstallResult {
    pub details: Vec<InstallDetail>,
}

impl InstallResult {
    pub fn push(&mut self, detail: InstallDetail) {
        self.details.push(detail);
    }

    pub fn to_json(&self) -> Value {
        let count =
            |pred: &dyn Fn(&InstallDetail) -> bool| self.details.iter().filter(|d| pred(d)).count();
        json!({
            "installed": count(&|d| d.success && d.action != "skipped"),
            "skipped": count(&|d| d.action == "skipped"),
            "failed": count(&|d| !d.success),
            "details": self.details,
        })
    }
}

pub const DECLINED: &str = "User declined to replace existing skill";

/// `installSkills(skills, source, installPath, async () => replace)`.
pub fn install_skills(
    skills: &[DiscoveredSkill],
    source: &ParsedSource,
    install_path: &str,
    replace: bool,
    remote: &dyn Remote,
) -> InstallResult {
    let mut result = InstallResult::default();
    let _ = node_fs::ensure_directory(install_path);
    for skill in skills {
        let target = node_path::join(&[install_path, &skill.name]);
        let attempt = (|| -> Result<Option<InstallDetail>, String> {
            if node_fs::exists(&target) {
                if !replace {
                    return Ok(Some(InstallDetail::skipped(&skill.name, DECLINED)));
                }
                node_fs::remove_all(&target)?;
            }
            match (source.kind.as_str(), &source.github, &source.local_path) {
                ("github", Some(github), _) => {
                    install_from_github(github, &skill.path, &target, remote)?
                }
                ("local", _, Some(local)) if !local.is_empty() => {
                    node_fs::copy_skill_directory(&skill.path, &target)?
                }
                _ => return Err("Invalid source configuration".into()),
            }
            Ok(None)
        })();
        result.push(match attempt {
            Ok(Some(skipped)) => skipped,
            Ok(None) => InstallDetail::done(
                &skill.name,
                if skill.already_exists == Some(true) { "replaced" } else { "installed" },
            ),
            Err(error) => InstallDetail::failed(&skill.name, error),
        });
    }
    result
}

fn install_from_github(
    github: &GitHubSource,
    skill_path: &str,
    target: &str,
    remote: &dyn Remote,
) -> Result<(), String> {
    match copy_tree(github, skill_path, target, remote, false) {
        Ok(()) => Ok(()),
        Err(http_error) => {
            if !remote.gh_available() {
                return Err(http_error);
            }
            copy_tree(github, skill_path, target, remote, true)
        }
    }
}

fn copy_tree(
    github: &GitHubSource,
    skill_path: &str,
    target: &str,
    remote: &dyn Remote,
    with_gh: bool,
) -> Result<(), String> {
    let _ = node_fs::ensure_directory(target);
    let parsed = if with_gh {
        let command = format!(
            "gh api repos/{}/{}/contents/{skill_path}?ref={}",
            github.owner, github.repo, github.branch
        );
        let stdout = remote.exec(&command)?;
        serde_json::from_str::<Value>(&stdout)
            .ok()
            .filter(|v| !v.is_null())
            .ok_or("Failed to parse GitHub API response")?
    } else {
        remote.get_json(&format!(
            "https://api.github.com/repos/{}/{}/contents/{skill_path}?ref={}",
            github.owner, github.repo, github.branch
        ))?
    };
    let items = match parsed {
        Value::Array(items) => items,
        other => vec![other],
    };
    for item in &items {
        let name = js_text(item.get("name"));
        let item_target = node_path::join(&[target, &name]);
        if is_type(item, "dir") {
            let sub = if skill_path.is_empty() { name } else { format!("{skill_path}/{name}") };
            copy_tree(github, &sub, &item_target, remote, with_gh)?;
        } else if is_type(item, "file") {
            match (item.get("download_url"), item.get("content")) {
                (Some(Value::String(url)), _) if !url.is_empty() => {
                    let content = remote.download(url)?;
                    node_fs::write_text(&item_target, &content);
                }
                (_, Some(Value::String(content))) if !content.is_empty() => {
                    node_fs::write_text(&item_target, &decode_base64_text(content));
                }
                _ => {}
            }
        }
    }
    Ok(())
}
