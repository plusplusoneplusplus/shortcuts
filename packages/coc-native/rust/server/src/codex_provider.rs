//! Codex as a chat turn's [`Provider`]: a prepared turn on a `codex
//! app-server` of coc-server's own ([`clients`]), with the commands Codex asks
//! about screened here. What Node's `CodexSDKService.sendMessage` /
//! `runTurn` (coc's `agents/codex-sdk-service.ts`) do around a turn:
//!
//! - The thread starts, or resumes the chat's session; its options are
//!   `planCodexThread`'s (model normalized, effort, folder, no approvals and a
//!   full-access sandbox), with `untrusted` approvals while the
//!   dangerous-command guard is on, so Codex asks before a command.
//! - The input is the prompt with the system message in front, and the
//!   attached images Codex reads ([`turn_input`]).
//! - CoC's tools are the `coc_llm_tools` MCP server in the thread config, on
//!   top of the chat's own `codexThreadConfig`; the effective skills folder is
//!   offered as a skill root.
//! - A chat's process stays warm for its next turn ([`clients`], the bounded
//!   idle lifetime of Node's warm registry, `COC_WARM_CLIENT_TTL_MS`); a turn
//!   with its own environment variables gets a process of its own, stopped
//!   with it.
//! - With `codex.baseUrl` set, the process sends its requests to that proxy,
//!   and a turn fails when the proxy does not answer. A changed address gives
//!   the chat a new process.
//! - The turn runs on `codex_turns`' loop ([`start_turn`]): text and tool
//!   events go into the chat's live turn, the idle and wall-clock timers stop
//!   it with Node's messages, a stop interrupts it (`Request aborted`), a
//!   message steers it (`turn/steer`).
//! - CoC gives a thread's result, a project's answer or another message of its
//!   own only after the turn. So while the agent only waits in `wait_agent`,
//!   with none of its own sub-agents running, a message of the server's own
//!   that waits in the chat, or comes, steers [`END_TURN`] in once per wait
//!   (`Waiting`): the wait ends, then the turn, then the message has its turn.
//! - Every command Codex asks about is screened layer by layer
//!   ([`Guard::check_wrapped`]); without the guard all are declined, as Node's
//!   client does without a handler.
//! - Usage and compactions come from the thread's rollout
//!   (`~/.codex/sessions`, `COC_CODEX_SESSIONS_DIR`): read every
//!   [`USAGE_POLL`] during the turn, and once more at its end.
//! - A compaction (`compactSession`) resumes the thread in a process of its
//!   own; the chat's parked one ends first. The rollout says what it freed.
//! - A chat of a sandbox in WSL has its process there ([`crate::wsl_agent`]),
//!   on this computer's Codex config and sessions.
//!
//! Not here yet (the turn fails with a message that says so): a Codex found
//! only as `node codex.js` (the native binary of `@openai/codex` is looked for
//! from CoC's Node entry up).

pub mod clients;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use coc_base::claude_proxy::codex_args;
use coc_native_core::agent_rules;
use coc_native_core::agent_rules::models::context_window;
use coc_native_core::agent_turn::TurnTimersConfig;
use coc_native_core::codex::client::{ThreadOptions, ABORTED, ASKING_POLICY};
use coc_native_core::codex::compaction_watch::{CompactionWatch, WatchedCompaction};
use coc_native_core::codex::items::COC_LLM_TOOLS_MCP_SERVER_NAME;
use coc_native_core::codex::options::{turn_input, APPROVAL_POLICY, SANDBOX_MODE};
use coc_native_core::codex::service::normalize_model;
use coc_native_core::codex::{rollout, rpc, CodexAppServerSpawnOptions};
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::ralph::json::Js;
use coc_native_core::skills::effective::find_effective_skills_folder;
use serde_json::{json, Map, Value};
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinSet;

use crate::chat_database::ChatDatabase;
use crate::chat_delivery::has_server_message;
use crate::chat_turns::{
    CocTools, CompactError, Compaction, Event, Links, Prepared, Provider, Reply, Settings, Steer,
};
use crate::codex_turns::{start_turn, Out, TurnHandle, TurnStart};
use crate::one_shot::{OneShots, Question, Reply as Answer};
use crate::proxy_check::{self, Problem};
use crate::turn_guard::Guard;
use crate::turn_writes;
use crate::wsl_agent::{host_folder, host_images, WslAgent, WslAgents};

use clients::{CodexClients, Lease};

