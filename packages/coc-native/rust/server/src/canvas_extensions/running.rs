//! One running extension: `core::canvas_extensions::host` as futures. What it
//! asks comes in through [`Answers`].

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, Weak};

use coc_native_core::canvas_extensions::host::{
    ExtensionHost, HostEvent, HostOptions, HostRequest,
};
use coc_native_core::ralph::json::Js;
use tokio::sync::{mpsc, oneshot, OnceCell};
use tokio_util::sync::CancellationToken;

use super::{lock, parsed, Done, Fail};

const NOT_RUNNING: &str = "Canvas extension is not running";
const CANCELLED_SCRIPT: &str =
    r#"{"ok":false,"code":"aborted","error":"Tool script cancelled","logs":[],"callCount":0}"#;

/// Answers what the extension asks, by method and JSON parameters, with JSON.
pub type Answers = Arc<
    dyn Fn(&'static str, String) -> Pin<Box<dyn Future<Output = Done<String>> + Send>>
        + Send
        + Sync,
>;

/// What an extension registered when it joined.
#[derive(Clone, Default)]
pub struct Registrations {
    pub declarations: Vec<Js>,
    pub tools: Vec<Js>,
    pub commands: Vec<Js>,
}

pub fn list(value: Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items,
        _ => Vec::new(),
    }
}

type Waiting = HashMap<u32, oneshot::Sender<Done<Js>>>;

pub struct Running {
    native: ExtensionHost,
    next: AtomicU32,
    /// The requests under way; `None` once the extension answers no more.
    waiting: Mutex<Option<Waiting>>,
    registered: Mutex<Registrations>,
    ended: OnceCell<()>,
    /// Cancelled when the extension is asked to stop, or is gone.
    pub over: CancellationToken,
}

impl Drop for Running {
    fn drop(&mut self) {
        self.over.cancel();
    }
}

impl Running {
    /// Starts the extension and waits until it joined. A failed start, or one
    /// that `stop` ends, leaves no process behind.
    pub async fn start(
        options: HostOptions,
        answers: Answers,
        over: CancellationToken,
        stop: &CancellationToken,
    ) -> Done<Arc<Self>> {
        let (events, received) = mpsc::unbounded_channel();
        let native = ExtensionHost::start(options, move |event| {
            let _ = events.send(event);
        });
        let running = Arc::new(Self {
            native,
            next: AtomicU32::new(1),
            waiting: Mutex::new(Some(HashMap::new())),
            registered: Mutex::default(),
            ended: OnceCell::new(),
            over,
        });
        let (started, mut joined) = oneshot::channel();
        tokio::spawn(follow(Arc::downgrade(&running), received, started, answers));
        let joined = tokio::select! {
            joined = &mut joined => joined,
            () = stop.cancelled() => {
                running.dispose().await;
                return Err("Canvas runtime retired during startup".into());
            }
        };
        joined.unwrap_or_else(|_| Err(NOT_RUNNING.into()))?;
        Ok(running)
    }

    pub fn is_running(&self) -> bool {
        self.native.running()
    }

    pub fn registered(&self) -> Registrations {
        lock(&self.registered).clone()
    }

    pub fn output(&self, event: String, snapshot: Option<String>) {
        self.native.output(event, snapshot);
    }

    /// Revokes the extension's scripts and tool requests at once.
    pub fn cancel_scripts(&self) {
        self.native.cancel_scripts();
    }

    pub async fn request(&self, op: HostRequest, params: &Js) -> Done<Js> {
        self.request_until(op, params, &CancellationToken::new()).await
    }

    /// [`Self::request`], given up once `cancel` is cancelled.
    pub async fn request_until(
        &self,
        op: HostRequest,
        params: &Js,
        cancel: &CancellationToken,
    ) -> Done<Js> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (reply, answer) = oneshot::channel();
        match &mut *lock(&self.waiting) {
            Some(waiting) => waiting.insert(id, reply),
            None => return Err(NOT_RUNNING.into()),
        };
        self.native.request(id, op, params.stringify().unwrap_or_else(|| "null".to_owned()));
        tokio::select! {
            answer = answer => answer.unwrap_or_else(|_| Err(NOT_RUNNING.into())),
            () = cancel.cancelled() => {
                self.native.cancel(id);
                Err(Fail::cancelled())
            }
        }
    }

    /// Stops the extension; answers once its process ended.
    pub async fn dispose(&self) {
        self.over.cancel();
        let ended = self.ended.get_or_init(|| async {
            let _ = self.request(HostRequest::Dispose, &Js::obj(Vec::new())).await;
        });
        ended.await;
    }
}

/// Takes the extension's events in order until its host's thread ended.
async fn follow(
    running: Weak<Running>,
    mut events: mpsc::UnboundedReceiver<HostEvent>,
    started: oneshot::Sender<Done<()>>,
    answers: Answers,
) {
    let mut started = Some(started);
    let asked: Arc<Mutex<HashMap<u32, CancellationToken>>> = Arc::default();
    while let Some(event) = events.recv().await {
        let Some(running) = running.upgrade() else { return };
        match event {
            HostEvent::Log { line } => eprintln!("[coc-server] {line}"),
            HostEvent::Joined { registrations } => {
                let joined = parsed(&registrations);
                let mut registered = lock(&running.registered);
                registered.tools = list(joined.prop("tools"));
                registered.commands = list(joined.prop("commands"));
                if let Some(started) = started.take() {
                    registered.declarations = list(joined.prop("declarations"));
                    let _ = started.send(Ok(()));
                }
            }
            HostEvent::StartFailed { message } => {
                if let Some(started) = started.take() {
                    let _ = started.send(Err(message.into()));
                }
            }
            HostEvent::Stopped => {}
            HostEvent::Call { id, method, params } => {
                let cancelled = CancellationToken::new();
                lock(&asked).insert(id, cancelled.clone());
                // A cancelled script answers with its own outcome.
                let stopped = match method {
                    "runScript" => Ok(CANCELLED_SCRIPT.to_owned()),
                    _ => Err(Fail::cancelled()),
                };
                let (answer, asked) = (answers(method, params), Arc::clone(&asked));
                let weak = Arc::downgrade(&running);
                tokio::spawn(async move {
                    let answer = tokio::select! {
                        answer = answer => answer,
                        () = cancelled.cancelled() => stopped,
                    };
                    lock(&asked).remove(&id);
                    if let Some(running) = weak.upgrade() {
                        running.native.answer(id, answer.map_err(|error| error.message));
                    }
                });
            }
            HostEvent::Abort { id, .. } => {
                if let Some(cancelled) = lock(&asked).get(&id) {
                    cancelled.cancel();
                }
            }
            HostEvent::Reply { request, result } => {
                let waiting = lock(&running.waiting).as_mut().and_then(|all| all.remove(&request));
                if let Some(waiting) = waiting {
                    let _ = waiting.send(result.map(|text| parsed(&text)).map_err(|error| {
                        let error = parsed(&error);
                        let data = error.get("data").cloned();
                        Fail { message: error.prop("message").js_string(), data }
                    }));
                }
            }
        }
    }
    if let Some(running) = running.upgrade() {
        lock(&running.waiting).take();
        running.over.cancel();
    }
}
