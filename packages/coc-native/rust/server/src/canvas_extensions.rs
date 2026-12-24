//! The canvas extensions of the chats (`COC_STORE_OWNER_CANVAS_EXTENSIONS=server`,
//! which needs `COC_STORE_OWNER_SQLITE=server`): Copilot extensions, each a
//! Node process that joined CoC as if it were the Copilot CLI
//! (`coc_native_core::canvas_extensions::host`).
//!
//! - [`registry`]: which of them run, for which chat, and until when.
//! - [`canvases`]: the canvases a chat has open, their saved records, and
//!   publishing the ones an agent makes.
//! - [`tools`]: the agents' canvas tools, and the tools and commands that
//!   extensions bring. `agent_tools.rs` runs them for the turns served here.
//!
//! What an extension asks about its chat is Node's to answer: it holds the
//! chat's live output and its tools. Only what an extension says to its chat
//! (`session.send`) goes there from here, when this process sends the chats
//! their messages ([`crate::chat_delivery`]). Node's side is coc's
//! `server/canvas-extensions/front-canvas-extensions.ts`:
//!
//! - stream `canvas-extension-host` `{host, workspaceId, chatId, extensionKey}`:
//!   open while the extension runs. Lines `{event, snapshot?}`: the chat's
//!   output for it.
//! - stream `canvas-extension-call` `{host, method, params}`: one line,
//!   `{result}` (JSON text) or `{error}`. Closing it gives the call up.
//! - stream `canvas-extension-source` `{workspaceId, chatId}`: one such line,
//!   where the files of a canvas may come from.
//! - query `canvas-extension-folders`: where a workspace's extensions are.
//! - event `canvas-extension-saved`: a record changed.
//!
//! Operations, on the internal channel as `store/canvas_extensions/<op>`:
//!
//! - `configure` `{enabled, runtime}`: whether extensions are on, and how one
//!   is started. Off, as before the first call, stops them all.
//! - `sweep` `{recover}`: cleans up after chats that are gone or archived.
//! - `stop-chat`, `remove-workspace`, `workspace-removed`, `prepare-wipe`,
//!   `wiped`: what goes away.
//! - `session` `{workspaceId, processId, waitMs}`: the tools and commands that
//!   the chat's extensions bring.
//! - Streamed, one line `{ok}` (JSON text) or `{error, data?}`; closing the
//!   call cancels it: `reopen`, `open-by-key`, `command`, `tool` and
//!   `session-tool`.

mod canvases;
mod registry;
mod running;
mod tools;

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError, Weak};
use std::time::Duration;

use coc_base::store_owner::StoreId;
use coc_native_core::canvas_extensions::{Failure, Owner};
use coc_native_core::ralph::json::Js;
use coc_native_core::transcripts::json::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::chat_database::ChatDatabase;
use crate::chat_delivery::ChatDelivery;
use crate::internal::{argument, ChannelError, ErrorCode, Lines, Registry};
use crate::rpc::{self, Upstream};
pub use registry::Runtime;
use registry::{Instance, State};
pub use tools::TOOLS;

/// How long the extensions get to end when this process stops: longer than a
/// host waits before it kills one.
const STOP_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a turn or command waits for extensions to start.
const SESSION_WAIT: Duration = Duration::from_secs(15);

/// Why something failed. `data` is the `{code, message}` an extension or a
/// tool gave for it.
#[derive(Clone, Debug, PartialEq)]
pub struct Fail {
    message: String,
    data: Option<Js>,
}

type Done<T> = Result<T, Fail>;

impl std::fmt::Display for Fail {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl Fail {
    fn cancelled() -> Self {
        "This operation was aborted".into()
    }

    fn coded(code: &str, message: String) -> Self {
        let data = Js::obj(vec![("code", Js::str(code)), ("message", Js::str(&message))]);
        Self { message, data: Some(data) }
    }

