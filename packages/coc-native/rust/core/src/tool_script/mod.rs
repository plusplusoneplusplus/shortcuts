//! Runs the scripts of `run_tool_script`: JavaScript a model wrote, which
//! calls CoC's tools as async functions and gives back only what it returns.
//!
//! Each script runs in a small process of its own: Node (`child.js`, with the
//! script in the worker `worker.js`), or where there is no Node a program that
//! speaks the same lines ([`Engine::Own`], coc-server's `script_engine`). The
//! process only runs the script. The limits, the calls and the records of a run are kept here, and
//! the tools themselves belong to the caller ([`ToolHost`]), which offers only
//! those the turn may use.
//!
//! A run has no time limit and no limit on what it prints or returns. It ends
//! when the script returns or throws, or when the caller cancels it, which
//! kills the process and cancels its calls and nested scripts.
//!
//! coc's `agents/llm-tools/tool-script-runner.ts` does the same in Node with
//! the same worker, and one test suite runs against both.

use std::collections::VecDeque;
use std::future::Future;
use std::io;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;

use coc_base::CancellationToken;
use tokio::sync::mpsc;
use tokio::task::JoinSet;

use crate::child_process::{inherited_env, spawn_error_message};
use crate::jsonrpc_stdio::{
    Classified, Connection, Event, Framing, Protocol, SpawnOptions, StderrCapture,
};
use crate::transcripts::json::Json;

/// The program a script runs inside; Node's runner starts the same one.
pub const WORKER_SOURCE: &str = include_str!("worker.js");
const CHILD_SOURCE: &str = include_str!("child.js");

/// The tool a script starts a nested script with.
pub const TOOL_NAME: &str = "run_tool_script";
/// A script the model started is depth 1.
pub const MAX_DEPTH: u32 = 3;
pub const MAX_CALLS: u32 = 50;
pub const MAX_IN_FLIGHT: usize = 4;
/// Guards the host's memory only.
const MAX_OLD_GENERATION_MB: f64 = 256.0;

/// What a tool answered a script.
#[derive(Clone, Debug, Default)]
pub struct ToolAnswer {
    pub text: String,
    /// How many images came with it; the script does not get them.
    pub images: u32,
}

type Task<T> = Pin<Box<dyn Future<Output = T> + Send>>;
pub type ToolCall = Task<Result<ToolAnswer, String>>;

/// The tools of a run.
pub trait ToolHost: Send + Sync + 'static {
    /// Runs a tool. The future is dropped when the script ends first.
    fn call(&self, id: &str, name: &str, args: &Json) -> ToolCall;
    /// Shows a call's start or end in the timeline, as the `ToolEvent` that
    /// `event` is.
    fn event(&self, event: Json);
}

/// The word that starts an [`Engine::Own`] as one.
pub const OWN_ENGINE: &str = "tool-script";

/// What runs scripts.
#[derive(Clone, Debug)]
pub enum Engine {
    Node(Node),
    /// A program with an engine of its own.
    Own(PathBuf),
}

/// A Node that runs scripts.
#[derive(Clone, Debug)]
pub struct Node {
    pub command: String,
    /// On top of the environment this process passes on.
    pub env: Vec<(String, String)>,
}

#[derive(Clone, Debug)]
pub struct Script {
    pub code: String,
    pub engine: Engine,
    pub tools: Vec<String>,
    /// The script's own call, which its calls are shown under.
    pub call_id: String,
    pub depth: u32,
    /// The script's `state`, when it has one.
    pub state: Option<Json>,
    /// Refuse a returned value that JSON would change.
    pub require_json_result: bool,
    pub allow_nested: bool,
}

/// How a run went.
#[derive(Debug)]
pub struct Outcome {
    /// What the script returned, or `{name, message, code?}`.
    pub result: Result<Json, Json>,
    /// `{level, text}` each.
    pub logs: Vec<Json>,
    /// `{name, ok, error?, images?}` each, in the order they ended.
    pub calls: Vec<Json>,
    pub call_count: u32,
}

impl Outcome {
    /// What the model reads: `{result | error, logs, calls, callCount}`.
    pub fn payload(&self) -> Json {
        let head = match &self.result {
            Ok(result) => ("result", result),
            Err(error) => ("error", error),
        };
        object([
            (head.0, head.1.clone()),
            ("logs", Json::Arr(self.logs.clone())),
            ("calls", Json::Arr(self.calls.clone())),
            ("callCount", Json::Num(self.call_count.into())),
        ])
    }
}

