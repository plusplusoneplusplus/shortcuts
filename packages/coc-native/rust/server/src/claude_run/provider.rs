//! Claude as a [`Provider`] of the chat turns the queue runs here: it prepares
//! the CLI ([`super::prepare`]), starts the turn in [`Runs`] and answers what
//! Node answers for its own turns: the permission question (the
//! dangerous-command guard) and the tool inventory. The reply goes into the
//! chat's live turn as it streams ([`crate::turn_writes`]).
//!
//! Node is asked one thing, `claude-cli`: where the Claude Code CLI it
//! installed is, and the settings that go with it.
//! A sandbox in WSL has its CLI in the distribution ([`crate::wsl_agent`]).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use coc_native_core::agent_rules;
use coc_native_core::claude::options::is_screened_shell_tool;
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::ralph::json::Js;
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio::task::{AbortHandle, JoinHandle};
use tokio::time::timeout;

use super::prepare::{self, content, ready, Asker, Cli, Host, Ready};
use super::turn::Command;
use super::{Handle, Runs};
use crate::agent_git;
use crate::chat_turns::{
    CompactError, Compaction, Event, Links, Prepared, Provider, Reply, Rewind, Steer,
};
use crate::claude_turns::lock;
use crate::one_shot::{Question, Reply as Answer};
use crate::rpc::{self, Upstream};
use crate::turn_guard::Guard;
use crate::turn_writes;
use crate::wsl_agent::{host_images, WslAgent, WslAgents};

/// Runs prepared chat turns on the Claude Code CLI.
#[derive(Clone)]
pub struct ClaudeProvider {
    runs: Runs,
    node: Upstream,
    wsl: WslAgents,
    /// The processes of stopped turns that still end, by chat.
    endings: Arc<Mutex<HashMap<String, JoinHandle<()>>>>,
}

/// The run of a chat's turn in [`Runs`], for the operations on it
/// (`stopTasks` ends the background tasks of a finished reply).
pub fn chat_run(process_id: &str) -> String {
    format!("chat:{process_id}")
}

/// Stops the turn when nobody follows it any more.
pub(super) struct StopOnDrop(pub Handle);

impl Drop for StopOnDrop {
    fn drop(&mut self) {
        self.0.stop.send_replace(true);
    }
}

/// Permission questions still waiting for the user; dropped with the turn.
#[derive(Default)]
struct Questions(HashMap<u64, AbortHandle>);

impl Questions {
    fn cancel(&mut self, id: u64) {
        if let Some(question) = self.0.remove(&id) {
            question.abort();
        }
    }
}

impl Drop for Questions {
    fn drop(&mut self) {
        for question in self.0.values() {
            question.abort();
        }
    }
}

/// The CLI's `can_use_tool`, asked in ask mode with the guard on: shell calls
/// go through the guard, and nothing else is allowed.
async fn permission(guard: &Guard, payload: &Value) -> Value {
    let tool = payload["toolName"].as_str().unwrap_or_default();
    let refused = if is_screened_shell_tool(tool) {
        let command = payload["input"]["command"].as_str().unwrap_or_default();
        guard.check(command).await.err()
    } else {
        Some(format!(
            "{tool} is not permitted in ask mode. Ask the user to switch to autopilot if this \
             tool is required."
        ))
    };
    match refused {
        None => json!({ "behavior": "allow" }),
        Some(message) => json!({ "behavior": "deny", "message": message }),
    }
}

/// The session's tools, from the CLI's `init` frame when it sent one.
fn inventory(frame: Option<&str>, turn: &Prepared) -> Result<Value, String> {
    let now = Js::str(iso_from_millis(now_millis()));
    let answer = match frame.and_then(Js::parse) {
        Some(frame) => {
            let names = turn.tools.iter().flat_map(|tools| &tools.names);
            let coc = names.map(|name| Js::obj(vec![("name", Js::str(name))])).collect();
            agent_rules::run(
                "inventory.claude",
                &Js::obj(vec![
                    ("tools", frame.prop("tools")),
                    ("mcpServers", frame.prop("mcp_servers")),
                    ("cocTools", Js::Arr(coc)),
                    ("capturedAt", now),
                ]),
            )
        }
        None => agent_rules::run(
            "inventory.unavailable",
            &Js::obj(vec![("provider", Js::str("claude")), ("capturedAt", now)]),
        ),
    }?;
    Ok(parsed(&answer.to_json()))
}

fn parsed(text: &str) -> Value {
    serde_json::from_str(text).unwrap_or(Value::Null)
}

impl ClaudeProvider {
    pub(crate) fn new(runs: Runs, node: Upstream, wsl: WslAgents) -> Self {
        Self { runs, node, wsl, endings: Arc::default() }
    }

