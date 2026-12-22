//! The decisions of coc's PR status fetcher (`pr-status-fetcher.ts`): which
//! provider service reads a PR (the ADO organization always comes from the
//! PR, never a configured default), the repository a branch-merged lookup
//! asks, and the snapshot a PR read becomes. Credentials and the provider
//! calls stay in coc.

use serde_json::Value;

use super::js_text::slice_units;
use crate::github::request::encode_uri_component;
use crate::schedules::iso_from_ms;
use crate::shared_git::pull_requests::{parse_url, PrIdentity};

/// The provider service for a PR's repository.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PrServiceKind {
    Github { owner: Option<String>, repo: Option<String> },
    Ado { org_url: String, project: Option<String>, repo: Option<String> },
}

/// The remote URL credentials are resolved for, and the service to create.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PrServicePlan {
    pub remote_url: String,
    pub service: PrServiceKind,
}

fn or_undefined(part: Option<&str>) -> &str {
    part.unwrap_or("undefined")
}

/// The service plan for a PR identity (`provider`, `host`, `repoPath`).
pub fn pr_service_plan(provider: &str, host: &str, repo_path: &str) -> PrServicePlan {
    let mut parts = repo_path.split('/');
    let (org, project, repo) = (parts.next(), parts.next(), parts.next());
    let owned = |part: Option<&str>| part.map(str::to_owned);
    if provider == "github" {
        return PrServicePlan {
            remote_url: format!("https://{host}/{}/{}", or_undefined(org), or_undefined(project)),
            service: PrServiceKind::Github { owner: owned(org), repo: owned(project) },
        };
    }
    let org_url = if host == "dev.azure.com" {
        format!("https://dev.azure.com/{}", encode_uri_component(or_undefined(org)))
    } else {
        format!("https://{host}")
    };
    PrServicePlan {
        remote_url: format!(
            "https://dev.azure.com/{}/{}/_git/{}",
            or_undefined(org),
            or_undefined(project),
            or_undefined(repo)
        ),
        service: PrServiceKind::Ado { org_url, project: owned(project), repo: owned(repo) },
    }
}

/// `repoPath.split('/').pop()`: the repository name the checks and list
/// calls take.
pub fn repo_name(repo_path: &str) -> &str {
    repo_path.rsplit('/').next().unwrap_or(repo_path)
}

/// The PR identity of a repository (a made-up PR number; only the repo part
/// is used) and the repository name its merged-PR list call takes. `None`
/// when the URL is not a supported repository.
pub fn branch_merged_target(repo_url: &str) -> Option<(PrIdentity, String)> {
    let base = repo_url.strip_suffix(".git").unwrap_or(repo_url).trim_end_matches('/');
    let url = if base.contains("dev.azure.com") || base.contains("visualstudio.com") {
        format!("{base}/pullrequest/1")
    } else {
        format!("{base}/pull/1")
    };
    let pr = parse_url(&url)?;
    let repo = if pr.provider == "github" {
        pr.repo_path.clone()
    } else {
        repo_name(&pr.repo_path).to_owned()
    };
    Some((pr, repo))
}

/// The provider fields a snapshot reads from a PR read's `raw`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PrRawFields {
    pub merge_commit_sha: Option<Value>,
    pub last_merge_commit_id: Option<Value>,
    pub additions: Option<Value>,
    pub deletions: Option<Value>,
    pub changed_files: Option<Value>,
}

/// A PR read, as the snapshot needs it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PrReadResult {
    pub status: String,
    /// The title when it is a string.
    pub title: Option<String>,
    pub raw: PrRawFields,
    /// `mergedAt.getTime()` when `mergedAt` is a `Date` (NaN for an invalid one).
    pub merged_at_ms: Option<f64>,
}

/// The state of a watched PR.
#[derive(Clone, Debug, PartialEq)]
pub struct PrStatusSnapshot {
    pub status: String,
    pub title: String,
    pub url: String,
    pub merge_commit: Option<String>,
    pub additions: Option<f64>,
    pub deletions: Option<f64>,
    pub changed_files: Option<f64>,
    pub merged_at: Option<String>,
}

