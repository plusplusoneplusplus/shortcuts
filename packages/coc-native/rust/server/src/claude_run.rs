//! Whole Claude chat turns, run here (`COC_TURN_OWNER_CLAUDE=server`).
//!
//! Ported from coc's `agents/claude-sdk-service.ts`, which still runs turns
//! when Node owns them; both must behave the same. A run starts the Claude
//! Code CLI (or goes on with the live session of a pinned chat), sends the
//! prompt and follows the CLI's frames to the end of the turn. What a frame
//! means is core's `claude::turn`; [`turn`] runs its actions and the turn's
//! timers. A pinned chat's CLI stays open between turns in [`Runs`].
//!
//! Node prepares the turn (flags, environment, MCP servers with the tool
//! bridge's URL, message content, fork options) and answers what only it can:
//! the permission prompt behind the dangerous-command guard, and storing the
//! tool inventory. It keeps `ToolCall` records and logging.
//!
//! Operations, on the internal channel as `store/claude_turns/<op>`. Fields
//! that hold JSON are JSON text.
//!
//! - `run` (streamed) `{run, launch, initialize, bidirectional, content,
//!   sessionId, permissions, inventory, usage, textOnly, idleTimeoutMs, drainCapMs,
//!   contextUsageTimeoutMs, live?: {key, fingerprint, resume, max}, writesTurn?,
//!   processId?}`.
//!   `launch`, `initialize` and `bidirectional` are as in
//!   [`crate::claude_turns`]'s `open`; `content` is the user message's;
//!   `permissions` asks Node about `can_use_tool`, `inventory` hands it the
//!   tool inventory; `usage` polls the context
//!   usage during the turn. With `live` the turn goes on with the idle session
//!   kept under `key` when its `fingerprint` and session (`resume`) match, and
//!   leaves its own open under `key`, at most `max` in all.
//!   With `writesTurn` and the chat's `processId` (this switch and
//!   `COC_STORE_OWNER_SQLITE=server` both on), the reply is also written here
//!   ([`crate::turn_writes`]): every `chunk` and `tool` goes into the chat's
//!   live turn before its line, a finished reply ends with an empty chunk, and
//!   a stopped one fails its open tool calls.
//!
//!   Lines: `started`; `account {info}`; `usage {usage}`; the turn's actions as
//!   the addon's `ClaudeTurnOutput` (`chunk`, `sessionId`, `tool`,
//!   `backgroundTasks`, `compaction`, `rateLimit`, `permissionDenied`);
//!   `resultFailed {json}` (the CLI's frame); `log {level, message, fields}`;
//!   `ask {id, type, payload}` (`permission` or `inventory`; answer with
//!   `answer`) and `cancelAsk {id}`; `ping`; last `done {result, thrown,
//!   retry, killed, live, closed}`: `thrown` marks an error that was not the
//!   CLI's own result, `retry` a prompt the CLI never took, `killed` a CLI
//!   that was stopped, `live` a session left open under the key, and `closed`
//!   the keys of idle sessions closed to make room.
//! - `answer` `{run, id, result?|error?}`.
//! - `steer` `{run, content}` → `{"steered"}`: a message into the running turn.
//! - `stopTasks` `{run}` → `{"stopped"}`: end the background tasks of a
//!   finished reply; the turn completes.
//! - `stop` `{run}`: end the turn and the CLI's whole process tree.
//! - `closeLive` `{key?, sessionId?}` → `{"closed": [key]}`: close idle live
//!   sessions (all without a filter); one in use closes after its turn.
//!
//! A Node that goes away stops its running turns. A turn that failed here has
//! failed; the one repeat is a live CLI found dead before it answered, which
//! runs again on a new CLI.
//!
//! A turn from the queue here has no Node around it: [`provider`] runs it as a
//! [`crate::chat_turns::Provider`], prepared by [`prepare`], and answers the
//! questions itself.
//!
//! One deliberate difference from Node: a stopped turn always fails as
//! aborted. In Node a frame already waiting could still end it as a success.

mod compact;
mod prepare;
mod provider;
mod question;
mod turn;

pub(crate) use prepare::proxy_env;
pub use provider::{chat_run, ClaudeProvider};

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use coc_native_core::claude::ClaudeSpawnOptions;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::JoinHandle;