/// How often the rollout is read during a turn (Node's
/// `MID_TURN_TOKEN_USAGE_INTERVAL_MS`).
pub const USAGE_POLL: Duration = Duration::from_millis(3000);
/// How long a call of a CoC tool may take (Node's `CODEX_LLM_TOOLS_TIMEOUT_SEC`).
const TOOL_TIMEOUT_SEC: u64 = 31_536_000;
/// What a turn that only waits is told when a message of the server's own
/// waits for it. The message itself comes after the turn, as always.
pub const END_TURN: &str =
    "A message for this chat has arrived (a thread result, a project answer \
     or another message from CoC). CoC delivers it when you end your turn. End your turn now.";
/// The switch, for messages.
const SWITCH: &str = "COC_TURN_OWNER_CODEX=server";
/// Variables a provider's process never gets: the owner switches are this
/// server's and Node's alone.
const SWITCH_PREFIXES: [&str; 3] = ["COC_STORE_OWNER_", "COC_SERVICE_OWNER_", "COC_TURN_OWNER_"];

/// What Codex processes start with.
#[derive(Clone, Debug)]
pub struct CodexLaunch {
    /// Where the search for `node_modules/@openai` starts and walks up from:
    /// the real folder of CoC's Node entry.
    pub start_dir: PathBuf,
    /// A program to start instead of the installed Codex (tests).
    pub program: Option<(String, Vec<String>)>,
    pub home: PathBuf,
    /// The environment the processes get.
    pub env: HashMap<String, String>,
}

impl CodexLaunch {
    /// For this process, with CoC's Node entry at `entry`.
    pub fn for_process(entry: &Path) -> Option<Self> {
        let env = std::env::vars_os()
            .filter_map(|(key, value)| Some((key.into_string().ok()?, value.into_string().ok()?)))
            .collect();
        Some(Self {
            start_dir: coc_base::paths::real_entry(entry).parent()?.to_owned(),
            program: None,
            home: coc_base::paths::home_dir()?,
            env,
        })
    }

    fn var(&self, name: &str) -> Option<&str> {
        self.env.get(name).map(String::as_str).filter(|value| !value.is_empty())
    }

    /// A number setting: a missing, empty or bad value is `default`.
    fn number(&self, name: &str, default: f64) -> f64 {
        let value = self.var(name).and_then(|value| value.trim().parse::<f64>().ok());
        value.filter(|n| n.is_finite() && *n >= 0.0).map_or(default, f64::floor)
    }

    /// Where Codex keeps its threads' rollouts.
    fn sessions_root(&self) -> PathBuf {
        match self.var("COC_CODEX_SESSIONS_DIR") {
            Some(dir) => PathBuf::from(dir),
            None => self.home.join(".codex").join("sessions"),
        }
    }

    /// How the process starts, with `extra` added to its environment and its
    /// requests sent to the proxy at `base_url`, if any; in a distribution
    /// with `wsl`.
    fn spawn(
        &self,
        base_url: &str,
        extra: Option<&Map<String, Value>>,
        wsl: Option<&WslAgent>,
    ) -> Result<CodexAppServerSpawnOptions, String> {
        let mut env: Vec<(String, String)> = self
            .env
            .iter()
            .filter(|(key, _)| {
                !SWITCH_PREFIXES.iter().any(|prefix| key.starts_with(prefix))
                    && !key.ends_with("_RUST_FRONT")
            })
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
        for (key, value) in extra.into_iter().flatten() {
            let value = match value {
                Value::String(text) => text.clone(),
                other => other.to_string(),
            };
            env.retain(|(name, _)| name != key);
            env.push((key.clone(), value));
        }
        env.sort();
        let (command, mut prefix_args) = match (wsl, &self.program) {
            (Some(wsl), _) => {
                let launch = wsl.launch(&[], env.iter().map(|(name, value)| (name, value)))?;
                env = launch.env;
                (launch.command, launch.args)
            }
            (None, Some(program)) => program.clone(),
            (None, None) => {
                (find_codex(&self.start_dir)?.to_string_lossy().into_owned(), Vec::new())
            }
        };
        prefix_args.extend(codex_args(base_url));
        Ok(CodexAppServerSpawnOptions { command, prefix_args, env: Some(env) })
    }
}

