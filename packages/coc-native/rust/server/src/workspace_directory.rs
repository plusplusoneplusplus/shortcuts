//! The other CoC servers' side of the workspace directory, when this process
//! keeps both the registered servers (`COC_STORE_OWNER_REMOTE_SERVERS=server`)
//! and the event channel (`COC_STORE_OWNER_PEER_CHANNEL=server`): the repos
//! and projects each one holds, the last ones a server listed while it can't be
//! reached, a repo's Git status as its own server reads it, whether a server
//! runs Auto chats and a provider, and stopping a chat there.
//!
//! The rules are coc's `servers/workspace-directory.ts`, which does this while
//! Node keeps either: change both. Every call goes over the event channel
//! ([`PeerClient`]); there is no other way to another server.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use coc_api::v1::{
    Chat, ChatView, GetChatRequest, GetChatResponse, ListChatsRequest, ListChatsResponse,
    ListMessagesRequest, ListMessagesResponse, MessageView, Turn, TurnRole,
};
use coc_native_core::agent_rules::models::resolve_for_provider;
use coc_native_core::ralph::json::Js;
use coc_native_core::remote_servers;
use coc_native_core::repo_groups::values::is_group_id;
use futures_util::future::join_all;
use serde_json::json;

use crate::json::struct_json;
use crate::peer_links::PeerLinks;
use crate::peer_rpc_client::{CallError, PeerClient};
use crate::remote_servers::RemoteServers;

/// How long a listing or a read waits for another server.
pub const LIST_WAIT: Duration = Duration::from_secs(4);
/// How long another server may take to start or stop a chat.
pub const START_WAIT: Duration = Duration::from_secs(15);

const LIST_REPOS: &str = "coc.v1.ProjectService/ListRepos";
const GET_PROJECT: &str = "coc.v1.ProjectService/GetProject";
const GET_SERVER: &str = "coc.v1.ServerService/GetServer";
const LIST_EXTENSIONS: &str = "coc.v1.ExtensionService/ListExtensions";
const GET_CHAT: &str = "coc.v1.ChatService/GetChat";
const STOP_CHAT: &str = "coc.v1.ChatService/StopChat";
const CREATE_CHAT: &str = "coc.v1.ChatService/CreateChat";
const SEND_MESSAGE: &str = "coc.v1.ChatService/SendMessage";
pub(crate) const CREATE_AUTOMATION: &str = "coc.v1.AutomationService/CreateAutomation";
const GET_EXTENSION: &str = "coc.v1.ExtensionService/GetExtension";
const LIST_CHATS: &str = "coc.v1.ChatService/ListChats";
const LIST_MESSAGES: &str = "coc.v1.ChatService/ListMessages";
/// The most turns one transcript read takes from another server.
const TURNS_READ: i32 = 200;
/// The providers a chat can record (`VALID_CHAT_PROVIDERS`).
const PROVIDERS: [&str; 4] = ["copilot", "codex", "claude", "freehand"];

/// In what a server that does not take a call fails it with.
const OLDER: &str = "runs an older CoC that cannot take calls from this server";

/// One of the rules Node uses too (`remoteServersRun`).
pub fn rule(op: &str, mut args: Vec<(&str, Js)>) -> Result<Js, String> {
    args.push(("op", Js::str(op)));
    remote_servers::run(&Js::obj(args))
}

fn items(value: &Js) -> &[Js] {
    match value {
        Js::Arr(items) => items,
        _ => &[],
    }
}

