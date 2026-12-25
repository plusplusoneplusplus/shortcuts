//! Reading and writing `<dataDir>/repos/<groupId>/group.json`.
//!
//! A group in memory is a `Js` object holding only the fields that are set,
//! in the order the file lists them.

use std::fs;

use coc_base::workspace::node_path_join;

use super::context;
use super::values::{
    date_parse, is_appearance_key, is_environment_id, is_group_id, non_empty, parse_models,
    parse_notifications, parse_pinned_files, parse_remote_repos, parse_repo_pins, parse_run_on,
    parse_sandbox_setup_entry, string_of, strings, url_has_credentials, INSTRUCTIONS_MAX,
};
use super::GroupError;
use crate::devtunnel::js::utf16_prefix;
use crate::forge_skills::node_fs;
use crate::forge_utils::js_trim;
use crate::ralph::json::Js;

/// Membership file name inside the group folder.
pub const GROUP_FILE_NAME: &str = "group.json";

/// `<dataDir>/repos/<groupId>`.
pub fn group_root(data_dir: &str, group_id: &str) -> String {
    node_path_join(cfg!(windows), &[data_dir, "repos", group_id])
}

fn group_file(data_dir: &str, group_id: &str) -> String {
    node_path_join(cfg!(windows), &[data_dir, "repos", group_id, GROUP_FILE_NAME])
}