/// The native Codex binary of `@openai/codex` for this platform, in `start`
/// or a folder above it (coc's `resolveCodexExecutablePath`). A packaged
/// desktop app has its programs in `app.asar.unpacked`.
pub(crate) fn find_codex(start: &Path) -> Result<PathBuf, String> {
    let (triple, package) = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "x86_64") => ("x86_64-apple-darwin", "codex-darwin-x64"),
        ("macos", "aarch64") => ("aarch64-apple-darwin", "codex-darwin-arm64"),
        ("windows", "x86_64") => ("x86_64-pc-windows-msvc", "codex-win32-x64"),
        ("windows", "aarch64") => ("aarch64-pc-windows-msvc", "codex-win32-arm64"),
        ("linux", "x86_64") => ("x86_64-unknown-linux-musl", "codex-linux-x64"),
        ("linux", "aarch64") => ("aarch64-unknown-linux-musl", "codex-linux-arm64"),
        _ => return Err(format!("Codex has no native binary for this platform ({SWITCH})")),
    };
    let exe = if cfg!(windows) { "codex.exe" } else { "codex" };
    let start: PathBuf = start
        .iter()
        .map(|part| if part == "app.asar" { "app.asar.unpacked".as_ref() } else { part })
        .collect();
    let packages = ["node_modules/@openai", "node_modules/@openai/codex/node_modules/@openai"];
    let found = start.ancestors().find_map(|dir| {
        packages.iter().find_map(|folder| {
            let vendor = dir.join(folder).join(package).join("vendor").join(triple);
            [vendor.join("bin").join(exe), vendor.join("codex").join(exe)]
                .into_iter()
                .find(|candidate| candidate.is_file())
        })
    });
    found.ok_or_else(|| {
        format!(
            "Codex CLI not found: install @openai/codex with its native package for this platform ({SWITCH})"
        )
    })
}

/// Runs chat turns on Codex.
#[derive(Clone)]
pub struct CodexProvider {
    launch: Arc<CodexLaunch>,
    clients: CodexClients,
    chats: ChatDatabase,
    questions: OneShots,
    wsl: WslAgents,
}

/// The thread config of CoC's tools (Node's `threadConfig`).
fn tools_config(tools: &CocTools) -> Value {
    let mut names = tools.names.clone();
    names.sort();
    names.dedup();
    json!({
        COC_LLM_TOOLS_MCP_SERVER_NAME: {
            "url": tools.url,
            "http_headers": { "Authorization": format!("Bearer {}", tools.token) },
            "tool_timeout_sec": TOOL_TIMEOUT_SEC,
            "enabled_tools": names,
        }
    })
}

/// The thread config the turn's threads load with, as JSON text.
fn thread_config(
    settings: &Settings,
    tools: Option<&CocTools>,
    wsl: Option<&WslAgent>,
) -> Result<Option<String>, String> {
    let mut config = match &settings.codex_thread_config {
        Some(Value::Object(config)) if !config.is_empty() => config.clone(),
        _ => Map::new(),
    };
    if let Some(tools) = tools.filter(|tools| !tools.names.is_empty()) {
        let servers = tools_config(tools);
        let servers = wsl.map_or(Ok(servers.clone()), |wsl| wsl.mcp_servers(&servers))?;
        config.insert("mcp_servers".into(), servers);
    }
    Ok((!config.is_empty()).then(|| Value::Object(config).to_string()))
}

/// Node's `buildCodexInput`: text, or text and images.
fn input(
    prompt: &str,
    system_message: Option<&str>,
    attachments: &[Value],
    wsl: Option<&WslAgent>,
) -> String {
    let files: Vec<String> = attachments
        .iter()
        .filter(|attachment| attachment["type"] == "file")
        .filter_map(|attachment| attachment["path"].as_str().map(str::to_owned))
        .collect();
    let turn = turn_input(prompt, system_message, &files);
    if turn.image_paths.is_empty() {
        return Value::String(turn.text).to_string();
    }
    let mut parts = Vec::new();
    if !turn.text.is_empty() {
        parts.push(json!({ "type": "text", "text": turn.text }));
    }
    for path in turn.image_paths {
        let path = wsl.map_or_else(|| path.clone(), |wsl| wsl.path(&path));
        parts.push(json!({ "type": "local_image", "path": path }));
    }
    Value::Array(parts).to_string()
}

/// A number as JavaScript writes it: no `.0` on a whole one.
fn number(value: f64) -> Value {
    match value.fract() == 0.0 && value.abs() < 9e15 {
        true => (value as i64).into(),
        false => value.into(),
    }
}

