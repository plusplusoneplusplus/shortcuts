//! One listing of the repos and projects this server can reach, its own and
//! every remote's, and what a remote's answers mean when a chat is started,
//! followed up or read there.
//!
//! A remote repo is addressed by its clone key,
//! `remote:<serverId>:<workspaceId>`. Listings hold names, ids and
//! reachability only: no paths, URLs, hosts or credentials.

use super::{filled, items, name_of, set, text, text_of};
use crate::forge_queue::to_queue_process_id;
use crate::forge_utils::js_trim;
use crate::language_servers::uri_mapping::{decode_uri_component, encode_uri_component};
use crate::ralph::json::Js;
use crate::repo_groups::file;
use crate::repo_groups::values::is_group_id;
use crate::shared_editor::text::levenshtein;

const CLONE_KEY_PREFIX: &str = "remote:";
const MAX_LISTED_SERVERS: usize = 10;
const MAX_ID_LENGTH: usize = 512;

pub fn clone_key(server_id: &str, workspace_id: &str) -> String {
    let (server, workspace) = (encode_uri_component(server_id), encode_uri_component(workspace_id));
    format!("{CLONE_KEY_PREFIX}{server}:{workspace}")
}

/// `{ serverId, workspaceId }` of a clone key; `undefined` for other ids.
pub(super) fn parse_clone_key(value: &str) -> Js {
    let part = |encoded: &str| decode_uri_component(encoded).filter(|text| !text.is_empty());
    let key = value.strip_prefix(CLONE_KEY_PREFIX).and_then(|rest| rest.split_once(':'));
    match key.and_then(|(server, workspace)| Some((part(server)?, part(workspace)?))) {
        Some((server, workspace)) => {
            Js::obj(vec![("serverId", Js::Str(server)), ("workspaceId", Js::Str(workspace))])
        }
        None => Js::Undef,
    }
}

/// Dashboard link to a chat, or to a Ralph session across its iterations.
pub(super) fn chat_link(workspace_id: &str, id: &str, ralph: bool) -> String {
    let session = if ralph { "ralph/" } else { "" };
    let (workspace, id) = (encode_uri_component(workspace_id), encode_uri_component(id));
    format!("#repos/{workspace}/chats/{session}{id}")
}

