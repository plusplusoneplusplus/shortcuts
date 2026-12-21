//! Validation and planning of a sandbox create request's repo lists.

use std::collections::HashSet;

use serde_json::Value;

use crate::sandbox_cache::repo_key;
use crate::sandbox_lifecycle::base_ref_error;
use crate::sandbox_repo_url::{parse, ParsedRepoUrl};

pub const MAX_REPOS: usize = 20;
pub const MAX_SETUP_COMMAND: usize = 2000;
pub const MAX_REQUEST_ID: usize = 200;

#[derive(Debug, PartialEq, Eq)]
pub struct PlannedRepo {
    pub parsed: ParsedRepoUrl,
    pub name: String,
    pub base_ref: Option<String>,
    pub read_only: bool,
    pub setup_command: Option<String>,
}

fn is_js_space(ch: char) -> bool {
    ch == '\u{feff}' || (ch.is_whitespace() && ch != '\u{85}')
}

fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn parse_url(repo: &Value) -> Result<ParsedRepoUrl, String> {
    match repo.get("url").and_then(Value::as_str) {
        Some(url) => parse(url),
        None => Err("repo url is required".to_owned()),
    }
}

fn key_of(parsed: &ParsedRepoUrl) -> String {
    repo_key(&parsed.host, &parsed.segments)
}

fn is_unset(value: Option<&Value>) -> bool {
    matches!(value, None | Some(Value::Null))
}

fn plan_list(
    repos: &[Value],
    label: &str,
    used: &mut HashSet<String>,
) -> Result<Vec<PlannedRepo>, String> {
    let mut planned = Vec::with_capacity(repos.len());
    for (index, repo) in repos.iter().enumerate() {
        let prefix = format!("{label}[{index}]");
        let parsed = parse_url(repo).map_err(|error| format!("{prefix}: {error}"))?;

        let mut base_ref = None;
        match repo.get("baseRef") {
            None | Some(Value::Null) => {}
            Some(Value::String(text)) if text.is_empty() => {}
            Some(Value::String(text)) => {
                let trimmed = js_trim(text);
                if !trimmed.is_empty() {
                    let units: Vec<u16> = trimmed.encode_utf16().collect();
                    if let Some(error) = base_ref_error(&units) {
                        return Err(format!("{prefix}: {error}"));
                    }
                    base_ref = Some(trimmed.to_owned());
                }
            }
            Some(_) => return Err(format!("{prefix}: baseRef must be a string")),
        }

        let mut name = parsed.name.clone();
        let mut n = 2;
        while used.contains(&name.to_lowercase()) {
            name = format!("{}-{n}", parsed.name);
            n += 1;
        }
        used.insert(name.to_lowercase());

        let mut setup_command = None;
        if !is_unset(repo.get("setupCommand")) {
            let Some(text) = repo["setupCommand"].as_str() else {
                return Err(format!("{prefix}: setupCommand must be a string"));
            };
            if utf16_len(text) > MAX_SETUP_COMMAND {
                return Err(format!(
                    "{prefix}: setupCommand is longer than {MAX_SETUP_COMMAND} characters"
                ));
            }
            let trimmed = js_trim(text);
            if !trimmed.is_empty() {
                setup_command = Some(trimmed.to_owned());
            }
        }

        planned.push(PlannedRepo {
            parsed,
            name,
            base_ref,
            read_only: repo.get("readOnly") == Some(&Value::Bool(true)),
            setup_command,
        });
    }
    Ok(planned)
}

/// The repos a create request checks out up front.
pub fn plan_repos(repos: Option<&Value>) -> Result<Vec<PlannedRepo>, String> {
    let list = match repos {
        Some(Value::Array(list)) if !list.is_empty() => list,
        _ => return Err("repos must list at least one repo".to_owned()),
    };
    if list.len() > MAX_REPOS {
        return Err(format!("repos may list at most {MAX_REPOS} repos"));
    }
    plan_list(list, "repos", &mut HashSet::new())
}

/// Repos a sandbox may add later; their folder names never clash with the checked-out ones.
pub fn plan_available(
    available: Option<&Value>,
    planned: &[PlannedRepo],
) -> Result<Vec<PlannedRepo>, String> {
    let list = match available {
        None | Some(Value::Null) => return Ok(Vec::new()),
        Some(Value::Array(list)) => list,
        Some(_) => return Err("available must be a list of repos".to_owned()),
    };
    if planned.len() + list.len() > MAX_REPOS {
        return Err(format!("repos and available may list at most {MAX_REPOS} repos together"));
    }
    let checked_out: HashSet<String> = planned.iter().map(|repo| key_of(&repo.parsed)).collect();
    let mut used: HashSet<String> = planned.iter().map(|repo| repo.name.to_lowercase()).collect();
    let fresh: Vec<Value> = list
        .iter()
        .filter(|repo| match parse_url(repo) {
            Ok(parsed) => !checked_out.contains(&key_of(&parsed)),
            Err(_) => true,
        })
        .cloned()
        .collect();
    plan_list(&fresh, "available", &mut used)
}