/// Node's `ProviderCompactionEvent` for a compaction in the rollout.
fn compaction_event(found: &WatchedCompaction) -> Value {
    let mut event = json!({
        "id": format!("codex-compaction-{}", found.offset),
        "phase": "completed",
        "trigger": "threshold",
        "execution": "blocking",
    });
    if let Some(before) = found.tokens_before {
        event["tokensBefore"] = number(before);
    }
    if let Some(after) = found.tokens_after {
        event["tokensAfter"] = number(after);
    }
    event
}

/// What a turn keeps of its thread's rollout.
struct Rollout {
    root: PathBuf,
    thread: Option<String>,
    path: Option<PathBuf>,
    compactions: CompactionWatch,
}

impl Rollout {
    fn locate(&mut self) -> Option<PathBuf> {
        let thread = self.thread.as_deref()?;
        let found = rollout::locate(thread, &self.root, self.path.as_deref());
        if found.is_some() {
            self.path.clone_from(&found);
        }
        found
    }

    /// Compactions since the last scan, as events.
    fn scan(&mut self) -> Vec<Event> {
        let path = if self.compactions.needs_rollout() { self.locate() } else { None };
        let found = self.compactions.scan(path.as_deref());
        found.iter().map(|found| Event::Compaction(compaction_event(found))).collect()
    }

    /// The context meter now (Node's `readMidTurnCodexContextUsage`).
    fn usage(&mut self) -> Option<(f64, Option<f64>)> {
        let thread = self.thread.clone()?;
        let (usage, path) = rollout::read_context_usage(&thread, &self.root, self.path.as_deref())?;
        self.path = Some(path);
        Some((usage.current_tokens, usage.token_limit))
    }
}

/// Run `work` on `rollout` off the async threads.
async fn with_rollout<T: Send + 'static>(
    rollout: &mut Option<Rollout>,
    work: impl FnOnce(&mut Rollout) -> T + Send + 'static,
) -> Option<T> {
    let mut taken = rollout.take()?;
    let (back, value) = tokio::task::spawn_blocking(move || {
        let value = work(&mut taken);
        (taken, value)
    })
    .await
    .ok()?;
    *rollout = Some(back);
    Some(value)
}

/// How a turn's outputs ended.
enum End {
    Done { response: String, token_usage: Option<String> },
    Failed(String),
}

/// One turn on its client, followed to its end.
struct Turn<'a> {
    handle: TurnHandle,
    lease: &'a Lease,
    wsl: Option<Arc<WslAgent>>,
    events: mpsc::UnboundedSender<Event>,
    guard: Guard,
    thread: Option<String>,
    rollout: Option<Rollout>,
    tools_told: bool,
    chats: ChatDatabase,
    chat: String,
    waiting: Waiting,
}

/// What the agent of a turn waits for, from the turn's items: its `wait_agent`
/// call that runs, if any, and Codex's own sub-agents that run.
#[derive(Default)]
struct Waiting {
    /// A running wait for no agents named (`collaboration/wait_agent`).
    wait: bool,
    /// By thread id. One whose end the turn does not see counts as running.
    agents: HashSet<String>,
    /// [`END_TURN`] went in during this wait.
    told: bool,
}

impl Waiting {
    /// Take in one app-server event (exec JSON text); whether it changed
    /// what the agent waits for.
    fn see(&mut self, event: &str) -> bool {
        if !event.contains("collabAgentToolCall") && !event.contains("subAgentActivity") {
            return false;
        }
        let Ok(event) = serde_json::from_str::<Value>(event) else { return false };
        let item = &event["item"];
        let started = match event["type"].as_str() {
            Some("item.started") => true,
            Some("item.completed") => false,
            _ => return false,
        };
        let agent = item["agentThreadId"].as_str().map(str::to_owned);
        let named = || {
            let ids = item["receiverThreadIds"].as_array().into_iter().flatten();
            ids.filter_map(Value::as_str).map(str::to_owned).collect::<Vec<_>>()
        };
        match (item["type"].as_str(), item["tool"].as_str(), item["kind"].as_str()) {
            // A wait for agents it names waits for its own: it is left alone.
            (Some("collabAgentToolCall"), Some("wait"), _) => {
                let wait = started && named().is_empty();
                if wait != self.wait {
                    (self.wait, self.told) = (wait, false);
                }
                true
            }
            (Some("collabAgentToolCall"), Some("spawnAgent"), _) if !started => {
                self.agents.extend(named());
                true
            }
            (Some("subAgentActivity"), _, Some("started" | "interacted")) if !started => {
                self.agents.extend(agent);
                true
            }
            (Some("subAgentActivity"), _, Some("completed" | "interrupted")) if !started => {
                agent.is_some_and(|agent| self.agents.remove(&agent))
            }
            _ => false,
        }
    }

