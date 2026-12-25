//! The scripts of `run_tool_script` (`COC_STORE_OWNER_TOOL_SCRIPTS=server`):
//! `coc_native_core::tool_script` for Node, whose turns still own the tools.
//! Node's side is coc's `agents/llm-tools/front-tool-script.ts`.
//!
//! Operations, on the internal channel as `store/tool_scripts/<op>`. JSON
//! whose key order matters travels as text.
//!
//! - `run` (streamed) [`Run`]: runs a script. Lines: `{"kind":"started"}` once
//!   the others may name the run; `{"kind":"event","text":<ToolEvent>}`;
//!   `{"kind":"call","id","name","text":<args>}`, which waits for an `answer`;
//!   `{"kind":"drop","id"}` for a call whose script ended first;
//!   `{"kind":"ping"}` every [`HEARTBEAT`]; and last
//!   `{"kind":"done","ok","text":<payload>}`. The script ends when Node ends
//!   the stream.
//! - `answer` `{run, id, text?, images?, error?}`: a tool's result.
//! - `cancel` `{run}`: ends the script; its `done` line still comes.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::time::Duration;

use coc_base::store_owner::StoreId;
use coc_base::CancellationToken;
use coc_native_core::tool_script::{self, Script, ToolAnswer, ToolCall, ToolHost};
use coc_native_core::transcripts::json::Json;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};

use crate::internal::{ChannelError, ErrorCode, Lines, Registry};
use crate::script_engine;

/// How often a quiet run's stream gets a line, so a Node that went away is
/// noticed.
const HEARTBEAT: Duration = Duration::from_secs(10);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Run {
    run: String,
    code: String,
    /// The Node executable, and what it needs on top of this process's
    /// environment. None named: `script_engine`.
    node: Option<String>,
    #[serde(default)]
    env: HashMap<String, String>,
    tools: Vec<String>,
    call_id: String,
    depth: u32,
    /// JSON as text.
    state: Option<String>,
    require_json_result: bool,
    allow_nested: bool,
}

#[derive(Deserialize)]
struct Answer {
    run: String,
    id: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    images: u32,
    error: Option<String>,
}

#[derive(Deserialize)]
struct Cancel {
    run: String,
}

fn invalid(message: impl Into<String>) -> ChannelError {
    ChannelError::new(ErrorCode::InvalidArgument, message)
}

fn read<T: DeserializeOwned>(body: Value) -> Result<T, ChannelError> {
    serde_json::from_value(body).map_err(|error| invalid(error.to_string()))
}

type Waiting = HashMap<String, oneshot::Sender<Result<ToolAnswer, String>>>;
type Answers = Mutex<Waiting>;

/// A run's tools, which are Node's.
struct Tools {
    lines: mpsc::UnboundedSender<Value>,
    answers: Arc<Answers>,
}

fn lock(answers: &Answers) -> MutexGuard<'_, Waiting> {
    answers.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Tells Node about a call that is no longer waited for.
struct Unanswered {
    id: String,
    lines: mpsc::UnboundedSender<Value>,
    answers: Arc<Answers>,
}

impl Drop for Unanswered {
    fn drop(&mut self) {
        if lock(&self.answers).remove(&self.id).is_some() {
            let _ = self.lines.send(json!({ "kind": "drop", "id": self.id }));
        }
    }
}

impl ToolHost for Tools {
    fn call(&self, id: &str, name: &str, args: &Json) -> ToolCall {
        let (answer, answered) = oneshot::channel();
        lock(&self.answers).insert(id.to_owned(), answer);
        let line = json!({ "kind": "call", "id": id, "name": name, "text": args.stringify() });
        let _ = self.lines.send(line);
        let unanswered = Unanswered {
            id: id.to_owned(),
            lines: self.lines.clone(),
            answers: Arc::clone(&self.answers),
        };
        Box::pin(async move {
            let _unanswered = unanswered;
            answered.await.unwrap_or_else(|_| Err("The script was aborted".to_owned()))
        })
    }