/// A create request's retry key, trimmed; `None` when absent.
pub fn parse_request_id(value: Option<&Value>) -> Result<Option<String>, String> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) if text.is_empty() => Ok(None),
        Some(Value::String(text)) if utf16_len(js_trim(text)) <= MAX_REQUEST_ID => {
            let trimmed = js_trim(text);
            Ok((!trimmed.is_empty()).then(|| trimmed.to_owned()))
        }
        Some(_) => {
            Err(format!("requestId must be a string of at most {MAX_REQUEST_ID} characters"))
        }
    }
}

/// Refs to try, in order, to find a checkout's base commit. `head` is the
/// shared clone's default branch, used only when no `base_ref` is set.
pub fn base_ref_candidates(base_ref: Option<&str>, head: Option<&str>) -> Vec<String> {
    match base_ref.filter(|name| !name.is_empty()) {
        Some(name) => vec![
            format!("refs/remotes/origin/{name}"),
            format!("refs/tags/{name}"),
            name.to_owned(),
        ],
        None => head
            .filter(|name| !name.is_empty())
            .map(|name| format!("refs/remotes/origin/{name}"))
            .into_iter()
            .chain(std::iter::once("HEAD".to_owned()))
            .collect(),
    }
}

/// Whether two repo URLs name the same repository (same host and path, any scheme or `.git`).
pub fn same_repo_url(a: &str, b: &str) -> bool {
    match (parse(a), parse(b)) {
        (Ok(left), Ok(right)) => key_of(&left) == key_of(&right),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn plans_names_and_options() {
        let repos = json!([
            { "url": "https://github.com/a/app.git", "baseRef": " main ", "setupCommand": "  npm ci ", "readOnly": true },
            { "url": "https://github.com/b/App.git", "baseRef": "" },
        ]);
        let planned = plan_repos(Some(&repos)).unwrap();
        assert_eq!(planned[0].name, "app");
        assert_eq!(planned[0].base_ref.as_deref(), Some("main"));
        assert_eq!(planned[0].setup_command.as_deref(), Some("npm ci"));
        assert!(planned[0].read_only);
        assert_eq!(planned[1].name, "App-2");
        assert_eq!(planned[1].base_ref, None);
    }

    #[test]
    fn reports_indexed_errors() {
        let bad = |repo: Value| plan_repos(Some(&json!([repo]))).unwrap_err();
        assert_eq!(bad(json!(null)), "repos[0]: repo url is required");
        assert_eq!(
            bad(json!({ "url": "https://github.com/a/b", "baseRef": 3 })),
            "repos[0]: baseRef must be a string"
        );
        assert_eq!(
            bad(json!({ "url": "https://github.com/a/b", "baseRef": "a..b" })),
            "repos[0]: baseRef must not contain \"..\""
        );
        assert_eq!(
            bad(json!({ "url": "https://github.com/a/b", "setupCommand": 1 })),
            "repos[0]: setupCommand must be a string"
        );
        assert_eq!(plan_repos(None).unwrap_err(), "repos must list at least one repo");
        assert_eq!(plan_repos(Some(&json!([]))).unwrap_err(), "repos must list at least one repo");
    }

    #[test]
    fn available_skips_checked_out_and_avoids_name_clashes() {
        let planned = plan_repos(Some(&json!([{ "url": "https://github.com/a/app" }]))).unwrap();
        let available = json!([{ "url": "https://github.com/A/APP.git" }, { "url": "https://github.com/b/app" }]);
        let result = plan_available(Some(&available), &planned).unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].name, "app-2");
        assert_eq!(
            plan_available(Some(&json!("x")), &planned).unwrap_err(),
            "available must be a list of repos"
        );
        assert!(plan_available(None, &planned).unwrap().is_empty());
    }

    #[test]
    fn base_candidates_prefer_remote_branch_then_tag_then_name() {
        assert_eq!(
            base_ref_candidates(Some("v1"), Some("main")),
            ["refs/remotes/origin/v1", "refs/tags/v1", "v1"]
        );
        assert_eq!(base_ref_candidates(None, Some("main")), ["refs/remotes/origin/main", "HEAD"]);
        assert_eq!(base_ref_candidates(Some(""), None), ["HEAD"]);
    }

    #[test]
    fn same_repo_ignores_scheme_case_and_suffix() {
        assert!(same_repo_url("https://github.com/A/app.git", "git@github.com:a/APP"));
        assert!(!same_repo_url("https://github.com/a/app", "https://github.com/a/other"));
        assert!(!same_repo_url("not a url", "not a url"));
    }

    #[test]
    fn request_ids_are_trimmed_and_bounded() {
        assert_eq!(parse_request_id(Some(&json!("  k "))).unwrap().as_deref(), Some("k"));
        assert_eq!(parse_request_id(Some(&json!("  "))).unwrap(), None);
        assert_eq!(parse_request_id(None).unwrap(), None);
        assert!(parse_request_id(Some(&json!(5))).is_err());
        assert!(parse_request_id(Some(&json!("x".repeat(201)))).is_err());
    }
}
