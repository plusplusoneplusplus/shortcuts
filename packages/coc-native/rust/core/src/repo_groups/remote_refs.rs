//! Remote repo references in a chat prompt: `#<repo>@<server-slug>` handles
//! the composer's `#` picker inserts, resolved against the workspace directory
//! into a tagged block. Was coc's `server/workspaces/remote-repo-refs.ts`.
//!
//! A remote repo's files are not on this machine, so the block grants nothing:
//! it names the repo, its server and its workspace id. No paths, URLs or hosts
//! are included.

use std::sync::LazyLock;

use regress::Regex;

use crate::devtunnel::js::regex;
use crate::ralph::json::Js;

/// Tag wrapping the listing in the outgoing prompt.
pub const REFS_TAG: &str = "remote_repo_refs";

static HANDLE: LazyLock<Regex> =
    LazyLock::new(|| regex(r"(?:^|\s)#([A-Za-z0-9_.-]+)@([A-Za-z0-9_.-]+)(?=$|[\s,;:!?)\]])", ""));

/// Slug of a server display name as it appears after `@` in a handle:
/// lower-case, with every run of characters outside `[a-z0-9_.-]` collapsed to
/// one `-`. The dashboard uses the same rule.
pub fn server_slug(server: &str) -> String {
    let mut slug = String::new();
    let mut gap = false;
    for c in server.to_lowercase().chars() {
        if matches!(c, 'a'..='z' | '0'..='9' | '_' | '.' | '-') {
            if gap {
                slug.push('-');
            }
            slug.push(c);
        }
        gap = !matches!(c, 'a'..='z' | '0'..='9' | '_' | '.' | '-');
    }
    let slug = slug.trim_matches('-');
    if slug.is_empty() { "server" } else { slug }.to_owned()
}

/// One handle as typed; both halves match case-insensitively.
#[derive(Debug, PartialEq)]
pub struct Handle {
    pub repo: String,
    pub server: String,
}

/// Distinct handles in `prompt`, in order of first appearance.
pub fn handles(prompt: &str) -> Vec<Handle> {
    let mut seen = Vec::new();
    let mut out = Vec::new();
    for hit in HANDLE.find_iter(prompt) {
        let part = |n: usize| hit.group(n).map_or("", |range| &prompt[range]);
        // A trailing `.` is sentence punctuation, not part of the name.
        let (repo, server) = (part(1), part(2).trim_end_matches('.'));
        let key = format!("{repo}@{server}").to_lowercase();
        if server.is_empty() || seen.contains(&key) {
            continue;
        }
        seen.push(key);
        out.push(Handle { repo: repo.to_owned(), server: server.to_owned() });
    }
    out
}

pub fn handles_js(prompt: &str) -> Js {
    let handle =
        |h: Handle| Js::obj(vec![("repo", Js::Str(h.repo)), ("server", Js::Str(h.server))]);
    Js::Arr(handles(prompt).into_iter().map(handle).collect())
}

/// The prompt block for the handles that name a known remote repo among the
/// directory's `entries`; `None` when none does.
pub fn block(prompt: &str, entries: &Js) -> Option<String> {
    let Js::Arr(entries) = entries else { return None };
    let text = |entry: &Js, key: &str| entry.prop(key).js_string();
    let mut lines = Vec::new();
    for Handle { repo, server } in handles(prompt) {
        for entry in entries {
            let (name, on) = (text(entry, "name"), text(entry, "server"));
            if text(entry, "serverKind") == "local"
                || text(entry, "type") != "repo"
                || name.to_lowercase() != repo.to_lowercase()
                || server_slug(&on) != server.to_lowercase()
            {
                continue;
            }
            lines.push(format!(
                "- #{repo}@{server}: repo \"{name}\" on remote server \"{on}\" [workspace_id={}]{}",
                text(entry, "id"),
                if entry.prop("online").truthy() { "" } else { " (server offline)" }
            ));
        }
    }
    if lines.is_empty() {
        return None;
    }
    Some(format!(
        "<{REFS_TAG}>\n\
         The user referenced these repos on remote CoC servers. Their files are not on this machine, so do not look for them locally.\n\
         To work in one, call send_message with its workspace_id (start a chat there, or post to an existing one); use list_workspaces and get_conversation to look around.\n\
         {}\n</{REFS_TAG}>",
        lines.join("\n")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs_match_the_dashboard() {
        assert_eq!(server_slug("Work Mac (Tunnel)"), "work-mac-tunnel");
        assert_eq!(server_slug("build.box_2"), "build.box_2");
        assert_eq!(server_slug("  "), "server");
        assert_eq!(server_slug("a -- b"), "a----b");
        assert_eq!(server_slug("--x é"), "x");
    }
}
