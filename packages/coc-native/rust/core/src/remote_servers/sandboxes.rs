//! `manage_sandbox`: what an agent asks of a server's sandboxes, and the rows
//! it reads. Sandboxes arrive as the API's messages, with plain numbers for
//! their 64-bit fields.

use super::{gb, items, name_of, set, text};
use crate::forge_utils::js_trim;
use crate::ralph::json::Js;
use crate::remote_servers::capacity::connection;

/// `{ action, actions, server?, sandbox?, servers }`: the server and sandbox
/// ids to use, with the remote's `effectiveUrl` (`undefined` for this
/// server), else why the request cannot run.
pub(super) fn request(op: &Js) -> Result<Js, String> {
    let action = op.prop("action");
    let actions = op.prop("actions");
    if !items(op, "actions").contains(&action) {
        let supported = actions.js_string().replace(',', ", ");
        return Err(format!("Unknown action \"{}\". Supported: {supported}.", action.js_string()));
    }
    let (server, sandbox) = (text(op, "server"), text(op, "sandbox"));
    let (server, sandbox) = (js_trim(&server), js_trim(&sandbox));
    let server = if server.is_empty() { "local" } else { server };
    let plain = !sandbox.is_empty() && sandbox.bytes().all(|b| b.is_ascii_alphanumeric());
    if action != Js::str("list") && !plain {
        return Err(format!(
            "`sandbox` is required for {}: an id from manage_sandbox list or project_threads.",
            action.js_string()
        ));
    }
    let url = if server == "local" { Js::Undef } else { endpoint(op, server)? };
    Ok(Js::obj(vec![
        ("server", Js::str(server)),
        ("sandbox", Js::str(sandbox)),
        ("effectiveUrl", url),
    ]))
}

fn endpoint(op: &Js, id: &str) -> Result<Js, String> {
    let servers = items(op, "servers");
    let Some(server) = servers.iter().find(|s| s.prop("id") == Js::str(id)) else {
        return Err(format!("No server \"{id}\". Use `local` or an id from list_remote_servers."));
    };
    let (state, url) = (connection(&server.prop("status")), server.prop("effectiveUrl"));
    if state != "online" || !url.truthy() {
        let name = name_of(server).js_string();
        return Err(format!(
            "\"{name}\" is {state}; reconnect it with update_remote_server first."
        ));
    }
    Ok(url)
}

/// `SandboxState`.
fn state(value: &Js) -> &'static str {
    match value.to_number() as i64 {
        1 => "preparing",
        2 => "ready",
        3 => "failed",
        4 => "parked",
        _ => "removed",
    }
}

/// `SandboxPullRequestState`; `undefined` when it is not known.
fn pull_request_state(value: &Js) -> Js {
    match value.to_number() as i64 {
        1 => Js::str("open"),
        2 => Js::str("draft"),
        3 => Js::str("merged"),
        4 => Js::str("closed"),
        _ => Js::Undef,
    }
}

/// A protobuf timestamp as ISO text.
fn iso(time: &Js) -> Option<Js> {
    if !time.truthy() {
        return None;
    }
    let ms =
        time.prop("seconds").to_number() * 1000.0 + (time.prop("nanos").to_number() / 1e6).floor();
    Some(Js::Str(crate::providers::util::iso_from_millis(ms as i64)))
}

pub(super) fn row(sandbox: &Js) -> Js {
    let field = |key: &str| sandbox.prop(key);
    let first = |values: Vec<Js>| values.into_iter().find(Js::truthy).unwrap_or(Js::Undef);
    let origin = field("origin");
    let used_by = if field("local").truthy() {
        Js::str("this server")
    } else {
        let other = Js::str("another server");
        first(vec![field("serverLabel"), field("serverId"), origin.prop("server"), other])
    };
    let mut pulls = items(sandbox, "pullRequests");
    if pulls.is_empty() {
        let details = items(sandbox, "repoDetails");
        pulls = details.iter().map(|r| r.prop("pullRequest")).filter(Js::truthy).collect();
    }
    let pulls: Vec<Js> = pulls
        .iter()
        .map(|pull| {
            let state = pull_request_state(&pull.prop("state"));
            Js::obj(vec![("repo", pull.prop("repo")), ("url", pull.prop("url")), ("state", state)])
        })
        .collect();
    let chats = items(sandbox, "chats");
    let count =
        |test: &dyn Fn(&Js) -> bool| Js::Num(chats.iter().filter(|c| test(c)).count() as f64);
    let running =
        |chat: &Js| matches!(text(chat, "status").as_str(), "running" | "queued" | "cancelling");
    let waiting = |chat: &Js| {
        chat.prop("waitingOnYou").truthy() || chat.prop("pendingQuestions").to_number() > 0.0
    };
    let counts = Js::obj(vec![
        ("total", Js::Num(chats.len() as f64)),
        ("running", count(&running)),
        ("waiting", count(&waiting)),
    ]);
    let size = field("sizeBytes").to_number();
    let activity = ["activityAt", "updatedAt", "createdAt"].iter().find_map(|key| iso(&field(key)));
    Js::obj(vec![
        ("id", field("id")),
        ("title", field("title")),
        ("state", Js::str(state(&field("state")))),
        ("usedBy", used_by),
        ("project", first(vec![field("projectName"), field("projectId"), origin.prop("project")])),
        ("branch", field("branch")),
        ("repos", field("repos")),
        ("chats", counts),
        ("pullRequests", if pulls.is_empty() { Js::Undef } else { Js::Arr(pulls) }),
        ("sizeGb", if size > 0.0 { Js::Num(gb(size)) } else { Js::Undef }),
        ("activityAt", activity.unwrap_or(Js::Undef)),
        ("error", set(field("error"))),
    ])
}

const DELETE_REFUSED: &str =
    "Deleting would lose work or cut chats short (see blockers). Close it \
    instead to keep its branch, or pass force: true to delete anyway (still refused while a chat \
    runs).";

/// `{ blockers, refused }`: what deleting a sandbox would cut short, from the
/// host's close check; `undefined` when nothing.
pub(super) fn delete_refusal(check: &Js) -> Js {
    let map = |key: &str, row: &dyn Fn(&Js) -> Js| -> Vec<Js> {
        items(check, key).iter().map(row).collect()
    };
    let chat = |c: &Js| vec![("chatId", c.prop("chatId")), ("title", set(c.prop("title")))];
    let running = map("running", &|c| Js::obj(chat(c)));
    let waiting = map("waiting", &|c| {
        Js::obj([chat(c), vec![("questions", c.prop("pendingQuestions"))]].concat())
    });
    let repos = map("repos", &|r| {
        let mut row = vec![
            ("name", r.prop("name")),
            ("uncommitted", r.prop("uncommitted")),
            ("unpushedCommits", r.prop("unpushedCommits")),
        ];
        if r.prop("unreadable").truthy() {
            row.push(("unreadable", Js::Bool(true)));
        }
        Js::obj(row)
    });
    if running.is_empty() && waiting.is_empty() && repos.is_empty() {
        return Js::Undef;
    }
    let blockers = Js::obj(vec![
        ("running", Js::Arr(running)),
        ("waiting", Js::Arr(waiting)),
        ("repos", Js::Arr(repos)),
    ]);
    Js::obj(vec![("blockers", blockers), ("refused", Js::str(DELETE_REFUSED))])
}
