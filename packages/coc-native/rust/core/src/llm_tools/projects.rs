//! Projects talking to each other.
//!
//! - `list_projects` lists the projects on this server and on registered
//!   remote servers, each with its orchestrator (project chat).
//! - `send_message` with `project` posts to that project's orchestrator
//!   ([`send`]). On this server the message is tracked: the answer comes back
//!   to the sending chat as a "Result from ‹project›" turn. On a remote server
//!   it is admitted through the sender-polling delegation protocol; a server
//!   too old for that still gets the message, untracked.
//! - Outside `project`, a chat in one project cannot post to, cancel, or start
//!   chats in another project ([`cross_project_refusal`]).
//!
//! Host: `directory.list()`, `projects.orchestrator(id)` (`can.projects`),
//! `projects.register(job)`, `projects.abandon(workspace, job, reason)`,
//! `chats.get(id, workspace)`, `chats.sender()`, `chats.post(input)`
//! (`can.post`) and `directory.postChat(input)` (`can.remotePost`), whose
//! failure is an answer: `{ failed: { message, dispatchState? } }`.

use super::conversations::parse_remote_key;
use super::{can, error_result, first_set, items, some, when, Host, ToolError, ToolResult};
use crate::devtunnel::js::utf16_prefix;
use crate::ralph::json::Js;
use crate::repo_groups::values::is_group_id;

/// An error that also says nothing was sent.
pub(super) fn not_started(message: impl Into<String>) -> Js {
    error_result(message).spread(vec![("dispatchState", Js::str("not-started"))])
}

/// The dashboard link to a chat; an error when one of its ids is missing.
pub(super) fn chat_link(server: &Js, workspace: &Js, process: &Js) -> Result<Js, ToolError> {
    let units = |value: &Js| -> Vec<u16> {
        match value {
            Js::Str(text) => text.encode_utf16().collect(),
            _ => Vec::new(),
        }
    };
    crate::shared_reference::chat_link_units(
        &units(server),
        &units(workspace),
        &units(process),
        None,
    )
    .map(|link| Js::Str(String::from_utf16_lossy(&link)))
    .map_err(ToolError::new)
}

/// Every project this server knows, local first. A row: `id`, `name`,
/// `server`, `online`, `orchestrator?`, `repos`, `current?`.
async fn rows(ctx: &Js, host: &impl Host) -> Result<Vec<Js>, ToolError> {
    let entries = host.call("directory.list", vec![]).await?.prop("entries");
    let mut rows = Vec::new();
    for entry in items(&entries).iter().filter(|entry| super::is(&entry.prop("type"), "group")) {
        let id = entry.prop("id");
        let orchestrator = if parse_remote_key(&id.js_string()).is_some() {
            entry.prop("orchestratorProcessId")
        } else if can(ctx, "projects") {
            host.call("projects.orchestrator", vec![id.clone()]).await?
        } else {
            Js::Undef
        };
        let members = entry.prop("members");
        rows.push(Js::obj(vec![
            ("name", entry.prop("name")),
            ("server", entry.prop("server")),
            ("online", entry.prop("online")),
            ("orchestrator", some(orchestrator)),
            ("repos", Js::Arr(items(&members).iter().map(|member| member.prop("name")).collect())),
            ("current", when(id == ctx.prop("workspaceId"), Js::Bool(true))),
            ("id", id),
        ]));
    }
    Ok(rows)
}

pub(super) async fn list(ctx: &Js, host: &impl Host) -> Js {
    match rows(ctx, host).await {
        Ok(rows) => Js::obj(vec![("projects", Js::Arr(rows))]),
        Err(err) => err.into_result(),
    }
}

/// A project by id, name, or `name@server`; the error message otherwise.
fn resolve<'a>(rows: &'a [Js], requested: &str) -> Result<&'a Js, String> {
    let lower = |row: &Js, key: &str| row.prop(key).js_string().to_lowercase();
    if let Some(row) = rows.iter().find(|row| super::is(&row.prop("id"), requested)) {
        return Ok(row);
    }
    let wanted = requested.to_lowercase();
    let mut matches: Vec<&Js> = rows.iter().filter(|row| lower(row, "name") == wanted).collect();
    if matches.is_empty() {
        if let Some((name, server)) = wanted.rsplit_once('@').filter(|(name, _)| !name.is_empty()) {
            let named = |row: &&Js| lower(row, "name") == name && lower(row, "server") == server;
            matches = rows.iter().filter(named).collect();
        }
    }
    match matches[..] {
        [row] => Ok(row),
        [] => Err(format!("Unknown project '{requested}'. Call `list_projects` to find its id.")),
        _ => Err(format!(
            "Ambiguous project '{requested}': {}. Retry with an id.",
            candidates(&matches)
        )),
    }
}

/// `<id> (server: <server>), …`.
pub(super) fn candidates(rows: &[&Js]) -> String {
    let one = |row: &&Js| {
        format!("{} (server: {})", row.prop("id").js_string(), row.prop("server").js_string())
    };
    rows.iter().map(one).collect::<Vec<_>>().join(", ")
}