    /// The message a person reads.
    pub(crate) fn shown(&self) -> String {
        self.data.as_ref().and_then(|data| text(data, "message")).unwrap_or(self.message.clone())
    }
}

impl From<&str> for Fail {
    fn from(message: &str) -> Self {
        message.to_owned().into()
    }
}

impl From<String> for Fail {
    fn from(message: String) -> Self {
        Self { message, data: None }
    }
}

impl From<Failure> for Fail {
    fn from(failure: Failure) -> Self {
        use coc_native_core::canvas_extensions::generated::JSON_SYNTAX_CODE;
        use coc_native_core::canvas_extensions::publication::REVISION_CONFLICT_CODE;
        match failure.code.as_deref() {
            Some(REVISION_CONFLICT_CODE) => Self::coded(
                "revision-conflict",
                "Read the canvas and retry with its current revision".to_owned(),
            ),
            // The message is the text that could not be read.
            Some(JSON_SYNTAX_CODE) => "A saved canvas is not valid JSON".into(),
            _ => failure.message.into(),
        }
    }
}

/// `{success: false, error: {code, message}}`, what a tool shows its agent.
fn failure(error: &Fail) -> Js {
    let code = error.data.as_ref().and_then(|data| text(data, "code"));
    let error = Js::obj(vec![
        ("code", Js::Str(code.unwrap_or_else(|| "canvas-extension-error".to_owned()))),
        ("message", Js::Str(error.shown())),
    ]);
    Js::obj(vec![("success", Js::Bool(false)), ("error", error)])
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn parsed(json: &str) -> Js {
    Js::parse(json).unwrap_or(Js::Undef)
}

fn text(value: &Js, key: &str) -> Option<String> {
    match value.prop(key) {
        Js::Str(text) => Some(text),
        _ => None,
    }
}

fn list(value: Js) -> Vec<Js> {
    running::list(value)
}

fn to_js(value: &Json) -> Js {
    crate::kusto::to_js(value)
}

/// Without the fields that are not set.
fn to_json(value: &Js) -> Json {
    let text = value.stringify().unwrap_or_else(|| "null".to_owned());
    coc_native_core::canvas::js::parse(&text).unwrap_or(Json::Null)
}

/// What a saved record opens.
fn instance_of(saved: &Js) -> Instance {
    Instance {
        canvas_id: saved.prop("canvasId").js_string(),
        instance_id: saved.prop("instanceId").js_string(),
        input: saved.get("input").cloned(),
    }
}

async fn off_thread<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Done<T> {
    tokio::task::spawn_blocking(work).await.map_err(|error| error.to_string().into())
}

struct Inner {
    chats: ChatDatabase,
    /// `None` while Node sends the chats their messages.
    delivery: Option<ChatDelivery>,
    node: OnceLock<Upstream>,
    idle: Duration,
    state: Mutex<State>,
    /// Held while a chat's canvases are opened or changed.
    queues: Mutex<HashMap<Owner, Weak<tokio::sync::Mutex<()>>>>,
    /// Held while a deleted chat's files go.
    deleting: tokio::sync::Mutex<()>,
}

/// Keeps canvases closed while all data is wiped.
pub struct WipeHold(CanvasExtensions);

impl Drop for WipeHold {
    fn drop(&mut self) {
        self.0.wiped();
    }
}

/// The canvas extensions this process runs.
#[derive(Clone)]
pub struct CanvasExtensions(Arc<Inner>);

impl CanvasExtensions {
    pub fn new(chats: ChatDatabase, delivery: Option<ChatDelivery>) -> Self {
        Self(Arc::new(Inner {
            chats,
            delivery,
            node: OnceLock::new(),
            idle: registry::idle_time(),
            state: Mutex::default(),
            queues: Mutex::default(),
            deleting: tokio::sync::Mutex::default(),
        }))
    }

    /// Closes every canvas and deletes what the extensions kept, for a wipe of
    /// all data. None opens until the answer is dropped.
    pub async fn hold_for_wipe(&self) -> Result<WipeHold, String> {
        self.prepare_wipe().await.map_err(|error| error.shown())?;
        Ok(WipeHold(self.clone()))
    }

    /// The Node server that answers what the extensions ask.
    pub fn connect(&self, node: &Upstream) {
        let _ = self.0.node.set(node.clone());
    }

    fn state(&self) -> MutexGuard<'_, State> {
        lock(&self.0.state)
    }

    fn node(&self) -> Done<&Upstream> {
        self.0.node.get().ok_or_else(|| "the CoC server is still starting".into())
    }

    fn data_dir(&self) -> Done<String> {
        let data_dir = self.0.chats.data_dir().ok_or("the chat database is not open yet")?;
        Ok(data_dir.to_string_lossy().into_owned())
    }

    fn queue(&self, owner: &Owner) -> Arc<tokio::sync::Mutex<()>> {
        let mut queues = lock(&self.0.queues);
        queues.retain(|_, queue| queue.strong_count() > 0);
        let known = queues.get(owner).and_then(Weak::upgrade);
        known.unwrap_or_else(|| {
            let queue = Arc::default();
            queues.insert(owner.clone(), Arc::downgrade(&queue));
            queue
        })
    }

    /// Asks Node on a stream that answers with one line; dropping it gives the
    /// question up there too.
    async fn ask(&self, stream: &str, body: &Value) -> Done<String> {
        let failed = |error| Fail::from(format!("the CoC server did not answer: {error}"));
        let mut lines = rpc::stream_and_wait(self.node()?, stream, body).await.map_err(failed)?;
        let line = lines.next_js().await.map_err(failed)?;
        match text(&line, "error") {
            Some(error) => Err(error.into()),
            None => Ok(line.prop("result").js_string()),
        }
    }

    /// Runs `work` to its end; dropping the answer only cancels its signal, so
    /// it is never left half done.
    async fn detached<T, F>(&self, work: impl FnOnce(Self, CancellationToken) -> F) -> Done<T>
    where
        T: Send + 'static,
        F: Future<Output = Done<T>> + Send + 'static,
    {
        let signal = CancellationToken::new();
        let _dropped = signal.clone().drop_guard();
        let work = tokio::spawn(work(self.clone(), signal));
        work.await.unwrap_or_else(|error| Err(error.to_string().into()))
    }

    /// Whether chats can have canvases now.
    pub(crate) fn enabled(&self) -> bool {
        self.check_enabled().is_ok()
    }

    /// Opens a canvas for its page: the saved `canvas`, its extension started
    /// anew with `reload`, or without one the first of the extension `key`.
    /// Dropping the answer gives it up.
    pub(crate) async fn open_page(
        &self,
        owner: Owner,
        canvas: Option<String>,
        key: String,
        reload: bool,
    ) -> Result<Js, Fail> {
        let opened = self.detached(move |this, signal| async move {
            match canvas {
                Some(canvas) => this.reopen(&owner, &canvas, reload, &signal).await,
                None => this.open_by_key(&owner, &key).await,
            }
        });
        opened.await
    }

    /// Ends every extension.
    pub async fn stop(&self) {
        self.close();
        if tokio::time::timeout(STOP_TIMEOUT, self.stop_everything()).await.is_err() {
            eprintln!("[coc-server] some canvas extensions did not end in time");
        }
    }

    /// Serve Node's calls.
    pub fn register(&self, registry: &mut Registry) {
        #[derive(Deserialize)]
        struct Configure {
            enabled: bool,
            runtime: Runtime,
        }
        self.serve(registry, "configure", |this, Configure { enabled, runtime }| async move {
            this.configure(enabled, runtime).await;
            Ok(Value::Null)
        });
        #[derive(Deserialize)]
        struct Sweep {
            recover: bool,
        }
        self.serve(registry, "sweep", |this, Sweep { recover }| async move {
            this.sweep(recover).await.map(|()| Value::Null)
        });
        #[derive(Deserialize)]
        struct StopChat {
            #[serde(flatten)]
            chat: Chat,
            deleted: bool,
        }
        self.serve(registry, "stop-chat", |this, StopChat { chat, deleted }| async move {
            this.stop_chat(&chat.into(), deleted).await.map(|()| Value::Null)
        });
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Workspace {
            workspace_id: String,
            #[serde(default)]
            removed: bool,
        }
        self.serve(registry, "remove-workspace", |this, body: Workspace| async move {
            this.remove_workspace(&body.workspace_id).await.map(|()| Value::Null)
        });
        self.serve(registry, "workspace-removed", |this, body: Workspace| async move {
            let done = this.workspace_removed(&body.workspace_id, body.removed).await;
            done.map(|()| Value::Null)
        });
        self.serve(registry, "prepare-wipe", |this, _: Value| async move {
            this.prepare_wipe().await.map(|()| Value::Null)
        });
        self.serve(registry, "wiped", |this, _: Value| async move {
            this.wiped();
            Ok(Value::Null)
        });
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Session {
            #[serde(flatten)]
            chat: Chat,
            wait_ms: Option<u64>,
        }
        self.serve(registry, "session", |this, Session { chat, wait_ms }| async move {
            let wait = wait_ms.map_or(SESSION_WAIT, Duration::from_millis);
            let session = this.session(&chat.into(), wait).await?.into_iter();
            // As text, which keeps the order of the fields.
            let session = session.map(|(extension, brought)| {
                Js::obj(vec![
                    ("extensionKey", Js::Str(extension.key)),
                    ("name", Js::Str(extension.name)),
                    ("tools", Js::Arr(brought.tools)),
                    ("commands", Js::Arr(brought.commands)),
                ])
            });
            Ok(json!(Js::Arr(session.collect()).stringify()))
        });

        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Reopen {
            #[serde(flatten)]
            chat: Chat,
            canvas_id: String,
            reload: bool,
        }
        self.serve_line(registry, "reopen", |this, body: Reopen, signal| async move {
            this.reopen(&body.chat.into(), &body.canvas_id, body.reload, &signal).await
        });
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct ByKey {
            #[serde(flatten)]
            chat: Chat,
            extension_key: String,
        }
        self.serve_line(registry, "open-by-key", |this, body: ByKey, _| async move {
            this.open_by_key(&body.chat.into(), &body.extension_key).await
        });
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Run {
            #[serde(flatten)]
            chat: Chat,
            /// Whose tool it is.
            #[serde(default)]
            extension_key: String,
            name: String,
            /// A command's text, or a tool's arguments as JSON.
            args: String,
        }
        self.serve_line(registry, "command", |this, body: Run, signal| async move {
            let owner = body.chat.into();
            let ran = this.command(&owner, &body.name, &body.args, &signal);
            ran.await.map(Js::Bool)
        });
        self.serve_line(registry, "tool", |this, body: Run, signal| async move {
            let ran = this.tool(body.chat.into(), &body.name, parsed(&body.args));
            tokio::select! {
                answer = ran => Ok(answer),
                () = signal.cancelled() => Err(Fail::cancelled()),
            }
        });
        self.serve_line(registry, "session-tool", |this, body: Run, signal| async move {
            let args = parsed(&body.args);
            let ran = this.session_tool(body.chat.into(), &body.extension_key, &body.name, args);
            tokio::select! {
                answer = ran => Ok(answer),
                () = signal.cancelled() => Err(Fail::cancelled()),
            }
        });
    }

    fn serve<B, F>(
        &self,
        registry: &mut Registry,
        op: &str,
        work: impl Fn(Self, B) -> F + Clone + Send + Sync + 'static,
    ) where
        B: serde::de::DeserializeOwned + Send + 'static,
        F: Future<Output = Done<Value>> + Send + 'static,
    {
        let this = self.clone();
        registry.register(StoreId::CanvasExtensions.as_str(), op, move |body| {
            let (this, work) = (this.clone(), work.clone());
            async move {
                let body = argument::<B>(body)?;
                // To its end, also when Node stops waiting.
                let done = this.detached(move |this, _| work(this, body)).await;
                done.map_err(|error| ChannelError::new(ErrorCode::Internal, error.message))
            }
        });
    }

    /// Serves `op` as a stream of one line, whose signal is cancelled when Node
    /// closes it.
    fn serve_line<B, F>(
        &self,
        registry: &mut Registry,
        op: &str,
        work: impl Fn(Self, B, CancellationToken) -> F + Clone + Send + Sync + 'static,
    ) where
        B: serde::de::DeserializeOwned + Send + 'static,
        F: Future<Output = Done<Js>> + Send + 'static,
    {
        let this = self.clone();
        registry.register_stream(StoreId::CanvasExtensions.as_str(), op, move |body| {
            let (this, work) = (this.clone(), work.clone());
            async move {
                let body = argument::<B>(body)?;
                let (line, lines): (_, Lines) = mpsc::channel(1);
                tokio::spawn(async move {
                    let work = this.detached(move |this, signal| work(this, body, signal));
                    let answer = tokio::select! {
                        answer = work => answer,
                        () = line.closed() => return,
                    };
                    let answer = match answer {
                        Ok(value) => json!({ "ok": value.stringify() }),
                        Err(Fail { message, data }) => json!({
                            "error": message, "data": data.and_then(|data| data.stringify()),
                        }),
                    };
                    let _ = line.send(answer).await;
                });
                Ok(lines)
            }
        });
    }
}

/// The chat an operation is for.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Chat {
    workspace_id: String,
    process_id: String,
}

impl From<Chat> for Owner {
    fn from(chat: Chat) -> Self {
        Self { workspace_id: chat.workspace_id, process_id: chat.process_id }
    }
}
