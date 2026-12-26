//! The canvas extensions ([`crate::canvas_extensions`]) when no Node server
//! runs (`without_node`): when they start and stop with the settings, the chats
//! and the repos, where they are, and what one may ask about its chat. For
//! `node` this is coc's `server/canvas-extensions/` (`front-canvas-extensions.ts`,
//! `host-callbacks.ts`, `conversation-callbacks.ts`, `discovery.ts`).
//!
//! Each extension still is a program for Node.js, which coc-server starts. What
//! it may do with its chat's tools is in [`chat_tools`].

mod chat_tools;

use std::collections::HashMap;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError, Weak};
use std::time::Duration;

use coc_base::workspace::{node_path_resolve, Host};
use coc_native_core::agent_rules::models;
use coc_native_core::canvas::store::CanvasStore;
use coc_native_core::canvas_extensions::generated::realpath;
use coc_native_core::canvas_extensions::mcp::{canvas_mcp_servers, McpServerStatus};
use coc_native_core::canvas_extensions::Owner;
use coc_native_core::preferences::{read_repo_preferences, resolve_default_model, ToolPolicy};
use coc_native_core::queue_ops::create::provider as chat_provider;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::schedules::js_trim;
use coc_native_core::storage_snapshot::layout::repo_data_path;
use coc_native_core::store::process_ops::{
    get_process_head_json, get_process_json, get_workspaces_json,
};
use serde_json::{json, Value};
use tokio::sync::{broadcast, mpsc};
use tokio_util::sync::CancellationToken;

use crate::canvas_extensions::{CanvasExtensions, Runtime};
use crate::chat_database::ChatDatabase;
use crate::live_config::LiveConfig;
use crate::one_shot::Question;
use crate::own_providers::OwnProviders;
use crate::own_skills::members;
use crate::own_turn_tools::OwnTurnTools;
use crate::services::{mcp_servers, Answer};
use crate::stores::Stores;
use crate::turn_writes::Line;

/// `getSdkProtocolVersion()` of the installed `@github/copilot-sdk`.
const PROTOCOL_VERSION: f64 = 3.0;
/// How long a model may take to answer an extension's question.
const ANSWER_LIMIT: Duration = Duration::from_secs(25);
const MAX_QUESTION: usize = 24_000;
/// Messages to chats that a follower may fall behind.
const WAITING: usize = 256;
const STOPPED: &str = "Canvas conversation runtime has stopped";
const NO_CHAT: &str = "Canvas conversation is missing, archived or owned by another workspace";

#[derive(Clone)]
pub struct OwnCanvases(Arc<Inner>);

/// One start of an extension.
struct Running {
    owner: Owner,
    key: String,
    /// The tools it was told of.
    tools: Option<Js>,
    /// What listing the tools of an MCP server showed: `connected` or `failed`.
    servers: HashMap<String, &'static str>,
}

struct Inner {
    extensions: CanvasExtensions,
    settings: LiveConfig,
    chats: ChatDatabase,
    providers: Arc<OwnProviders>,
    data_dir: String,
    /// The coc package's `dist`.
    dist: PathBuf,
    turn_tools: Arc<OwnTurnTools>,
    /// The extensions that run, by the id of their start.
    running: Mutex<HashMap<String, Running>>,
    /// What chats without a turn hear.
    said: broadcast::Sender<(String, Js)>,
    /// How an extension's program starts.
    node: OnceLock<String>,
}

impl OwnCanvases {
    pub fn new(
        stores: &Stores,
        providers: Arc<OwnProviders>,
        turn_tools: Arc<OwnTurnTools>,
        data_dir: String,
        dist: &Path,
    ) -> Option<Self> {
        Some(Self(Arc::new(Inner {
            extensions: stores.canvas_extensions.clone()?,
            settings: stores.settings.clone()?,
            chats: stores.chats.clone()?,
            providers,
            turn_tools,
            data_dir,
            dist: dist.to_owned(),
            running: Mutex::default(),
            said: broadcast::Sender::new(WAITING),
            node: OnceLock::new(),
        })))
    }

