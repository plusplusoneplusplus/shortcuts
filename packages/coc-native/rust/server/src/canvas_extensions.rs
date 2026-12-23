//! The running canvas extensions (`COC_STORE_OWNER_CANVAS_EXTENSIONS=server`):
//! their Node processes, the Copilot SDK's session with them and the loopback
//! servers of their pages. All of it is
//! `coc_native_core::canvas_extensions::host`, which the addon runs when Node
//! owns them.
//!
//! Node still decides what runs: which conversation owns an extension, when it
//! starts and stops, and what it may see. It also answers what an extension
//! asks about its conversation (`call` lines), including sending a message.
//! Node's side is coc's `server/canvas-extensions/front-extension-host.ts`.
//!
//! Operations, on the internal channel as `store/canvas_extensions/<op>`:
//!
//! - `run` (streamed) [`Run`]: starts an extension. Lines: `{"kind":"started"}`
//!   once `tell` may name the host, then its events as the addon's
//!   `CanvasExtensionHostEvent`, and `{"kind":"ping"}` every [`HEARTBEAT`].
//!   The extension runs until Node ends the stream, which kills it if it still
//!   runs; Node first asks it to `dispose`.
//! - `tell` `{host, commands}`: [`Command`]s for a host, in order. Answers
//!   `false` when it is gone.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use coc_base::store_owner::StoreId;
use coc_native_core::canvas_extensions::host::{
    ExtensionHost, HostEvent, HostOptions, HostRequest,
};
use coc_native_core::child_process::inherited_env;
use coc_native_core::jsonrpc_stdio::SpawnOptions;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};

use crate::internal::{ChannelError, ErrorCode, Lines, Registry};

/// How often a quiet host's stream gets a line, so a Node that went away is
/// noticed.
const HEARTBEAT: Duration = Duration::from_secs(10);
/// Lines buffered per host before it waits for Node to read them.
const LINE_QUEUE: usize = 1024;
/// How long the extensions get to end when this process stops: longer than a
/// host waits before it kills one.
const STOP_TIMEOUT: Duration = Duration::from_secs(5);
/// The request [`CanvasExtensions::stop`] makes; Node counts from 1.
const STOP_REQUEST: u32 = u32::MAX;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Run {
    host: String,
    /// The Node command line.
    command: String,
    args: Vec<String>,
    /// What the extension gets on top of this process's environment.
    env: Vec<(String, String)>,
    cwd: String,
    workspace_id: String,
    process_id: String,
    data_dir: String,
    extension_key: String,
    extension_path: String,
    generated_id: Option<String>,
    protocol_version: f64,
    timeout_ms: Option<f64>,
    callbacks: Vec<String>,
}

impl From<Run> for HostOptions {
    fn from(run: Run) -> Self {
        let mut env = inherited_env();
        env.retain(|(key, _)| !run.env.iter().any(|(name, _)| name == key));
        env.extend(run.env);
        HostOptions {
            spawn: SpawnOptions {
                command: run.command,
                args: run.args,
                cwd: Some(run.cwd.clone()),
                env: Some(env),
            },
            workspace_id: run.workspace_id,
            process_id: run.process_id,
            data_dir: run.data_dir,
            extension_key: run.extension_key,
            extension_path: run.extension_path,
            working_directory: run.cwd,
            generated_id: run.generated_id,
            protocol_version: run.protocol_version,
            timeout_ms: run.timeout_ms,
            callbacks: run.callbacks,
        }
    }
}

/// The methods of the addon's `NativeCanvasExtensionHost`.
#[derive(Deserialize)]
#[serde(tag = "do", rename_all = "camelCase")]
enum Command {
    Request { id: u32, op: HostRequest, params: String },
    Cancel { id: u32 },
    Answer { id: u32, result: Option<String>, error: Option<String> },
    Output { event: String, snapshot: Option<String> },
    CancelScripts,
}

impl Command {
    fn run(self, host: &ExtensionHost) {
        match self {
            Command::Request { id, op, params } => host.request(id, op, params),
            Command::Cancel { id } => host.cancel(id),
            Command::Answer { id, error: Some(error), .. } => host.answer(id, Err(error)),
            Command::Answer { id, result, .. } => {
                host.answer(id, Ok(result.unwrap_or_else(|| "null".to_owned())));
            }
            Command::Output { event, snapshot } => host.output(event, snapshot),
            Command::CancelScripts => host.cancel_scripts(),
        }
    }
}