    /// Whether the agent only waits, for nothing of its own, and was not told
    /// to end its turn in this wait yet.
    fn only_waits(&self) -> bool {
        self.wait && self.agents.is_empty() && !self.told
    }
}

impl Turn<'_> {
    async fn follow(&mut self, outputs: &mut mpsc::Receiver<Out>, links: Links) -> End {
        let Links { mut steers, cancel, .. } = links;
        let mut server_messages = self.chats.server_messages();
        let mut listening = true;
        let (answers, mut answered) = mpsc::unbounded_channel::<(u64, bool)>();
        let mut usage =
            tokio::time::interval_at(tokio::time::Instant::now() + USAGE_POLL, USAGE_POLL);
        let (mut stopped, mut steerable) = (false, true);
        // Questions still open when the turn ends are dropped with this.
        let mut tasks = JoinSet::new();
        loop {
            let out = tokio::select! {
                out = outputs.recv() => out,
                () = cancel.cancelled(), if !stopped => {
                    stopped = true;
                    self.handle.stop();
                    continue;
                }
                message = steers.recv(), if steerable => {
                    match message {
                        Some(message) => {
                            let (client, thread) = (self.lease.client(), self.thread.clone());
                            // Not one of `tasks`: Codex may take the message and end
                            // the turn at once, and its answer must still be heard.
                            tokio::spawn(steer(client, thread, message, self.wsl.clone()));
                        }
                        None => steerable = false,
                    }
                    continue;
                }
                Some((approval, allow)) = answered.recv() => {
                    self.handle.answer(approval, allow);
                    continue;
                }
                heard = server_messages.recv(), if listening => {
                    match heard {
                        Ok(chat) if chat != self.chat => {}
                        Err(RecvError::Closed) => listening = false,
                        // One that was missed may be this chat's.
                        Ok(_) | Err(RecvError::Lagged(_)) => self.end_wait().await,
                    }
                    continue;
                }
                _ = usage.tick() => {
                    self.poll().await;
                    continue;
                }
            };
            let Some(out) = out else {
                return End::Failed("Codex turn in coc-server ended without an outcome".into());
            };
            match out {
                Out::SessionId(id) => {
                    if self.thread.is_none() {
                        self.thread = Some(id.clone());
                        if let Some(rollout) = &mut self.rollout {
                            rollout.thread = Some(id.clone());
                        }
                        let _ = self.events.send(Event::Session(id));
                    }
                }
                Out::Inventory if !self.tools_told => {
                    self.tools_told = true;
                    let args = Js::obj(vec![
                        ("provider", Js::str("codex")),
                        ("capturedAt", Js::str(iso_from_millis(now_millis()))),
                    ]);
                    if let Ok(inventory) = agent_rules::run("inventory.unavailable", &args) {
                        let inventory =
                            serde_json::from_str(&inventory.stringify().unwrap_or_default());
                        let _ = self.events.send(Event::Tools(inventory.unwrap_or_default()));
                    }
                }
                Out::Approval(request) => {
                    let request: Value = serde_json::from_str(&request).unwrap_or_default();
                    let Some(approval) = request["approvalId"].as_u64() else { continue };
                    let command = request["command"].as_str().unwrap_or_default().to_owned();
                    let (guard, answers) = (self.guard.clone(), answers.clone());
                    tasks.spawn(async move {
                        // Without the guard nobody answers: every command is
                        // declined, as Node's client does without a handler.
                        let allow = guard.enabled && guard.check_wrapped(&command).await.is_ok();
                        let _ = answers.send((approval, allow));
                    });
                }
                Out::Done { response, token_usage, .. } => {
                    // A turn that completed after it was stopped is still a stop.
                    if stopped {
                        return End::Failed(ABORTED.into());
                    }
                    return End::Done { response, token_usage };
                }
                Out::Error { message, .. } => return End::Failed(message),
                Out::Event { event, .. } => {
                    if self.waiting.see(&event) {
                        self.end_wait().await;
                    }
                }
                Out::Inventory | Out::Chunk(_) | Out::Tool(_) | Out::Ping => {}
            }
        }
    }

    /// The one check, when the agent's wait changes or a message of the
    /// server's own comes: if the agent only waits and such a message waits in
    /// the chat, tell it to end its turn, once per wait. A turn that does not
    /// take it has ended anyway, and the message has its turn as usual.
    async fn end_wait(&mut self) {
        if !self.waiting.only_waits() || !has_server_message(&self.chats, &self.chat).await {
            return;
        }
        self.waiting.told = true;
        let (client, thread) = (self.lease.client(), self.thread.clone());
        let (taken, _) = oneshot::channel();
        let message = Steer { text: END_TURN.into(), attachments: Vec::new(), taken };
        // As a user's message: Codex may end the turn at once.
        tokio::spawn(steer(client, thread, message, self.wsl.clone()));
    }

    /// The rollout's usage and compactions so far.
    async fn poll(&mut self) {
        let read =
            with_rollout(&mut self.rollout, |rollout| (rollout.usage(), rollout.scan())).await;
        let Some((usage, compactions)) = read else { return };
        if let Some((current, limit)) = usage {
            let mut usage = json!({ "currentTokens": number(current) });
            if let Some(limit) = limit {
                usage["tokenLimit"] = number(limit);
            }
            let _ = self.events.send(Event::Usage(usage));
        }
        for event in compactions {
            let _ = self.events.send(event);
        }
    }
}