    /// The CLI to run in `folder`, as Node says, and what runs it in WSL.
    pub(super) async fn cli(&self, folder: &str) -> Result<(Cli, Option<Arc<WslAgent>>), String> {
        let cli = rpc::query_and_wait(&self.node, "claude-cli", &json!({}))
            .await
            .map_err(|error| format!("The Node server did not say where Claude is: {error}"))?;
        let mut cli: Cli = serde_json::from_value(cli)
            .map_err(|error| format!("The Node server did not say where Claude is: {error}"))?;
        if let Some(error) = cli.error.take() {
            return Err(error);
        }
        Ok((cli, self.wsl.find("claude", folder).await?))
    }

    async fn prepare(&self, turn: &Prepared) -> Result<Ready, String> {
        let (cli, wsl) = self.cli(&turn.settings.working_directory).await?;
        let reply = turn_writes::Reply::of(&turn.ask.turn.process_id, self.runs.chats.as_ref())?;
        let mut turn = turn.clone();
        let chats = self.runs.chats.clone();
        tokio::task::spawn_blocking(move || {
            let settings = &mut turn.settings;
            settings.attachments = host_images(&settings.working_directory, &settings.attachments)?;
            let mut host = Host::this();
            if let Some(chats) = chats.filter(|_| wsl.is_none()) {
                host.add(agent_git::env_of(&chats));
            }
            ready(&turn, &cli, &host, wsl, Some(reply))
        })
        .await
        .map_err(|error| error.to_string())?
    }

    /// One try at the turn. `true` when the CLI ended without taking the
    /// prompt: nothing ran, so it can be sent again.
    async fn attempt(&self, turn: &Prepared, links: &mut Links) -> (Reply, bool) {
        let resumed = turn.settings.session_id.clone();
        let failed = |error: String| {
            (Reply { error: Some(error), session_id: resumed.clone(), ..Reply::default() }, false)
        };
        let prepared = tokio::select! {
            biased;
            () = links.cancel.cancelled() => return failed("Request aborted".to_owned()),
            prepared = self.prepare(turn) => prepared,
        };
        let Ready { request, model } = match prepared {
            Ok(ready) => ready,
            Err(error) => return failed(error),
        };
        let session_id = request.session_id.clone();
        let (handle, lines) = match self.runs.start(chat_run(&turn.ask.turn.process_id), request) {
            Ok(started) => started,
            Err(error) => return failed(error.message),
        };
        let follow = Follow {
            turn,
            links,
            handle: StopOnDrop(handle),
            questions: Questions::default(),
            reply: Reply { session_id: Some(session_id), model, ..Reply::default() },
        };
        let ending = follow.handle.0.ending.clone();
        let end = follow.run(lines).await;
        if let Some(ending) = lock(&ending).take() {
            lock(&self.endings).insert(turn.ask.turn.process_id.clone(), ending);
        }
        end
    }
}

#[async_trait]
impl Provider for ClaudeProvider {
    async fn run(&self, turn: &Prepared, mut links: Links) -> Reply {
        let (reply, again) = self.attempt(turn, &mut links).await;
        if !again || links.cancel.is_cancelled() {
            return reply;
        }
        eprintln!(
            "[coc-server] Claude ended the turn without taking the prompt; sending it once more"
        );
        self.attempt(turn, &mut links).await.0
    }

    async fn compact(&self, compaction: &Compaction) -> Result<Js, CompactError> {
        // Its CLI would go on with the whole history.
        self.runs.close_live(None, Some(&compaction.session_id));
        self.compact_session(compaction).await
    }

    async fn rewind(&self, rewind: &Rewind) -> Result<Option<String>, CompactError> {
        self.runs.close_live(None, Some(&rewind.session_id));
        let (cli, _) = self.cli(&rewind.working_directory).await?;
        let rewind = rewind.clone();
        let fork = tokio::task::spawn_blocking(move || {
            prepare::rewind(&rewind.session_id, &rewind.event_id, &cli, &Host::this())
        });
        Ok(Some(fork.await.map_err(|error| error.to_string())??))
    }

    async fn answer(&self, question: Question, _codex_base_url: &str) -> Result<Answer, String> {
        let (cli, _) = self.cli("").await?;
        let limit = question.limit;
        let asker = Asker::Turns(&cli);
        let answer = timeout(limit, self.runs.ask_with(&asker, &question)).await;
        let late = |_| Err(format!("Request timed out after {}ms", limit.as_millis()));
        answer.unwrap_or_else(late)
    }

    async fn work_ended(&self, chat: &str) {
        let ending = lock(&self.endings).remove(chat);
        if let Some(ending) = ending {
            let _ = ending.await;
        }
    }

