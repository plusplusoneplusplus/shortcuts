//! Copilot as a chat turn's [`Provider`]: a prepared turn on a CLI of
//! coc-server's own ([`crate::copilot_clis`]), with the questions the CLI asks
//! answered here. What Node's `RequestRunner`, `runCopilotTurnInServer` and
//! `registerCopilotCocTools` (`packages/coc/src/agents`) do around a turn.

use std::path::PathBuf;
use std::sync::Arc;

use async_trait::async_trait;
use coc_native_core::agent_rules;
use coc_native_core::codex::items::COC_LLM_TOOLS_MCP_SERVER_NAME;
use coc_native_core::dreams::iso_from_millis;
use coc_native_core::ralph::json::Js;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinSet;
use tokio::time::Instant;

use crate::agent_git;
use crate::chat_database::ChatDatabase;
use crate::chat_turns::{
    send_options, CocTools, CompactError, Compaction, Event, Links, McpTokens, Prepared, Provider,
    Reply, Rewind, Steer,
};
use crate::copilot_clis::{CliLease, CliRequest, CopilotClis};
use crate::copilot_request::{self, cli_request, run_request};
use crate::copilot_run::{Run, Shared, Writes};
use crate::copilot_turns::Conn;
use crate::one_shot::{OneShots, Question, Reply as Answer, STUCK};
use crate::turn_guard::Guard;
use crate::turn_writes::TurnWrites;
use crate::wsl_agent::{copilot_files, host_images, WslAgent, WslAgents};

/// The server of Microsoft Teams, which CoC signs in to itself (Node's
/// `TEAMS_NATIVE_MCP_NAME`).
const TEAMS_SERVER: &str = "Microsoft Teams";
/// How long a call of a CoC tool may take: the longest a Node timer runs. One
/// that asks the user waits for the answer.
const TOOL_CALL_TIMEOUT_MS: u32 = i32::MAX as u32;

/// Runs chat turns on Copilot.
#[derive(Clone)]
pub struct CopilotProvider {
    clis: CopilotClis,
    chats: ChatDatabase,
    home: PathBuf,
    shared: Shared,
    questions: OneShots,
    wsl: WslAgents,
}

/// CoC's tools as the CLI takes them.
fn coc_tools(tools: &CocTools) -> copilot_request::CocTools {
    let server = json!({
        "type": "http",
        "url": tools.url,
        "headers": { "Authorization": format!("Bearer {}", tools.token) },
        "tools": ["*"],
        "timeout": TOOL_CALL_TIMEOUT_MS,
    });
    copilot_request::CocTools {
        servers: Js::obj(vec![(COC_LLM_TOOLS_MCP_SERVER_NAME, Js::from_value(&server))]),
        excluded_tools: tools.overrides.iter().map(|name| format!("builtin:{name}")).collect(),
    }
}

/// The servers of `servers` CoC signs in to, by name with their address.
fn managed_servers(servers: &Js) -> Js {
    let teams = servers.prop(TEAMS_SERVER);
    let url = teams.prop("url");
    let remote = ["http", "sse"].into_iter().any(|kind| teams.prop("type") == Js::str(kind));
    let managed = remote && matches!(url, Js::Str(_));
    Js::obj(if managed { vec![(TEAMS_SERVER, url)] } else { Vec::new() })
}

/// Node's `BackgroundTasksInfo`. Without `shells` the turn waits for the
/// agent's own background work; with them it has ended and they still run.
fn background_tasks(shells: Option<&Value>) -> Value {
    let mut info = json!({
        "backgroundAgents": [],
        "backgroundShells": shells.unwrap_or(&json!([])),
        "backgroundTotalActive": shells.and_then(Value::as_array).map_or(0, Vec::len),
        "backgroundWaitingForDrain": shells.is_none(),
    });
    if shells.is_some() {
        info["afterTurn"] = true.into();
    }
    info
}