fn object<const N: usize>(entries: [(&str, Json); N]) -> Json {
    Json::Obj(entries.into_iter().map(|(key, value)| (key.to_owned(), value)).collect())
}

fn text(text: impl Into<String>) -> Json {
    Json::Str(text.into())
}

/// A failed call: its message and code.
type Failure = (String, &'static str);

fn failure((message, code): &Failure) -> Json {
    object([("message", text(message)), ("code", text(*code))])
}

fn plain_error(message: impl Into<String>) -> Json {
    object([("name", text("Error")), ("message", text(message))])
}

fn aborted() -> Json {
    object([
        ("name", text("ToolCallError")),
        ("message", text("The script was aborted")),
        ("code", text("ABORTED")),
    ])
}

struct Lines;

impl Protocol for Lines {
    type Params = Json;
    type Outcome = ();
    const NAME: &'static str = "tool-script";
    const FRAMING: Framing = Framing::Trimmed;
    const STDERR: StderrCapture = StderrCapture::Tail(2000);
    const DISPOSED_REASON: &'static str = "The script was ended";

    fn classify(line: &str) -> Option<Classified<Json, ()>> {
        Json::parse(line).map(|params| Classified::Notification { method: String::new(), params })
    }

    fn spawn_failure(command: &str, error: &io::Error) -> String {
        spawn_error_message(command, error)
    }

    fn exit_reason(code: Option<i32>, signal: Option<&str>, stderr: &str) -> String {
        let how = code.map_or_else(
            || signal.unwrap_or("no exit code").to_owned(),
            |code| format!("code {code}"),
        );
        let stderr = stderr.trim();
        let detail = if stderr.is_empty() { String::new() } else { format!(": {stderr}") };
        format!("The script process exited unexpectedly ({how}){detail}")
    }
}

/// A call the script waits for.
struct Waiting {
    /// The script's own number for it.
    id: Json,
    name: String,
    args: Json,
}

struct Ended {
    call: Waiting,
    call_id: String,
    result: Result<ToolAnswer, Failure>,
}

struct Run {
    script: Script,
    host: Arc<dyn ToolHost>,
    child: Connection<Lines>,
    /// Cancelled when the script ends in any way.
    stop: CancellationToken,
    running: JoinSet<Option<Ended>>,
    waiting: VecDeque<Waiting>,
    /// The calls shown as started: id and tool.
    open: Vec<(String, String)>,
    outcome: Outcome,
}

/// Runs a script to its end.
pub async fn run(script: Script, host: Arc<dyn ToolHost>, cancel: &CancellationToken) -> Outcome {
    let outcome =
        |error| Outcome { result: Err(error), logs: Vec::new(), calls: Vec::new(), call_count: 0 };
    if cancel.is_cancelled() {
        return outcome(aborted());
    }
    let (messages, mut inbox) = mpsc::unbounded_channel();
    let (command, args, extra) = match &script.engine {
        Engine::Node(node) => {
            (node.command.clone(), vec!["-e".to_owned(), CHILD_SOURCE.to_owned()], &node.env[..])
        }
        Engine::Own(program) => {
            (program.to_string_lossy().into_owned(), vec![OWN_ENGINE.to_owned()], &[][..])
        }
    };
    let mut env = inherited_env();
    env.retain(|(key, _)| {
        // Such as `--inspect`, meant for the server's own Node.
        key != "NODE_OPTIONS" && !extra.iter().any(|(name, _)| name == key)
    });
    env.extend(extra.iter().cloned());
    let spawned = Connection::<Lines>::spawn(
        &SpawnOptions { command, args, cwd: None, env: Some(env) },
        move |events| {
            for event in events {
                let _ = match event {
                    Event::Notification { params, .. } => messages.send(Ok(params)),
                    Event::Closed { reason } => messages.send(Err(reason)),
                    Event::Request { .. } | Event::Response { .. } => Ok(()),
                };
            }
        },
    );
    let child = match spawned {
        Ok(child) => child,
        Err(reason) => {
            return outcome(plain_error(match script.engine {
                Engine::Node(_) => format!("run_tool_script needs Node.js to run scripts, and it could not be started ({reason}). Install Node.js and try again."),
                Engine::Own(_) => format!("The script process could not be started ({reason})"),
            }))
        }
    };
    child.write_line(start_line(&script));
    let mut run = Run {
        script,
        host,
        child,
        stop: CancellationToken::new(),
        running: JoinSet::new(),
        waiting: VecDeque::new(),
        open: Vec::new(),
        outcome: outcome(aborted()),
    };
    run.outcome.result = loop {
        tokio::select! {
            biased;
            () = cancel.cancelled() => break Err(aborted()),
            message = inbox.recv() => match message {
                Some(Ok(message)) => {
                    if let Some(result) = run.message(message) {
                        break result;
                    }
                }
                Some(Err(reason)) => break Err(plain_error(reason)),
                None => break Err(plain_error(Lines::DISPOSED_REASON)),
            },
            Some(ended) = run.running.join_next() => run.ended(ended),
        }
    };
    run.finish().await
}

fn start_line(script: &Script) -> String {
    let mut tools: Vec<Json> =
        script.tools.iter().filter(|name| *name != TOOL_NAME).map(text).collect();
    tools.push(text(TOOL_NAME));
    let mut data = vec![
        ("code".to_owned(), text(&script.code)),
        ("toolNames".to_owned(), Json::Arr(tools)),
        ("requireJsonResult".to_owned(), Json::Bool(script.require_json_result)),
    ];
    if let Some(state) = &script.state {
        data.push(("stateJson".to_owned(), text(state.stringify())));
    }
    let start = object([
        ("source", text(WORKER_SOURCE)),
        ("workerData", Json::Obj(data)),
        ("maxOldGenerationSizeMb", Json::Num(MAX_OLD_GENERATION_MB)),
    ]);
    start.stringify() + "\n"
}

impl Run {
    /// Takes a message of the worker; the script's result when it ended.
    fn message(&mut self, message: Json) -> Option<Result<Json, Json>> {
        let field = |key: &str| message.get(key).cloned();
        match message.get("type").and_then(Json::as_str) {
            Some("log") => {
                let (level, line) = (field("level"), field("text"));
                self.outcome.logs.push(object([
                    ("level", level.unwrap_or(Json::Null)),
                    ("text", line.unwrap_or(Json::Null)),
                ]));
            }
            Some("call") => {
                let name = message.get("name").and_then(Json::as_str).unwrap_or_default();
                self.call(Waiting {
                    id: field("id").unwrap_or(Json::Null),
                    name: name.to_owned(),
                    args: field("args").unwrap_or_else(|| Json::Obj(Vec::new())),
                });
            }
            Some("done") if matches!(message.get("ok"), Some(Json::Bool(true))) => {
                let value = message.get("value").and_then(Json::as_str);
                return Some(Ok(value.and_then(Json::parse).unwrap_or(Json::Null)));
            }
            Some("done") => return Some(Err(field("error").unwrap_or_else(aborted))),
            Some("exit") => {
                let code = field("code").unwrap_or(Json::Null).stringify();
                return Some(Err(plain_error(format!(
                    "The script worker exited unexpectedly (code {code})"
                ))));
            }
            _ => {}
        }
        None
    }

    fn call(&mut self, call: Waiting) {
        let refused = if self.outcome.call_count >= MAX_CALLS {
            Some((format!("A script may make at most {MAX_CALLS} tool calls"), "CALL_LIMIT"))
        } else {
            self.outcome.call_count += 1;
            let too_deep = call.name == TOOL_NAME && self.script.depth + 1 > MAX_DEPTH;
            too_deep.then(|| {
                (format!("{TOOL_NAME} can nest at most {MAX_DEPTH} levels deep"), "DEPTH_LIMIT")
            })
        };
        match refused {
            Some(refused) => self.reply(&call, Err(refused)),
            None => {
                self.waiting.push_back(call);
                self.start_waiting();
            }
        }
    }

    fn start_waiting(&mut self) {
        while self.running.len() < MAX_IN_FLIGHT {
            let Some(call) = self.waiting.pop_front() else { return };
            let call_id = uuid::Uuid::new_v4().to_string();
            let parameters = match &call.args {
                args @ (Json::Obj(_) | Json::Arr(_)) => args.clone(),
                _ => Json::Obj(Vec::new()),
            };
            self.event("tool-start", &call_id, &call.name, "parameters", parameters);
            self.open.push((call_id.clone(), call.name.clone()));
            let work = self.invoke(&call, &call_id);
            self.running.spawn(async move {
                let result = work.await?;
                Some(Ended { call, call_id, result })
            });
        }
    }

    /// The work of a call; `None` when the script ended first.
    fn invoke(&self, call: &Waiting, call_id: &str) -> Task<Option<Result<ToolAnswer, Failure>>> {
        let stop = self.stop.clone();
        if call.name != TOOL_NAME {
            let answer = self.host.call(call_id, &call.name, &call.args);
            return Box::pin(async move {
                tokio::select! {
                    answer = answer => Some(answer.map_err(|message| (message, "TOOL_ERROR"))),
                    () = stop.cancelled() => None,
                }
            });
        }
        let refuse = |message: &str| {
            let refused = Err((message.to_owned(), "TOOL_ERROR"));
            Box::pin(async move { Some(refused) }) as Task<_>
        };
        if !self.script.allow_nested {
            return refuse("run_tool_script is denied by the script nesting policy");
        }
        let Some(code) = call.args.get("code").and_then(Json::as_str) else {
            return refuse("run_tool_script needs a `code` string");
        };
        let nested = Script {
            code: code.to_owned(),
            call_id: call_id.to_owned(),
            depth: self.script.depth + 1,
            state: None,
            require_json_result: false,
            ..self.script.clone()
        };
        let host = Arc::clone(&self.host);
        Box::pin(async move {
            // Ends by itself when `stop` is cancelled, and shows its own calls
            // as aborted.
            let outcome = run(nested, host, &stop).await;
            if stop.is_cancelled() {
                return None;
            }
            Some(match &outcome.result {
                Ok(_) => Ok(ToolAnswer { text: outcome.payload().stringify(), images: 0 }),
                Err(error) => {
                    let message = error.get("message").and_then(Json::as_str);
                    Err((message.unwrap_or("Nested script failed").to_owned(), "TOOL_ERROR"))
                }
            })
        })
    }

    fn ended(&mut self, ended: Result<Option<Ended>, tokio::task::JoinError>) {
        if let Ok(Some(Ended { call, call_id, result })) = ended {
            self.open.retain(|(id, _)| *id != call_id);
            match &result {
                Ok(answer) => {
                    self.event("tool-complete", &call_id, &call.name, "result", text(&answer.text));
                }
                Err((message, _)) => {
                    self.event("tool-failed", &call_id, &call.name, "error", text(message));
                }
            }
            self.reply(&call, result);
        }
        self.start_waiting();
    }

    /// Records a call's end and tells the script.
    fn reply(&mut self, call: &Waiting, result: Result<ToolAnswer, Failure>) {
        let ok = result.is_ok();
        let (record, answer) = match result {
            Ok(answer) => {
                let images = (answer.images > 0)
                    .then(|| ("images".to_owned(), Json::Num(answer.images.into())));
                (images, ("text", text(answer.text)))
            }
            Err(failed) => {
                (Some(("error".to_owned(), text(&failed.0))), ("error", failure(&failed)))
            }
        };
        let mut entries =
            vec![("name".to_owned(), text(&call.name)), ("ok".to_owned(), Json::Bool(ok))];
        entries.extend(record);
        self.outcome.calls.push(Json::Obj(entries));
        let line = object([
            ("type", text("result")),
            ("id", call.id.clone()),
            ("ok", Json::Bool(ok)),
            answer,
        ]);
        self.child.write_line(line.stringify() + "\n");
    }

    fn event(&self, kind: &str, id: &str, tool: &str, key: &str, value: Json) {
        self.host.event(object([
            ("type", text(kind)),
            ("toolCallId", text(id)),
            ("toolName", text(tool)),
            ("parentToolCallId", text(&self.script.call_id)),
            (key, value),
        ]));
    }

    async fn finish(mut self) -> Outcome {
        self.child.dispose();
        self.stop.cancel();
        while self.running.join_next().await.is_some() {}
        for (id, tool) in std::mem::take(&mut self.open) {
            self.event("tool-failed", &id, &tool, "error", text("aborted"));
        }
        self.outcome
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct NoTools;

    impl ToolHost for NoTools {
        fn call(&self, _: &str, _: &str, _: &Json) -> ToolCall {
            Box::pin(async { Err("no tools".to_owned()) })
        }
        fn event(&self, _: Json) {}
    }

    #[tokio::test]
    async fn a_missing_node_is_named() {
        let script = Script {
            code: "return 1;".into(),
            engine: Engine::Node(Node { command: "coc-no-such-node".into(), env: Vec::new() }),
            tools: Vec::new(),
            call_id: String::new(),
            depth: 1,
            state: None,
            require_json_result: false,
            allow_nested: true,
        };
        let outcome = run(script, Arc::new(NoTools), &CancellationToken::new()).await;
        let error = outcome.result.unwrap_err();
        assert_eq!(
            error.get("message").and_then(Json::as_str),
            Some("run_tool_script needs Node.js to run scripts, and it could not be started (spawn coc-no-such-node ENOENT). Install Node.js and try again.")
        );
    }
}