fn utf16(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

/// What an agent reads when no server has the id it named: the closest id (a
/// likely typo) and the valid ones, so a wrong id never reads as a server
/// being down.
pub(super) fn unknown_server(servers: &[Js], wanted: &str) -> String {
    let describe = |server: &Js| {
        let (id, label) = (text(server, "id"), text(server, "label"));
        if label.is_empty() || label == id {
            format!("'{id}'")
        } else {
            format!("'{id}' ({label})")
        }
    };
    let lower = utf16(&wanted.to_lowercase());
    let distance = |server: &Js| levenshtein(&utf16(&text(server, "id").to_lowercase()), &lower);
    let closest = servers.iter().min_by_key(|server| distance(server)).filter(|server| {
        let (id, wanted) = (text(server, "id"), js_trim(wanted));
        !wanted.is_empty()
            && (distance(server) <= (utf16(&id).len() / 8).max(2)
                || id.starts_with(wanted)
                || wanted.starts_with(&id))
    });
    let mut message = format!("No registered remote server has id '{wanted}'.");
    if let Some(server) = closest {
        message.push_str(&format!(" Did you mean {}?", describe(server)));
    }
    if servers.is_empty() {
        return message + " No remote servers are registered.";
    }
    let listed: Vec<String> = servers.iter().take(MAX_LISTED_SERVERS).map(describe).collect();
    message.push_str(&format!(" Registered servers: {}", listed.join(", ")));
    if servers.len() > MAX_LISTED_SERVERS {
        let more = servers.len() - MAX_LISTED_SERVERS;
        message.push_str(&format!(", and {more} more (list_remote_servers)"));
    }
    message + "."
}

/// Whether a remote's answer can be an id: some text, not absurdly long, and
/// valid Unicode (a lone surrogate arrives here as U+FFFD).
pub(super) fn is_remote_id(value: &Js) -> bool {
    text_of(value).is_some_and(|id| {
        !js_trim(&id).is_empty()
            && !id.contains('\u{fffd}')
            && id.encode_utf16().count() <= MAX_ID_LENGTH
    })
}

/// The names of `rows` by id.
fn name_in(rows: &[Js], id: &str) -> Js {
    // As in a `Map`, the last row of an id counts.
    let row = rows.iter().rev().find(|row| row.prop("id") == Js::str(id));
    row.map_or_else(|| Js::str(id), row_name)
}

fn row_name(row: &Js) -> Js {
    Some(row.prop("name")).filter(Js::truthy).unwrap_or_else(|| row.prop("id"))
}

/// `{ workspaces: [{ id, name, virtual }], dataDir? }`: this server's repos
/// and projects.
pub(super) fn local_entries(op: &Js) -> Js {
    let rows = items(op, "workspaces");
    let data_dir = filled(op, "dataDir");
    let entries = rows.iter().filter_map(|row| {
        let id = text(row, "id");
        let mut fields = vec![
            ("id", row.prop("id")),
            ("name", row_name(row)),
            ("server", Js::str("local")),
            ("serverKind", Js::str("local")),
            ("online", Js::Bool(true)),
        ];
        if is_group_id(&id) {
            let group = data_dir.as_deref().and_then(|dir| file::read(dir, &id, false));
            let members = group.map(|group| items(&group, "members")).unwrap_or_default();
            let members = members.iter().map(|member| {
                let name = name_in(&rows, &member.js_string());
                Js::obj(vec![("id", member.clone()), ("name", name)])
            });
            fields.extend([("type", Js::str("group")), ("members", Js::Arr(members.collect()))]);
        } else if row.prop("virtual").truthy() {
            return None;
        } else {
            fields.push(("type", Js::str("repo")));
        }
        Some(Js::obj(fields))
    });
    Js::Arr(entries.collect())
}

/// `{ server, repos, projects: [[id, GetProject answer]] }`: a remote's repos
/// and projects. A project whose answer is missing is listed without members.
pub(super) fn remote_entries(op: &Js) -> Js {
    let (server, rows) = (op.prop("server"), items(op, "repos"));
    let server_id = text(&server, "id");
    let projects = items(op, "projects");
    let entries = rows.iter().filter_map(|row| {
        let id = text_of(&row.prop("id"))?;
        let group = is_group_id(&id);
        if !group && row.prop("virtual").truthy() {
            return None;
        }
        let mut fields = vec![
            ("server", name_of(&server)),
            ("serverKind", server.prop("kind")),
            ("online", Js::Bool(true)),
            ("serverIdentity", set(server.prop("serverIdentity"))),
            ("id", Js::Str(clone_key(&server_id, &id))),
            ("name", row_name(row)),
            ("type", Js::str(if group { "group" } else { "repo" })),
        ];
        if group {
            let answer = projects.iter().find(|pair| pair.prop("0") == Js::str(&id));
            let project = answer.map_or(Js::Undef, |pair| pair.prop("1").prop("project"));
            let repos = items(&project, "repos");
            let members = repos.iter().filter_map(|repo| text_of(&repo.prop("id"))).map(|member| {
                let key = Js::Str(clone_key(&server_id, &member));
                Js::obj(vec![("id", key), ("name", name_in(&rows, &member))])
            });
            fields.push(("members", Js::Arr(members.collect())));
            let chat = filled(&project, "projectChatId");
            fields.push(("orchestratorProcessId", Js::opt_str(chat.as_deref())));
        }
        Some(Js::obj(fields))
    });
    Js::Arr(entries.collect())
}

/// `{ entries, server, current? }`: what a server that did not answer listed
/// last, unless its address now leads to another server. `current` is its
/// record now; a removed server keeps nothing.
pub(super) fn last_known_entries(op: &Js) -> Js {
    let current = op.prop("current");
    let identity = current.prop("serverIdentity");
    let entries = items(op, "entries").into_iter().filter(|entry| {
        let known = entry.prop("serverIdentity");
        current.truthy() && (!identity.truthy() || !known.truthy() || known == identity)
    });
    let server = name_of(&op.prop("server"));
    let offline =
        |entry: Js| entry.spread(vec![("server", server.clone()), ("online", Js::Bool(false))]);
    Js::Arr(entries.map(offline).collect())
}

fn git_state(state: &str) -> Js {
    Js::obj(vec![("state", Js::str(state))])
}

fn find_repo(op: &Js) -> Js {
    let id = op.prop("workspaceId");
    items(op, "repos").into_iter().find(|repo| repo.prop("id") == id).unwrap_or(Js::Undef)
}

/// `{ repos, workspaceId }`: the answer when the remote's own list already
/// says a repo has no Git status; `undefined` when the status must be read.
pub(super) fn remote_git_repo(op: &Js) -> Js {
    let repo = find_repo(op);
    if !repo.truthy() || repo.prop("virtual").truthy() {
        git_state("unavailable")
    } else if repo.prop("isGitRepo") != Js::Bool(true) {
        git_state("non-git")
    } else {
        Js::Undef
    }
}

/// `{ repos, workspaceId }`, listed with Git: the repo's status.
pub(super) fn remote_git_summary(op: &Js) -> Js {
    let git = find_repo(op).prop("git");
    let yes = |key: &str| git.prop(key) == Js::Bool(true);
    if !matches!(git, Js::Obj(_)) || yes("error") || !yes("isGitRepo") {
        return git_state("unavailable");
    }
    let detached = yes("detached");
    let branch = filled(&git, "branch").filter(|_| !detached);
    let count = |key: &str| {
        let value = match git.prop(key) {
            Js::Undef | Js::Null => 0.0,
            value => value.to_number(),
        };
        const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
        Some(value).filter(|n| n.fract() == 0.0 && (0.0..=MAX_SAFE_INTEGER).contains(n))
    };
    let counts = count("ahead").zip(count("behind"));
    let counts = counts.filter(|_| !detached && filled(&git, "upstream").is_some());
    Js::obj(vec![
        ("state", Js::str(if yes("dirty") { "dirty" } else { "clean" })),
        ("branch", branch.map_or(Js::Null, Js::Str)),
        ("detached", if detached { Js::Bool(true) } else { Js::Undef }),
        ("ahead", Js::opt_num(counts.map(|(ahead, _)| ahead))),
        ("behind", Js::opt_num(counts.map(|(_, behind)| behind))),
    ])
}

/// A stored Ralph launch as `CreateAutomation`'s `ralph.launch`.
pub(super) fn ralph_launch(body: &Js) -> Js {
    let config = body.prop("config");
    let field = |from: &Js, key: &str| Js::opt_str(filled(from, key).as_deref());
    let either =
        |key: &str| Js::opt_str(filled(&config, key).or_else(|| filled(body, key)).as_deref());
    let auto = body.prop("autoProviderRouting") == Js::Bool(true);
    let ai = Js::obj(vec![
        ("provider", field(body, "provider")),
        ("model", field(&config, "model")),
        ("reasoningEffort", either("reasoningEffort")),
        ("effortTier", either("effortTier")),
        ("autoProviderRouting", if auto { Js::Bool(true) } else { Js::Undef }),
    ]);
    let worktree = body.prop("worktree");
    let worktree = if matches!(worktree, Js::Obj(_) | Js::Arr(_)) { worktree } else { Js::Undef };
    Js::obj(vec![
        ("goalSpec", body.prop("goalSpec")),
        ("entryPoint", field(body, "entryPoint")),
        ("requestId", field(body, "requestId")),
        ("spawnedFromChatId", field(body, "spawnedFromProcessId")),
        ("repoId", field(body, "workspaceId")),
        ("folderPath", field(body, "folderPath")),
        ("workingDirectory", field(body, "workingDirectory")),
        ("ai", ai),
        ("worktree", worktree),
        ("title", field(body, "title")),
    ])
}

const INSPECT: &str =
    "Admission is uncertain; inspect the remote chat list. Do not launch a duplicate job.";

/// `{ ralph, grilling, label, answer }`: the ids of the chat a remote says it
/// started, else why that is not certain. `answer` is the `ralph` or `chat`
/// part of what it answered.
pub(super) fn admitted_chat(op: &Js) -> Result<Js, String> {
    let (answer, label) = (op.prop("answer"), text(op, "label"));
    if op.prop("ralph").truthy() {
        let (chat, session) = (answer.prop("chatId"), answer.prop("sessionId"));
        if !is_remote_id(&chat) || (session != Js::Undef && !is_remote_id(&session)) {
            return Err(format!(
                "Remote server \"{label}\" returned invalid Ralph admission identities. {INSPECT}"
            ));
        }
        let grilling = answer.prop("phase") == Js::str("grilling") && session != Js::Undef;
        if op.prop("grilling").truthy() && !grilling {
            return Err(format!(
                "Remote server \"{label}\" did not confirm native grilling admission. {INSPECT}"
            ));
        }
        return Ok(Js::obj(vec![("processId", chat), ("sessionId", session)]));
    }
    let queued = answer.prop("queue").prop("id");
    let task = if queued.is_nullish() {
        let id = filled(&answer, "id");
        Js::opt_str(id.as_deref().and_then(|id| id.strip_prefix("queue_")))
    } else {
        queued
    };
    let process = Js::Str(to_queue_process_id(&task.js_string()));
    if !is_remote_id(&task) || !is_remote_id(&process) {
        return Err(format!(
            "Remote server \"{label}\" returned an invalid task identity. {INSPECT}"
        ));
    }
    Ok(Js::obj(vec![("processId", process)]))
}

/// `{ followUp, label?, modeChange?, status? }`: what a remote's failure to
/// take a chat or follow-up means. A timeout, a lost answer or a server error
/// can follow admission, so only a client error proves nothing was admitted;
/// for a follow-up, 501 does too (its server has no such call).
pub(super) fn refusal(op: &Js) -> Js {
    let status = op.prop("status").to_number();
    let follow_up = op.prop("followUp").truthy();
    let label = text(op, "label");
    let client_error = (400.0..500.0).contains(&status) && status != 408.0;
    let rejected =
        if follow_up { (client_error && status != 499.0) || status == 501.0 } else { client_error };
    let message = match (follow_up, rejected) {
        (false, true) => format!(
            "Remote server \"{label}\" rejected the request (HTTP {status}). The chat was not started."
        ),
        (false, false) => format!(
            "Remote server \"{label}\" did not confirm admission. Admission is uncertain; inspect the remote chat list before retrying. Do not launch a duplicate job."
        ),
        (true, true) => {
            let mode = if op.prop("modeChange").truthy() {
                "; the requested mode transition may be unsupported"
            } else {
                ""
            };
            format!("Remote server rejected the follow-up (HTTP {status}){mode}. No follow-up was admitted.")
        }
        (true, false) => "Remote follow-up admission is uncertain. Inspect the remote chat before retrying. Do not send a duplicate follow-up.".into(),
    };
    let state = if rejected { "rejected" } else { "uncertain" };
    Js::obj(vec![("message", Js::Str(message)), ("dispatchState", Js::str(state))])
}

/// `{ tiers, tier }`: the model and effort a remote runs one effort tier on;
/// `undefined` when it has no usable answer.
pub(super) fn effort_tier(op: &Js) -> Js {
    let tier = op.prop("tiers").prop(&text(op, "tier"));
    let effort = set(tier.prop("effort"));
    let known = match &effort {
        Js::Undef => true,
        Js::Str(effort) => matches!(effort.as_str(), "low" | "medium" | "high" | "xhigh"),
        _ => false,
    };
    if !known || !is_remote_id(&tier.prop("model")) {
        return Js::Undef;
    }
    Js::obj(vec![("model", tier.prop("model")), ("reasoningEffort", effort)])
}
