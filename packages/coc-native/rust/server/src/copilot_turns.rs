//! Copilot CLI processes run here for the Node server
//! (`COC_TURN_OWNER_COPILOT=server`, `coc_base::turn_owner`).
//!
//! Node's Copilot service (coc's `agents/copilot-sdk-service.ts`, its
//! `RequestRunner` and `StreamingSession`, and CoC's Copilot client
//! `agents/copilot-cli/client.ts`) still decides everything about a turn:
//! the session config, permission routing and the read-only sandbox rules,
//! ask_user and the CoC tool bridge, MCP OAuth, the model fallback to Auto,
//! stop (with the shells a turn started), steering, the warm registry, the
//! watchdog, and what the CLI's session events mean (the native
//! `CopilotTurn`). With the switch on, the CLI child and its protocol run
//! here: `copilot --headless --no-auto-update --stdio` and its
//! `Content-Length` framed JSON-RPC, on the same core connection the addon's
//! `NativeCopilotCli` runs in Node ([`CopilotConnection`]). Node's side is
//! coc-native's `src/copilot-remote-cli.ts`, which stands where the addon's
//! connection stands, so every message CoC's client sends and reads is the
//! same. Every input is a plain field.
//!
//! Operations, on the internal channel as `store/copilot_turns/<op>`:
//!
//! - `open` (streamed): `{conn, command, args, cwd?, env}`. Start the CLI
//!   (`args`, then [`HEADLESS_ARGS`]) with exactly `env` as its environment
//!   (required: the child never sees this process's own environment, only the
//!   one Node gives it, token included). `conn` names the connection for the
//!   other operations. Lines, in order: `{"kind":"started","pid"}` or, when
//!   the program can't start, `{"kind":"failed","message"}` (the addon's
//!   message, `Failed to start CLI server: ...`) and the end; then what the
//!   CLI does, as the addon's `CopilotCliEvent`s: `notification` (`method`,
//!   `params` JSON text), `request` (`requestId`, `method`, `params`; answer
//!   with `respond` / `respondError`), `response` (`tag` from `request`, then
//!   `result` JSON text or `errorCode`, `errorMessage`, `errorData?`), and
//!   last, once, `closed` (`reason`, e.g. `CLI server exited with code 1
//!   stderr: ...`); `{"kind":"ping"}` every [`HEARTBEAT`]. A client that goes
//!   away (its answer stream closes, which the heartbeat notices when the CLI
//!   is quiet) kills the CLI's process tree.
//! - `request` `{conn, tag, method, params?}` → `{}` once sent, or
//!   `{"error": reason}` when it can't be (closed, or `params` isn't JSON).
//!   Its outcome comes on the stream as a `response` with the same `tag`, in
//!   order with everything else the CLI sends.
//! - `notify` `{conn, method, params?}`, `respond` `{conn, requestId,
//!   result}`, `respondError` `{conn, requestId, code, message}`, `endInput`
//!   `{conn}` (EOF on stdin; the exit still arrives as `closed`).
//! - `dispose` `{conn}`: kill the CLI's process tree now; the stream ends
//!   with no `closed` line, as the addon sends no event.
//!
//! Node sends these one after another per connection, so the CLI reads them
//! in the order Node's client made them. Nothing here reads or logs what the
//! messages carry (the token travels in `env`, as Node passes it to a child it
//! starts itself); nothing is cached or resent; every CLI stops with this
//! process, which stops with Node.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use coc_native_core::copilot::connection::DISPOSED_REASON;
use coc_native_core::copilot::{
    CopilotConnection, CopilotEvent, CopilotSpawnOptions, HEADLESS_ARGS,
};
use coc_native_core::jsonrpc_stdio::Event;
use serde_json::{json, Value};
use tokio::sync::mpsc;

use crate::internal::{ChannelError, ErrorCode, Registry};

/// The channel area of these operations.
pub const AREA: &str = "copilot_turns";
/// How often an open connection's stream gets a `ping` line, so a Node that
/// went away is noticed while the CLI is quiet.
pub const HEARTBEAT: Duration = Duration::from_secs(10);
/// Lines buffered per connection before the stream waits for Node to read.
const LINE_QUEUE: usize = 1024;

/// Node's tags for the requests still waiting, by the connection's id.
type Tags = Arc<Mutex<HashMap<u32, Value>>>;

/// One CLI child and the tags of its requests.
struct Conn {
    connection: CopilotConnection,
    tags: Tags,
}

/// The CLI connections this process holds for Node.
#[derive(Clone, Default)]
pub struct CopilotTurns {
    conns: Arc<Mutex<HashMap<String, Arc<Conn>>>>,
}