use crate::agents_at_work::at_work;
use crate::chat_database::ChatDatabase;
use crate::claude_turns::{
    forward, initialize, invalid, launch, lock, text_field, Query, AREA, LINE_QUEUE,
};
use crate::internal::{ChannelError, Registry};
use crate::turn_writes::Reply;
use crate::wsl_agent::WslAgent;
use turn::{Command, Done};

/// A turn's fields (see the module docs).
pub(crate) struct Request {
    launch: ClaudeSpawnOptions,
    /// What `launch` runs in, when that is a WSL distribution.
    wsl: Option<Arc<WslAgent>>,
    initialize: Option<String>,
    bidirectional: bool,
    content: Value,
    session_id: String,
    permissions: bool,
    inventory: bool,
    usage: bool,
    text_only: bool,
    idle_timeout_ms: f64,
    drain_cap: Duration,
    context_usage_timeout: Duration,
    live: Option<LiveRequest>,
    /// The chat's reply, when it is written here.
    reply: Option<Reply>,
}

struct LiveRequest {
    key: String,
    fingerprint: String,
    resume: Option<String>,
    max: usize,
}

fn json_text(body: &Value, key: &str) -> Result<Value, ChannelError> {
    serde_json::from_str(text_field(body, key)?)
        .map_err(|_| invalid(format!("`{key}` must be JSON text")))
}

impl Request {
    fn parse(body: &Value, chats: Option<&ChatDatabase>) -> Result<Self, ChannelError> {
        let flag = |key: &str| body[key].as_bool().unwrap_or(false);
        let ms = |key: &str| body[key].as_f64().filter(|ms| *ms > 0.0).unwrap_or(0.0);
        let live = match &body["live"] {
            Value::Null => None,
            live => Some(LiveRequest {
                key: text_field(live, "key")?.to_owned(),
                fingerprint: text_field(live, "fingerprint")?.to_owned(),
                resume: live["resume"].as_str().map(str::to_owned),
                max: live["max"].as_u64().unwrap_or(1) as usize,
            }),
        };
        Ok(Self {
            launch: launch(body)?,
            wsl: None,
            initialize: initialize(body)?.map(str::to_owned),
            bidirectional: flag("bidirectional"),
            content: json_text(body, "content")?,
            session_id: text_field(body, "sessionId")?.to_owned(),
            permissions: flag("permissions"),
            inventory: flag("inventory"),
            usage: flag("usage"),
            text_only: flag("textOnly"),
            idle_timeout_ms: ms("idleTimeoutMs"),
            drain_cap: Duration::from_millis(ms("drainCapMs") as u64),
            context_usage_timeout: Duration::from_millis(ms("contextUsageTimeoutMs") as u64),
            live,
            reply: Reply::asked(body, chats)?,
        })
    }
}

/// Node's answer to a question, or its handler's error.
type Answer = Result<Value, String>;

/// Why a question to Node has no answer.
enum AskError {
    /// The handler failed with this message.
    Failed(String),
    /// Nobody waits for the answer any more.
    Over,
}

/// The way out of a run: its lines, and the questions waiting for Node.
struct Out {
    lines: mpsc::UnboundedSender<Value>,
    /// `None` once the run is over.
    asks: Mutex<Option<HashMap<u64, oneshot::Sender<Answer>>>>,
    next_ask: Mutex<u64>,
}

impl Out {
    fn emit(&self, line: Value) {
        let _ = self.lines.send(line);
    }

    fn log(&self, level: &str, message: &str, fields: Value) {
        self.emit(json!({ "kind": "log", "level": level, "message": message, "fields": fields }));
    }

    /// Ask Node; the answer comes on the receiver, which closes when the
    /// question is dropped.
    fn ask(&self, kind: &str, payload: &Value) -> (u64, oneshot::Receiver<Answer>) {
        let (tx, rx) = oneshot::channel();
        let id = {
            let mut next = lock(&self.next_ask);
            *next += 1;
            *next
        };
        if let Some(asks) = lock(&self.asks).as_mut() {
            asks.insert(id, tx);
            self.emit(
                json!({ "kind": "ask", "id": id, "type": kind, "payload": payload.to_string() }),
            );
        }
        (id, rx)
    }

