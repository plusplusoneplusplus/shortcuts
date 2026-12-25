//! What a project (repo group) shows across its repos: the aggregated chat
//! list, token usage, notifications, group search, the MCP servers its chats
//! get, and which chats it owns or archives. Was coc's
//! `server/workspaces/repo-group-chat-feed.ts`, `project-usage.ts`,
//! `project-notifications.ts`, `repo-group-content-search.ts`,
//! `workspace-mcp-resolver.ts`, `project-chat-ownership.ts` and the
//! `resolved-thread-archiver.ts` rules, and those of remote repo lists.
//!
//! The caller keeps the process store, the queues, the network and its
//! subscriptions; it passes the few fields a decision reads and applies the
//! answer to its own records.

pub mod feed;
pub mod mcp;
pub mod notifications;
pub mod remote_repos;
pub mod search;
pub mod threads;
pub mod usage;

pub use crate::store::project_chats as chats;

use crate::ralph::json::Js;

/// Runs one stateless operation; `op` names it.
pub fn run(op: &Js) -> Result<Js, String> {
    Ok(match op.prop("op").js_string().as_str() {
        "parseFeedQuery" => feed::parse_query(&op.prop("params")),
        "anchorMcpServer" => mcp::anchor(&op.prop("config"), &text(op, "rootPath")),
        "mcpFingerprint" => Js::Str(mcp::fingerprint(&op.prop("config"))),
        "mergeMcpServers" => mcp::merge(op),
        "runtimeMcpServers" => mcp::runtime(op),
        "notificationSwitches" => notifications::switches(&op.prop("set")),
        "notificationEvent" => notifications::event(op),
        "reminderEvent" => notifications::reminder_event(op),
        "remoteNotificationEvent" => notifications::remote_event(op),
        "apportion" => {
            let counts: Vec<f64> = items(op, "counts").iter().map(Js::to_number).collect();
            let quota = search::apportion(&counts, op.prop("cap").to_number());
            Js::Arr(quota.into_iter().map(Js::Num).collect())
        }
        "searchSummary" => search::summary(
            op.prop("members").to_number(),
            op.prop("searchable").to_number(),
            op.prop("failed").to_number(),
        ),
        "contentSearch" => search::content(op),
        "rankNames" => search::rank_names(op),
        "dueThreads" => threads::due(op),
        "usageSummary" => usage::summary(op),
        "mergeUsage" => usage::merge(op),
        "githubRepos" => remote_repos::github(op),
        "adoNames" => remote_repos::ado_names(op),
        "adoRepos" => remote_repos::ado_repos(&op.prop("json")),
        "rankRepos" => remote_repos::rank(items(op, "repos"), &text(op, "query")),
        other => return Err(format!("unknown project activity operation {other}")),
    })
}

/// A string field; empty when it is missing or not a string.
fn text(value: &Js, key: &str) -> String {
    text_of(&value.prop(key)).unwrap_or_default()
}

fn text_of(value: &Js) -> Option<String> {
    match value {
        Js::Str(text) => Some(text.clone()),
        _ => None,
    }
}

/// A list field; empty when it is missing or not a list.
fn items(value: &Js, key: &str) -> Vec<Js> {
    match value.get(key) {
        Some(Js::Arr(items)) => items.clone(),
        _ => Vec::new(),
    }
}

/// `value ?? fallback`.
fn or(value: Js, fallback: impl FnOnce() -> Js) -> Js {
    if value.is_nullish() {
        fallback()
    } else {
        value
    }
}

/// The first of `keys` with a truthy value, as text.
fn first_text(value: &Js, keys: &[&str]) -> String {
    keys.iter().map(|key| value.prop(key)).find(Js::truthy).map_or(String::new(), |v| v.js_string())
}