    /// Says how extensions run, cleans up after the chats that went while the
    /// server was down, and follows the settings. `node` starts Node.js.
    pub async fn start(&self, node: &OsStr) {
        if self.0.node.set(node.to_string_lossy().into_owned()).is_err() {
            return;
        }
        let mut changes = self.0.settings.changes();
        let mut on = self.enabled();
        self.configure(on).await;
        let this = self.clone();
        tokio::spawn(async move {
            this.report("clean up canvases", this.0.extensions.sweep(true).await);
            while changes.changed().await.is_ok() {
                let now = this.enabled();
                if now != on {
                    on = now;
                    this.configure(on).await;
                }
            }
        });
    }

    async fn configure(&self, enabled: bool) {
        let home = Path::new(&self.0.data_dir).join("canvas-ext").join("home");
        let runtime = Runtime {
            command: self.0.node.get().cloned().unwrap_or_default(),
            args: vec!["--import".into(), resolver_url(&self.0.dist)],
            env: vec![
                ("COPILOT_HOME".into(), home.to_string_lossy().into_owned()),
                // The desktop app's own program is Node.js then.
                ("ELECTRON_RUN_AS_NODE".into(), "1".into()),
            ],
            protocol_version: PROTOCOL_VERSION,
        };
        self.0.extensions.configure(enabled, runtime).await;
    }

    fn enabled(&self) -> bool {
        let live = self.0.settings.snapshot();
        live.is_some_and(|live| {
            live.config.prop("canvasExtensions").prop("enabled") == Js::Bool(true)
        })
    }

    fn check_enabled(&self) -> Result<(), String> {
        self.enabled().then_some(()).ok_or_else(|| "Canvas extensions are disabled".into())
    }

    fn report<T>(&self, what: &str, done: Result<T, impl std::fmt::Display>) {
        if let Err(error) = done {
            eprintln!("[coc-server] cannot {what}: {error}");
        }
    }

    /// The notice `name`. Stopping an extension takes a while, so it goes on
    /// after the answer.
    pub fn hear(&self, name: &str, body: &Value) {
        let text = |key: &str| body[key].as_str().unwrap_or_default().to_owned();
        match name {
            "canvas-extension-saved" => {
                self.canvas_saved(body, "ai", body["change"] == "refreshed");
            }
            "artifact-saved" => self.canvas_saved(body, "user", false),
            "chat-changed" if self.enabled() => {
                let (this, chat) = (self.clone(), text("chatId"));
                tokio::spawn(async move {
                    let owner = this.archived(chat).await;
                    if let Some(owner) = owner {
                        let done = this.0.extensions.stop_chat(&owner, false).await;
                        this.report("stop the canvases of an archived chat", done);
                    }
                });
            }
            "chat-deleted" => {
                let chat: Value = serde_json::from_str(&text("chat")).unwrap_or_default();
                let workspace = chat["metadata"]["workspaceId"].as_str();
                let (Some(id), Some(workspace)) = (chat["id"].as_str(), workspace) else { return };
                let owner = Owner { workspace_id: workspace.into(), process_id: id.into() };
                let this = self.clone();
                tokio::spawn(async move {
                    let done = this.0.extensions.stop_chat(&owner, true).await;
                    this.report("delete the canvases of a chat", done);
                });
            }
            "chats-deleted" => {
                let this = self.clone();
                tokio::spawn(async move {
                    this.report("clean up canvases", this.0.extensions.sweep(false).await);
                });
            }
            "repo-changed" if body["action"] == "removed" => {
                let (this, repo) = (self.clone(), text("repoId"));
                tokio::spawn(async move {
                    let extensions = &this.0.extensions;
                    let done = async {
                        extensions.remove_workspace(&repo).await?;
                        extensions.workspace_removed(&repo, true).await
                    };
                    this.report("delete the canvases of a repo", done.await);
                });
            }
            _ => {}
        }
    }