/// A field of a line that holds JSON text.
fn parsed(line: &Value, key: &str) -> Value {
    line[key].as_str().and_then(|text| serde_json::from_str(text).ok()).unwrap_or_default()
}

/// `result` is the JSON text of a run's result.
fn reply(result: &str) -> Reply {
    let result = Js::parse(result).unwrap_or(Js::Undef);
    let text = |key: &str| match result.prop(key) {
        Js::Str(text) => Some(text),
        _ => None,
    };
    let failed = || text("error").unwrap_or_else(|| "Copilot did not answer".into());
    let usage = result.prop("tokenUsage").stringify();
    Reply {
        error: (result.prop("success") != Js::Bool(true)).then(failed),
        text: text("response").unwrap_or_default(),
        session_id: text("sessionId"),
        model: text("effectiveModel"),
        usage: usage
            .and_then(|usage| serde_json::from_str(&usage).ok())
            .filter(|usage: &Value| !usage.is_null()),
        user_message_event_id: text("userMessageEventId"),
        tool_calls: match result.prop("toolCalls") {
            Js::Arr(calls) => Some(calls.iter().map(stored).collect()),
            _ => None,
        },
    }
}

/// A run's record of a tool call with its times as the chat stores them.
fn stored(call: &Js) -> Js {
    fn iso(record: &mut Js, key: &str) {
        if let Js::Num(millis) = record.prop(key) {
            record.set(key, Js::Str(iso_from_millis(millis as i64)));
        }
    }
    let mut call = call.clone();
    iso(&mut call, "startTime");
    iso(&mut call, "endTime");
    for key in ["permissionRequest", "permissionResult"] {
        let mut record = call.prop(key);
        if record.truthy() {
            iso(&mut record, "timestamp");
            call.set(key, record);
        }
    }
    call
}

/// What answers the questions of a run.
#[derive(Clone)]
struct Answers {
    approve: bool,
    guard: Guard,
    mcp_tokens: Arc<dyn McpTokens>,
    events: mpsc::UnboundedSender<Event>,
}

impl Answers {
    async fn answer(&self, kind: &str, payload: Value) -> Result<Js, String> {
        let request = &payload["request"];
        match kind {
            "permission" => {
                if request["kind"] == "shell" {
                    let command = request["fullCommandText"].as_str().unwrap_or_default();
                    if let Err(feedback) = self.guard.check(command).await {
                        let refused = json!({ "kind": "reject", "feedback": feedback });
                        return Ok(Js::from_value(&refused));
                    }
                }
                let kind = if self.approve { "approve-once" } else { "reject" };
                Ok(Js::obj(vec![("kind", Js::str(kind))]))
            }
            "mcpAuth" => self.mcp_tokens.answer(request).await.map(|token| Js::from_value(&token)),
            "inventory" => {
                let _ = self.events.send(Event::Tools(payload));
                Ok(Js::Undef)
            }
            _ => Err(format!("CoC does not answer {kind} questions of Copilot")),
        }
    }
}

async fn steer(run: &Arc<Run>, steer: Steer, wsl: Option<&WslAgent>) {
    let mut message = json!({ "prompt": steer.text });
    if !steer.attachments.is_empty() {
        let attachments = Value::Array(steer.attachments);
        message["attachments"] = match wsl {
            Some(wsl) => wsl.to_linux(&attachments),
            None => attachments,
        };
    }
    let taken = run.steer(&Js::from_value(&message)).await;
    let _ = steer.taken.send(taken);
}

