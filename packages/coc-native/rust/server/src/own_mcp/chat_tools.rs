//! What the tools at `/mcp` do, as coc's `server/mcp/chat-tools.ts`: each one
//! calls the API of the server that has the chat or the repo. This server's own
//! calls are answered in this process. An id `remote:<server>:<id>` leads to
//! another CoC server, which is asked over the event channel only
//! ([`PeerClient`]) and whose ids are given back in the same form.

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use bytes::Bytes;
use coc_api::v1::part::Kind;
use coc_api::v1::{
    Chat, ChatMode, ChatView, CreateChatRequest, CreateChatResponse, DeliveryMode, GetChatRequest,
    GetChatResponse, ListChatsRequest, ListChatsResponse, ListMessagesRequest,
    ListMessagesResponse, ListReposRequest, ListReposResponse, Message, ModelChoice, Repo, Role,
    SearchChatsRequest, SearchChatsResponse, SendMessageRequest, SendMessageResponse,
    StopChatRequest, StopChatResponse,
};
use coc_api::Name;
use coc_native_core::ralph::json::Js;
use coc_native_core::remote_servers::directory::clone_key;
use futures_util::future::join_all;
use prost_types::Timestamp;
use tokio::time::Instant;

use crate::agent_tools::AgentTools;
use crate::json::{decode, encode, json_struct, struct_json};
use crate::own_projects::Projects;
use crate::peer_rpc_client::{CallError, PeerClient};
use crate::services::chat_service::{
    CREATE_CHAT, GET_CHAT, LIST_CHATS, LIST_MESSAGES, SEARCH_CHATS, SEND_MESSAGE, STOP_CHAT,
};
use crate::services::project_service::LIST_REPOS;
use crate::services::queue_rows::QUEUE_PREFIX;
use crate::services::{Answer, Codec, Registry};
use crate::workspace_directory::{rule, Directory, START_WAIT};

const LOCAL: &str = "local";
/// How long a list of repos waits for another server.
const LIST_WAIT: Duration = Duration::from_secs(5);
/// Between two looks at a chat that `get_chat` waits for.
const LOOK_EVERY: Duration = Duration::from_secs(1);

type Done<T> = Result<T, String>;

pub struct ChatTools {
    /// The calls this process serves, known once it does.
    pub served: Arc<OnceLock<Registry>>,
    /// Has the tools for the machines threads run on.
    pub agent_tools: Option<AgentTools>,
    pub remotes: Option<Directory>,
    /// Starts the threads that run in sandboxes.
    pub projects: Option<Projects>,
}

/// A server whose API a tool calls.
enum Server<'a> {
    Here(&'a ChatTools),
    There(PeerClient),
}

impl Server<'_> {
    async fn call<A: coc_api::Message + Name + Default>(
        &self,
        method: &str,
        request: &impl Name,
    ) -> Result<A, CallError> {
        let tools = match self {
            Server::Here(tools) => tools,
            Server::There(server) => return server.call(method, request).await,
        };
        let handler = tools.served.get().and_then(|served| served.handler(method));
        let answer = match handler {
            Some(handler) => handler(Codec::Json, Bytes::from(encode(request))).await,
            None => Answer::Decline,
        };
        match answer {
            Answer::Message(body) => decode(&body).map_err(|_| {
                CallError::from(format!("{method} gave an answer that can't be read"))
            }),
            Answer::Error(error) => Err(CallError {
                code: Some(error.code.as_str().to_owned()),
                status: Some(error.code.status().as_u16()),
                message: error.message,
                http: None,
            }),
            Answer::Decline => Err(CallError::from(format!(
                "this CoC server runs without Node, which {method} still needs"
            ))),
        }
    }
}

/// `formatQueueCliError` of coc's `commands/queue.ts`.
fn words(error: CallError) -> String {
    match error.code.as_deref() {
        Some("unavailable") => format!("{}. Is the CoC server running?", error.message),
        _ => error.message,
    }
}

/// Where one call runs.
struct Target<'a> {
    server: Server<'a>,
    /// The id as that server knows it.
    id: String,
    /// Another server's id here.
    remote: Option<String>,
}

