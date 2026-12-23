//! The repos a connected GitHub or Azure DevOps account lists, as the "Add
//! context" pickers show them. The caller does the requests and holds the
//! account's token.

use std::sync::LazyLock;

use regex::Regex;

use super::{items, text, text_of};
use crate::ralph::json::Js;
use crate::repo_files::locale_compare;

fn github_summary(repo: &Js) -> Option<Js> {
    let (name, url) = (repo.prop("full_name"), repo.prop("clone_url"));
    if !name.truthy() || !url.truthy() {
        return None;
    }
    let set = |key: &str| Some(repo.prop(key)).filter(Js::truthy).unwrap_or(Js::Undef);
    Some(Js::obj(vec![
        ("name", name),
        ("url", url),
        ("webUrl", set("html_url")),
        ("defaultBranch", set("default_branch")),
        ("private", Some(repo.prop("private")).filter(is_bool).unwrap_or(Js::Undef)),
        ("updatedAt", set("pushed_at")),
    ]))
}

fn is_bool(value: &Js) -> bool {
    matches!(value, Js::Bool(_))
}

fn name_of(repo: &Js) -> String {
    text(repo, "name")
}

/// `{ list, query, exact? }`: the listed repos whose name holds `query`
/// (lower case), after `exact`, the answer for the repo it names. Answers
/// `{ repos, lookUp }`; `lookUp` asks for `exact`, since the query names one
/// repo that the list does not have.
pub(super) fn github(op: &Js) -> Js {
    static OWNER_REPO: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$").expect("a valid pattern")
    });
    let query = text(op, "query");
    let mut repos: Vec<Js> = items(op, "list")
        .iter()
        .filter_map(github_summary)
        .filter(|repo| query.is_empty() || name_of(repo).to_lowercase().contains(&query))
        .collect();
    let found = repos.iter().any(|repo| name_of(repo).to_lowercase() == query);
    let look_up = OWNER_REPO.is_match(&query) && !found;
    if let Some(exact) = github_summary(&op.prop("exact")) {
        repos.insert(0, exact);
    }
    Js::obj(vec![("repos", Js::Arr(repos)), ("lookUp", Js::Bool(look_up))])
}

/// The string `key` of every entry of an Azure DevOps list answer, sorted.
pub(super) fn ado_names(op: &Js) -> Js {
    let key = text(op, "key");
    let mut names: Vec<String> = items(&op.prop("json"), "value")
        .iter()
        .filter_map(|entry| text_of(&entry.prop(&key)))
        .collect();
    names.sort_by(|a, b| locale_compare(a, b));
    Js::Arr(names.into_iter().map(Js::Str).collect())
}

/// The enabled repos of an Azure DevOps list answer, by name. Clone URLs
/// carry the organization as a user name; it is dropped.
pub(super) fn ado_repos(json: &Js) -> Js {
    let mut repos: Vec<Js> = items(json, "value")
        .iter()
        .filter(|repo| repo.prop("isDisabled") != Js::Bool(true))
        .filter_map(|repo| {
            let (name, url) = (text_of(&repo.prop("name"))?, text_of(&repo.prop("remoteUrl"))?);
            let branch = text_of(&repo.prop("defaultBranch"))
                .map(|b| b.strip_prefix("refs/heads/").map_or(b.clone(), str::to_owned));
            Some(Js::obj(vec![
                ("name", Js::Str(name)),
                ("url", Js::Str(without_user(&url))),
                ("webUrl", Js::opt_str(text_of(&repo.prop("webUrl")).as_deref())),
                ("defaultBranch", Js::opt_str(branch.as_deref())),
            ]))
        })
        .collect();
    repos.sort_by(|a, b| locale_compare(&name_of(a), &name_of(b)));
    Js::Arr(repos)
}

fn without_user(url: &str) -> String {
    let Some(rest) = url.strip_prefix("https://") else { return url.to_owned() };
    match rest.split_once('@') {
        Some((user, host)) if !user.is_empty() && !user.contains('/') => format!("https://{host}"),
        _ => url.to_owned(),
    }
}

/// The repos whose name holds `query` (lower case): the exact match, then
/// prefix matches, then the rest, alphabetical within each.
pub(super) fn rank(repos: Vec<Js>, query: &str) -> Js {
    if query.is_empty() {
        return Js::Arr(repos);
    }
    let mut ranked: Vec<(u8, String, Js)> = repos
        .into_iter()
        .filter_map(|repo| {
            let name = name_of(&repo);
            let lower = name.to_lowercase();
            let rank = match lower.find(query)? {
                0 if lower == query => 0,
                0 => 1,
                _ => 2,
            };
            Some((rank, name, repo))
        })
        .collect();
    ranked.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| locale_compare(&a.1, &b.1)));
    Js::Arr(ranked.into_iter().map(|(_, _, repo)| repo).collect())
}