fn invalid(message: impl Into<String>) -> ChannelError {
    ChannelError::new(ErrorCode::InvalidArgument, message)
}

fn text_field<'a>(body: &'a Value, key: &str) -> Result<&'a str, ChannelError> {
    body[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid(format!("`{key}` is required")))
}

/// `params` as JSON text, or none.
fn params(body: &Value) -> Result<Option<&str>, ChannelError> {
    match &body["params"] {
        Value::Null => Ok(None),
        Value::String(text) => Ok(Some(text)),
        _ => Err(invalid("`params` must be JSON text")),
    }
}

fn strings(value: &Value, key: &str) -> Result<Vec<String>, ChannelError> {
    match value {
        Value::Null => Ok(Vec::new()),
        Value::Array(items) => items
            .iter()
            .map(|item| item.as_str().map(str::to_owned))
            .collect::<Option<Vec<_>>>()
            .ok_or_else(|| invalid(format!("`{key}` must be strings"))),
        _ => Err(invalid(format!("`{key}` must be strings"))),
    }
}

fn spawn_options(body: &Value) -> Result<CopilotSpawnOptions, ChannelError> {
    let command = text_field(body, "command")?.to_owned();
    let mut args = strings(&body["args"], "args")?;
    args.extend(HEADLESS_ARGS.iter().map(|arg| (*arg).to_owned()));
    let cwd = match &body["cwd"] {
        Value::Null => None,
        Value::String(cwd) => Some(cwd.clone()),
        _ => return Err(invalid("`cwd` must be a string")),
    };
    // Required: the CLI must never start with this process's environment.
    let Value::Object(env) = &body["env"] else {
        return Err(invalid("`env` is required (the CLI's whole environment)"));
    };
    let env = env
        .iter()
        .map(|(key, value)| value.as_str().map(|value| (key.clone(), value.to_owned())))
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| invalid("`env` values must be strings"))?;
    Ok(CopilotSpawnOptions { command, args, cwd, env: Some(env) })
}

/// One CLI event as its stream line; a response carries Node's tag.
fn event_line(event: CopilotEvent, tags: &Tags) -> Value {
    match event {
        Event::Notification { method, params } => {
            json!({ "kind": "notification", "method": method, "params": params })
        }
        Event::Request { id, method, params } => {
            json!({ "kind": "request", "requestId": id, "method": method, "params": params })
        }
        Event::Response { id, outcome } => {
            let tag = tags.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
            match outcome {
                Ok(result) => json!({ "kind": "response", "tag": tag, "result": result }),
                Err(error) => json!({
                    "kind": "response",
                    "tag": tag,
                    "errorCode": error.code,
                    "errorMessage": error.message,
                    "errorData": error.data,
                }),
            }
        }
        Event::Closed { reason } => json!({ "kind": "closed", "reason": reason }),
    }
}

impl CopilotTurns {
    /// Serve the operations on `registry`.
    pub fn register(&self, registry: &mut Registry) {
        let turns = self.clone();
        registry.register_stream(AREA, "open", move |body| {
            let turns = turns.clone();
            async move { turns.open(body).await }
        });
        let turns = self.clone();
        registry.register(AREA, "request", move |body| {
            let turns = turns.clone();
            async move {
                let tag = body.get("tag").cloned().filter(|tag| !tag.is_null());
                let tag = tag.ok_or_else(|| invalid("`tag` is required"))?;
                let method = text_field(&body, "method")?;
                let params = params(&body)?;
                let Some(conn) = turns.conn(text_field(&body, "conn")?) else {
                    return Ok(json!({ "error": DISPOSED_REASON }));
                };
                // The tag is in place before the CLI can answer.
                let mut tags = conn.tags.lock().unwrap_or_else(|e| e.into_inner());
                Ok(match conn.connection.request(method, params) {
                    Ok(id) => {
                        tags.insert(id, tag);
                        json!({})
                    }
                    Err(error) => json!({ "error": error.to_string() }),
                })
            }
        });
        let turns = self.clone();
        registry.register(AREA, "notify", move |body| {
            let turns = turns.clone();
            async move {
                let method = text_field(&body, "method")?;
                let params = params(&body)?;
                if let Some(conn) = turns.conn(text_field(&body, "conn")?) {
                    if let Err(error) = conn.connection.notify(method, params) {
                        return Ok(json!({ "error": error.to_string() }));
                    }
                }
                Ok(json!({}))
            }
        });
        let turns = self.clone();
        registry.register(AREA, "respond", move |body| {
            let turns = turns.clone();
            async move {
                let id = text_field(&body, "requestId")?;
                let result =
                    body["result"].as_str().ok_or_else(|| invalid("`result` must be JSON text"))?;
                if let Some(conn) = turns.conn(text_field(&body, "conn")?) {
                    if let Err(error) = conn.connection.respond(id, result) {
                        return Ok(json!({ "error": error.to_string() }));
                    }
                }
                Ok(json!({}))
            }
        });
        let turns = self.clone();
        registry.register(AREA, "respondError", move |body| {
            let turns = turns.clone();
            async move {
                let id = text_field(&body, "requestId")?;
                let code =
                    body["code"].as_f64().ok_or_else(|| invalid("`code` must be a number"))?;
                let message = body["message"].as_str().unwrap_or_default();
                if let Some(conn) = turns.conn(text_field(&body, "conn")?) {
                    conn.connection.respond_error(id, code, message);
                }
                Ok(json!({}))
            }
        });
        let turns = self.clone();
        registry.register(AREA, "endInput", move |body| {
            let turns = turns.clone();
            async move {
                if let Some(conn) = turns.conn(text_field(&body, "conn")?) {
                    conn.connection.end_input();
                }
                Ok(json!({}))
            }
        });
        let turns = self.clone();
        registry.register(AREA, "dispose", move |body| {
            let turns = turns.clone();
            async move {
                let removed = turns.remove(text_field(&body, "conn")?);
                if let Some(conn) = removed {
                    conn.connection.dispose();
                    // Dropping the last handle waits for the child's threads.
                    let _ = tokio::task::spawn_blocking(move || drop(conn)).await;
                }
                Ok(json!({}))
            }
        });
    }

