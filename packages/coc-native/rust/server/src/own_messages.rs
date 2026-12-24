//! What a chat starts and sends when no Node server runs (`own_answers`): a
//! thread in a sandbox, a message to the server its sandbox belongs to, one to
//! the chat of a project here or on another server, and a Ralph session. For
//! `node` it is coc's `remote-project-chats.ts`, `chat-turn-context-builder.ts`,
//! `peers/project-messages.ts` and `ralph-launch-service.ts`.
//!
//! Nothing is sent before it is stored, and a failure says that nothing was.
//! The events of other servers (`peer-event`) are not taken here yet: the reply
//! to a message waits on the server that got it.

use std::time::Duration;

use bytes::Bytes;
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::get_process_head_json;
use serde_json::{json, Value};

use crate::own_projects::Projects;
use crate::own_turn_tools::Turn;
use crate::peer_links::PeerLinks;
use crate::project_replies::{record_failure, register_message};
use crate::services::opened_pull_requests::reason;
use crate::services::sandbox_reads::sandbox_record;
use crate::services::{Answer, Codec};
use crate::workspace_directory::{rule, Failed, CREATE_AUTOMATION};

const THREAD_MESSAGE: &str = "thread.message";
const PROJECT_MESSAGE: &str = "project.message";
const PROJECT_MESSAGE_CHECK: &str = "project.message.check";
const CHECK_TIMEOUT: Duration = Duration::from_secs(15);
const REASON_MAX: usize = 2_000;

fn filled(value: Js) -> Option<String> {
    match value {
        Js::Str(text) if !text.is_empty() => Some(text),
        _ => None,
    }
}

fn nothing_sent(why: impl std::fmt::Display) -> Failed {
    Failed::not_started(format!("{why} Nothing was sent."))
}

impl Projects {
    fn links(&self) -> Result<&PeerLinks, String> {
        let links = self.stores.peer_channel.as_ref();
        links.ok_or_else(|| "this server is not linked to other servers".into())
    }

    /// `threads.start`: the new thread, as `threads.list` has it.
    pub(crate) async fn start_thread(&self, request: &Js) -> Result<Js, String> {
        let (Some(sandboxes), Some(starts)) = (&self.stores.sandboxes, &self.stores.thread_starts)
        else {
            return Err("this server does not keep the threads in sandboxes".into());
        };
        let project = request.prop("projectId").js_string();
        let mut reads = sandboxes.reads().await.map_err(|error| error.message)?;
        reads.starts = Some(starts.clone());
        let started = reads.start_for_agent(project.clone(), request.clone()).await;
        self.threads_moved(&project);
        started.map_err(reason)
    }

    /// A sandbox of no project with a first chat: its record with the chat in it.
    pub(crate) async fn start_in_sandbox(&self, request: Js) -> Result<Js, String> {
        let starts = self.stores.thread_starts.as_ref();
        starts.ok_or("This server does not host sandboxes.")?.make_for_agent(request).await
    }

    /// `origin.send`: queues a message of the turn's chat for the server that
    /// its sandbox was made for.
    pub(crate) async fn to_origin(
        &self,
        turn: &Turn,
        target: String,
        content: String,
    ) -> Result<Js, String> {
        let sandbox = turn.workspace.as_deref().and_then(|id| id.strip_prefix("sandbox-"));
        let sandbox = sandbox.ok_or("the chat is not in a sandbox")?.to_owned();
        let chat = turn.chat.clone();
        let read = move |database: &Database| {
            let origin = sandbox_record(database, &sandbox)?.prop("origin");
            let server = filled(origin.prop("server")).ok_or("the sandbox is of this server")?;
            let head = get_process_head_json(database, &chat, true);
            let head = head.map_err(|error| error.to_string())?.as_deref().and_then(Js::parse);
            let mut from = json!({ "chatId": chat });
            if let Some(title) = filled(head.unwrap_or(Js::Undef).prop("title")) {
                from["title"] = json!(title);
            }
            let mut message =
                json!({ "sandboxId": sandbox, "target": target, "content": content, "from": from });
            if let Some(project) = filled(origin.prop("project")) {
                message["project"] = json!(project);
            }
            Ok((server, message.to_string()))
        };
        let (server, message) = self.read(read).await?;
        self.links()?.send(&server, THREAD_MESSAGE, &message, None, None)?;
        Ok(Js::Undef)
    }

    /// `projects.register`: a message whose reply comes back to its chat.
    pub(crate) async fn register(&self, job: &Js) -> Result<Js, String> {
        let chats = self.stores.chats.as_ref().ok_or("the chat database is not open")?;
        register_message(chats, job).await.map(|()| Js::Undef)
    }

    /// `projects.abandon`: a registered message that its chat never got.
    pub(crate) async fn abandon(&self, workspace: &str, id: &str, why: &str) -> Result<Js, String> {
        let result = json!({
            "terminalEventId": format!("project-message:{id}:not-sent"), "outcome": "failed",
            "summary": "The message was not delivered.", "reason": why, "links": [],
        });
        let kept = "Never delivered; nothing to return.";
        self.fail(workspace, id, &result, kept).await.map(|()| Js::Undef)
    }

    async fn fail(
        &self,
        workspace: &str,
        id: &str,
        result: &Value,
        kept: &str,
    ) -> Result<(), String> {
        let chats = self.stores.chats.as_ref().ok_or("the chat database is not open")?;
        record_failure(chats, workspace, id, Js::from_value(result), kept).await
    }

    /// `projects.sendRemote`: messages the project chat of a project on another
    /// server.
    pub(crate) async fn send_remote(&self, message: &Js) -> Js {
        self.message_remote(message).await.unwrap_or_else(|failed| failed.js())
    }