/// `send_message` with `project`.
pub(super) async fn send(project: &str, content: &str, ctx: &Js, host: &impl Host) -> ToolResult {
    let rows = match rows(ctx, host).await {
        Ok(rows) => rows,
        Err(err) => return Ok(not_started(format!("Could not list projects: {}", err.message))),
    };
    match resolve(&rows, project) {
        Ok(row) => deliver(row, &rows, content, ctx, host).await,
        Err(message) => Ok(not_started(message)),
    }
}

async fn deliver(row: &Js, rows: &[Js], text: &str, ctx: &Js, host: &impl Host) -> ToolResult {
    let caller = ctx.prop("workspaceId");
    let parent = ctx.prop("parentProcessId");
    let name = row.prop("name").js_string();
    let id = row.prop("id");
    let orchestrator = row.prop("orchestrator");
    // The relay is looked up before anything can refuse the message.
    let relay = host.call("chats.sender", vec![]).await?;
    if id == caller {
        return Ok(error_result(
            "That is your own project. Message its chats with `thread`, or start a thread \
             without `project`.",
        ));
    }
    if !row.prop("online").truthy() {
        return Ok(not_started(format!(
            "Project '{name}' is on {}, which is offline. Nothing was sent.",
            row.prop("server").js_string()
        )));
    }
    if !orchestrator.truthy() {
        return Ok(not_started(format!(
            "Project '{name}' has no project chat yet, so there is no one to message. Nothing \
             was sent."
        )));
    }
    let from = rows.iter().find(|row| row.prop("id") == caller).map(|row| row.prop("name"));
    let from = match from {
        Some(from) if from.truthy() => format!("project \"{}\"", from.js_string()),
        _ => "another CoC chat".to_owned(),
    };
    let content = format!(
        "Message from {from}. Your final reply to it is sent back automatically.\n\n{text}"
    );
    let delivery = Delivery {
        title: Js::Str(utf16_prefix(&name, 80)),
        name,
        workspace: id.clone(),
        orchestrator,
        origin: when(
            caller.truthy() && parent.truthy(),
            Js::obj(vec![("workspaceId", caller.clone()), ("processId", parent.clone())]),
        ),
    };
    if let Some((server, workspace)) = parse_remote_key(&id.js_string()) {
        return Ok(delivery.remote(&server, &workspace, text, content, ctx, host).await);
    }
    delivery.local(content, relay, ctx, host).await
}

struct Delivery {
    name: String,
    title: Js,
    workspace: Js,
    orchestrator: Js,
    /// The sending chat, when it can receive the reply.
    origin: Js,
}

impl Delivery {
    async fn remote(
        &self,
        server: &str,
        workspace: &str,
        text: &str,
        content: String,
        ctx: &Js,
        host: &impl Host,
    ) -> Js {
        if !can(ctx, "remotePost") {
            return not_started("Remote follow-up transport is unavailable. Nothing was sent.");
        }
        let tracked = self.origin.truthy();
        let request = Js::obj(vec![
            ("serverId", Js::str(server)),
            ("workspaceId", Js::str(workspace)),
            ("processId", self.orchestrator.clone()),
            ("content", if tracked { Js::Str(content) } else { Js::str(text) }),
            ("deliveryMode", Js::str("enqueue")),
            // The caller polls that server for the reply, which comes back as
            // a "Result from" row.
            (
                "resultOrigin",
                when(
                    tracked,
                    Js::obj(vec![
                        ("parent", self.origin.clone()),
                        ("title", self.title.clone()),
                        ("requestId", Js::Str(uuid::Uuid::new_v4().to_string())),
                        ("purpose", Js::str("project-message")),
                    ]),
                ),
            ),
        ]);
        let failed = || {
            error_result(
                "The remote project message failed. Check its chat before retrying; do not send \
                 a duplicate.",
            )
            .spread(vec![("dispatchState", Js::str("uncertain"))])
        };
        let Ok(sent) = host.call("directory.postChat", vec![request]).await else {
            return failed();
        };
        let failure = sent.prop("failed");
        if failure.prop("dispatchState").truthy() {
            return Js::obj(vec![
                ("error", failure.prop("message")),
                ("dispatchState", failure.prop("dispatchState")),
            ]);
        }
        let chat = sent.prop("processId");
        let link = chat_link(&sent.prop("serverIdentity"), &Js::str(workspace), &chat);
        let (Js::Undef, Ok(link)) = (failure, link) else { return failed() };
        let reply = sent.prop("resultDelivery");
        let reply = if super::is(&reply.prop("status"), "tracked") {
            tracked_reply(reply.prop("jobId"))
        } else {
            untracked_reply(first_set(vec![
                reply.prop("reason"),
                Js::str(
                    "The reply stays on the other server. Use openLink to read it; do not send \
                     the message again.",
                ),
            ]))
        };
        self.result(&sent, chat, link, reply)
    }