/// Steer the running turn of `thread`; not taken before the thread exists.
async fn steer(
    client: Arc<coc_native_core::codex::client::CodexClient>,
    thread: Option<String>,
    steer: Steer,
    wsl: Option<Arc<WslAgent>>,
) {
    let taken = match thread {
        Some(thread) => {
            let input = input(&steer.text, None, &steer.attachments, wsl.as_deref());
            client.steer(thread, input).await.unwrap_or(false)
        }
        None => false,
    };
    let _ = steer.taken.send(taken);
}

impl CodexProvider {
    pub fn new(launch: CodexLaunch, chats: ChatDatabase, wsl: WslAgents) -> Self {
        let ttl = launch.number("COC_WARM_CLIENT_TTL_MS", clients::DEFAULT_TTL_MS);
        let pinned = launch.number("COC_PINNED_WARM_MAX", clients::DEFAULT_PINNED_MAX);
        Self {
            launch: Arc::new(launch),
            clients: CodexClients::new(ttl, pinned, chats.warmth().clone()),
            chats,
            questions: OneShots::default(),
            wsl,
        }
    }

    /// The warm processes (tests).
    pub fn clients(&self) -> &CodexClients {
        &self.clients
    }

    async fn turn(&self, turn: &Prepared, links: Links) -> Reply {
        let settings = &turn.settings;
        let failed = |error: String| Reply {
            error: Some(error),
            session_id: settings.session_id.clone(),
            model: normalize_model(settings.model.as_deref()),
            ..Reply::default()
        };
        if !settings.read_only_directories.is_empty() {
            return failed(
                "Codex cannot enforce mixed read-only and read-write Project members. Switch to Copilot or Claude."
                    .into(),
            );
        }
        let wsl = match self.wsl.find("codex", &settings.working_directory).await {
            Ok(wsl) => wsl,
            Err(message) => return failed(message),
        };
        let (cwd, attachments) = match host_folder(&settings.working_directory).and_then(|cwd| {
            Ok((cwd, host_images(&settings.working_directory, &settings.attachments)?))
        }) {
            Ok((cwd, attachments)) => (Some(cwd).filter(|cwd| !cwd.is_empty()), attachments),
            Err(message) => return failed(message),
        };
        let reply = match turn_writes::Reply::of(&turn.ask.turn.process_id, Some(&self.chats)) {
            Ok(reply) => reply,
            Err(message) => return failed(message),
        };
        let proxy = settings.codex_base_url.as_str();
        if !proxy.is_empty() {
            if let Err(problem) = proxy_check::check(proxy).await.map_err(Problem::into_text) {
                return failed(problem);
            }
        }
        let env = settings.environment_variables.as_ref().filter(|env| !env.is_empty());
        let spawn = match self.launch.spawn(proxy, env, wsl.as_deref()) {
            Ok(spawn) => spawn,
            Err(message) => return failed(message),
        };
        let model = normalize_model(settings.model.as_deref());
        // A turn with its own environment gets a process of its own.
        let warm =
            (settings.keep_warm && env.is_none()).then_some(turn.ask.turn.process_id.as_str());
        let config = match thread_config(settings, turn.tools.as_ref(), wsl.as_deref()) {
            Ok(config) => config,
            Err(message) => return failed(message),
        };
        let acquired = self.clients.acquire(warm, settings.pin_warm, &spawn, wsl.clone());
        let lease = match acquired.await {
            Ok(lease) => lease,
            Err(message) => return failed(message),
        };
        let client = lease.client();
        client.set_thread_config(config);
        let skills = find_effective_skills_folder(&turn.prompt.skill_directories);
        // As Codex opens them.
        let path = |path: String| wsl.as_ref().map_or(path.clone(), |wsl| wsl.path(&path));
        client.set_skill_roots(skills.map(|folder| vec![path(folder.root)]).unwrap_or_default());

        let guard = links.guard.clone();
        let options = ThreadOptions {
            model: model.clone(),
            working_directory: cwd.clone().map(path),
            sandbox_mode: Some(SANDBOX_MODE.into()),
            approval_policy: Some(
                if guard.enabled { ASKING_POLICY } else { APPROVAL_POLICY }.into(),
            ),
            reasoning_effort: settings.reasoning_effort.clone().filter(|effort| !effort.is_empty()),
            base_instructions: None,
            ephemeral: false,
        };
        let message = turn.prompt.system_message.as_ref();
        let noted = wsl.as_ref().map(|wsl| wsl.with_note(message));
        let system = noted.as_ref().or(message).and_then(|message| message["content"].as_str());
        let session = settings.session_id.clone().filter(|id| !id.is_empty());
        let mut rollout = Some(Rollout {
            root: self.launch.sessions_root(),
            thread: session.clone(),
            path: None,
            compactions: CompactionWatch::default(),
        });
        let resumed = session.is_some();
        with_rollout(&mut rollout, move |rollout| {
            let path = rollout.locate();
            rollout.compactions.begin(path.as_deref(), resumed);
        })
        .await;
        let start = TurnStart {
            spawn,
            thread_id: session.clone(),
            options,
            input: input(&turn.prompt.prompt, system, &attachments, wsl.as_deref()),
            context_window: model.as_ref().and_then(|model| {
                match context_window(&Js::str(model)) {
                    Js::Num(size) => Some(size),
                    _ => None,
                }
            }),
            timers: TurnTimersConfig {
                timeout_ms: settings.timeout_ms,
                idle_ms: settings.idle_timeout_ms,
                grace_ms: 0.0,
            },
            diff_directory: cwd,
            reply: Some(reply),
        };
        let (handle, mut outputs) = match start_turn(&client, start).await {
            Ok(started) => started,
            Err(message) => {
                lease.release(false).await;
                return failed(message);
            }
        };
        let cancel = links.cancel.clone();
        let mut run = Turn {
            handle,
            lease: &lease,
            wsl,
            events: links.events.clone(),
            guard,
            thread: session.clone(),
            rollout,
            tools_told: false,
            chats: self.chats.clone(),
            chat: turn.ask.turn.process_id.clone(),
            waiting: Waiting::default(),
        };
        let end = run.follow(&mut outputs, links).await;
        // The written reply has settled once the outputs end.
        while outputs.recv().await.is_some() {}
        let thread = run.thread.clone();
        let answered = matches!(end, End::Done { .. });
        let mut reply = match end {
            End::Done { response, token_usage } => {
                // The rollout's last word on usage and compactions.
                let mut rollout = run.rollout.take();
                let read = with_rollout(&mut rollout, |rollout| {
                    let compactions = rollout.scan();
                    let usage = rollout.usage();
                    let model = rollout.locate().and_then(|path| rollout::read_model(&path));
                    (compactions, usage, model)
                })
                .await;
                let (compactions, context, rollout_model) = read.unwrap_or_default();
                for event in compactions {
                    let _ = run.events.send(event);
                }
                let usage =
                    token_usage.and_then(|usage| serde_json::from_str::<Value>(&usage).ok());
                let usage = match (usage, context) {
                    (Some(usage), Some((current, limit))) => {
                        Some(turn_usage(usage, current, limit))
                    }
                    (usage, _) => usage,
                };
                Reply {
                    error: None,
                    text: response,
                    session_id: thread.clone(),
                    model: model.clone().or(rollout_model),
                    usage,
                    user_message_event_id: None,
                    // The live turn has them, as the tool events wrote them.
                    tool_calls: None,
                }
            }
            End::Failed(message) => Reply { session_id: session.or(thread), ..failed(message) },
        };
        if reply.error.is_some() {
            // What streamed before it failed.
            if let Some(live) = self.chats.live_turns().get(&turn.ask.turn.process_id) {
                if let Js::Str(text) = live.live().prop("content") {
                    reply.text = text;
                }
            }
        }
        lease.release(answered && !cancel.is_cancelled()).await;
        reply
    }
}