/// `request` with this computer's paths and MCP servers as the CLI in WSL uses
/// them.
fn move_to_wsl(request: &mut Js, wsl: &WslAgent) -> Result<(), String> {
    let value = |request: &Js, key: &str| {
        request
            .get(key)
            .filter(|value| **value != Js::Undef)
            .and_then(|value| serde_json::from_str::<Value>(&value.stringify()?).ok())
    };
    let paths = [
        "workingDirectory",
        "additionalDirectories",
        "readOnlyDirectories",
        "skillDirectories",
        "pluginDirectories",
        "attachments",
        "cocHome",
    ];
    for key in paths {
        if let Some(paths) = value(request, key) {
            request.set(key, Js::from_value(&wsl.to_linux(&paths)));
        }
    }
    if let Some(servers) = value(request, "mcpServers") {
        request.set("mcpServers", Js::from_value(&wsl.mcp_servers(&servers)?));
    }
    let message = wsl.with_note(value(request, "systemMessage").as_ref());
    request.set("systemMessage", Js::from_value(&message));
    request.set("cwd", Js::str(wsl.cwd()));
    request.set("tempDir", Js::str("/tmp"));
    request.set("inWsl", Js::Bool(true));
    Ok(())
}

/// Ask `method` with `params` about `session` on `conn`. What the CLI asks
/// meanwhile is refused: nobody follows the session.
async fn on_session(
    conn: &Conn,
    session: &str,
    method: &'static str,
    params: Vec<(&str, Js)>,
) -> Result<Js, String> {
    let call = |method: &'static str, params: Js| async move {
        let answer = conn.call(method, &params.stringify().unwrap_or_default()).await?;
        Ok::<Js, String>(Js::parse(&answer).unwrap_or(Js::Undef))
    };
    let id = || ("sessionId", Js::str(session));
    let resume = vec![
        id(),
        ("config", Js::obj(Vec::new())),
        ("requestPermission", Js::Bool(true)),
        ("requestUserInput", Js::Bool(false)),
    ];
    let resume = agent_rules::run("copilot.sessionParams", &Js::obj(resume))?;
    let resumed = call("session.resume", resume).await?.prop("sessionId");
    if resumed != Js::str(session) {
        return Err("Copilot did not go on with the chat's session.".to_owned());
    }
    let answer = call(method, Js::obj(vec![id()]).spread(params)).await;
    if let Err(error) = call("session.detach", Js::obj(vec![id()])).await {
        eprintln!("[coc-server] Copilot did not let go of a session: {error}");
    }
    answer
}

/// Shorten the session's history on `conn`.
async fn compact(conn: &Conn, compaction: &Compaction) -> Result<Js, String> {
    let instructions = Js::opt_str(compaction.instructions.as_deref());
    let params = vec![("customInstructions", instructions)];
    let session = &compaction.session_id;
    let answer = on_session(conn, session, "session.history.compact", params).await?;
    agent_rules::run("copilot.compactResult", &Js::obj(vec![("answer", answer)]))
}

impl CopilotProvider {
    pub fn new(clis: CopilotClis, chats: ChatDatabase, home: PathBuf, wsl: WslAgents) -> Self {
        let (shared, questions) = (Shared::default(), OneShots::default());
        Self { clis, chats, home, shared, questions, wsl }
    }

    /// A CLI in `folder` for one job alone.
    async fn cli_in(&self, folder: &str) -> Result<CliLease, String> {
        let wsl = self.wsl.find("copilot", folder).await?;
        let working_directory = Some(folder.to_owned());
        self.clis.acquire(&CliRequest { working_directory, wsl, ..CliRequest::default() }).await
    }