    /// The chat `chat`, if it was archived.
    async fn archived(&self, chat: String) -> Option<Owner> {
        let database = self.0.chats.get()?;
        let read = move || {
            let head = get_process_head_json(&database, &chat, true).ok()??;
            let head = Js::parse(&head)?;
            let Js::Str(workspace_id) = head.prop("metadata").prop("workspaceId") else {
                return None;
            };
            let archived = head.prop("archived").truthy();
            archived.then_some(Owner { workspace_id, process_id: chat })
        };
        tokio::task::spawn_blocking(read).await.ok()?
    }

    /// The timeline of the chat hears of a saved canvas (coc's `emitCanvasUpdated`).
    fn canvas_saved(&self, body: &Value, editor: &'static str, refresh: bool) {
        let ids = [&body["repoId"], &body["artifactId"]].map(|id| id.as_str().map(str::to_owned));
        let [Some(repo), Some(id)] = ids else { return };
        let this = self.clone();
        tokio::task::spawn_blocking(move || {
            let found = CanvasStore::new(&this.0.data_dir).get_canvas(&repo, &id);
            let Ok(Some(canvas)) = found.map_err(|error| {
                eprintln!("[coc-server] cannot read a saved canvas: {}", error.message);
            }) else {
                return;
            };
            let canvas = crate::kusto::to_js(&canvas);
            let Js::Str(chat) = canvas.prop("processId") else { return };
            let update = Js::obj(vec![
                ("canvasId", canvas.prop("id")),
                ("canvasType", canvas.prop("type")),
                ("title", canvas.prop("title")),
                ("revision", canvas.prop("revision")),
            ]);
            this.0.chats.live_turns().canvas_updated(&chat, &update, editor, refresh);
        });
    }

    /// A chat without a running turn got a message.
    pub fn said(&self, chat: &str, event: Js) {
        // An error means that no extension runs.
        let _ = self.0.said.send((chat.to_owned(), event));
    }

    fn running(&self) -> MutexGuard<'_, HashMap<String, Running>> {
        self.0.running.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The lines of the stream `name`; `None` for one that is not known here.
    pub fn follow(&self, name: &str, body: &Value) -> Option<mpsc::UnboundedReceiver<Value>> {
        let text = |key: &str| body[key].as_str().map(str::to_owned);
        let owner =
            || Some(Owner { workspace_id: text("workspaceId")?, process_id: text("chatId")? });
        let this = self.clone();
        match name {
            "canvas-extension-host" => {
                self.follow_chat(text("host")?, owner()?, text("extensionKey")?)
            }
            "canvas-extension-call" => {
                let (host, method, params) = (text("host")?, text("method")?, text("params")?);
                Some(one_line(async move {
                    let answer = this.answer(&host, &method, &params).await;
                    result_line(answer)
                }))
            }
            "canvas-extension-source" => {
                let owner = owner()?;
                Some(one_line(async move { result_line(this.source(owner).await) }))
            }
            "canvas-command" => {
                let (owner, name, args) = (owner()?, text("name")?, text("args")?);
                Some(one_line(async move {
                    if !this.enabled() {
                        return json!({ "handled": false });
                    }
                    let signal = CancellationToken::new();
                    let _dropped = signal.clone().drop_guard();
                    match this.0.extensions.command(&owner, &name, &args, &signal).await {
                        Ok(handled) => json!({ "handled": handled }),
                        Err(error) => json!({ "error": error.shown() }),
                    }
                }))
            }
            _ => None,
        }
    }