/// Node's `codexTurnUsage`: the rollout's occupancy and window in the usage.
fn turn_usage(usage: Value, current: f64, limit: Option<f64>) -> Value {
    let mut context = json!({ "currentTokens": number(current) });
    if let Some(limit) = limit {
        context["tokenLimit"] = number(limit);
    }
    let args =
        Js::obj(vec![("usage", Js::from_value(&usage)), ("context", Js::from_value(&context))]);
    match agent_rules::run("codex.turnUsage", &args) {
        Ok(next) => serde_json::from_str(&next.stringify().unwrap_or_default()).unwrap_or(usage),
        Err(_) => usage,
    }
}

#[async_trait]
impl Provider for CodexProvider {
    async fn run(&self, turn: &Prepared, links: Links) -> Reply {
        self.turn(turn, links).await
    }

    async fn answer(&self, question: Question, codex_base_url: &str) -> Result<Answer, String> {
        let spawn = self.launch.spawn(codex_base_url, question.environment.as_ref(), None)?;
        // The answer keeps to the limit itself, and stops the turn past it.
        self.questions.ask_codex(spawn, codex_base_url, &question).await
    }

    async fn compact(&self, compaction: &Compaction) -> Result<Js, CompactError> {
        let proxy = compaction.codex_base_url.as_str();
        if !proxy.is_empty() {
            proxy_check::check(proxy).await.map_err(Problem::into_text)?;
        }
        let wsl = self.wsl.find("codex", &compaction.working_directory).await?;
        let spawn = self.launch.spawn(proxy, None, wsl.as_deref())?;
        // A process of its own resumes the thread, which the chat's own one,
        // while it still has it, would not allow. Codex takes no instructions.
        self.clients.evict(&compaction.chat).await;
        let (root, thread) = (self.launch.sessions_root(), compaction.session_id.clone());
        let done = tokio::task::spawn_blocking(move || {
            // Codex tells what was freed in the rollout; its totals only stand
            // in for a rollout that does not say.
            let mark = rollout::locate(&thread, &root, None).and_then(|path| {
                let tokens = rollout::read_tail_usage(&path).map(|usage| usage.current_tokens);
                rollout::size(&path).map(|offset| (path, offset, tokens))
            });
            let done = rpc::compact_thread(&spawn, &thread)?;
            let tokens = |tokens: Option<f64>| tokens.map_or(Js::Undef, Js::Num);
            let freed = mark.and_then(|(path, offset, before)| {
                let last = rollout::scan_compactions(&path, offset).compactions.pop()?;
                Some(Js::obj(vec![
                    ("before", tokens(last.tokens_before.or(before))),
                    ("after", tokens(last.tokens_after)),
                ]))
            });
            let totals = vec![
                ("firstTotal", tokens(done.first_total)),
                ("latestTotal", tokens(done.latest_total)),
            ];
            Ok((freed.unwrap_or(Js::Undef), Js::obj(totals)))
        });
        let done: Result<_, rpc::CompactError> = done.await.map_err(|error| error.to_string())?;
        let (rollout, done) = done.map_err(|error| match error {
            rpc::CompactError::Unsupported => CompactError::Unsupported,
            rpc::CompactError::Failed(message) => CompactError::Failed(message),
        })?;
        let args = Js::obj(vec![("rollout", rollout), ("done", done)]);
        Ok(agent_rules::run("codex.compactResult", &args)?)
    }

    async fn leave(&self, chat: &str) {
        self.clients.evict(chat).await;
    }

    async fn leave_many(&self, chats: &[&str]) {
        let wanted: std::collections::HashSet<&str> = chats.iter().copied().collect();
        for key in self.clients.warm_keys() {
            if wanted.contains(key.as_str()) {
                self.clients.evict(&key).await;
            }
        }
    }

    async fn stop(&self) {
        self.clients.stop().await;
    }
}

#[cfg(test)]
mod tests;