    /// The turn's request, and the CLI it asks for.
    fn request(
        &self,
        turn: &Prepared,
        wsl: Option<Arc<WslAgent>>,
    ) -> Result<(Js, CliRequest), String> {
        let mut settings = turn.settings.clone();
        // A CLI in WSL opens any file of this computer.
        let files = if wsl.is_some() { host_images } else { copilot_files };
        settings.attachments = files(&settings.working_directory, &settings.attachments)?;
        let options = Value::Object(send_options(&turn.ask, &settings, &turn.prompt));
        let options = Js::from_value(&options);
        let tools = turn.tools.as_ref().map(coc_tools);
        let mut request = run_request(&options, tools.as_ref(), &self.home);
        for want in ["Chunks", "Usage", "ToolInventory", "BackgroundTasks"] {
            request.set(&format!("wants{want}"), Js::Bool(true));
        }
        request.set("wantsOauthNotice", Js::Bool(turn.settings.sign_ins));
        let managed = managed_servers(&request.prop("mcpServers"));
        if !managed.spread_entries().is_empty() {
            request.set("wantsMcpAuth", Js::Bool(true));
            request.set("managedMcpAuthServers", managed);
        }
        let mut cli = cli_request(&request);
        match &wsl {
            Some(wsl) => move_to_wsl(&mut request, wsl)?,
            None => {
                let own = std::mem::take(&mut cli.env);
                cli.env.extend(agent_git::env_of(&self.chats));
                cli.env.extend(own);
            }
        }
        cli.wsl = wsl;
        Ok((request, cli))
    }

    /// The turn's end, from a run's lines.
    async fn follow(
        run: &Arc<Run>,
        lines: &mut mpsc::UnboundedReceiver<Vec<Value>>,
        links: Links,
        approve: bool,
        wsl: Option<Arc<WslAgent>>,
    ) -> Option<Reply> {
        let Links { events, mut steers, cancel, guard, mcp_tokens } = links;
        let answers = Answers { approve, guard, mcp_tokens, events: events.clone() };
        let mut stopped = false;
        let mut steerable = true;
        // Questions still open when the turn ends are dropped with this.
        let mut tasks = JoinSet::new();
        loop {
            let batch = tokio::select! {
                batch = lines.recv() => batch?,
                () = cancel.cancelled(), if !stopped => {
                    stopped = true;
                    run.cancel();
                    continue;
                }
                message = steers.recv(), if steerable => {
                    match message {
                        Some(message) => {
                            let (run, wsl) = (Arc::clone(run), wsl.clone());
                            // Not one of `tasks`: the CLI may take the message and end
                            // the turn at once, and its answer must still be heard.
                            tokio::spawn(async move { steer(&run, message, wsl.as_deref()).await });
                        }
                        None => steerable = false,
                    }
                    continue;
                }
            };
            for line in batch {
                let event = match line["kind"].as_str().unwrap_or_default() {
                    "session" => {
                        Event::Session(line["sessionId"].as_str().unwrap_or_default().into())
                    }
                    "usage" => Event::Usage(parsed(&line, "usage")),
                    "compaction" => Event::Compaction(parsed(&line, "event")),
                    "backgroundTasks" => {
                        let shells = parsed(&line, "shells");
                        Event::BackgroundTasks(background_tasks(
                            Some(&shells).filter(|shells| shells.is_array()),
                        ))
                    }
                    "oauth" => Event::SignIn(parsed(&line, "event")),
                    "ask" => {
                        let (run, answers) = (Arc::clone(run), answers.clone());
                        tasks.spawn(async move {
                            let kind = line["type"].as_str().unwrap_or_default();
                            let answer = answers.answer(kind, parsed(&line, "payload")).await;
                            run.answer(line["id"].as_u64().unwrap_or_default(), answer);
                        });
                        continue;
                    }
                    "log" => {
                        if line["level"] == "warn" || line["level"] == "error" {
                            eprintln!("[coc-server] Copilot: {}", line["message"]);
                        }
                        continue;
                    }
                    "done" => return Some(reply(line["result"].as_str().unwrap_or_default())),
                    _ => continue,
                };
                let _ = events.send(event);
            }
        }
    }
}