/// A string-array field as strings (non-strings skipped).
pub(super) fn string_list(value: &Js) -> Vec<String> {
    match value {
        Js::Arr(items) => items
            .iter()
            .filter_map(|item| match item {
                Js::Str(s) => Some(s.clone()),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

/// A group's member ids.
pub fn members_of(file: &Js) -> Vec<String> {
    string_list(&file.prop("members"))
}

/// The descriptions whose member is still in the group, in member order.
pub(super) fn prune_descriptions(descriptions: &Js, members: &[String]) -> Js {
    let mut kept = Js::Obj(Vec::new());
    for id in members {
        let value = descriptions.prop(id);
        if value.truthy() {
            kept.set(id, value);
        }
    }
    kept
}

/// The members `read_only` protects, in member order.
pub(super) fn prune_read_only(read_only: &[String], members: &[String]) -> Vec<String> {
    members.iter().filter(|id| read_only.contains(id)).cloned().collect()
}

/// The setups of the project's repos: its members, and those of `remote_repos`
/// with no checkout here, by [`context::unlinked_id`].
fn parse_sandbox_setup(raw: &Js, members: &[String], remote_repos: &Js) -> Js {
    let Js::Obj(entries) = raw else { return Js::Undef };
    let unlinked: Vec<String> = match remote_repos {
        Js::Arr(repos) => repos.iter().filter_map(context::unlinked_id).collect(),
        _ => Vec::new(),
    };
    let mut out = Vec::new();
    for (key, entry) in entries {
        if members.contains(key) || unlinked.contains(key) {
            let setup = parse_sandbox_setup_entry(entry);
            if setup != Js::Undef {
                out.push((key.clone(), setup));
            }
        }
    }
    non_empty(out)
}

fn parse_descriptions(raw: &Js) -> Js {
    let Js::Obj(entries) = raw else { return Js::Undef };
    let kept = |v: &Js| matches!(v, Js::Str(s) if !s.is_empty());
    non_empty(entries.iter().filter(|(_, v)| kept(v)).cloned().collect())
}

fn parse_thread_marks(raw: &Js) -> Js {
    let Js::Obj(entries) = raw else { return Js::Undef };
    let mut out = Vec::new();
    for (id, entry) in entries {
        let (Js::Bool(resolved), at @ Js::Str(_)) = (entry.prop("resolved"), entry.prop("at"))
        else {
            continue;
        };
        let mut mark = vec![("resolved", Js::Bool(resolved)), ("at", at)];
        if let (false, remind_at @ Js::Str(_)) = (resolved, entry.prop("remindAt")) {
            mark.push(("remindAt", remind_at));
        }
        out.push((id.clone(), Js::obj(mark)));
    }
    non_empty(out)
}

fn parse_date(raw: &Js) -> Js {
    match raw {
        Js::Str(s) if date_parse(s).is_finite() => raw.clone(),
        _ => Js::Undef,
    }
}

fn parse_pinned_threads(raw: &Js) -> Js {
    let Js::Obj(entries) = raw else { return Js::Undef };
    let kept = |id: &str, at: &Js| !id.is_empty() && parse_date(at) != Js::Undef;
    non_empty(entries.iter().filter(|(id, at)| kept(id, at)).cloned().collect())
}

fn non_empty_list(items: Vec<String>) -> Js {
    if items.is_empty() {
        Js::Undef
    } else {
        strings(items)
    }
}

/// Drops the unset fields.
pub(super) fn compact(entries: Vec<(&str, Js)>) -> Js {
    Js::obj(entries.into_iter().filter(|(_, v)| *v != Js::Undef).collect())
}

fn when(keep: bool, value: Js) -> Js {
    if keep {
        value
    } else {
        Js::Undef
    }
}

/// The parsed file as a group; `None` when it is not one. With `strict`, a
/// member that is not a string refuses the whole file.
fn parse_group(parsed: &Js, strict: bool) -> Option<Js> {
    let (name @ Js::Str(_), Js::Arr(raw_members)) = (parsed.prop("name"), parsed.prop("members"))
    else {
        return None;
    };
    if strict && !raw_members.iter().all(|m| matches!(m, Js::Str(_))) {
        return None;
    }
    let members = string_list(&Js::Arr(raw_members));
    let text = |key: &str| {
        let value = parsed.prop(key);
        when(matches!(&value, Js::Str(s) if !s.is_empty()), value)
    };
    let appearance = |key: &str| {
        let value = parsed.prop(key);
        when(matches!(&value, Js::Str(s) if is_appearance_key(s)), value)
    };
    let instructions = string_of(parsed, "instructions")
        .filter(|s| !js_trim(s).is_empty())
        .map_or(Js::Undef, |s| Js::Str(utf16_prefix(&s, INSTRUCTIONS_MAX)));
    let environment = parsed.prop("environmentId");
    let retry = parsed.prop("usageLimitAutoRetry");
    let paused_at = parse_date(&parsed.prop("pausedAt"));
    let paused_chats = if paused_at == Js::Undef {
        Vec::new()
    } else {
        let ids = string_list(&parsed.prop("pausedChats"));
        ids.into_iter().filter(|id| !id.is_empty()).collect()
    };
    let read_only = prune_read_only(&string_list(&parsed.prop("readOnlyMembers")), &members);
    let remote_repos = parse_remote_repos(&parsed.prop("remoteRepos"), &members);
    Some(compact(vec![
        ("name", name),
        ("members", strings(members.clone())),
        ("descriptions", parse_descriptions(&parsed.prop("descriptions"))),
        ("readOnlyMembers", non_empty_list(read_only)),
        ("runOn", parse_run_on(&parsed.prop("runOn"))),
        ("orchestratorProcessId", text("orchestratorProcessId")),
        ("adoptedAt", text("adoptedAt")),
        ("threadMarks", parse_thread_marks(&parsed.prop("threadMarks"))),
        ("pinnedThreads", parse_pinned_threads(&parsed.prop("pinnedThreads"))),
        (
            "sandboxSetup",
            parse_sandbox_setup(&parsed.prop("sandboxSetup"), &members, &remote_repos),
        ),
        ("icon", appearance("icon")),
        ("color", appearance("color")),
        ("archivedAt", parse_date(&parsed.prop("archivedAt"))),
        ("pinnedAt", parse_date(&parsed.prop("pinnedAt"))),
        ("instructions", instructions),
        ("pinnedFiles", parse_pinned_files(&parsed.prop("pinnedFiles")).map_or(Js::Undef, strings)),
        ("models", parse_models(&parsed.prop("models"))),
        ("usageLimitAutoRetry", when(matches!(retry, Js::Bool(_)), retry)),
        ("pausedAt", paused_at),
        ("pausedChats", non_empty_list(paused_chats)),
        ("notifications", parse_notifications(&parsed.prop("notifications"))),
        (
            "memberChatsInRepos",
            when(parsed.prop("memberChatsInRepos") == Js::Bool(true), Js::Bool(true)),
        ),
        (
            "environmentId",
            when(matches!(&environment, Js::Str(s) if is_environment_id(s)), environment),
        ),
        ("remoteRepos", remote_repos),
        ("repoPins", parse_repo_pins(&parsed.prop("repoPins"))),
    ]))
}

/// A file saved before URLs with credentials were refused can still hold
/// them: rewrite it without those entries, so the secret leaves the disk.
/// Everything else is written back as it was. Failures are ignored: reads
/// still drop the entry, and the next save rewrites the file.
fn scrub_credentials(path: &str, parsed: &Js) {
    let Js::Arr(raw) = parsed.prop("remoteRepos") else { return };
    let has_secret = |entry: &Js| string_of(entry, "url").is_some_and(|u| url_has_credentials(&u));
    let total = raw.len();
    let kept: Vec<Js> = raw.into_iter().filter(|entry| !has_secret(entry)).collect();
    if kept.len() == total {
        return;
    }
    let mut next = parsed.clone();
    if kept.is_empty() {
        next.remove("remoteRepos");
    } else {
        next.set("remoteRepos", Js::Arr(kept));
    }
    let tmp = format!("{path}.{}.scrub", std::process::id());
    if fs::write(&tmp, next.to_pretty_json().unwrap_or_default()).is_ok() {
        let _ = fs::rename(&tmp, path);
    }
}

/// Replaces a file through a temporary one and a rename, so a reader in
/// another process never finds half of it.
pub(super) fn replace(path: &str, text: &str) -> Result<(), GroupError> {
    let tmp = format!("{path}.{}.tmp", std::process::id());
    fs::write(&tmp, text).map_err(|e| GroupError::fs(&e, "open", &tmp))?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        GroupError::fs(&e, "rename", &tmp)
    })
}

/// The group's file; `None` when the id is malformed or the file is missing
/// or not a group.
pub fn read(data_dir: &str, group_id: &str, strict: bool) -> Option<Js> {
    if !is_group_id(group_id) {
        return None;
    }
    let path = group_file(data_dir, group_id);
    let parsed = Js::parse(&node_fs::read_text(&path).ok()?)?;
    let group = parse_group(&parsed, strict)?;
    scrub_credentials(&path, &parsed);
    Some(group)
}

/// Writes the group's file, creating its folder. Entries for repos that are
/// no longer members are left out.
pub fn write(data_dir: &str, group_id: &str, file: &Js) -> Result<(), GroupError> {
    let root = group_root(data_dir, group_id);
    fs::create_dir_all(&root).map_err(|e| GroupError::fs(&e, "mkdir", &root))?;
    let members = members_of(file);
    let set = |key: &str| {
        let value = file.prop(key);
        when(value.truthy(), value)
    };
    let filled = |key: &str| {
        let value = file.prop(key);
        let has_entries = match &value {
            Js::Obj(entries) => !entries.is_empty(),
            Js::Arr(items) => !items.is_empty(),
            _ => false,
        };
        when(has_entries, value)
    };
    let descriptions = prune_descriptions(&file.prop("descriptions"), &members);
    let read_only = prune_read_only(&string_list(&file.prop("readOnlyMembers")), &members);
    let run_on = file.prop("runOn");
    let retry = file.prop("usageLimitAutoRetry");
    let paused = file.prop("pausedAt").truthy();
    let remote_repos = parse_remote_repos(&file.prop("remoteRepos"), &members);
    let payload = compact(vec![
        ("name", file.prop("name")),
        ("members", file.prop("members")),
        ("descriptions", non_empty(descriptions.spread_entries())),
        ("readOnlyMembers", non_empty_list(read_only)),
        ("runOn", when(run_on.truthy(), Js::obj(vec![("serverId", run_on.prop("serverId"))]))),
        ("orchestratorProcessId", set("orchestratorProcessId")),
        ("adoptedAt", set("adoptedAt")),
        ("threadMarks", filled("threadMarks")),
        ("pinnedThreads", filled("pinnedThreads")),
        ("sandboxSetup", parse_sandbox_setup(&file.prop("sandboxSetup"), &members, &remote_repos)),
        ("icon", set("icon")),
        ("color", set("color")),
        ("archivedAt", set("archivedAt")),
        ("pinnedAt", set("pinnedAt")),
        ("instructions", set("instructions")),
        ("pinnedFiles", filled("pinnedFiles")),
        ("models", set("models")),
        ("usageLimitAutoRetry", when(matches!(retry, Js::Bool(_)), retry)),
        ("pausedAt", set("pausedAt")),
        ("pausedChats", when(paused, filled("pausedChats"))),
        ("notifications", parse_notifications(&file.prop("notifications"))),
        ("memberChatsInRepos", when(file.prop("memberChatsInRepos").truthy(), Js::Bool(true))),
        ("environmentId", set("environmentId")),
        ("remoteRepos", remote_repos),
        ("repoPins", parse_repo_pins(&file.prop("repoPins"))),
    ]);
    let path = group_file(data_dir, group_id);
    let text = payload.to_pretty_json().unwrap_or_default() + "\n";
    replace(&path, &text)
}