impl Target<'_> {
    /// An id of that server as the tools give it.
    fn shown(&self, id: &str) -> Js {
        match &self.remote {
            Some(server) if !id.is_empty() => Js::Str(clone_key(server, id)),
            _ => Js::str(id),
        }
    }

    async fn call<A: coc_api::Message + Name + Default>(
        &self,
        method: &str,
        request: &impl Name,
    ) -> Done<A> {
        self.server.call(method, request).await.map_err(words)
    }

    /// A chat as the tools list it.
    fn summary(&self, chat: &Chat) -> Js {
        let detail = chat.detail.clone().unwrap_or_default();
        let status = match detail.status.is_empty() {
            true => state(chat),
            false => detail.status,
        };
        compact(vec![
            ("chatId", self.shown(&chat.id)),
            ("title", Js::str(first(&chat.title, &detail.prompt_preview))),
            ("status", Js::Str(status)),
            ("workspaceId", self.shown(&detail.workspace_id)),
            ("startTime", time(chat.created_at.as_ref())),
            ("endTime", time(detail.ended_at.as_ref())),
            ("error", Js::Str(detail.error)),
        ])
    }

    /// A chat, or its task while it only waits in the queue.
    async fn chat(&self) -> Done<Seen> {
        let ask = GetChatRequest {
            id: self.id.clone(),
            view: ChatView::Record.into(),
            ..Default::default()
        };
        let missing = match self.server.call::<GetChatResponse>(GET_CHAT, &ask).await {
            Ok(GetChatResponse { chat: Some(chat), .. }) => {
                return Ok(Seen { started: true, summary: self.summary(&chat) });
            }
            Ok(_) => format!("chat {} not found", self.id),
            Err(error) if error.code.as_deref() == Some("not_found") => error.message,
            Err(error) => return Err(words(error)),
        };
        if !self.id.starts_with(QUEUE_PREFIX) {
            return Err(missing);
        }
        let ask =
            GetChatRequest { id: self.id.clone(), include_queue_task: true, ..Default::default() };
        let found = match self.server.call::<GetChatResponse>(GET_CHAT, &ask).await {
            Err(error) if error.code.as_deref() != Some("not_found") => return Err(words(error)),
            found => found.ok().and_then(|found| found.chat?.queue),
        };
        let task = found.ok_or("Task not found")?;
        let task = task.details.as_ref().map_or(Js::Undef, struct_json);
        let status = match task.prop("status") {
            Js::Str(status) => Js::Str(status),
            _ => Js::str("queued"),
        };
        let summary = compact(vec![
            ("chatId", self.shown(&self.id)),
            ("title", task.prop("displayName")),
            ("status", status),
            ("error", task.prop("error")),
        ]);
        Ok(Seen { started: false, summary })
    }
}

/// A chat that `get_chat` read.
struct Seen {
    /// Whether it is more than a task in the queue.
    started: bool,
    summary: Js,
}

impl Seen {
    fn works(&self) -> bool {
        let status = self.summary.prop("status").js_string();
        ["queued", "running", "cancelling"].contains(&status.as_str())
    }
}

fn first<'a>(one: &'a str, other: &'a str) -> &'a str {
    if one.is_empty() {
        other
    } else {
        one
    }
}

/// `idle` for `CHAT_STATE_IDLE`.
fn state(chat: &Chat) -> String {
    chat.state().as_str_name().trim_start_matches("CHAT_STATE_").to_lowercase()
}

fn time(at: Option<&Timestamp>) -> Js {
    let at = at.map(|at| at.seconds * 1000 + i64::from(at.nanos) / 1_000_000);
    Js::opt_str(at.map(coc_native_core::dreams::iso_from_millis).as_deref())
}

/// The fields that hold something.
fn compact(fields: Vec<(&str, Js)>) -> Js {
    let filled = |value: &Js| !value.is_nullish() && *value != Js::str("");
    Js::obj(fields.into_iter().filter(|(_, value)| filled(value)).collect())
}

/// The text `args` has under `key`.
fn text(args: &Js, key: &str) -> Option<String> {
    match args.prop(key) {
        Js::Str(text) => Some(text),
        _ => None,
    }
}