#[async_trait]
impl Provider for CopilotProvider {
    async fn run(&self, turn: &Prepared, links: Links) -> Reply {
        let failed = |error: String| Reply {
            error: Some(error),
            session_id: turn.settings.session_id.clone(),
            model: turn.settings.model.clone(),
            ..Reply::default()
        };
        let database = match TurnWrites::database(&self.chats) {
            Ok(database) => database,
            Err(message) => return failed(message),
        };
        let live = self.chats.live_turns().begin(&turn.ask.turn.process_id);
        let wsl = match self.wsl.find("copilot", &turn.settings.working_directory).await {
            Ok(wsl) => wsl,
            Err(message) => return failed(message),
        };
        let (request, asked) = match self.request(turn, wsl.clone()) {
            Ok(request) => request,
            Err(message) => return failed(message),
        };
        let cli = match self.clis.acquire(&asked).await {
            Ok(cli) => cli,
            // A CLI that cannot start cannot resume either.
            Err(message) if turn.settings.strict_resume && turn.settings.session_id.is_some() => {
                return failed(format!("Session resume failed: {message}"));
            }
            Err(message) => return failed(format!("Copilot SDK error: {message}")),
        };
        let writes = Writes { live: Arc::clone(&live), database };
        let (run, mut lines) = copilot_request::start(&cli, &self.shared, request, Some(writes));
        let cancel = links.cancel.clone();
        let approve = turn.settings.approve_permissions;
        let reply = Self::follow(&run, &mut lines, links, approve, wsl).await;
        let mut reply =
            reply.unwrap_or_else(|| failed("Copilot SDK error: the turn ended early".into()));
        if reply.error.is_some() && reply.text.is_empty() {
            if let Js::Str(text) = live.live().prop("content") {
                reply.text = text;
            }
        }
        cli.release(reply.error.is_none() && !cancel.is_cancelled()).await;
        reply
    }

    async fn compact(&self, compaction: &Compaction) -> Result<Js, CompactError> {
        // The chat's own CLI if it still runs, else one for this alone.
        let cli = match self.clis.parked(&compaction.chat) {
            Some(cli) => cli,
            None => self.cli_in(&compaction.working_directory).await?,
        };
        let compacted = compact(cli.conn(), compaction).await;
        cli.release(compacted.is_ok()).await;
        Ok(compacted?)
    }

    async fn rewind(&self, rewind: &Rewind) -> Result<Option<String>, CompactError> {
        // Its CLI would go on with the whole history.
        self.leave(&rewind.chat).await;
        let cli = self.cli_in(&rewind.working_directory).await?;
        let params = vec![("eventId", Js::str(&*rewind.event_id))];
        let session = &rewind.session_id;
        let done = on_session(cli.conn(), session, "session.history.truncate", params).await;
        cli.release(false).await;
        done?;
        Ok(None)
    }

    async fn answer(&self, question: Question, _codex_base_url: &str) -> Result<Answer, String> {
        let limit = question.limit;
        let cli = self.clis.acquire(&CliRequest::default()).await?;
        let questions = self.questions.clone();
        let (mut told, asked) = oneshot::channel();
        // On its own, so that the CLI is released also when nobody waits any more.
        tokio::spawn(async move {
            // The turn ends by the limit itself, in Node's words.
            let deadline = Instant::now() + limit + STUCK;
            let answer = tokio::select! {
                answer = questions.ask_copilot(cli.conn(), &question, Js::Undef, deadline) => answer,
                () = told.closed() => None,
            };
            let _ = told.send(answer);
            cli.release(false).await;
        });
        let late = || format!("Request timed out after {}ms", limit.as_millis());
        asked.await.ok().flatten().ok_or_else(late)?
    }

    async fn leave(&self, chat: &str) {
        self.clis.evict(chat).await;
    }

    async fn leave_many(&self, chats: &[&str]) {
        let wanted: std::collections::HashSet<&str> = chats.iter().copied().collect();
        for key in self.clis.warm_keys() {
            if wanted.contains(key.as_str()) {
                self.clis.evict(&key).await;
            }
        }
    }

    async fn stop(&self) {
        self.clis.stop().await;
    }
}

#[cfg(test)]
mod tests;