    /// How many CLI connections are open (tests).
    pub fn connection_count(&self) -> usize {
        self.conns.lock().unwrap_or_else(|e| e.into_inner()).len()
    }

    fn conn(&self, id: &str) -> Option<Arc<Conn>> {
        self.conns.lock().unwrap_or_else(|e| e.into_inner()).get(id).cloned()
    }

    fn remove(&self, id: &str) -> Option<Arc<Conn>> {
        self.conns.lock().unwrap_or_else(|e| e.into_inner()).remove(id)
    }

    async fn open(&self, body: Value) -> Result<mpsc::Receiver<Value>, ChannelError> {
        let id = text_field(&body, "conn")?.to_owned();
        let options = spawn_options(&body)?;
        if self.conn(&id).is_some() {
            return Err(invalid(format!("connection `{id}` is already open")));
        }
        let (out, lines) = mpsc::channel(LINE_QUEUE);
        let tags: Tags = Arc::default();
        let (events_tx, events) = mpsc::unbounded_channel();
        let callback_tags = Arc::clone(&tags);
        let spawned = tokio::task::spawn_blocking(move || {
            CopilotConnection::spawn(&options, move |batch| {
                let lines: Vec<Value> =
                    batch.into_iter().map(|event| event_line(event, &callback_tags)).collect();
                let _ = events_tx.send(lines);
            })
        })
        .await
        .map_err(|error| ChannelError::new(ErrorCode::Internal, error.to_string()))?;
        let connection = match spawned {
            Ok(connection) => connection,
            Err(message) => {
                let _ = out.send(json!({ "kind": "failed", "message": message })).await;
                return Ok(lines);
            }
        };
        let pid = connection.pid();
        let conn = Arc::new(Conn { connection, tags });
        self.conns.lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), Arc::clone(&conn));
        drop(conn);
        let _ = out.send(json!({ "kind": "started", "pid": pid })).await;
        let turns = self.clone();
        tokio::spawn(async move {
            let gone = forward(events, &out).await;
            // Closed, disposed or Node gone: either way this connection ends.
            if let Some(conn) = turns.remove(&id) {
                if gone {
                    conn.connection.dispose();
                }
                let _ = tokio::task::spawn_blocking(move || drop(conn)).await;
            }
        });
        Ok(lines)
    }
}

/// Send the CLI's events to Node until it closed (`false`) or Node went away
/// (`true`).
async fn forward(
    mut events: mpsc::UnboundedReceiver<Vec<Value>>,
    out: &mpsc::Sender<Value>,
) -> bool {
    let mut heartbeat =
        tokio::time::interval_at(tokio::time::Instant::now() + HEARTBEAT, HEARTBEAT);
    loop {
        tokio::select! {
            batch = events.recv() => {
                // No more events: the connection was disposed or closed.
                let Some(batch) = batch else { return false };
                for line in batch {
                    let closed = line["kind"] == "closed";
                    if out.send(line).await.is_err() {
                        return true;
                    }
                    if closed {
                        return false;
                    }
                }
            }
            _ = out.closed() => return true,
            _ = heartbeat.tick() => {
                if out.send(json!({ "kind": "ping" })).await.is_err() {
                    return true;
                }
            }
        }
    }
}