    async fn leave(&self, chat: &str) {
        self.runs.close_live(Some(chat), None);
    }

    async fn leave_many(&self, chats: &[&str]) {
        let wanted: std::collections::HashSet<&str> = chats.iter().copied().collect();
        for key in self.runs.warm_keys() {
            if wanted.contains(key.as_str()) {
                self.runs.close_live(Some(&key), None);
            }
        }
    }

    async fn stop(&self) {
        self.runs.close_live(None, None);
        self.runs.stop_in_wsl().await;
    }
}

/// A started turn, followed to its end.
struct Follow<'a> {
    turn: &'a Prepared,
    links: &'a mut Links,
    handle: StopOnDrop,
    questions: Questions,
    /// The reply so far.
    reply: Reply,
}

impl Follow<'_> {
    async fn run(mut self, mut lines: mpsc::UnboundedReceiver<Value>) -> (Reply, bool) {
        let (mut stopped, mut steers) = (false, true);
        loop {
            tokio::select! {
                biased;
                () = self.links.cancel.cancelled(), if !stopped => {
                    stopped = true;
                    self.handle.0.stop.send_replace(true);
                }
                steer = self.links.steers.recv(), if steers => match steer {
                    Some(steer) => self.steer(steer).await,
                    None => steers = false,
                },
                line = lines.recv() => {
                    let Some(line) = line else {
                        self.reply.error.get_or_insert("Claude ended without a result".into());
                        return (self.reply, false);
                    };
                    if line["kind"] == "done" {
                        return self.done(&line);
                    }
                    self.line(&line);
                }
            }
        }
    }

    async fn steer(&self, steer: Steer) {
        let Steer { text, attachments, taken } = steer;
        let content = tokio::task::spawn_blocking(move || content(&text, &attachments)).await;
        let sent = match content {
            Ok(content) => {
                self.handle.0.commands.send(Command::Steer { content, answer: taken }).map_err(
                    |unsent| match unsent.0 {
                        Command::Steer { answer, .. } | Command::StopTasks { answer } => answer,
                    },
                )
            }
            Err(_) => Err(taken),
        };
        if let Err(taken) = sent {
            let _ = taken.send(false);
        }
    }

    fn event(&self, event: Event) {
        let _ = self.links.events.send(event);
    }

    fn line(&mut self, line: &Value) {
        let text = |key: &str| line[key].as_str().unwrap_or_default();
        match text("kind") {
            // The CLI is up: the chat's session is the one it was given.
            "account" => {
                self.event(Event::Session(self.reply.session_id.clone().unwrap_or_default()))
            }
            "sessionId" => {
                self.reply.session_id = Some(text("text").to_owned());
                self.event(Event::Session(text("text").to_owned()));
            }
            "chunk" => self.reply.text.push_str(text("text")),
            "usage" => self.event(Event::Usage(line["usage"].clone())),
            "backgroundTasks" => self.event(Event::BackgroundTasks(parsed(text("json")))),
            "compaction" => self.event(Event::Compaction(parsed(text("json")))),
            "ask" => self.ask(line),
            "cancelAsk" => self.questions.cancel(line["id"].as_u64().unwrap_or_default()),
            "log" if matches!(text("level"), "warn" | "error") => {
                eprintln!("[coc-server] {} {}", text("message"), line["fields"]);
            }
            _ => {}
        }
    }

    fn ask(&mut self, line: &Value) {
        let id = line["id"].as_u64().unwrap_or_default();
        let payload = parsed(line["payload"].as_str().unwrap_or_default());
        let out = Arc::clone(&self.handle.0.out);
        if line["type"] == "permission" {
            let guard = self.links.guard.clone();
            let question = tokio::spawn(async move {
                out.answer(id, Ok(permission(&guard, &payload).await));
            });
            self.questions.0.insert(id, question.abort_handle());
            return;
        }
        match inventory(payload["frame"].as_str(), self.turn) {
            Ok(inventory) => {
                self.event(Event::Tools(inventory));
                out.answer(id, Ok(Value::Null));
            }
            Err(error) => out.answer(id, Err(error)),
        }
    }

    fn done(mut self, line: &Value) -> (Reply, bool) {
        let result = &line["result"];
        let text = |key: &str| result[key].as_str().map(str::to_owned);
        if result["success"] == true {
            self.reply.text = text("response").unwrap_or_default();
            self.reply.usage = text("tokenUsage").map(|usage| parsed(&usage));
            self.reply.user_message_event_id = text("userMessageEventId");
        } else {
            self.reply.error = Some(text("error").unwrap_or_default());
        }
        (self.reply, line["retry"] == true)
    }
}