    fn answer(&self, id: u64, answer: Answer) {
        if let Some(waiting) = lock(&self.asks).as_mut().and_then(|asks| asks.remove(&id)) {
            let _ = waiting.send(answer);
        }
    }

    /// The CLI took its question back.
    fn cancel_ask(&self, id: u64) {
        if lock(&self.asks).as_mut().and_then(|asks| asks.remove(&id)).is_some() {
            self.emit(json!({ "kind": "cancelAsk", "id": id }));
        }
    }
}

/// The end of a stopped turn's processes, while it is awaited.
type Ending = Arc<Mutex<Option<JoinHandle<()>>>>;

/// `lines`, its `done` said only once the turn's processes are gone: Node
/// takes the chat for stopped then.
fn done_after_processes(
    mut lines: mpsc::UnboundedReceiver<Value>,
    ending: Ending,
) -> mpsc::UnboundedReceiver<Value> {
    let (passed, answer) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        while let Some(line) = lines.recv().await {
            if line["kind"] == "done" {
                let ending = lock(&ending).take();
                if let Some(ending) = ending {
                    let _ = ending.await;
                }
                // `done` is the last line.
                while let Ok(line) = lines.try_recv() {
                    let _ = passed.send(line);
                }
            }
            let _ = passed.send(line);
        }
    });
    answer
}

/// What reaches a running turn.
#[derive(Clone)]
struct Handle {
    out: Arc<Out>,
    commands: mpsc::UnboundedSender<Command>,
    stop: Arc<watch::Sender<bool>>,
    /// Ends the processes of a stopped turn; there once its `done` line is.
    ending: Ending,
}

impl Handle {
    /// Send a command that the turn answers; `false` when it is over.
    async fn command(&self, make: impl FnOnce(oneshot::Sender<bool>) -> Command) -> bool {
        let (tx, rx) = oneshot::channel();
        self.commands.send(make(tx)).is_ok() && rx.await.unwrap_or(false)
    }
}

/// A CLI process a turn runs on.
struct Session {
    query: Arc<Query>,
    lines: mpsc::UnboundedReceiver<Value>,
    /// Close it after the running turn.
    retire: Arc<AtomicBool>,
    /// It answered an earlier turn.
    reused: bool,
}

/// A pinned chat's open session.
struct Live {
    fingerprint: String,
    session_id: String,
    query: Arc<Query>,
    retire: Arc<AtomicBool>,
    /// The unread lines; `None` while a turn runs on it.
    lines: Option<mpsc::UnboundedReceiver<Value>>,
    used: u64,
}

#[derive(Default)]
struct LiveSessions {
    by_key: HashMap<String, Live>,
    uses: u64,
}

/// The turns running here, and the live sessions of pinned chats.
#[derive(Clone, Default)]
pub struct Runs {
    runs: Arc<Mutex<HashMap<String, Handle>>>,
    live: Arc<Mutex<LiveSessions>>,
    /// The chat database, when this process owns it: `writesTurn` runs are
    /// written there.
    chats: Option<ChatDatabase>,
}

impl Runs {
    pub(crate) fn writing_to(chats: Option<ChatDatabase>) -> Self {
        Self { chats, ..Self::default() }
    }

    pub(crate) fn register(&self, registry: &mut Registry) {
        let runs = self.clone();
        registry.register_stream(AREA, "run", move |body| {
            let runs = runs.clone();
            async move { runs.run(&body) }
        });
        self.op(registry, "answer", |runs, body| async move {
            let id = body["id"].as_u64().ok_or_else(|| invalid("`id` is required"))?;
            let answer = match body["error"].as_str() {
                Some(error) => Err(error.to_owned()),
                None => Ok(json_text(&body, "result")?),
            };
            if let Some(run) = runs.get(&body)? {
                run.out.answer(id, answer);
            }
            Ok(Value::Null)
        });
        self.op(registry, "steer", |runs, body| async move {
            let content = json_text(&body, "content")?;
            let steered = match runs.get(&body)? {
                Some(run) => run.command(|answer| Command::Steer { content, answer }).await,
                None => false,
            };
            Ok(json!({ "steered": steered }))
        });
        self.op(registry, "stopTasks", |runs, body| async move {
            let stopped = match runs.get(&body)? {
                Some(run) => run.command(|answer| Command::StopTasks { answer }).await,
                None => false,
            };
            Ok(json!({ "stopped": stopped }))
        });
        self.op(registry, "stop", |runs, body| async move {
            if let Some(run) = runs.get(&body)? {
                run.stop.send_replace(true);
            }
            Ok(Value::Null)
        });
        self.op(registry, "closeLive", |runs, body| async move {
            let (key, session) = (body["key"].as_str(), body["sessionId"].as_str());
            Ok(json!({ "closed": runs.close_live(key, session) }))
        });
    }