    fn event(&self, event: Json) {
        let _ = self.lines.send(json!({ "kind": "event", "text": event.stringify() }));
    }
}

struct Running {
    answers: Weak<Answers>,
    cancel: CancellationToken,
    /// Resolves once the script ended.
    ended: oneshot::Receiver<()>,
}

/// The scripts that run, by Node's run id.
#[derive(Clone, Default)]
pub struct ToolScripts(Arc<Mutex<HashMap<String, Running>>>);

impl ToolScripts {
    fn lock(&self) -> MutexGuard<'_, HashMap<String, Running>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Serve Node's calls.
    pub fn register(&self, registry: &mut Registry) {
        let store = StoreId::ToolScripts.as_str();
        let scripts = self.clone();
        registry.register_stream(store, "run", move |body| {
            let scripts = scripts.clone();
            async move { scripts.run(read(body)?) }
        });
        // Either may come after its script ended.
        let scripts = self.clone();
        registry.register(store, "answer", move |body| {
            let scripts = scripts.clone();
            async move {
                let Answer { run, id, text, images, error } = read(body)?;
                let answers = scripts.lock().get(&run).and_then(|run| run.answers.upgrade());
                let answer = answers.and_then(|answers| lock(&answers).remove(&id));
                if let Some(answer) = answer {
                    let _ = answer.send(error.map_or(Ok(ToolAnswer { text, images }), Err));
                }
                Ok(Value::Null)
            }
        });
        let scripts = self.clone();
        registry.register(store, "cancel", move |body| {
            let scripts = scripts.clone();
            async move {
                let Cancel { run } = read(body)?;
                if let Some(run) = scripts.lock().get(&run) {
                    run.cancel.cancel();
                }
                Ok(Value::Null)
            }
        });
    }

    fn run(&self, run: Run) -> Result<Lines, ChannelError> {
        let state = run
            .state
            .as_deref()
            .map(|state| Json::parse(state).ok_or_else(|| invalid("state is not JSON")));
        let script = Script {
            code: run.code,
            engine: script_engine::engine(run.node, run.env),
            tools: run.tools,
            call_id: run.call_id,
            depth: run.depth,
            state: state.transpose()?,
            require_json_result: run.require_json_result,
            allow_nested: run.allow_nested,
        };
        let id = run.run;
        let answers = Arc::<Answers>::default();
        let cancel = CancellationToken::new();
        let (end, ended) = oneshot::channel();
        {
            let mut running = self.lock();
            if id.is_empty() || running.contains_key(&id) {
                return Err(invalid(format!("`{id}` is empty or names a running script")));
            }
            let run = Running { answers: Arc::downgrade(&answers), cancel: cancel.clone(), ended };
            running.insert(id.clone(), run);
        }
        let (out, mut queued) = mpsc::unbounded_channel();
        let (lines, answer) = mpsc::channel(64);
        let _ = out.send(json!({ "kind": "started" }));
        let host = Arc::new(Tools { lines: out.clone(), answers });
        let scripts = self.clone();
        let stop = cancel.clone();
        tokio::spawn(async move {
            let outcome = tool_script::run(script, host, &stop).await;
            scripts.lock().remove(&id);
            let _ = end.send(());
            let done = json!({
                "kind": "done", "ok": outcome.result.is_ok(), "text": outcome.payload().stringify(),
            });
            let _ = out.send(done);
        });
        tokio::spawn(async move {
            let mut heartbeat = tokio::time::interval(HEARTBEAT);
            loop {
                let line = tokio::select! {
                    line = queued.recv() => match line {
                        Some(line) => line,
                        None => return,
                    },
                    _ = heartbeat.tick() => json!({ "kind": "ping" }),
                    () = lines.closed() => break,
                };
                if lines.send(line).await.is_err() {
                    break;
                }
            }
            cancel.cancel();
        });
        Ok(answer)
    }

    /// Ends every script.
    pub async fn stop(&self) {
        let running = std::mem::take(&mut *self.lock());
        running.values().for_each(|run| run.cancel.cancel());
        for run in running.into_values() {
            let _ = run.ended.await;
        }
    }
}