    async fn local(&self, content: String, relay: Js, ctx: &Js, host: &impl Host) -> ToolResult {
        let name = &self.name;
        if !can(ctx, "post") {
            return Ok(not_started(
                "Posting to another project is not available here. Nothing was sent.",
            ));
        }
        let ids = vec![self.orchestrator.clone(), self.workspace.clone()];
        let chat = host.call("chats.get", ids).await?;
        if !chat.truthy() || chat.prop("workspaceId") != self.workspace {
            return Ok(not_started(format!(
                "Project '{name}' has a bound project chat that is unavailable in its owning \
                 workspace. Nothing was sent."
            )));
        }
        let unavailable = chat.prop("resumeUnavailable");
        if unavailable.truthy() {
            return Ok(not_started(format!(
                "Could not message project '{name}': {} Nothing was sent.",
                unavailable.js_string()
            )));
        }
        let status = chat.prop("status");
        let cancelled = super::is(&status, "cancelled");
        if cancelled && !chat.prop("sessionId").truthy() {
            return Ok(not_started(format!(
                "Project '{name}' has a stopped project chat with no saved SDK session. It \
                 cannot be resumed by a project message; explicit recovery by the user is \
                 required. Nothing was sent."
            )));
        }
        if cancelled || super::is(&status, "cancelling") {
            return Ok(not_started(format!(
                "Project '{name}' has a stopped project chat. Resume it explicitly from its own \
                 chat before sending project messages. Nothing was sent."
            )));
        }
        let tracked = can(ctx, "projects") && self.origin.truthy();
        let request = Js::Str(format!("project-message-{}", uuid::Uuid::new_v4()));
        if tracked {
            let child = Js::obj(vec![
                ("workspaceId", self.workspace.clone()),
                ("processId", self.orchestrator.clone()),
                ("requestId", request.clone()),
            ]);
            let job = Js::obj(vec![
                ("id", request.clone()),
                ("kind", Js::str("project-message")),
                ("title", self.title.clone()),
                ("parent", self.origin.clone()),
                ("child", child),
            ]);
            host.call("projects.register", vec![job]).await?;
        }
        let input = Js::obj(vec![
            ("processId", self.orchestrator.clone()),
            ("content", Js::Str(content)),
            ("deliveryMode", Js::str("enqueue")),
            ("parentProcessId", some(ctx.prop("parentProcessId"))),
            ("relayFrom", some(relay)),
            ("relayRequestId", when(tracked, request.clone())),
        ]);
        let sent = match host.call("chats.post", vec![input]).await {
            Ok(sent) => chat_link(&ctx.prop("serverIdentity"), &self.workspace, &self.orchestrator)
                .map(|link| (sent, link)),
            Err(err) => Err(err),
        };
        match sent {
            Ok((sent, link)) => {
                let reply = if tracked {
                    tracked_reply(request)
                } else {
                    untracked_reply(Js::str(
                        "This chat cannot receive replies. Use openLink to read the answer.",
                    ))
                };
                Ok(self.result(&sent, self.orchestrator.clone(), link, reply))
            }
            Err(err) => {
                if tracked {
                    let reason = Js::Str(utf16_prefix(&err.message, 2_000));
                    let caller = ctx.prop("workspaceId");
                    host.call("projects.abandon", vec![caller, request, reason]).await?;
                }
                Ok(error_result(format!("Could not message project '{name}': {}", err.message)))
            }
        }
    }

    fn result(&self, sent: &Js, chat: Js, link: Js, reply: Js) -> Js {
        Js::obj(vec![
            ("project", Js::str(self.name.as_str())),
            ("processId", chat),
            ("turnIndex", sent.prop("turnIndex")),
            ("delivery", some(sent.prop("delivery"))),
            ("openLink", link),
            ("resultDelivery", reply),
        ])
    }
}

pub(super) fn tracked_reply(job: Js) -> Js {
    Js::obj(vec![("status", Js::str("tracked")), ("jobId", job)])
}

pub(super) fn untracked_reply(reason: Js) -> Js {
    Js::obj(vec![("status", Js::str("unavailable")), ("reason", reason)])
}

/// Why a chat in one project may not post to, cancel, or start a chat in
/// another project outside `project`. Chats outside a project, and a chat and
/// its own parent or child (`target`, `parent` being the calling chat), are
/// never refused.
pub(super) async fn cross_project_refusal(
    workspace: &Js,
    target: &Js,
    parent: &Js,
    ctx: &Js,
    host: &impl Host,
) -> Option<&'static str> {
    let is_group = |id: &Js| matches!(id, Js::Str(id) if is_group_id(id));
    let caller = ctx.prop("workspaceId");
    if !is_group(&caller) || !is_group(workspace) || *workspace == caller {
        return None;
    }
    if target.truthy() && parent.truthy() {
        if target.prop("parentProcessId") == *parent {
            return None;
        }
        let caller = host.call("chats.get", vec![parent.clone()]).await.unwrap_or(Js::Undef);
        if caller.truthy() && caller.prop("parentProcessId") == target.prop("id") {
            return None;
        }
    }
    Some(
        "That chat belongs to another project. Message another project with `send_message` \
         `project` (ids from `list_projects`); nothing was sent.",
    )
}