    fn op<F, Fut>(&self, registry: &mut Registry, op: &str, handler: F)
    where
        F: Fn(Runs, Value) -> Fut + Send + Sync + Clone + 'static,
        Fut: std::future::Future<Output = Result<Value, ChannelError>> + Send + 'static,
    {
        let runs = self.clone();
        registry.register(AREA, op, move |body| handler.clone()(runs.clone(), body));
    }

    /// How many turns are running (tests).
    pub fn run_count(&self) -> usize {
        lock(&self.runs).len()
    }

    /// How many live sessions are open (tests).
    pub fn live_count(&self) -> usize {
        lock(&self.live).by_key.len()
    }

    fn get(&self, body: &Value) -> Result<Option<Handle>, ChannelError> {
        Ok(lock(&self.runs).get(text_field(body, "run")?).cloned())
    }

    fn run(&self, body: &Value) -> Result<mpsc::Receiver<Value>, ChannelError> {
        let id = text_field(body, "run")?.to_owned();
        let request = Request::parse(body, self.chats.as_ref())?;
        let (handle, run_lines) = self.start(id, request)?;
        let (node, answer) = mpsc::channel(LINE_QUEUE);
        let run_lines = done_after_processes(run_lines, handle.ending.clone());
        tokio::spawn(async move {
            if forward(run_lines, node).await {
                handle.stop.send_replace(true);
            }
        });
        Ok(answer)
    }

    /// Start the turn `request` as run `id`; its lines end with `done`, which
    /// does not wait for the processes of a stopped turn ([`Handle::ending`]).
    fn start(
        &self,
        id: String,
        request: Request,
    ) -> Result<(Handle, mpsc::UnboundedReceiver<Value>), ChannelError> {
        let (lines, run_lines) = mpsc::unbounded_channel();
        let (commands, inbox) = mpsc::unbounded_channel();
        let handle = Handle {
            out: Arc::new(Out {
                lines,
                asks: Mutex::new(Some(HashMap::new())),
                next_ask: Mutex::default(),
            }),
            commands,
            stop: Arc::new(watch::channel(false).0),
            ending: Ending::default(),
        };
        {
            let mut runs = lock(&self.runs);
            if runs.contains_key(&id) {
                return Err(invalid(format!("run `{id}` is already running")));
            }
            runs.insert(id.clone(), handle.clone());
        }
        // Said first: from here on the other operations find the run.
        handle.out.emit(json!({ "kind": "started" }));
        let runs = self.clone();
        let started = handle.clone();
        tokio::spawn(async move {
            let done = runs.drive(&request, &handle, inbox).await;
            lock(&runs.runs).remove(&id);
            lock(&handle.out.asks).take();
            handle.out.emit(done.line());
        });
        Ok((started, run_lines))
    }

    /// Run the turn, on its chat's live session when it has a fitting one.
    async fn drive(
        &self,
        request: &Request,
        handle: &Handle,
        mut inbox: mpsc::UnboundedReceiver<Command>,
    ) -> Done {
        loop {
            let mut closed = Vec::new();
            let (session, key) = match self.session(request, &mut closed) {
                Ok(opened) => opened,
                Err(message) => return Done::thrown(message, request.session_id.clone(), closed),
            };
            let query = Arc::clone(&session.query);
            // Stopping it on Windows ends all it ever started.
            let at_work = at_work(query.pid(), cfg!(unix)).await;
            let (mut done, lines) =
                turn::run(request, session, key.is_some(), handle, &mut inbox).await;
            drop(at_work);
            if let Some(key) = key {
                done.live = self.settle(key, &query, lines, &done.session_id);
            }
            done.closed = closed;
            // The reused CLI had exited; nothing reached the user yet.
            if !done.lost {
                return done;
            }
        }
    }