/// [`text`] without the spaces around it, when anything is left.
fn trimmed(args: &Js, key: &str) -> Option<String> {
    text(args, key).map(|text| text.trim().to_owned()).filter(|text| !text.is_empty())
}

fn count(args: &Js, key: &str, default: i32) -> i32 {
    match args.prop(key) {
        Js::Num(count) => count as i32,
        _ => default,
    }
}

fn message(message: &Message) -> Js {
    let texts = message.parts.iter().filter_map(|part| match &part.kind {
        Some(Kind::Text(text)) if !text.is_empty() => Some(text.as_str()),
        _ => None,
    });
    let role = if message.role() == Role::Assistant { "assistant" } else { "user" };
    let content = texts.collect::<Vec<_>>().join("\n");
    Js::obj(vec![("role", Js::str(role)), ("content", Js::Str(content))])
}

impl ChatTools {
    /// `args` fit the tool's input schema.
    pub async fn run(&self, tool: &str, args: &Js) -> Done<Js> {
        match tool {
            "list_workspaces" => self.workspaces().await,
            "list_remote_servers" => {
                let servers = self.machines("servers.list", vec![]).await?;
                Ok(Js::obj(vec![("servers", servers)]))
            }
            "update_remote_server" => {
                let asked = vec![args.prop("server"), args.prop("action")];
                self.machines("servers.update", asked).await
            }
            "manage_sandbox" => self.machines("sandboxes.manage", vec![args.clone()]).await,
            "send_message" if args.prop("thread") != Js::Undef => self.follow_up(args).await,
            "send_message" => self.start(args).await,
            "list_chats" => self.chats(args).await,
            "get_chat" => self.chat(args).await,
            "search_chats" => self.search(args).await,
            "cancel_thread" => self.cancel(args).await,
            _ => Err(format!("unknown tool {tool}")),
        }
    }

    async fn machines(&self, op: &str, args: Vec<Js>) -> Done<Js> {
        let tools = self.agent_tools.as_ref().ok_or("this CoC server does not run agent tools")?;
        tools.machine(op, args).await.map_err(|error| error.message)
    }