fn text(value: &Js, key: &str) -> Option<String> {
    match value.prop(key) {
        Js::Str(text) => Some(text),
        _ => None,
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// A server's name for people: its label, else its id.
fn name(server: &Js) -> String {
    let label = Some(server.prop("label")).filter(Js::truthy);
    label.unwrap_or_else(|| server.prop("id")).js_string()
}

fn is_remote_id(value: &Js) -> bool {
    rule("remoteId", vec![("value", value.clone())]) == Ok(Js::Bool(true))
}

/// Whether the other server refused on purpose, with the HTTP status coc's
/// callers read (`RPC_HTTP_STATUS`): `None` for a channel failure, an older
/// server or a status that says nothing about the request.
fn refused_status(error: &CallError) -> Option<u16> {
    let code = error.code.as_deref()?;
    Some(match code {
        "invalid_argument" => 400,
        "unauthenticated" => 401,
        "permission_denied" => 403,
        "not_found" => 404,
        "already_exists" | "aborted" => 409,
        "failed_precondition" => 412,
        "resource_exhausted" => 429,
        "unimplemented" => 501,
        "internal" => 500,
        _ => return None,
    })
}

fn is_older(error: &CallError) -> bool {
    error.status.is_none() && error.message.contains(OLDER)
}

/// coc-api's `httpStatusOf`: the status the server sent with a refusal, else
/// the usual one for its Connect code; none for a failure of the channel.
fn http_status(error: &CallError) -> Option<u16> {
    error.status?;
    Some(error.http.unwrap_or(match error.code.as_deref() {
        Some("invalid_argument") => 400,
        Some("not_found") => 404,
        Some("failed_precondition" | "aborted") => 409,
        Some("permission_denied") => 403,
        Some("unimplemented") => 501,
        Some("unavailable") => 503,
        _ => 500,
    }))
}

fn is_timeout(error: &CallError) -> bool {
    error.code.as_deref() == Some("deadline_exceeded")
        || error.message.starts_with("no answer in time")
}

/// A time as JavaScript's `toISOString` writes it.
fn iso(time: Option<&prost_types::Timestamp>) -> Js {
    let at = time.and_then(|time| {
        chrono::DateTime::from_timestamp(time.seconds, u32::try_from(time.nanos).ok()?)
    });
    Js::opt_str(at.map(|at| at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)).as_deref())
}

fn timestamp(value: &Js) -> Option<prost_types::Timestamp> {
    let Js::Str(value) = value else { return None };
    let at = chrono::DateTime::parse_from_rfc3339(value).ok()?;
    Some(prost_types::Timestamp {
        seconds: at.timestamp(),
        nanos: at.timestamp_subsec_nanos() as i32,
    })
}

/// `value` unless it is empty (coc's `compact` in `chat-detail.ts`).
fn filled(value: &str) -> Js {
    Js::opt_str(Some(value).filter(|value| !value.is_empty()))
}

/// The fields of coc's `summaryFromChat` that the conversation tools read.
fn summary(chat: &Chat) -> Js {
    let detail = chat.detail.clone().unwrap_or_default();
    let fields = vec![
        ("id", filled(&chat.id)),
        ("workspaceId", filled(&detail.workspace_id)),
        ("status", filled(&detail.status)),
        ("type", filled(&detail.r#type)),
        ("startTime", iso(chat.created_at.as_ref())),
        ("endTime", iso(detail.ended_at.as_ref())),
        ("promptPreview", filled(&detail.prompt_preview)),
        ("title", filled(&detail.generated_title)),
        ("customTitle", filled(&detail.custom_title)),
        ("lastEventAt", iso(detail.last_event_at.as_ref())),
        ("activityAt", iso(detail.activity_at.as_ref())),
        ("archived", if chat.archived { Js::Bool(true) } else { Js::Undef }),
    ];
    Js::obj(fields.into_iter().filter(|(_, value)| *value != Js::Undef).collect())
}

/// A turn as the transcript tools read it (coc's `turnFromProto`, then
/// `transcriptTurn`).
fn transcript_turn(turn: &Turn) -> Js {
    let role = if turn.role() == TurnRole::User { "user" } else { "assistant" };
    let calls = turn.tool_calls.iter().map(|call| {
        Js::obj(vec![
            ("name", Js::str(&call.name)),
            ("args", call.args.as_ref().map_or_else(|| Js::obj(vec![]), struct_json)),
            ("status", Js::str(&call.status)),
            ("result", Js::opt_str(call.result.as_deref())),
            ("error", Js::opt_str(call.error.as_deref())),
        ])
    });
    let calls = calls.collect::<Vec<_>>();
    Js::obj(vec![
        ("role", Js::str(role)),
        ("content", Js::str(&turn.content)),
        ("turnIndex", Js::Num(f64::from(turn.turn_index))),
        ("deletedAt", iso(turn.deleted_at.as_ref())),
        ("toolCalls", if calls.is_empty() { Js::Undef } else { Js::Arr(calls) }),
    ])
}

/// What a failed directory operation tells the agent: coc's `orFailed`
/// (`{failed: {message, kind?, server?}}`).
#[derive(Debug, PartialEq)]
pub struct Failed {
    pub message: String,
    /// `offline` or `unknown` (a stop whose outcome can't be read).
    pub kind: Option<(&'static str, String)>,
    /// For a start or follow-up: whether the other server may have taken it
    /// (`not-started`, `rejected` or `uncertain`; `RemoteChatAdmissionError`).
    pub dispatch: Option<String>,
}

impl Failed {
    fn plain(message: impl Into<String>) -> Self {
        Self { message: message.into(), kind: None, dispatch: None }
    }

    /// The server has no reachable endpoint or did not answer
    /// (`RemoteServerOfflineError`).
    fn offline(server: &str, detail: Option<&str>) -> Self {
        let detail = detail.map(|detail| format!(" ({detail})")).unwrap_or_default();
        let message = format!("Remote server \"{server}\" is offline{detail}");
        Self { message, kind: Some(("offline", server.to_owned())), dispatch: None }
    }

    /// A stop was sent, and what came of it can't be read (`RemoteStopUnknownError`).
    fn unknown(server: &str) -> Self {
        let message = format!("Remote server \"{server}\" did not confirm the stop");
        Self { message, kind: Some(("unknown", server.to_owned())), dispatch: None }
    }

    /// Not taken by the other server, or not known to be (`state`).
    fn admission(message: impl Into<String>, state: &str) -> Self {
        Self { message: message.into(), kind: None, dispatch: Some(state.to_owned()) }
    }

    pub(crate) fn not_started(message: impl Into<String>) -> Self {
        Self::admission(message, "not-started")
    }

    /// coc's `admissionError`: what a failure to take a chat or follow-up
    /// means (`status`: none for a failure of the channel).
    fn refused(label: Option<&str>, status: Option<u16>, follow_up: bool, mode: bool) -> Self {
        let mut args = vec![("followUp", Js::Bool(follow_up)), ("modeChange", Js::Bool(mode))];
        args.extend(label.map(|label| ("label", Js::str(label))));
        args.extend(status.map(|status| ("status", Js::Num(f64::from(status)))));
        let refusal = rule("refusal", args).unwrap_or(Js::Undef);
        Self::admission(
            refusal.prop("message").js_string(),
            &refusal.prop("dispatchState").js_string(),
        )
    }

    /// As the tool reads it.
    pub fn js(&self) -> Js {
        let mut failed = vec![("message", Js::str(&self.message))];
        if let Some(state) = &self.dispatch {
            failed.push(("dispatchState", Js::str(state)));
        }
        if let Some((kind, server)) = &self.kind {
            failed.push(("kind", Js::str(*kind)));
            failed.push(("server", Js::str(server)));
        }
        Js::obj(vec![("failed", Js::obj(failed))])
    }
}

/// A chat on another server as a stop reads it.
struct ChatState {
    status: String,
    has_commands: bool,
}

/// The other servers and the way to them.
#[derive(Clone)]
pub struct Directory {
    pub servers: RemoteServers,
    peers: PeerLinks,
    /// What each server listed last, shown while it can't be reached.
    listed: Arc<Mutex<HashMap<String, Js>>>,
}

impl Directory {
    pub fn new(
        servers: RemoteServers,
        peers: PeerLinks,
        listed: Arc<Mutex<HashMap<String, Js>>>,
    ) -> Self {
        Self { servers, peers, listed }
    }

    pub fn client(&self, server: &Js, wait: Duration) -> Result<PeerClient, CallError> {
        PeerClient::new(&self.peers, server, wait)
    }

    fn server(&self, id: &str) -> Option<Js> {
        self.servers.list().into_iter().find(|server| server.prop("id") == Js::str(id))
    }

    /// Whether `server` still leads to the same place.
    pub fn unchanged(&self, server: &Js) -> bool {
        let now = self.servers.with_connection(&server.prop("id").js_string());
        now.is_some_and(|now| {
            ["effectiveUrl", "serverIdentity"].iter().all(|key| now.prop(key) == server.prop(key))
        })
    }

    async fn repos(client: &PeerClient) -> Result<Js, CallError> {
        Ok(client.json(LIST_REPOS, &json!({ "all": true })).await?.prop("repos"))
    }

    /// The repos and projects `server` has now.
    async fn entries(&self, server: &Js) -> Result<Js, String> {
        if !server.prop("effectiveUrl").truthy() {
            return Err("no reachable endpoint".into());
        }
        let client = self.client(server, LIST_WAIT).map_err(|error| error.message)?;
        let repos = Self::repos(&client).await.map_err(|error| error.message)?;
        let ids = items(&repos).iter().filter_map(|repo| text(repo, "id"));
        // A project that can't be read is listed without its members.
        let projects = join_all(ids.filter(|id| is_group_id(id)).map(|id| async {
            let project = client.json(GET_PROJECT, &json!({ "id": id })).await;
            Js::Arr(vec![Js::Str(id), project.unwrap_or(Js::Undef)])
        }));
        let projects = Js::Arr(projects.await);
        rule(
            "remoteEntries",
            vec![("server", server.clone()), ("repos", repos), ("projects", projects)],
        )
    }

    /// A server's row and its entries, the last known ones while it is away.
    pub async fn listed(&self, server: &Js) -> Result<(Js, Js), String> {
        let id = server.prop("id").js_string();
        let entries = self.entries(server).await.ok().filter(|_| self.unchanged(server));
        let online = entries.is_some();
        let entries = match entries {
            Some(entries) => {
                lock(&self.listed).insert(id, entries.clone());
                entries
            }
            None => {
                let known = lock(&self.listed).get(&id).cloned();
                let current = self.servers.with_connection(&id).unwrap_or(Js::Undef);
                rule(
                    "lastKnownEntries",
                    vec![
                        ("entries", known.unwrap_or(Js::Undef)),
                        ("server", server.clone()),
                        ("current", current),
                    ],
                )?
            }
        };
        let row = Js::obj(vec![
            ("serverId", server.prop("id")),
            ("server", Js::Str(name(server))),
            ("serverKind", server.prop("kind")),
            ("online", Js::Bool(online)),
        ]);
        Ok((row, entries))
    }

    /// Every registered server's row and entries, in their order.
    pub async fn remote_listings(&self) -> Result<(Vec<Js>, Vec<Js>), String> {
        let servers = self.servers.list();
        let (mut rows, mut entries) = (Vec::new(), Vec::new());
        for listed in join_all(servers.iter().map(|server| self.listed(server))).await {
            let (row, found) = listed?;
            rows.push(row);
            entries.extend_from_slice(items(&found));
        }
        Ok((rows, entries))
    }

    /// The Git status of a repo on `server`, as that server reads it.
    pub async fn git(&self, server: &Js, workspace: &str) -> Result<Js, CallError> {
        let client = self.client(server, LIST_WAIT)?;
        let moved = || CallError::from("Remote destination changed during discovery".to_owned());
        let of = |op: &str, repos: Js| {
            let asked = vec![("repos", repos), ("workspaceId", Js::str(workspace))];
            rule(op, asked).map_err(CallError::from)
        };
        // Its list tells a folder without Git from a status it could not read.
        let known = of("remoteGitRepo", Self::repos(&client).await?)?;
        if !self.unchanged(server) {
            return Err(moved());
        }
        if known != Js::Undef {
            return Ok(known);
        }
        let status = client.json(LIST_REPOS, &json!({ "ids": [workspace], "git": true })).await?;
        if !self.unchanged(server) {
            return Err(moved());
        }
        of("remoteGitSummary", status.prop("repos"))
    }

    /// A server that can be called now, or why not.
    fn reachable(&self, id: &str) -> Result<Js, String> {
        match self.server(id) {
            Some(server) if server.prop("effectiveUrl").truthy() => Ok(server),
            Some(server) => Err(Failed::offline(&name(&server), None).message),
            None => Err(Failed::offline(id, None).message),
        }
    }

    /// Whether server `id` starts Auto chats (`ServerService.GetServer`'s
    /// `features`, read from the config its `CreateChat` checks).
    pub async fn auto_routing(&self, id: &str) -> Result<bool, String> {
        let server = self.reachable(id)?;
        let client = self.client(&server, LIST_WAIT).map_err(|error| error.message)?;
        match client.json(GET_SERVER, &json!({})).await {
            Ok(answer) => {
                let on =
                    answer.prop("server").prop("features").prop("autoAgentProviderRoutingEnabled");
                Ok(on == Js::Bool(true))
            }
            // A server without GetServer, or without `features`, can't prove Auto.
            Err(error)
                if !is_older(&error)
                    && matches!(error.code.as_deref(), Some("unimplemented" | "not_found")) =>
            {
                Ok(false)
            }
            Err(error) => Err(error.message),
        }
    }

    /// Fails unless server `id` has `provider` on and ready.
    pub async fn validate_provider(&self, id: &str, provider: &str) -> Result<(), String> {
        let server = self.reachable(id)?;
        let client = self.client(&server, LIST_WAIT).map_err(|error| error.message)?;
        let kinds = json!({ "kinds": ["EXTENSION_KIND_PROVIDER"] });
        let listed = client.json(LIST_EXTENSIONS, &kinds).await.map_err(|error| error.message)?;
        let wanted = Js::Str(format!("provider:{provider}"));
        let found =
            items(&listed.prop("extensions")).iter().find(|one| one.prop("id") == wanted).cloned();
        let ready = found.is_some_and(|found| {
            found.prop("enabled") == Js::Bool(true)
                && found.prop("agentProvider").prop("available") == Js::Bool(true)
        });
        match ready {
            true => Ok(()),
            false => Err(format!(
                "Provider '{provider}' is not available on remote server \"{}\".",
                name(&server)
            )),
        }
    }

    async fn chat_state(
        client: &PeerClient,
        chat: &str,
        workspace: &str,
    ) -> Result<ChatState, CallError> {
        let asked = json!({ "id": chat, "view": "CHAT_VIEW_RECORD", "workspaceId": workspace });
        let found = client.json(GET_CHAT, &asked).await?.prop("chat");
        let detail = found.prop("detail");
        let same = text(&found, "id").as_deref() == Some(chat)
            && text(&found.prop("metadata"), "workspaceId").as_deref() == Some(workspace);
        if !found.truthy() || !same {
            return Err(CallError::from("Remote chat not found.".to_owned()));
        }
        let status = text(&detail, "status").filter(|status| !status.is_empty());
        let has_commands = !items(&found.prop("backgroundCommands")).is_empty();
        Ok(ChatState { status: status.unwrap_or_else(|| "completed".into()), has_commands })
    }

    /// Stops a chat on another server (`target`: `serverId`, `workspaceId`,
    /// `processId`): stopped, or already finished.
    pub async fn cancel_chat(&self, target: &Js) -> Result<Js, Failed> {
        let id = target.prop("serverId").js_string();
        let server = self.reachable(&id).map_err(|_| {
            Failed::offline(&self.server(&id).map_or(id.clone(), |server| name(&server)), None)
        })?;
        let label = name(&server);
        let (workspace, chat) = (target.prop("workspaceId"), target.prop("processId"));
        if !is_remote_id(&workspace) || !is_remote_id(&chat) {
            return Err(Failed::plain(
                "An exact remote workspace and process identity are required.",
            ));
        }
        let (workspace, chat) = (workspace.js_string(), chat.js_string());
        let before = async {
            let client = self.client(&server, START_WAIT)?;
            let state = Self::chat_state(&client, &chat, &workspace).await?;
            Ok::<_, CallError>((client, state))
        };
        let (client, before) = before.await.map_err(|error| match refused_status(&error) {
            Some(status) => {
                Failed::plain(format!("Remote server rejected the request (HTTP {status})."))
            }
            None if is_older(&error) => Failed::plain(error.message),
            None => Failed::offline(&label, Some(&error.message)),
        })?;
        let identity = server.prop("serverIdentity");
        let answer = |outcome: &str, status: String| {
            Js::obj(vec![
                ("serverIdentity", identity.clone()),
                ("processId", Js::str(&chat)),
                ("outcome", Js::str(outcome)),
                ("status", Js::Str(status)),
            ])
        };
        let live = |status: &str| status == "running" || status == "queued";
        // A chat already being stopped counts as stopped.
        if before.status == "cancelling" && !before.has_commands {
            return Ok(answer("stopped", before.status));
        }
        if !live(&before.status) && !before.has_commands {
            return Ok(answer("already-finished", before.status));
        }
        let still_running = || {
            Failed::plain("The stop did not take effect (background commands are still running).")
        };
        if let Err(error) = client.json(STOP_CHAT, &json!({ "id": chat })).await {
            if let Some(status) = refused_status(&error) {
                return Err(Failed::plain(format!(
                    "Remote server rejected the stop (HTTP {status})."
                )));
            }
            // The stop was sent; the server may have acted on it before the answer was lost.
            let now = Self::chat_state(&client, &chat, &workspace).await;
            let now = now.map_err(|_| Failed::unknown(&label))?;
            if now.has_commands {
                return Err(still_running());
            }
            if live(&now.status) {
                return Err(Failed::plain(format!(
                    "The stop did not take effect (the thread is still {}).",
                    now.status
                )));
            }
            return Ok(answer("stopped", now.status));
        }
        let after = Self::chat_state(&client, &chat, &workspace).await;
        let after = after.map_err(|_| Failed::unknown(&label))?;
        if after.has_commands {
            return Err(still_running());
        }
        Ok(answer("stopped", after.status))
    }

    /// coc's `startRemoteChat`: a chat (`kind` `queue`, the CreateChat task
    /// body) or a Ralph run (`ralph`) on server `serverId`.
    pub async fn start_chat(&self, request: &Js) -> Result<Js, Failed> {
        let id = request.prop("serverId").js_string();
        let servers = self.servers.list();
        let Some(server) = servers.iter().find(|server| server.prop("id") == Js::str(&id)).cloned()
        else {
            let known = rule(
                "unknownServer",
                vec![("servers", Js::Arr(servers)), ("serverId", Js::str(&id))],
            );
            let known = known.unwrap_or(Js::Undef).js_string();
            return Err(Failed::not_started(format!("{known} The chat was not started.")));
        };
        let label = name(&server);
        if !server.prop("effectiveUrl").truthy() {
            return Err(Failed::not_started(format!(
                "Remote server \"{label}\" is offline (no reachable endpoint). The chat was not started."
            )));
        }
        let not_started = |error: CallError| {
            Failed::not_started(format!("{}. The chat was not started.", error.message))
        };
        let lists = self.client(&server, LIST_WAIT).map_err(not_started)?;
        let starts = self.client(&server, START_WAIT).map_err(not_started)?;
        let (kind, body) = (request.prop("kind"), request.prop("body"));
        let ralph = kind == Js::str("ralph");
        let grilling = ralph && body.prop("entryPoint") == Js::str("grill");
        if grilling {
            let asked = json!({ "ralph": { "capabilities": {} } });
            let capabilities = lists.json(CREATE_AUTOMATION, &asked).await;
            let can = match &capabilities {
                Ok(answer) => {
                    let capabilities = answer.prop("ralph").prop("capabilities");
                    capabilities.prop("version") == Js::Num(1.0)
                        && capabilities.prop("grilling") == Js::Bool(true)
                }
                Err(error) if is_older(error) => {
                    return Err(Failed::not_started(format!(
                        "{} No launch was attempted.",
                        error.message
                    )));
                }
                Err(_) => false,
            };
            if !can {
                return Err(Failed::not_started(format!(
                    "Remote server \"{label}\" cannot admit native Ralph grilling. No launch was attempted."
                )));
            }
        }
        if !self.unchanged(&server) {
            return Err(Failed::not_started(
                "Remote destination changed before admission. The chat was not started.",
            ));
        }
        let answer = if ralph {
            let launch = rule("ralphLaunch", vec![("body", body)]).unwrap_or(Js::Undef);
            let asked = Js::obj(vec![("ralph", Js::obj(vec![("launch", launch)]))]);
            let asked: serde_json::Value =
                serde_json::from_str(&asked.to_json()).unwrap_or_default();
            starts.json(CREATE_AUTOMATION, &asked).await.map(|answer| answer.prop("ralph"))
        } else {
            let asked = Js::obj(vec![("task", body)]);
            let asked: serde_json::Value =
                serde_json::from_str(&asked.to_json()).unwrap_or_default();
            starts.json(CREATE_CHAT, &asked).await.map(|answer| answer.prop("chat"))
        };
        let answer = answer.map_err(|error| match is_older(&error) {
            // An older server dropped the call unhandled, so nothing started there.
            true => Failed::not_started(format!("{} The chat was not started.", error.message)),
            // Channel errors stay out of the message (they may name private endpoints).
            false => Failed::refused(Some(&label), error.status, false, false),
        })?;
        let admitted = rule(
            "admittedChat",
            vec![
                ("ralph", Js::Bool(ralph)),
                ("grilling", Js::Bool(grilling)),
                ("label", Js::str(&label)),
                ("answer", answer),
            ],
        )
        .map_err(|message| Failed::admission(message, "uncertain"))?;
        let mut started = vec![("serverIdentity".to_owned(), server.prop("serverIdentity"))];
        if let Js::Obj(fields) = admitted {
            started.extend(fields.into_iter().filter(|(_, value)| *value != Js::Undef));
        }
        Ok(Js::Obj(started))
    }

    /// coc's `postRemoteChat`: a follow-up to chat `processId` on server
    /// `serverId`, checked against the chat's own provider first.
    pub async fn post_chat(&self, request: &Js) -> Result<Js, Failed> {
        let id = request.prop("serverId").js_string();
        let servers = self.servers.list();
        let Some(server) = servers.iter().find(|server| server.prop("id") == Js::str(&id)).cloned()
        else {
            let known = rule(
                "unknownServer",
                vec![("servers", Js::Arr(servers)), ("serverId", Js::str(&id))],
            );
            let known = known.unwrap_or(Js::Undef).js_string();
            return Err(Failed::not_started(format!("{known} No follow-up was sent.")));
        };
        let label = name(&server);
        if !server.prop("effectiveUrl").truthy() {
            return Err(Failed::not_started(format!(
                "Remote server \"{label}\" is registered but offline (no reachable endpoint). No follow-up was sent."
            )));
        }
        let (workspace, chat) = (request.prop("workspaceId"), request.prop("processId"));
        if !is_remote_id(&workspace) || !is_remote_id(&chat) {
            return Err(Failed::not_started(
                "An exact remote workspace and process identity are required. No follow-up was sent.",
            ));
        }
        let (workspace, chat) = (workspace.js_string(), chat.js_string());
        let mode = text(request, "mode").filter(|mode| !mode.is_empty());
        let mut model = text(request, "model").filter(|model| !model.is_empty());
        let tier = text(request, "effortTier").filter(|tier| !tier.is_empty());
        let mut effort = None;
        let mut step = "server health";
        let checked = async {
            let lists = self.client(&server, LIST_WAIT)?;
            step = "ChatService.GetChat";
            let asked = json!({ "id": chat, "view": "CHAT_VIEW_RECORD", "workspaceId": workspace });
            let found = lists.json(GET_CHAT, &asked).await?.prop("chat");
            if !self.unchanged(&server) {
                return Err(CallError::from(
                    "Remote destination changed during discovery".to_owned(),
                ));
            }
            let detail = found.prop("detail");
            let kind = text(&detail, "type").filter(|kind| !kind.is_empty());
            let owned = found.truthy()
                && text(&found, "id").as_deref() == Some(chat.as_str())
                && text(&found.prop("metadata"), "workspaceId").as_deref()
                    == Some(workspace.as_str())
                && kind.as_deref().unwrap_or("chat") == "chat"
                && !found.prop("archived").truthy();
            if !owned {
                return Err(CallError::from("Exact remote chat owner unavailable".to_owned()));
            }
            let recorded = match detail.prop("activeProviderSession").prop("provider") {
                Js::Undef | Js::Null => found.prop("metadata").prop("provider"),
                provider => provider,
            };
            let provider = text(&Js::obj(vec![("p", recorded)]), "p")
                .filter(|provider| PROVIDERS.contains(&provider.as_str()));
            if (model.is_some() || tier.is_some()) && provider.is_none() {
                return Err(CallError::from("Remote provider unavailable".to_owned()));
            }
            if let (None, Some(tier), Some(provider)) = (&model, &tier, &provider) {
                // Read the owning server's configured mapping, never this one's.
                step = "ExtensionService.GetExtension";
                let asked = json!({ "id": format!("provider:{provider}") });
                let extension = lists.json(GET_EXTENSION, &asked).await?;
                if !self.unchanged(&server) {
                    return Err(CallError::from(
                        "Remote destination changed during discovery".to_owned(),
                    ));
                }
                let tiers = extension.prop("extension").prop("agentProvider").prop("effortTiers");
                let found = rule("effortTier", vec![("tiers", tiers), ("tier", Js::str(tier))]);
                let found = found.unwrap_or(Js::Undef);
                if !found.truthy() {
                    return Err(CallError::from("Remote effort tier unavailable".to_owned()));
                }
                model = text(&found, "model");
                effort = text(&found, "reasoningEffort");
            }
            if let (Some(model), Some(provider)) = (&model, &provider) {
                let resolved = resolve_for_provider(&Js::str(provider), &Js::str(model))
                    .map_err(CallError::from)?;
                if resolved.prop("coerced") == Js::Bool(true) {
                    return Err(CallError::from("Incompatible remote model".to_owned()));
                }
            }
            Ok(())
        };
        if let Err(error) = checked.await {
            if is_older(&error) {
                return Err(Failed::not_started(format!(
                    "{} No follow-up was sent.",
                    error.message
                )));
            }
            let reason = if is_timeout(&error) { "timed out" } else { "failed" };
            return Err(Failed::not_started(format!(
                "Remote follow-up verification {reason} at {step} ({}). No follow-up was sent.",
                error.message
            )));
        }
        let mut options = serde_json::Map::new();
        if let Some(mode) = &mode {
            options.insert("mode".into(), json!(mode));
            options.insert("modeBoundary".into(), json!(true));
        }
        if let Some(model) = &model {
            options.insert("model".into(), json!(model));
        }
        if let Some(effort) = &effort {
            options.insert("reasoningEffort".into(), json!(effort));
        }
        if let Js::Arr(attachments) = request.prop("attachments") {
            if !attachments.is_empty() {
                let attachments = Js::Arr(attachments).to_json();
                options.insert(
                    "attachments".into(),
                    serde_json::from_str(&attachments).unwrap_or_default(),
                );
            }
        }
        let enqueue = request.prop("deliveryMode") == Js::str("enqueue");
        options.insert("deliveryMode".into(), json!(if enqueue { "enqueue" } else { "immediate" }));
        // SendMessage (`delivery_only`): the answer is the message handler's
        // acknowledgment. The key makes a resend of this one request land
        // once; nothing here resends on its own.
        let asked = json!({
            "chatId": chat, "text": request.prop("content").js_string(), "workspaceId": workspace,
            "deliveryOnly": true, "idempotencyKey": uuid::Uuid::new_v4().to_string(), "options": options,
        });
        let starts = self.client(&server, START_WAIT).map_err(|error| {
            Failed::not_started(format!("{}. No follow-up was sent.", error.message))
        })?;
        let sent = starts
            .json(SEND_MESSAGE, &asked)
            .await
            .map_err(|error| Failed::refused(None, http_status(&error), true, mode.is_some()))?;
        let delivery = sent.prop("delivery");
        let turn = delivery.prop("turnIndex");
        let whole = matches!(turn, Js::Num(n) if n.fract() == 0.0 && n >= -1.0 && n.abs() <= 9_007_199_254_740_991.0);
        if text(&delivery, "processId").as_deref() != Some(chat.as_str()) || !whole {
            return Err(Failed::admission(
                "Remote follow-up admission is uncertain: owner or acknowledgment unavailable. Do not send a duplicate follow-up.",
                "uncertain",
            ));
        }
        let mut posted = vec![
            ("serverIdentity", server.prop("serverIdentity")),
            ("processId", Js::str(&chat)),
            ("turnIndex", turn),
        ];
        let how = delivery.prop("delivery");
        if how == Js::str("steered") || how == Js::str("queued") {
            posted.push(("delivery", how));
        }
        Ok(Js::obj(posted))
    }

    /// A registered server with an address, else coc's offline error.
    fn online(&self, id: &str) -> Result<(Js, Js), String> {
        let server = self.reachable(id)?;
        let target = Js::obj(vec![
            ("effectiveUrl", server.prop("effectiveUrl")),
            ("serverIdentity", server.prop("serverIdentity")),
        ]);
        Ok((server, target))
    }

    /// coc's `getRemoteChatSummaries`: a page of the chats of `workspace`
    /// on server `id` (`filter`: `limit`, `offset`, `since`, `until`, and the
    /// `serverIdentity` or `target` an earlier page was read from).
    pub async fn chat_summaries(
        &self,
        id: &str,
        workspace: &str,
        filter: &Js,
    ) -> Result<Js, String> {
        let (server, target) = self.online(id)?;
        let identity = filter.prop("serverIdentity");
        let earlier = filter.prop("target");
        if (identity.truthy() && identity != target.prop("serverIdentity"))
            || (earlier.truthy()
                && (earlier.prop("effectiveUrl") != target.prop("effectiveUrl")
                    || earlier.prop("serverIdentity") != target.prop("serverIdentity")))
        {
            return Err("Remote destination changed during discovery".into());
        }
        let limit = filter.prop("limit").to_number();
        let asked = ListChatsRequest {
            all_workspaces: true,
            include_detail: true,
            workspace_id: workspace.to_owned(),
            r#type: "chat".into(),
            since: timestamp(&filter.prop("since")),
            until: timestamp(&filter.prop("until")),
            page_size: limit as i32,
            offset: filter.prop("offset").to_number() as i32,
            ..Default::default()
        };
        let client = self.client(&server, LIST_WAIT).map_err(|error| error.message)?;
        let page = client.call::<ListChatsResponse>(LIST_CHATS, &asked).await;
        let page = page.map_err(|error| error.message)?;
        if !self.unchanged(&server) {
            return Err("Remote destination changed during discovery".into());
        }
        let entries = page.chats.iter().map(summary).collect::<Vec<_>>();
        let whole = |entry: &Js| {
            ["id", "workspaceId", "type", "status", "startTime", "promptPreview"]
                .iter()
                .all(|key| matches!(entry.prop(key), Js::Str(_)))
        };
        if page.total < 0 || entries.len() as f64 > limit || !entries.iter().all(whole) {
            return Err("Invalid remote chat summaries response".into());
        }
        Ok(Js::obj(vec![
            ("entries", Js::Arr(entries)),
            ("total", Js::Num(f64::from(page.total))),
            ("target", target),
        ]))
    }

    /// coc's `getRemoteChatTurns`: chat `chat` of `workspace` on server `id`,
    /// with its latest turns; `undefined` when that server has no such chat.
    pub async fn chat_turns(&self, id: &str, workspace: &str, chat: &str) -> Result<Js, String> {
        let (server, _) = self.online(id)?;
        let client = self.client(&server, LIST_WAIT).map_err(|error| error.message)?;
        let refused = |error: CallError| match refused_status(&error) {
            Some(404) => None,
            _ => Some(error.message),
        };
        let asked = GetChatRequest {
            id: chat.to_owned(),
            view: ChatView::Record as i32,
            workspace_id: workspace.to_owned(),
            ..Default::default()
        };
        let found = match client.call::<GetChatResponse>(GET_CHAT, &asked).await {
            Ok(found) => found.chat,
            Err(error) => return refused(error).map_or(Ok(Js::Undef), Err),
        };
        let Some(found) = found else { return Ok(Js::Undef) };
        let owner = found.metadata.as_ref().map(struct_json).unwrap_or(Js::Undef);
        if found.id != chat || owner.prop("workspaceId") != Js::str(workspace) {
            return Ok(Js::Undef);
        }
        let asked = ListMessagesRequest {
            chat_id: chat.to_owned(),
            page_size: TURNS_READ,
            view: MessageView::Full as i32,
            ..Default::default()
        };
        let page = match client.call::<ListMessagesResponse>(LIST_MESSAGES, &asked).await {
            Ok(page) => page,
            Err(error) => return refused(error).map_or(Ok(Js::Undef), Err),
        };
        if !self.unchanged(&server) {
            return Err("Remote destination changed during discovery".into());
        }
        let detail = found.detail.clone().unwrap_or_default();
        let title = [&detail.custom_title, &detail.generated_title, &detail.prompt_preview]
            .into_iter()
            .find(|title| !title.is_empty());
        let status = Some(detail.status.as_str()).filter(|status| !status.is_empty());
        let turns = page.messages.iter().filter_map(|message| message.turn.as_ref());
        Ok(Js::obj(vec![
            ("title", Js::opt_str(title.map(String::as_str))),
            ("status", Js::str(status.unwrap_or("completed"))),
            ("startTime", iso(found.created_at.as_ref())),
            ("totalTurns", Js::Num(f64::from(page.total_turns))),
            ("turns", Js::Arr(turns.map(transcript_turn).collect())),
        ]))
    }

    /// coc's `listRemoteChats`: the latest `limit` chats of `workspace` on
    /// server `id`, as the messaging topics read them. `Ok(None)`: offline.
    pub async fn latest_chats(
        &self,
        id: &str,
        workspace: &str,
        limit: i32,
    ) -> Result<Option<Vec<Js>>, String> {
        let Ok((server, _)) = self.online(id) else { return Ok(None) };
        let asked = ListChatsRequest {
            all_workspaces: true,
            include_detail: true,
            workspace_id: workspace.to_owned(),
            page_size: limit,
            ..Default::default()
        };
        let Ok(client) = self.client(&server, LIST_WAIT) else { return Ok(None) };
        let page = match client.call::<ListChatsResponse>(LIST_CHATS, &asked).await {
            Ok(page) => page,
            // A refusal is the other server's answer; anything else, that it is away.
            Err(error) if refused_status(&error).is_some() => return Err(error.message),
            Err(_) => return Ok(None),
        };
        let field = |entry: &Js, key: &'static str| match entry.prop(key) {
            value @ Js::Str(_) => Some((key, value)),
            _ => None,
        };
        let chats = page.chats.iter().map(summary).filter(|entry| {
            matches!(entry.prop("id"), Js::Str(_))
                && entry.prop("workspaceId") == Js::str(workspace)
        });
        let keys =
            ["id", "status", "title", "customTitle", "promptPreview", "lastEventAt", "startTime"];
        let chats = chats.take(usize::try_from(limit).unwrap_or_default());
        Ok(Some(
            chats
                .map(|entry| Js::obj(keys.iter().filter_map(|key| field(&entry, key)).collect()))
                .collect(),
        ))
    }
}
