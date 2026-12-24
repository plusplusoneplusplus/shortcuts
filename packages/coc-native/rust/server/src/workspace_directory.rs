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

use coc_native_core::ralph::json::Js;
use coc_native_core::remote_servers;
use coc_native_core::repo_groups::values::is_group_id;
use futures_util::future::join_all;
use serde_json::json;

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

/// What a failed directory operation tells the agent: coc's `orFailed`
/// (`{failed: {message, kind?, server?}}`).
#[derive(Debug, PartialEq)]
pub struct Failed {
    pub message: String,
    /// `offline` or `unknown` (a stop whose outcome can't be read).
    pub kind: Option<(&'static str, String)>,
}

impl Failed {
    fn plain(message: impl Into<String>) -> Self {
        Self { message: message.into(), kind: None }
    }

    /// The server has no reachable endpoint or did not answer
    /// (`RemoteServerOfflineError`).
    fn offline(server: &str, detail: Option<&str>) -> Self {
        let detail = detail.map(|detail| format!(" ({detail})")).unwrap_or_default();
        let message = format!("Remote server \"{server}\" is offline{detail}");
        Self { message, kind: Some(("offline", server.to_owned())) }
    }

    /// A stop was sent, and what came of it can't be read (`RemoteStopUnknownError`).
    fn unknown(server: &str) -> Self {
        let message = format!("Remote server \"{server}\" did not confirm the stop");
        Self { message, kind: Some(("unknown", server.to_owned())) }
    }

    /// As the tool reads it.
    pub fn js(&self) -> Js {
        let mut failed = vec![("message", Js::str(&self.message))];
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
}