    /// What the chat puts out, for as long as the extension runs.
    fn follow_chat(
        &self,
        host: String,
        owner: Owner,
        key: String,
    ) -> Option<mpsc::UnboundedReceiver<Value>> {
        let (send, lines) = mpsc::unbounded_channel();
        let chat = owner.process_id.clone();
        let running = Running { owner, key, tools: None, servers: HashMap::new() };
        self.running().insert(host.clone(), running);
        let turns = self.0.chats.live_turns().clone();
        let (mut begun, mut said) = (turns.begun(), self.0.said.subscribe());
        let this = Arc::downgrade(&self.0);
        tokio::spawn(async move {
            let _gone = Gone { inner: Weak::clone(&this), host };
            // The turn that is followed, and its lines.
            let mut turn = None;
            loop {
                if turn.is_none() {
                    // A finished turn stays for a moment.
                    let live = turns.get(&chat).filter(|live| !live.finalized());
                    turn = live.map(|live| live.follow().1);
                }
                let event = tokio::select! {
                    () = send.closed() => return,
                    changed = begun.changed(), if turn.is_none() => match changed {
                        Ok(()) => continue,
                        Err(_) => return,
                    },
                    line = async { turn.as_mut().expect("it is followed").recv().await },
                        if turn.is_some() => match line {
                        Some(Line::Event { event, .. }) => event,
                        Some(Line::Finalized) => continue,
                        None => {
                            turn = None;
                            continue;
                        }
                    },
                    message = said.recv() => match message {
                        Ok((to, event)) if to == chat => event,
                        Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(_) => return,
                    },
                };
                let reads = match &event.prop("type") {
                    Js::Str(kind) => match kind.as_str() {
                        "message-queued" | "token-usage" | "complete" => true,
                        "chunk" | "tool-start" | "tool-complete" | "tool-failed" => false,
                        _ => continue,
                    },
                    _ => continue,
                };
                let mut line = json!({ "event": json_of(&event) });
                if reads {
                    let Some(inner) = this.upgrade() else { return };
                    match Self(inner).snapshot(chat.clone()).await {
                        Ok(snapshot) => line["snapshot"] = json!(snapshot),
                        Err(error) => {
                            eprintln!(
                                "[coc-server] cannot tell a canvas extension of its chat: {error}"
                            );
                            continue;
                        }
                    }
                }
                if send.send(line).is_err() {
                    return;
                }
            }
        });
        Some(lines)
    }