#[derive(Deserialize)]
struct Tell {
    host: String,
    commands: Vec<Command>,
}

fn read<T: DeserializeOwned>(body: Value) -> Result<T, ChannelError> {
    serde_json::from_value(body)
        .map_err(|error| ChannelError::new(ErrorCode::InvalidArgument, error.to_string()))
}

/// One event as the addon's `CanvasExtensionHostEvent`.
fn line(event: HostEvent) -> Value {
    match event {
        HostEvent::Log { line } => json!({ "kind": "log", "text": line }),
        HostEvent::Joined { registrations } => json!({ "kind": "joined", "text": registrations }),
        HostEvent::StartFailed { message } => json!({ "kind": "startFailed", "error": message }),
        HostEvent::Stopped => json!({ "kind": "stopped" }),
        HostEvent::Call { id, method, params } => {
            json!({ "kind": "call", "id": id, "method": method, "text": params })
        }
        HostEvent::Abort { id, reason } => json!({ "kind": "abort", "id": id, "error": reason }),
        HostEvent::Reply { request, result: Ok(text) } => {
            json!({ "kind": "reply", "id": request, "text": text })
        }
        HostEvent::Reply { request, result: Err(error) } => {
            json!({ "kind": "reply", "id": request, "error": error })
        }
    }
}

struct Running {
    host: ExtensionHost,
    /// Resolves once [`STOP_REQUEST`] was answered.
    ended: oneshot::Receiver<()>,
}

/// The canvas extensions this process runs, by Node's host id.
#[derive(Clone, Default)]
pub struct CanvasExtensions(Arc<Mutex<HashMap<String, Running>>>);

impl CanvasExtensions {
    fn lock(&self) -> MutexGuard<'_, HashMap<String, Running>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Serve Node's calls.
    pub fn register(&self, registry: &mut Registry) {
        let store = StoreId::CanvasExtensions.as_str();
        let extensions = self.clone();
        registry.register_stream(store, "run", move |body| {
            let extensions = extensions.clone();
            async move { extensions.run(read(body)?) }
        });
        let extensions = self.clone();
        registry.register(store, "tell", move |body| {
            let extensions = extensions.clone();
            async move {
                let Tell { host, commands } = read(body)?;
                let running = extensions.lock();
                let Some(running) = running.get(&host) else { return Ok(Value::Bool(false)) };
                commands.into_iter().for_each(|command| command.run(&running.host));
                Ok(Value::Bool(true))
            }
        });
    }

    fn run(&self, run: Run) -> Result<Lines, ChannelError> {
        let id = run.host.clone();
        let (lines, answer) = mpsc::channel(LINE_QUEUE);
        {
            let mut running = self.lock();
            if id.is_empty() || running.contains_key(&id) {
                let message = format!("`{id}` is empty or names a running extension");
                return Err(ChannelError::new(ErrorCode::InvalidArgument, message));
            }
            let _ = lines.try_send(json!({ "kind": "started" }));
            let (end, ended) = oneshot::channel();
            let (end, out) = (Mutex::new(Some(end)), lines.clone());
            // The host's own thread sends, so it may block.
            let host = ExtensionHost::start(run.into(), move |event| {
                if matches!(event, HostEvent::Reply { request: STOP_REQUEST, .. }) {
                    let end = end.lock().unwrap_or_else(PoisonError::into_inner).take();
                    let _ = end.map(|end| end.send(()));
                } else {
                    let _ = out.blocking_send(line(event));
                }
            });
            running.insert(id.clone(), Running { host, ended });
        }
        let extensions = self.clone();
        tokio::spawn(async move {
            let mut heartbeat = tokio::time::interval(HEARTBEAT);
            loop {
                tokio::select! {
                    () = lines.closed() => break,
                    _ = heartbeat.tick() => { let _ = lines.try_send(json!({ "kind": "ping" })); }
                }
            }
            // Dropping it kills the extension if it still runs.
            extensions.lock().remove(&id);
        });
        Ok(answer)
    }

    /// Ends every extension.
    pub async fn stop(&self) {
        let running = std::mem::take(&mut *self.lock());
        for running in running.values() {
            running.host.request(STOP_REQUEST, HostRequest::Dispose, "{}".to_owned());
        }
        let ended = async {
            for running in running.into_values() {
                let _ = running.ended.await;
            }
        };
        if tokio::time::timeout(STOP_TIMEOUT, ended).await.is_err() {
            eprintln!("[coc-server] some canvas extensions did not end in time");
        }
    }
}
