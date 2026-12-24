//! The remote CoC servers this machine knows: the saved list, this server's
//! own identity, what is known about each connection, the repos and chats
//! they list, their sandbox capacity, and the actions agents run on them. Was
//! the decisions in coc's `server/servers` folder.
//!
//! The caller keeps the network, the connectors' child processes and the
//! timers; it passes what a remote answered and applies the result. SSH and
//! Dev Tunnel connection state is in `remote_connectors`.

pub mod actions;
pub mod capacity;
pub mod directory;
pub mod identity;
pub mod runtime;
pub mod sandboxes;
pub mod store;

use crate::ralph::json::Js;

/// Runs one stateless operation; `op` names it. An error is the message to
/// throw.
pub fn run(op: &Js) -> Result<Js, String> {
    Ok(match op.prop("op").js_string().as_str() {
        "healthReport" => runtime::health_report(op),
        "buildCloneKey" => {
            Js::Str(directory::clone_key(&text(op, "serverId"), &text(op, "workspaceId")))
        }
        "parseCloneKey" => directory::parse_clone_key(&text(op, "value")),
        "chatLink" => Js::Str(directory::chat_link(
            &text(op, "workspaceId"),
            &text(op, "id"),
            op.prop("ralph").truthy(),
        )),
        "unknownServer" => {
            Js::Str(directory::unknown_server(&items(op, "servers"), &text(op, "serverId")))
        }
        "remoteId" => Js::Bool(directory::is_remote_id(&op.prop("value"))),
        "localEntries" => directory::local_entries(op),
        "remoteEntries" => directory::remote_entries(op),
        "lastKnownEntries" => directory::last_known_entries(op),
        "remoteGitRepo" => directory::remote_git_repo(op),
        "remoteGitSummary" => directory::remote_git_summary(op),
        "ralphLaunch" => directory::ralph_launch(&op.prop("body")),
        "admittedChat" => directory::admitted_chat(op)?,
        "refusal" => directory::refusal(op),
        "effortTier" => directory::effort_tier(op),
        "connection" => Js::str(capacity::connection(&op.prop("status"))),
        "hostBusy" => Js::opt_str(capacity::host_busy(&op.prop("load")).as_deref()),
        "sandboxCapacity" => capacity::summarize(&op.prop("status")),
        "serverAction" => actions::check(op)?,
        "serverActionResult" => actions::result(op),
        "sandboxRequest" => sandboxes::request(op)?,
        "sandboxRow" => sandboxes::row(&op.prop("sandbox")),
        "sandboxDeleteRefusal" => sandboxes::delete_refusal(&op.prop("closeCheck")),
        other => return Err(format!("unknown remote server operation {other}")),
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

/// A string field that is not empty.
fn filled(value: &Js, key: &str) -> Option<String> {
    text_of(&value.prop(key)).filter(|text| !text.is_empty())
}

/// A list field; empty when it is missing or not a list.
fn items(value: &Js, key: &str) -> Vec<Js> {
    match value.get(key) {
        Some(Js::Arr(items)) => items.clone(),
        _ => Vec::new(),
    }
}

/// `value` when it is truthy, else `undefined` (the field is left out).
fn set(value: Js) -> Js {
    Some(value).filter(Js::truthy).unwrap_or(Js::Undef)
}

/// `server.label || server.id`.
fn name_of(server: &Js) -> Js {
    Some(server.prop("label")).filter(Js::truthy).unwrap_or_else(|| server.prop("id"))
}

/// Bytes as GB with one decimal.
fn gb(bytes: f64) -> f64 {
    crate::devtunnel::js::round(bytes / 1024f64.powi(3) * 10.0) / 10.0
}