    /// The session for a turn, and the key it may stay open under.
    fn session<'a>(
        &self,
        request: &'a Request,
        closed: &mut Vec<String>,
    ) -> Result<(Session, Option<&'a str>), String> {
        let open = || {
            let (initialize, wsl) = (request.initialize.as_deref(), request.wsl.clone());
            Query::start(&request.launch, initialize, request.bidirectional, wsl)
        };
        let cold = |(query, lines)| Session { query, lines, retire: Arc::default(), reused: false };
        let Some(live) = &request.live else { return Ok((cold(open()?), None)) };
        let mut sessions = lock(&self.live);
        if let Some(existing) = sessions.by_key.get_mut(&live.key) {
            // A turn is already running on it: this one runs beside it.
            let Some(lines) = existing.lines.take() else { return Ok((cold(open()?), None)) };
            if existing.fingerprint == live.fingerprint
                && live.resume.as_ref() == Some(&existing.session_id)
                && !existing.query.is_closed()
            {
                let session = Session {
                    query: Arc::clone(&existing.query),
                    lines,
                    retire: Arc::clone(&existing.retire),
                    reused: true,
                };
                return Ok((session, Some(&live.key)));
            }
            existing.query.kill();
            sessions.by_key.remove(&live.key);
        }
        let session = cold(open()?);
        sessions.by_key.insert(
            live.key.clone(),
            Live {
                fingerprint: live.fingerprint.clone(),
                session_id: request.session_id.clone(),
                query: Arc::clone(&session.query),
                retire: Arc::clone(&session.retire),
                lines: None,
                used: 0,
            },
        );
        // Make room: the least recently used idle ones go.
        while sessions.by_key.len() > live.max {
            let idle = sessions.by_key.iter().filter(|(_, session)| session.lines.is_some());
            let Some(key) =
                idle.min_by_key(|(_, session)| session.used).map(|(key, _)| key.clone())
            else {
                break;
            };
            if let Some(victim) = sessions.by_key.remove(&key) {
                victim.query.kill();
            }
            closed.push(key);
        }
        Ok((session, Some(&live.key)))
    }

    /// After a turn on `key`'s session: keep it open with its unread `lines`,
    /// or close it (`None`, or retired meanwhile). Whether it stayed open.
    fn settle(
        &self,
        key: &str,
        query: &Query,
        lines: Option<mpsc::UnboundedReceiver<Value>>,
        session_id: &str,
    ) -> bool {
        let mut sessions = lock(&self.live);
        sessions.uses += 1;
        let used = sessions.uses;
        let Some(session) = sessions.by_key.get_mut(key) else { return false };
        match lines {
            Some(lines) if !session.retire.load(Ordering::Relaxed) => {
                session.lines = Some(lines);
                session.used = used;
                session_id.clone_into(&mut session.session_id);
                true
            }
            _ => {
                sessions.by_key.remove(key);
                query.kill();
                false
            }
        }
    }

    fn close_live(&self, key: Option<&str>, session_id: Option<&str>) -> Vec<String> {
        let mut sessions = lock(&self.live);
        let matching: Vec<String> = sessions
            .by_key
            .iter()
            .filter(|(k, _)| key.is_none_or(|key| key == *k))
            .filter(|(_, session)| session_id.is_none_or(|id| id == session.session_id))
            .map(|(key, _)| key.clone())
            .collect();
        matching
            .into_iter()
            .filter(|key| {
                let session = &sessions.by_key[key];
                session.retire.store(true, Ordering::Relaxed);
                let idle = session.lines.is_some();
                if idle {
                    session.query.kill();
                    sessions.by_key.remove(key);
                }
                idle
            })
            .collect()
    }

    /// End the turns that run in WSL, which this process's end doesn't reach.
    async fn stop_in_wsl(&self) {
        let running: Vec<_> =
            lock(&self.live).by_key.values().map(|session| Arc::clone(&session.query)).collect();
        for query in running {
            query.stop_in_wsl().await;
        }
    }

    fn warm_keys(&self) -> Vec<String> {
        lock(&self.live).by_key.keys().cloned().collect()
    }
}