    async fn blocking<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Inner) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let inner = Arc::clone(&self.0);
        let work = tokio::task::spawn_blocking(move || work(&inner));
        work.await.unwrap_or_else(|error| Err(error.to_string()))
    }

    /// The chat as an extension reads it, as JSON.
    async fn snapshot(&self, chat: String) -> Result<String, String> {
        self.blocking(move |inner| {
            let record = inner.record(&chat)?;
            Ok(record.map_or_else(|| "null".into(), |record| json_of(&snapshot(&record))))
        })
        .await
    }

    /// The chat of `owner`, while it may have canvases.
    async fn chat(&self, owner: &Owner) -> Result<Js, String> {
        self.check_enabled()?;
        let owner = owner.clone();
        let chat = self.blocking(move |inner| {
            let chat = inner.record(&owner.process_id)?.filter(|chat| {
                let workspace = chat.prop("metadata").prop("workspaceId");
                !chat.prop("archived").truthy() && workspace == Js::str(&owner.workspace_id)
            });
            chat.ok_or_else(|| NO_CHAT.to_owned())
        });
        chat.await
    }

    fn check_running(&self, host: &str) -> Result<(Owner, String), String> {
        let running = self.running();
        let found = running.get(host).map(|found| (found.owner.clone(), found.key.clone()));
        found.ok_or_else(|| STOPPED.into())
    }

    /// The answer to what the extension `host` asks, as JSON.
    async fn answer(&self, host: &str, method: &str, params: &str) -> Result<String, String> {
        let (owner, key) = self.check_running(host)?;
        match method {
            "read" => self.snapshot(owner.process_id).await,
            "ephemeralQuery" => {
                let question = Js::parse(params).unwrap_or(Js::Undef).prop("question");
                let Js::Str(question) = question else { return Err("question is required".into()) };
                let answer = self.ask(&owner, &key, question).await?;
                Ok(json!({ "answer": answer }).to_string())
            }
            "listMcpServers" => {
                self.chat(&owner).await?;
                let servers = self.mcp_servers(owner.workspace_id).await?;
                self.listed(host, &servers)
            }
            "getToolMetadata" => self.tools(host, &owner).await.map(|tools| json_of(&tools)),
            "executeTool" => {
                let params = Js::parse(params).unwrap_or(Js::Undef);
                Ok(json_of(&self.execute(host, &owner, &params).await?))
            }
            "runScript" => {
                let params = Js::parse(params).unwrap_or(Js::Undef);
                Ok(json_of(&self.run_script(host, &owner, &params).await?))
            }
            other => Err(format!("Unknown canvas extension callback: {other}")),
        }
    }

    async fn mcp_servers(&self, workspace: String) -> Result<Vec<McpServerStatus>, String> {
        let home = home().to_string_lossy().into_owned();
        let listed = mcp_servers::listed(&self.0.chats, workspace, home).await;
        let (servers, enabled) = listed.map_err(|answer| match answer {
            Answer::Error(error) => error.message,
            _ => "the chat database is not open".into(),
        })?;
        Ok(canvas_mcp_servers(&servers, enabled.as_deref()))
    }

    /// A question to the chat's model, outside the chat.
    async fn ask(&self, owner: &Owner, extension: &str, prompt: String) -> Result<String, String> {
        let chat = self.chat(owner).await?;
        if js_trim(&prompt).is_empty() {
            return Err("ephemeralQuery needs a non-empty prompt".into());
        }
        let length = prompt.encode_utf16().count();
        if length > MAX_QUESTION {
            return Err(format!(
                "ephemeralQuery prompt is {length} characters, over the {MAX_QUESTION} limit"
            ));
        }
        let metadata = chat.prop("metadata");
        let session = chat.prop("activeProviderSession").prop("provider");
        let recorded = if session.is_nullish() { metadata.prop("provider") } else { session };
        let provider = chat_provider(&recorded).unwrap_or("copilot").to_owned();
        let default = {
            let file = repo_data_path(&self.0.data_dir, &owner.workspace_id, "preferences.json");
            self.blocking(move |_| {
                let preferences = read_repo_preferences(&file, &ToolPolicy::current());
                Ok(resolve_default_model(&preferences, Some("followUp")))
            })
        };
        let own = match metadata.prop("model") {
            own @ Js::Str(_) => own,
            _ => Js::Undef,
        };
        let mut model = known_model(extension, &provider, &own)?;
        if model.is_none() {
            let default = default.await?.map_or(Js::Undef, Js::Str);
            model = known_model(extension, &provider, &default)?;
        }
        eprintln!(
            "[coc-server] [canvas-extension] ephemeralQuery workspace={} canvas={extension} process={} model={} promptChars={length}",
            owner.workspace_id,
            owner.process_id,
            model.as_deref().unwrap_or("default"),
        );
        let folder = chat.prop("workingDirectory");
        let question = Question {
            prompt,
            model,
            limit: ANSWER_LIMIT,
            folder: folder.truthy().then(|| folder.js_string()),
            ..Question::default()
        };
        let reply = self.0.providers.ask(&provider, &question).await?;
        // It may have been archived meanwhile.
        self.chat(owner).await?;
        Ok(reply.text)
    }

    /// Where the agent of a chat may take the files of a canvas from (coc's
    /// `generatedSourceContext`).
    async fn source(&self, owner: Owner) -> Result<String, String> {
        self.blocking(move |inner| {
            let chat = inner.head(&owner.process_id)?.filter(|chat| {
                let workspace = chat.prop("metadata").prop("workspaceId");
                !chat.prop("archived").truthy() && workspace == Js::str(&owner.workspace_id)
            });
            let chat = chat.ok_or("Canvas owner unavailable")?;
            let mode = chat.prop("metadata").prop("mode");
            if ![Js::str("autopilot"), Js::str("ralph")].contains(&mode) {
                return Err("Generated publication requires a write-capable turn".into());
            }
            if chat.prop("type") != Js::str("chat") {
                return Err("Generated source requires a conversation owner".into());
            }
            let folders = inner.repo_folders(&owner.workspace_id)?;
            let folders = folders.ok_or("Canvas workspace owner is unavailable")?;
            let real = |path: &str| realpath(path).map_err(|error| error.message);
            let roots: Vec<String> = folders.into_iter().map(|(_, root)| root).collect();
            let real_roots = roots.iter().map(|root| real(root)).collect::<Result<Vec<_>, _>>()?;
            let folder = chat.prop("workingDirectory");
            let cwd = folder.truthy().then(|| real(&folder.js_string())).transpose()?;
            let host = Host::current();
            let inside =
                |cwd: &String| real_roots.iter().any(|root| host.is_within_directory(cwd, root));
            let cwd = cwd.filter(inside).ok_or("Conversation working directory is unavailable")?;
            let trusted = [home().join(".copilot"), std::env::temp_dir()];
            let trusted = trusted.iter().filter(|dir| dir.exists());
            let roots = (roots.iter().map(|root| node_path_resolve(cfg!(windows), root)))
                .chain(trusted.map(|dir| dir.to_string_lossy().into_owned()));
            Ok(json!({ "cwd": cwd, "roots": roots.collect::<Vec<_>>() }).to_string())
        })
        .await
    }

    /// `canvas-extension-folders`: where a workspace's extensions are; none
    /// while they are off.
    pub async fn folders(&self, body: &Value) -> Result<Value, String> {
        if !self.enabled() {
            return Ok(json!([]));
        }
        let id = body["repoId"].as_str().filter(|id| !id.is_empty());
        let id = id.ok_or("repoId is required")?.to_owned();
        self.blocking(move |inner| {
            let of_repo = |(id, root): (String, String)| {
                let directory = Path::new(&root).join(".github").join("extensions");
                json!({ "directory": directory, "ownerWorkspaceId": id, "repoRoot": root })
            };
            let repos = inner.repo_folders(&id)?.unwrap_or_default();
            let mut folders: Vec<Value> = repos.into_iter().map(of_repo).collect();
            let own = home().join(".copilot").join("extensions");
            folders.push(json!({ "directory": own, "ownerWorkspaceId": "global" }));
            Ok(json!(folders))
        })
        .await
    }
}