    fn here(&self, id: String) -> Target<'_> {
        Target { server: Server::Here(self), id, remote: None }
    }

    fn servers(&self) -> Vec<Js> {
        self.remotes.as_ref().map(|remotes| remotes.servers.list()).unwrap_or_default()
    }

    /// The server that has the chat or the repo `id`.
    fn target(&self, id: String) -> Done<Target<'_>> {
        let key = rule("parseCloneKey", vec![("value", Js::str(&id))])?;
        if !key.truthy() {
            return Ok(self.here(id));
        }
        let remote = key.prop("serverId").js_string();
        let known = self.servers().into_iter().find(|server| server.prop("id") == Js::str(&remote));
        let (Some(server), Some(remotes)) = (known, &self.remotes) else {
            return Err(format!(
                "Remote CoC server '{remote}' is not registered. Call list_workspaces to see available workspaces."
            ));
        };
        if !server.prop("effectiveUrl").truthy() {
            return Err(format!("Remote CoC server \"{}\" is offline.", name(&server)));
        }
        let client = remotes.client(&server, START_WAIT).map_err(words)?;
        let id = key.prop("workspaceId").js_string();
        Ok(Target { server: Server::There(client), id, remote: Some(remote) })
    }

    /// The repo a tool is about; without one, this server.
    fn repo(&self, args: &Js) -> Done<Target<'_>> {
        match text(args, "workspaceId").filter(|id| !id.is_empty()) {
            Some(id) => self.target(id),
            None => Ok(self.here(String::new())),
        }
    }

    async fn workspaces(&self) -> Done<Js> {
        let ask = ListReposRequest::default();
        let servers = self.servers();
        let there = join_all(servers.iter().map(|server| async {
            let client = self.remotes.as_ref()?.client(server, LIST_WAIT).ok()?;
            let reachable = server.prop("effectiveUrl").truthy();
            let listed = reachable.then_some(client)?.call(LIST_REPOS, &ask).await;
            listed.ok().map(|listed: ListReposResponse| listed.repos)
        }));
        let own = self.here(String::new());
        let (here, there) = tokio::join!(own.call::<ListReposResponse>(LIST_REPOS, &ask), there);
        let row = |repo: &Repo| {
            Js::obj(vec![
                ("id", Js::str(&repo.id)),
                ("name", Js::str(&repo.name)),
                ("rootPath", Js::str(&repo.root_path)),
                ("server", Js::str(LOCAL)),
            ])
        };
        let mut workspaces: Vec<Js> = here?.repos.iter().map(row).collect();
        let online = |online| ("online", Js::Bool(online));
        let mut states = vec![Js::obj(vec![("server", Js::str(LOCAL)), online(true)])];
        for (server, repos) in servers.iter().zip(there) {
            let (id, label) = (server.prop("id"), Js::Str(name(server)));
            states.push(Js::obj(vec![
                ("server", label.clone()),
                ("serverId", id.clone()),
                online(repos.is_some()),
            ]));
            // A folder of another computer is no use here, so it is left out.
            workspaces.extend(repos.iter().flatten().map(|repo| {
                Js::obj(vec![
                    ("id", Js::Str(clone_key(&id.js_string(), &repo.id))),
                    ("name", Js::str(&repo.name)),
                    ("server", label.clone()),
                ])
            }));
        }
        Ok(Js::obj(vec![("workspaces", Js::Arr(workspaces)), ("servers", Js::Arr(states))]))
    }

    /// Send a message to a thread, into its running turn when it has one.
    async fn follow_up(&self, args: &Js) -> Done<Js> {
        const NEW_ONLY: [&str; 7] =
            ["workspaceId", "project", "server", "repos", "title", "requestId", "autoCompact"];
        let extra: Vec<&str> =
            NEW_ONLY.into_iter().filter(|key| args.prop(key) != Js::Undef).collect();
        if !extra.is_empty() {
            let extra = extra.join(", ");
            return Err(format!("{extra} only apply to a new thread; omit thread."));
        }
        let target = self.target(args.prop("thread").js_string())?;
        let mode = text(args, "mode").map(|mode| match mode.as_str() {
            "ask" => ChatMode::Ask,
            _ => ChatMode::Autopilot,
        });
        let model = ModelChoice {
            model: text(args, "model").unwrap_or_default(),
            effort: text(args, "reasoningEffort").unwrap_or_default(),
            ..Default::default()
        };
        let boundary = || json_struct(&Js::obj(vec![("modeBoundary", Js::Bool(true))]));
        let ask = SendMessageRequest {
            chat_id: target.id.clone(),
            text: args.prop("content").js_string(),
            delivery: DeliveryMode::Steer.into(),
            mode: mode.unwrap_or_default().into(),
            options: mode.map(|_| boundary()),
            model: (!model.model.is_empty() || !model.effort.is_empty()).then_some(model),
            ..Default::default()
        };
        let sent: SendMessageResponse = target.call(SEND_MESSAGE, &ask).await?;
        // A message that still waits for the running turn is queued; any other
        // joined it.
        let queued = sent.message.is_none_or(|message| {
            let waiting = sent.chat.map(|chat| chat.queued).unwrap_or_default();
            waiting.iter().any(|queued| queued.id == message.id)
        });
        let delivery = if queued { "queued" } else { "steered" };
        Ok(Js::obj(vec![("thread", args.prop("thread")), ("delivery", Js::str(delivery))]))
    }

    async fn start(&self, args: &Js) -> Done<Js> {
        let given = |key: &str| args.prop(key) != Js::Undef;
        let (project, sandbox) = (given("project"), given("repos") && !given("project"));
        if [given("workspaceId"), project, sandbox].into_iter().filter(|given| *given).count() != 1
        {
            return Err(
                "A new thread needs exactly one place: workspaceId, project, or repos.".into()
            );
        }
        if given("server") && !project {
            return Err("server applies with project only.".into());
        }
        if project || sandbox {
            return self.start_in_sandbox(args).await;
        }
        let prompt = args.prop("content").js_string();
        if prompt.trim().is_empty() {
            return Err(
                "Prompt is required. Pass a message argument or provide stdin input.".into()
            );
        }
        let target = self.target(args.prop("workspaceId").js_string())?;
        let workspace = target.id.trim();
        if workspace.is_empty() {
            return Err(
                "workspaceId is empty. Call list_workspaces to see available workspaces.".into()
            );
        }
        let or = |key: &str, default: &str| Js::Str(text(args, key).unwrap_or(default.to_owned()));
        let payload = vec![
            ("kind", Js::str("chat")),
            ("prompt", Js::Str(prompt)),
            ("mode", or("mode", "autopilot")),
            ("workspaceId", Js::str(workspace)),
            ("provider", args.prop("provider")),
        ];
        let config = compact(vec![
            ("effortTier", args.prop("effortTier")),
            ("model", Js::opt_str(trimmed(args, "model").as_deref())),
            ("reasoningEffort", args.prop("reasoningEffort")),
        ]);
        let config = if config.js_entries().is_empty() { Js::Undef } else { config };
        let task = compact(vec![
            ("type", Js::str("chat")),
            ("priority", or("priority", "normal")),
            ("payload", compact(payload)),
            ("config", config),
            ("displayName", Js::opt_str(trimmed(args, "title").as_deref())),
        ]);
        let ask = CreateChatRequest { task: Some(json_struct(&task)), ..Default::default() };
        let made: CreateChatResponse = target.call(CREATE_CHAT, &ask).await?;
        let chat = made.chat.unwrap_or_default();
        let details = chat.queue.as_ref().and_then(|task| task.details.as_ref());
        let status = details.map_or(Js::Undef, |task| struct_json(task).prop("status"));
        let status = if status.is_nullish() { Js::str("queued") } else { status };
        let id = match &chat.queue {
            Some(task) => format!("{QUEUE_PREFIX}{}", task.id),
            None => chat.id,
        };
        Ok(Js::obj(vec![("thread", target.shown(&id)), ("status", status)]))
    }

    /// A new thread in a sandbox, of a project or on its own.
    async fn start_in_sandbox(&self, args: &Js) -> Done<Js> {
        let projects = self.projects.as_ref().ok_or("This server does not host sandboxes.")?;
        let mode = Js::Str(text(args, "mode").unwrap_or("autopilot".to_owned()));
        let mut chat = vec![("mode", mode)];
        let settings =
            ["autoCompact", "content", "provider", "model", "effortTier", "reasoningEffort"];
        chat.extend(settings.map(|key| (key, args.prop(key))));
        let (project, repos, title) =
            (args.prop("project"), args.prop("repos"), args.prop("title"));
        if project == Js::Undef {
            let request = compact(vec![
                ("repos", repos),
                ("title", title),
                ("requestId", args.prop("requestId")),
                ("firstChat", compact(chat)),
            ]);
            return Ok(Js::obj(vec![("sandbox", projects.start_in_sandbox(request).await?)]));
        }
        let id = project.js_string();
        let server = args.prop("server");
        let group = projects.project(&id).await?;
        let placed = group.prop("runOn").truthy() || repos.truthy() || server.truthy();
        if !group.truthy() || !placed {
            return Err(format!(
                "Project '{id}' runs its chats in its folder; start the thread with its workspaceId instead."
            ));
        }
        chat.extend([
            ("projectId", project),
            ("title", title),
            ("repos", repos),
            ("serverId", server),
        ]);
        let thread = projects.start_thread(&compact(chat)).await?;
        Ok(compact(vec![
            ("threadId", thread.prop("id")),
            ("state", thread.prop("state")),
            ("thread", thread.prop("processId")),
        ]))
    }

    async fn chats(&self, args: &Js) -> Done<Js> {
        let target = self.repo(args)?;
        let ask = ListChatsRequest {
            all_workspaces: true,
            include_detail: true,
            workspace_id: target.id.clone(),
            status_in: text(args, "status").into_iter().collect(),
            page_size: count(args, "limit", 20),
            ..Default::default()
        };
        let listed: ListChatsResponse = target.call(LIST_CHATS, &ask).await?;
        Ok(Js::Arr(listed.chats.iter().map(|chat| target.summary(chat)).collect()))
    }

    async fn chat(&self, args: &Js) -> Done<Js> {
        let target = self.target(args.prop("chatId").js_string())?;
        let wait = match args.prop("waitSeconds") {
            Js::Num(seconds) => Duration::from_secs_f64(seconds),
            _ => Duration::ZERO,
        };
        let until = Instant::now() + wait;
        let mut chat = target.chat().await?;
        while chat.works() && Instant::now() < until {
            tokio::time::sleep_until(until.min(Instant::now() + LOOK_EVERY)).await;
            chat = target.chat().await?;
        }
        let mut messages = Vec::new();
        if chat.started {
            let ask = ListMessagesRequest {
                chat_id: target.id.clone(),
                page_size: count(args, "lastMessages", 2),
                tool_output_max_bytes: Some(0),
                omit_attachment_data: true,
                ..Default::default()
            };
            let page: ListMessagesResponse = target.call(LIST_MESSAGES, &ask).await?;
            messages = page.messages.iter().map(message).collect();
        }
        chat.summary.set("messages", Js::Arr(messages));
        Ok(chat.summary)
    }

    async fn search(&self, args: &Js) -> Done<Js> {
        let target = self.repo(args)?;
        let ask = SearchChatsRequest {
            query: args.prop("query").js_string(),
            messages_only: true,
            workspace_id: target.id.clone(),
            limit: count(args, "limit", 20),
            ..Default::default()
        };
        let found: SearchChatsResponse = target.call(SEARCH_CHATS, &ask).await?;
        let rows = found.results.into_iter().map(|found| {
            let chat = found.chat.unwrap_or_default();
            let detail = chat.detail.unwrap_or_default();
            compact(vec![
                ("chatId", target.shown(&chat.id)),
                ("title", Js::str(first(&chat.title, &detail.prompt_preview))),
                ("status", Js::Str(detail.status)),
                ("workspaceId", target.shown(&detail.workspace_id)),
                ("snippet", Js::Str(found.snippet)),
            ])
        });
        Ok(Js::Arr(rows.collect()))
    }

    async fn cancel(&self, args: &Js) -> Done<Js> {
        let target = self.target(args.prop("thread").js_string())?;
        let mut done = vec![("thread", args.prop("thread")), ("cancelled", Js::Bool(true))];
        let id = target.id.clone();
        if id.starts_with(QUEUE_PREFIX) {
            let reason = text(args, "reason").unwrap_or_default();
            let ask = StopChatRequest { id: id.clone(), reason, ..Default::default() };
            match target.server.call::<StopChatResponse>(STOP_CHAT, &ask).await {
                Ok(_) => return Ok(Js::obj(done)),
                // Its first turn may be over while a later one runs.
                Err(error) if error.code.is_some() => {}
                Err(error) => return Err(words(error)),
            }
        }
        let ask = StopChatRequest { id, ..Default::default() };
        let stopped: StopChatResponse = target.call(STOP_CHAT, &ask).await?;
        let status = stopped.chat.as_ref().map_or_else(|| "idle".to_owned(), state);
        done.push(("status", Js::Str(status)));
        Ok(Js::obj(done))
    }
}

/// A server's name for people: its label, else its id.
fn name(server: &Js) -> String {
    let label = Some(server.prop("label")).filter(Js::truthy);
    label.unwrap_or_else(|| server.prop("id")).js_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_of_another_server_lead_back_to_it() {
        let tools =
            ChatTools { served: Arc::default(), agent_tools: None, remotes: None, projects: None };
        let shown = |remote: Option<&str>| {
            let (server, remote) = (Server::Here(&tools), remote.map(str::to_owned));
            Target { server, id: String::new(), remote }.shown("queue:a b")
        };
        assert_eq!(shown(None), Js::str("queue:a b"));
        let id = shown(Some("server-1"));
        let parsed = rule("parseCloneKey", vec![("value", id)]).unwrap();
        assert_eq!(parsed.prop("serverId"), Js::str("server-1"));
        assert_eq!(parsed.prop("workspaceId"), Js::str("queue:a b"));
    }
}