    async fn message_remote(&self, message: &Js) -> Result<Js, Failed> {
        let text = |key: &str| message.prop(key).js_string();
        let (server_id, project, content) = (text("serverId"), text("projectId"), text("content"));
        let servers = self.stores.remote_servers.as_ref().map(|servers| servers.list());
        let server = servers.unwrap_or_default();
        let server = server.iter().find(|server| server.prop("id") == Js::str(&server_id));
        let peer = server.and_then(|server| filled(server.prop("serverIdentity")));
        let peer = peer.ok_or_else(|| nothing_sent("The other server has not connected yet."))?;
        let name =
            server.and_then(|server| filled(server.prop("label"))).unwrap_or(server_id.clone());

        let links = self.links().map_err(|why| nothing_sent(format!("{why}.")))?;
        let asked = json!({ "project": project }).to_string();
        let check = links.request(&peer, PROJECT_MESSAGE_CHECK, &asked, CHECK_TIMEOUT).await;
        let check =
            check.map_err(|why| nothing_sent(format!("Could not reach \"{name}\": {why}.")))?;
        // An older server drops the request.
        let check = check.filter(|answer| answer != "null").ok_or_else(|| {
            nothing_sent(format!(
                "\"{name}\" runs an older CoC that cannot take messages from other projects. Update CoC on \"{name}\", then send the message again."
            ))
        })?;
        let check = Js::parse(&check).unwrap_or(Js::Undef);
        let chat = filled(check.prop("chatId")).ok_or_else(|| {
            let refused = filled(check.prop("refused"));
            nothing_sent(refused.unwrap_or_else(|| "The project cannot take messages.".into()))
        })?;

        let own = links.identity();
        let own = own.ok_or_else(|| nothing_sent("The event channel is not open."))?;
        let id = format!("project-message-{}", uuid::Uuid::new_v4());
        let parent = message.prop("parent");
        let workspace = parent.prop("workspaceId").js_string();
        let child = json!({
            "workspaceId": project, "processId": chat, "serverId": server_id, "requestId": id,
        });
        let remote = json!({
            "originServerIdentity": own, "serverIdentity": peer, "requestId": id,
            "kind": "follow-up",
        });
        let job = Js::obj(vec![
            ("id", Js::str(&id)),
            ("kind", Js::str("project-message")),
            ("title", message.prop("title")),
            ("parent", parent),
            ("child", Js::from_value(&child)),
            ("remote", Js::from_value(&remote)),
        ]);
        self.register(&job).await.map_err(|why| nothing_sent(format!("{why}.")))?;
        let event = json!({ "project": project, "content": content, "workspaceId": workspace });
        let sent = links.send(&peer, PROJECT_MESSAGE, &event.to_string(), None, Some(&id));
        if let Err(why) = sent {
            eprintln!("[coc-server] a project message was not queued: {why}");
            let reason: String = why.chars().take(REASON_MAX).collect();
            let result = json!({
                "terminalEventId": format!("project-message:{id}:failed"), "outcome": "failed",
                "summary": "The message was not sent.", "reason": reason, "links": [],
            });
            let kept = "Never sent; nothing to return.";
            if let Err(error) = self.fail(&workspace, &id, &result, kept).await {
                eprintln!("[coc-server] a project message that was not sent stays open: {error}");
            }
            return Err(nothing_sent(format!("{why}.")));
        }
        let sent = json!({ "serverIdentity": peer, "processId": chat, "jobId": id });
        Ok(Js::from_value(&sent))
    }

    /// `ralph.launch`, by way of the API: `{ ok, processId, sessionId }`, or
    /// the `error`.
    pub(crate) async fn launch_ralph(&self, request: &Js) -> Js {
        let launched = self.ralph(request).await;
        launched
            .unwrap_or_else(|why| Js::obj(vec![("ok", Js::Bool(false)), ("error", Js::Str(why))]))
    }

    async fn ralph(&self, request: &Js) -> Result<Js, String> {
        let needs = |what: &str| format!("this CoC server runs without Node, which {what} needs");
        if request.prop("messagingOrigin").truthy() {
            return Err(needs("a Ralph session that reports to a chat app"));
        }
        let mut body = Js::Obj(request.prop("aiSelection").spread_entries());
        body = Js::Obj(request.spread_entries().into_iter().chain(body.spread_entries()).collect());
        // Only a launch with an id says which chat it comes from.
        if !request.prop("requestId").truthy() {
            body.set("requestId", Js::Str(uuid::Uuid::new_v4().to_string()));
        }
        let launch = rule("ralphLaunch", vec![("body", body)])?;
        let asked = Js::obj(vec![("ralph", Js::obj(vec![("launch", launch)]))]);
        let create = self.served.get().and_then(|served| served.handler(CREATE_AUTOMATION));
        let create = create.ok_or_else(|| needs("starting a Ralph session"))?;
        let asked = Bytes::from(asked.stringify().unwrap_or_default());
        let answer = match create(Codec::Json, asked).await {
            Answer::Message(answer) => String::from_utf8_lossy(&answer).into_owned(),
            Answer::Error(error) => return Err(error.message),
            Answer::Decline => return Err(needs("starting a Ralph session")),
        };
        let started = Js::parse(&answer).unwrap_or(Js::Undef).prop("ralph");
        Ok(Js::obj(vec![
            ("ok", Js::Bool(true)),
            ("processId", started.prop("chatId")),
            ("sessionId", started.prop("sessionId")),
            ("phase", started.prop("phase")),
            ("workspaceId", started.prop("repoId")),
        ]))
    }
}