impl Inner {
    /// The chat without its turns, for what only needs its own fields.
    fn head(&self, chat: &str) -> Result<Option<Js>, String> {
        let database = self.chats.get().ok_or("the chat database is not open")?;
        let found =
            get_process_head_json(&database, chat, true).map_err(|error| error.to_string())?;
        Ok(found.as_deref().and_then(Js::parse))
    }

    fn record(&self, chat: &str) -> Result<Option<Js>, String> {
        let database = self.chats.get().ok_or("the chat database is not open")?;
        let found = get_process_json(&database, chat).map_err(|error| error.to_string())?;
        Ok(found.as_deref().and_then(Js::parse))
    }

    /// The id and the folder of a repo, or of each repo of a project that is
    /// there; `None` for a workspace that is not registered.
    fn repo_folders(&self, id: &str) -> Result<Option<Vec<(String, String)>>, String> {
        let database = self.chats.get().ok_or("the chat database is not open")?;
        let all = get_workspaces_json(&database).map_err(|error| error.to_string())?;
        let all = Js::parse(&all).unwrap_or(Js::Undef);
        if is_group_id(id) {
            let text = |member: &Value, key: &str| member[key].as_str().unwrap_or_default().into();
            let members = members(&self.data_dir, id, all);
            let folders =
                members.iter().map(|own| (text(own, "workspaceId"), text(own, "rootPath")));
            return Ok(Some(folders.collect()));
        }
        let Js::Arr(all) = all else { return Ok(None) };
        let own = all.iter().find(|own| own.prop("id") == Js::str(id));
        Ok(own.map(|own| match own.prop("virtual").truthy() {
            true => Vec::new(),
            false => vec![(id.to_owned(), own.prop("rootPath").js_string())],
        }))
    }
}