fn string_or_none(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?.trim();
    (!text.is_empty()).then(|| text.to_owned())
}

/// A finite, non-negative count, floored.
fn count(value: Option<&Value>) -> Option<f64> {
    let Some(Value::Number(n)) = value else { return None };
    let n = n.as_f64()?;
    (n.is_finite() && n >= 0.0).then(|| n.floor())
}

/// The snapshot a PR read becomes: the title cut to 300 UTF-16 units, the
/// merge commit of a merged PR, GitHub's diff size when it reports both
/// additions and deletions, the merge time of a valid date.
pub fn pr_status_snapshot(provider: &str, url: &str, result: &PrReadResult) -> PrStatusSnapshot {
    let merge_commit = if result.status == "merged" {
        string_or_none(if provider == "github" {
            result.raw.merge_commit_sha.as_ref()
        } else {
            result.raw.last_merge_commit_id.as_ref()
        })
    } else {
        None
    };
    let additions = count(result.raw.additions.as_ref());
    let deletions = count(result.raw.deletions.as_ref());
    let has_diff = additions.is_some() && deletions.is_some();
    PrStatusSnapshot {
        status: result.status.clone(),
        title: result.title.as_deref().map(|t| slice_units(t, 300)).unwrap_or_default(),
        url: url.to_owned(),
        merge_commit,
        additions: additions.filter(|_| has_diff),
        deletions: deletions.filter(|_| has_diff),
        changed_files: count(result.raw.changed_files.as_ref()).filter(|_| has_diff),
        merged_at: result.merged_at_ms.and_then(|ms| iso_from_ms(ms).ok()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plans_github_and_ado_services() {
        assert_eq!(
            pr_service_plan("github", "github.com", "o/r"),
            PrServicePlan {
                remote_url: "https://github.com/o/r".into(),
                service: PrServiceKind::Github { owner: Some("o".into()), repo: Some("r".into()) },
            }
        );
        assert_eq!(
            pr_service_plan("ado", "dev.azure.com", "my org/My Proj/repo"),
            PrServicePlan {
                remote_url: "https://dev.azure.com/my org/My Proj/_git/repo".into(),
                service: PrServiceKind::Ado {
                    org_url: "https://dev.azure.com/my%20org".into(),
                    project: Some("My Proj".into()),
                    repo: Some("repo".into()),
                },
            }
        );
        let plan = pr_service_plan("ado", "contoso.visualstudio.com", "contoso/proj/repo");
        assert_eq!(plan.remote_url, "https://dev.azure.com/contoso/proj/_git/repo");
        assert_eq!(
            plan.service,
            PrServiceKind::Ado {
                org_url: "https://contoso.visualstudio.com".into(),
                project: Some("proj".into()),
                repo: Some("repo".into()),
            }
        );
        assert_eq!(
            pr_service_plan("github", "github.com", "o").remote_url,
            "https://github.com/o/undefined"
        );
    }

    #[test]
    fn finds_the_branch_merged_repository() {
        let (pr, repo) = branch_merged_target("https://github.com/o/r.git").unwrap();
        assert_eq!(
            (pr.provider.as_str(), pr.repo_path.as_str(), repo.as_str()),
            ("github", "o/r", "o/r")
        );
        let (pr, repo) =
            branch_merged_target("https://dev.azure.com/org/proj/_git/repo//").unwrap();
        assert_eq!(
            (pr.provider.as_str(), pr.repo_path.as_str(), repo.as_str()),
            ("ado", "org/proj/repo", "repo")
        );
        assert!(branch_merged_target("https://gitlab.com/o/r").is_none());
        assert!(branch_merged_target("not a url").is_none());
        assert_eq!(repo_name("org/proj/repo"), "repo");
        assert_eq!(repo_name("repo"), "repo");
    }
}