/// Forgets an extension when its stream ends.
struct Gone {
    inner: Weak<Inner>,
    host: String,
}

impl Drop for Gone {
    fn drop(&mut self) {
        if let Some(inner) = self.inner.upgrade() {
            OwnCanvases(inner).running().remove(&self.host);
        }
    }
}

/// A stream of the one line that `work` makes; closing it ends the work.
fn one_line(
    work: impl std::future::Future<Output = Value> + Send + 'static,
) -> mpsc::UnboundedReceiver<Value> {
    let (send, lines) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        tokio::select! {
            line = work => {
                let _ = send.send(line);
            }
            () = send.closed() => {}
        }
    });
    lines
}

fn result_line(answer: Result<String, String>) -> Value {
    match answer {
        Ok(result) => json!({ "result": result }),
        Err(error) => json!({ "error": error }),
    }
}

/// Without the fields that are not set.
fn json_of(value: &Js) -> String {
    value.stringify().unwrap_or_else(|| "null".into())
}

pub(crate) fn home() -> PathBuf {
    coc_base::paths::home_dir().unwrap_or_default()
}

/// The module that has an extension load CoC's Copilot SDK. In the desktop app
/// it is named by its place in the archive, beside that SDK.
fn resolver_url(dist: &Path) -> String {
    let dist: PathBuf = (dist.components())
        .map(|part| match part.as_os_str() {
            name if name == "app.asar.unpacked" => OsStr::new("app.asar"),
            name => name,
        })
        .collect();
    let file = dist.join("server").join("canvas-extensions").join("coc-sdk-resolver.mjs");
    url::Url::from_file_path(&file).map_or_else(|()| file.to_string_lossy().into(), String::from)
}

/// `model` when `provider` has it; logs one it does not have.
fn known_model(extension: &str, provider: &str, model: &Js) -> Result<Option<String>, String> {
    let resolved = models::resolve_for_provider(&Js::str(provider), model)?;
    if resolved.prop("coerced") == Js::Bool(true) {
        eprintln!(
            "[coc-server] [canvas-extension {extension}] {provider} does not have the model '{}'",
            resolved.prop("requestedModel").js_string()
        );
    }
    let model = resolved.prop("model");
    Ok(model.truthy().then(|| model.js_string()))
}

/// What an extension reads of its chat, without the bulk of a long one (coc-native's
/// `trimmed`).
fn snapshot(chat: &Js) -> Js {
    let metadata = chat.prop("metadata");
    let text = |value: Js| if matches!(value, Js::Str(_)) { value } else { Js::Undef };
    let or = |value: Js, other: Js| if value.is_nullish() { other } else { value };
    let turns = match chat.prop("conversationTurns") {
        Js::Arr(turns) => turns,
        _ => Vec::new(),
    };
    let last_reply = turns.iter().rposition(|turn| turn.prop("role") == Js::str("assistant"));
    let turn = |(at, turn): (usize, &Js)| {
        let mut fields: Vec<(&str, Js)> = ["role", "turnIndex", "streaming", "tokenUsage"]
            .into_iter()
            .map(|key| (key, turn.prop(key)))
            .collect();
        if turn.prop("role") == Js::str("user") || Some(at) == last_reply {
            fields.push(("content", turn.prop("content")));
        }
        Js::obj(fields)
    };
    let custom = chat.prop("customTitle");
    Js::obj(vec![
        ("status", chat.prop("status")),
        ("model", text(metadata.prop("model"))),
        ("mode", text(metadata.prop("mode"))),
        ("userNamed", Js::Bool(custom.truthy())),
        ("title", or(custom, chat.prop("title"))),
        ("usage", chat.prop("cumulativeTokenUsage")),
        ("startTime", chat.prop("startTime")),
        ("modifiedTime", or(chat.prop("endTime"), chat.prop("startTime"))),
        ("turns", Js::Arr(turns.iter().enumerate().map(turn).collect())),
    ])
}
