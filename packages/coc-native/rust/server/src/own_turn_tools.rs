//! The tools of a chat turn when no Node server runs (`own_answers`): what
//! coc's `server/executors` puts together for a turn that runs here
//! (`openTurnTools`, `chat-tool-builder.ts`, and the executors of the chats
//! with tools of their own). [`crate::turn_tools`] asks for them,
//! [`crate::agent_tools`] serves them.
//!
//! `tests/fixtures/own_turn_tools.json` holds what Node offers for a number of
//! turns. Coc's `front-turn-tools-golden.test.ts` writes and checks it, and
//! `tests/own_turn_tools.rs` compares this module with it.
//!
//! The messages between chats and what the chats of projects and sandboxes get
//! more are in [`crate::own_projects`] and [`crate::own_messages`], what
//! `create_pull_request` needs is in [`crate::own_pull_requests`].
//!
//! What canvas extensions bring to a turn, and what they may use of the chat's
//! tools themselves, is in [`extensions`], and what a tool script may call in
//! [`scripts`].
//!
//! A tool that the user has to approve and a dangerous command wait for the
//! answer on a card ([`crate::own_cards`]), and so does a `sensitive-input`
//! question of `ask_user`: the page gives the secret to the desktop app, and
//! the call gets the receipt. The value never comes here.
//!
//! Nothing a turn's end took away can be approved later: an unknown turn is
//! refused, and so is anything this module does not know.

pub(crate) mod extensions;
mod scripts;

use std::collections::HashMap;
use std::ffi::OsStr;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};

use coc_base::logging::hostname;
use coc_native_core::executors::tool_approval::{
    card_args, gated_tools, label, DENIED_MESSAGE, KUSTO_COMMAND_APPROVAL_REQUIRED_MESSAGE,
    KUSTO_COMMAND_TOOL, UNATTENDED_DENIED_MESSAGE,
};
use coc_native_core::executors::tool_preferences::{self, web_search_guidance_suffix, Addon};
use coc_native_core::executors::turn_context::{
    ADD_DIFF_COMMENT_GUIDANCE, APP_PREVIEW_GUIDANCE, OPEN_PAGE_GUIDANCE,
};
use coc_native_core::git::{run_git, GitCommandOptions};
use coc_native_core::llm_tool_registry::default_disabled;
use coc_native_core::llm_tools::definitions::definition;
use coc_native_core::messaging::job_ledger::is_job_origin;
use coc_native_core::preferences::Val;
use coc_native_core::processes::chat_rules::automation_source;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::project_access;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::sqlite::Database;
use coc_native_core::storage_snapshot::layout::repo_data_path;
use coc_native_core::store::process_index::next_turn_index;
use coc_native_core::store::process_ops::{
    get_conversation_turns_json, get_process_head_json, get_workspaces_json,
};
use coc_native_core::tool_script::TOOL_NAME;
use coc_native_core::workspace_id::compute_workspace_id;
use futures_util::future::BoxFuture;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::agent_git::comparable;
use crate::agent_tools::questions::{list, post, rule};
use crate::agent_tools::tool_result;
use crate::canvas_extensions::TOOLS as CANVAS_TOOLS;
use crate::chat_database::ChatDatabase;
use crate::chat_messages::values::string;
use crate::decisions;
use crate::own_cards::{Cards, Settle, SECRET_REFUSED};
use crate::own_changes::OwnChanges;
use crate::own_projects::{Place, Projects};
use crate::own_providers::OwnProviders;
use crate::own_pull_requests::PullRequests;
use crate::own_sandboxes::OwnSandboxes;
use crate::question_relay::{Origin, Request};
use crate::services::extension_service::tool_policy;
use crate::services::queue_rows::QUEUE_PREFIX;
use crate::services::Registry;
use crate::stores::Stores;
use crate::turn_end::to_value;
use crate::turn_guard::{Approvals, Decision};
use crate::turn_prompt::Kind;

/// `browserGuidance` of coc's `server-browser-runtime.ts`.
const SERVER_BROWSER: &str = "the browser on this machine. It opens only pages this machine serves, such as http://localhost:3000.";
const FIRST_PARENT_TIMEOUT_MS: u64 = 5_000;

/// The turns that run, by the name `turn_tools` gave them.
pub struct OwnTurnTools {
    stores: Stores,
    data_dir: String,
    /// This server's, as other servers know it.
    identity: String,
    /// Tells this process's browsers from those of earlier ones.
    browsers: String,
    turns: Mutex<HashMap<String, Turn>>,
    /// The Node that runs the tool scripts; none where `script_engine` does.
    node: OnceLock<Option<String>>,
    pub(crate) cards: Cards,
    pub(crate) projects: Projects,
    pull_requests: PullRequests,
    /// The tools each chat approved for its session.
    approved: Approvals,
}

/// What a turn's calls are answered from.
#[derive(Clone)]
pub struct Turn {
    pub chat: String,
    pub workspace: Option<String>,
    pub place: Place,
    /// The message it answers, by the name a chat app knows it by.
    pub relay: Option<String>,
    /// The tools the user has to approve.
    gated: Vec<String>,
    /// Somebody may answer: not in the chats with tools of their own, nor in a
    /// turn that a timer or trigger started.
    attended: bool,
    turn_index: i64,
    /// Its message, when its questions also go to the chat app that sent it: an
    /// agent that may write asks on the pages.
    asks: Option<String>,
    /// Where the chat app is that the chat's job came from.
    origin: Option<Origin>,
}

/// Stops the chat, if it is in that repo: the answer to `chats.cancel`.
pub type CancelChat<'a> =
    dyn Fn(String, Option<String>) -> BoxFuture<'a, Result<Js, String>> + Send + Sync + 'a;

/// A tool as it is offered: its name, and the ids the model may not choose.
pub type Offered = (&'static str, Value);

/// Tools the repo's settings turn off one by one, with what the prompt says of
/// them while one is left.
struct Part {
    tools: Vec<Offered>,
    says: String,
}

impl Part {
    fn silent(tools: Vec<Offered>) -> Self {
        Self { tools, says: String::new() }
    }
}

/// `request` of a `turn-tools` question, with what is known of its chat.
struct Asked<'a> {
    chat: &'a str,
    workspace: Option<&'a str>,
    folder: Option<&'a str>,
    place: &'a Place,
    relay: Option<&'a str>,
    /// Only a video of a page that shows no clicks forbids them.
    browser_input: bool,
    /// Whether the agent may change files.
    writes: bool,
    /// Codex runs scripts of its own.
    scripts: bool,
}

/// The tools of a turn, before it has a name.
struct Built {
    tools: Vec<Offered>,
    gated: Vec<String>,
    guidance: String,
    /// All the tools there are, not the few of a chat with its own.
    whole: bool,
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value[key].as_str().filter(|text| !text.is_empty())
}

impl OwnTurnTools {
    pub fn new(
        stores: Stores,
        (data_dir, identity): (String, String),
        changes: Arc<OwnChanges>,
        providers: Arc<OwnProviders>,
        served: Arc<OnceLock<Registry>>,
        sandboxes: Option<OwnSandboxes>,
    ) -> Self {
        Self {
            pull_requests: PullRequests::new(stores.clone(), sandboxes),
            cards: Cards::new(stores.chats.clone(), changes.clone()),
            projects: Projects {
                stores: stores.clone(),
                data_dir: data_dir.clone(),
                providers,
                changes,
                served,
            },
            stores,
            data_dir,
            identity,
            browsers: Uuid::new_v4().to_string(),
            turns: Mutex::default(),
            node: OnceLock::new(),
            approved: Approvals::default(),
        }
    }

    /// `node` runs the tool scripts, `script_engine` when there is none.
    pub fn runs_with(&self, node: Option<&OsStr>) {
        let _ = self.node.set(node.map(|node| node.to_string_lossy().into_owned()));
    }

    /// `turn-tools`: the turn's tools, or the `error` that stops it.
    pub async fn open(&self, body: &Value) -> Result<Value, String> {
        match self.build(&body["request"]).await {
            Ok((mut turn, standard, mut answer)) => {
                if let (true, true, Some(project)) =
                    (standard, turn.place.orchestrator, &turn.workspace)
                {
                    let carries = body["request"]["sessionCarriesHistory"] == true;
                    let digest = self.projects.digest(&turn.chat, project, carries).await;
                    answer["told"]["threadsDigest"] = json!(digest);
                }
                if let Err(error) = self.add_extensions(&turn, &mut answer).await {
                    return Ok(json!({ "error": error }));
                }
                let name = body["turn"].as_str().ok_or("the turn has no name")?;
                let folder = body["request"]["workingDirectory"].as_str().unwrap_or_default();
                if let Err(error) = self.add_scripts(name, folder, &mut turn, &mut answer).await {
                    return Ok(json!({ "error": error }));
                }
                self.turns().insert(name.to_owned(), turn);
                Ok(answer)
            }
            Err(error) => Ok(json!({ "error": error })),
        }
    }

    /// The server stops: no call waits for a card any more, and none is kept.
    pub async fn stopping(&self) {
        self.cards.end_all().await;
    }

    /// `turn-tools-ended`: the turn's open cards go away, and what waited for
    /// them is refused.
    pub async fn ended(&self, body: &Value) {
        let name = body["turn"].as_str().unwrap_or_default();
        let turn = self.turns().remove(name);
        if let Some(turn) = turn {
            self.cards.end(name, &turn.chat).await;
        }
        if let Some(clients) = &self.stores.mcp_client {
            clients.end(name).await;
        }
    }

    /// `turn-approval`: what the user says of a dangerous command.
    pub async fn approve_command(&self, body: &Value) -> Value {
        json!(self.ask(body, &body["request"]).await.as_str())
    }

    /// Waits for the user's answer to `request`. Only a yes is one.
    async fn ask(&self, body: &Value, request: &Value) -> Decision {
        let name = body["turn"].as_str().unwrap_or_default();
        let asked = {
            // Locked, so that the turn can't end between: its end takes the
            // cards there are.
            let turns = self.turns();
            let Some(turn) = turns.get(name).filter(|turn| turn.attended) else {
                return Decision::Deny;
            };
            self.cards.hold(name, &turn.chat, turn.turn_index, request)
        };
        match asked {
            Ok(card) => self.cards.answer(card).await,
            Err(error) => {
                eprintln!("[coc-server] an approval card was not made: {error}");
                Decision::Deny
            }
        }
    }

    /// `chat-act` for the answer to a card that a call waits for. `None`: it is
    /// about something else.
    pub async fn answer_card(&self, body: &Value) -> Option<Result<Value, String>> {
        if body["act"] != "answer" {
            return None;
        }
        let (chat, args) = (body["chatId"].as_str()?, &body["args"]);
        let settled = self.cards.settle(chat, args["batch"].as_str()?, &args["answers"]).await?;
        Some(Ok(match settled {
            Settle::Taken => json!({ "done": null }),
            Settle::NotAnswer => json!({ "refused": {
                "status": 404,
                "message": "Question batch not found or already answered",
                "code": "NOT_FOUND",
            } }),
            Settle::SecretRefused => json!({ "refused": {
                "status": 400,
                "message": SECRET_REFUSED,
                "code": "INVALID_ANSWER",
            } }),
        }))
    }

    /// `agent-tool-approval`: `{ allowed: true }`, or the result the agent gets
    /// instead (coc's `llm-tool-approval-gate.ts`).
    pub async fn approve_tool(&self, body: &Value) -> Value {
        let name = body["name"].as_str().unwrap_or_default();
        let turn = self.turn(body).filter(|turn| turn.gated.iter().any(|gated| gated == name));
        let Some(turn) = turn else { return ended(name) };
        let command = name == KUSTO_COMMAND_TOOL;
        let (outcome, refused) = match (turn.attended, command) {
            (false, true) => {
                (Decision::Deny.as_str(), Some(KUSTO_COMMAND_APPROVAL_REQUIRED_MESSAGE))
            }
            (false, false) => ("auto-allowed", None),
            // The user is asked about every command.
            (true, false) if self.approved.has(&turn.chat, name) => {
                (Decision::ApproveSession.as_str(), None)
            }
            (true, _) => {
                let decision = self.ask(body, &tool_request(name, &body["arguments"])).await;
                if decision == Decision::ApproveSession && !command {
                    self.approved.add(&turn.chat, name);
                }
                let refused = (decision == Decision::Deny).then_some(DENIED_MESSAGE);
                (decision.as_str(), refused)
            }
        };
        let live = self.stores.chats.as_ref().and_then(|chats| chats.live_turns().get(&turn.chat));
        if let Some(live) = live {
            live.approval(body["id"].as_str(), name, Js::str(outcome));
        }
        match refused {
            // Stopped just after the yes.
            None if self.turn(body).is_none() => ended(name),
            None => json!({ "allowed": true }),
            Some(message) => tool_result(&Js::obj(vec![
                ("textResultForLlm", Js::str(message)),
                ("resultType", Js::str("denied")),
                ("error", Js::str(message)),
            ])),
        }
    }

    /// `agent-tool-op`: the operations of the tools above that no store answers.
    /// `cancel` stops a chat of this server.
    pub async fn operation(&self, body: &Value, cancel: &CancelChat<'_>) -> Value {
        let tool = body["tool"].as_str().unwrap_or_default();
        let request = Js::parse(body["request"].as_str().unwrap_or_default()).unwrap_or(Js::Undef);
        let op = request.prop("op").js_string();
        let answer = match self.turn(body) {
            Some(_) if op == "chats.cancel" => {
                let args = list(request.prop("args"));
                let text = |at: usize| args.get(at).filter(|arg| arg.truthy()).map(Js::js_string);
                cancel(text(0).unwrap_or_default(), text(1)).await
            }
            // The scripts' MCP servers are held by the turn's name.
            Some(_) if op == "mcp.scope" => Ok(Js::from_value(&body["turn"])),
            Some(turn) => {
                let name = body["turn"].as_str().unwrap_or_default();
                self.answer(&turn, name, &op, list(request.prop("args"))).await.unwrap_or_else(
                    || {
                        Err(format!(
                            "this CoC server runs without Node, which {op} of {tool} needs"
                        ))
                    },
                )
            }
            None => Err("The turn has ended".to_owned()),
        };
        let answer = match answer {
            Ok(value) => Js::obj(vec![("ok", value)]),
            Err(message) => {
                let error = vec![("message", Js::Str(message)), ("name", Js::str("Error"))];
                Js::obj(vec![("error", Js::obj(error))])
            }
        };
        json!(answer.stringify())
    }

    /// `repo-directory`: the repos and projects of this server and the
    /// registered ones. Empty when they can't be listed.
    pub async fn directory(&self) -> Value {
        let listed = match &self.stores.agent_tools {
            Some(tools) => tools.directory().await.map_err(|error| error.message),
            None => Err("the agents' tools are not here".to_owned()),
        };
        let entries = listed.map(|all| all.prop("entries")).unwrap_or_else(|error| {
            eprintln!("[coc-server] the repos and projects are not listed: {error}");
            Js::Arr(Vec::new())
        });
        json!({ "entries": to_value(&entries) })
    }

    /// `kusto-settings`: whether Kusto is on, and the Azure CLI account that
    /// reads it.
    pub fn kusto_settings(&self) -> Result<Value, String> {
        let kusto = self.config()?.prop("kusto");
        let azure_cli = to_value(&kusto.prop("azureCli"));
        Ok(json!({ "enabled": on(&kusto, &["enabled"]), "azureCli": azure_cli }))
    }

    /// `kusto-run`: the same, and whether a canvas of this chat may run.
    pub async fn kusto_run(&self, body: &Value) -> Result<Value, String> {
        const TOOL: &str = "execute_kusto_query";
        let mut answer = self.kusto_settings()?;
        let named = |key: &str| body[key].as_str().unwrap_or_default().to_owned();
        let (repo, chat) = (named("repoId"), named("chatId"));
        if answer["enabled"] != true {
            answer["refused"] = json!("Kusto is disabled on the server host.");
        } else {
            let chats = self.stores.chats.as_ref().ok_or("the chat database is not open")?;
            let owner = chats
                .transaction(move |database| get_process_head_json(database, &chat, false))
                .await?;
            let owner = owner.as_deref().and_then(Js::parse).unwrap_or(Js::Undef);
            let live = owner.prop("type") == Js::str("chat")
                && !owner.prop("archived").truthy()
                && owner.prop("metadata").prop("workspaceId") == Js::str(&*repo);
            if !live {
                answer["refused"] = json!("Kusto canvas owner chat is unavailable; open a canvas linked to a live conversation.");
            }
        }
        let policy = tool_policy(&repo_data_path(&self.data_dir, &repo, "preferences.json"));
        let has = |names: &[String]| names.iter().any(|name| name == TOOL);
        if has(&policy.disabled) {
            answer["denied"] = json!(format!("The {TOOL} tool is turned off for this repo."));
        } else if has(&policy.approval_required) {
            // Nobody is there to approve a call, as in any unattended script.
            answer["denied"] = json!(UNATTENDED_DENIED_MESSAGE);
        }
        Ok(answer)
    }

    fn turns(&self) -> MutexGuard<'_, HashMap<String, Turn>> {
        self.turns.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn turn(&self, body: &Value) -> Option<Turn> {
        self.turns().get(body["turn"].as_str()?).cloned()
    }

    fn config(&self) -> Result<Js, String> {
        let live = self.stores.settings.as_ref().and_then(|live| live.snapshot());
        live.map(|live| live.config).ok_or_else(|| "the settings are not open here".into())
    }

    /// `None`: only Node knows the operation.
    async fn answer(
        &self,
        turn: &Turn,
        name: &str,
        op: &str,
        args: Vec<Js>,
    ) -> Option<Result<Js, String>> {
        match (op, args.first().cloned().unwrap_or(Js::Undef)) {
            ("askUser.turn", _) => {
                return Some(Ok(Js::obj(vec![
                    ("canClose", Js::Bool(true)),
                    ("sensitive", Js::Bool(self.sensitive_input())),
                    ("interactive", Js::Bool(turn.attended)),
                    ("turnIndex", Js::Num(turn.turn_index as f64)),
                ])))
            }
            ("askUser.wait", Js::Arr(questions)) if questions.iter().any(is_secret) => {
                return Some(self.wait_for_secrets(turn, name, questions).await);
            }
            ("askUser.posted", Js::Arr(questions)) => {
                self.cards.posted(&turn.chat, &questions).await;
                self.ask_in_chat_app(turn, questions);
            }
            ("projects.askAccess", approval) => {
                return Some(self.ask_access(turn, approval).await);
            }
            ("pad.updated", pad) => {
                if let Some(chats) = &self.stores.chats {
                    let rows = args.get(1).cloned().unwrap_or(Js::Arr(Vec::new()));
                    chats.live_turns().pad_updated(&turn.chat, &pad, "ai", rows);
                }
            }
            // The artifact and Kusto tools saved a canvas of the turn's chat.
            ("canvas.updated", update) => {
                if let Some(chats) = &self.stores.chats {
                    chats.live_turns().canvas_updated(&turn.chat, &update, "ai", false);
                }
            }
            ("askUser.closed", open) => self.cards.show_open(&turn.chat, &list(open)),
            ("ledger.list", query) => return Some(self.tool_calls(turn, query).await),
            _ => {
                return match self.pull_requests.answer(turn, op, &args).await {
                    None => self.projects.answer(turn, op, &args).await,
                    answer => answer,
                }
            }
        }
        Some(Ok(Js::Null))
    }

    /// `features.sensitiveInput`, read now.
    fn sensitive_input(&self) -> bool {
        self.stores.settings.as_ref().is_some_and(|live| live.feature("sensitiveInput"))
    }

    /// The answers of a card with a `sensitive-input` question (`emitAndWait`):
    /// a receipt for it, which the page makes from the value it takes to the
    /// desktop app, never the value. Every end of the wait is an answer here:
    /// skipped, deferred, nobody to ask, and the turn's end (cancelled).
    async fn wait_for_secrets(
        &self,
        turn: &Turn,
        name: &str,
        questions: Vec<Js>,
    ) -> Result<Js, String> {
        let respond = |question: &Js, kind: &str, answer: Option<&Js>| {
            let mut asked = vec![
                ("questionId", question.prop("questionId")),
                ("type", question.prop("type")),
                ("defaultValue", question.prop("defaultValue")),
                ("kind", Js::str(kind)),
            ];
            asked.extend(answer.map(|answer| ("answer", answer.prop("answer"))));
            asked.extend(answer.map(|answer| ("note", answer.prop("note"))));
            let said = rule("askUser.response", asked).map_err(|error| error.message)?;
            Ok::<Js, String>(said)
        };
        // A secret is pasted in the desktop app only: a turn nobody watches and
        // one that a chat app owns have no one to give it.
        let batch = questions.first().and_then(|first| string(first, "batchId"));
        let in_chat_app = self.in_chat_app(turn, batch);
        let nobody = |question: &Js| !turn.attended || (is_secret(question) && in_chat_app);
        let (idle, shown): (Vec<Js>, Vec<Js>) = questions.iter().cloned().partition(nobody);
        let mut said = Vec::new();
        for question in &idle {
            said.push(respond(question, "unavailable", None)?);
        }
        if !shown.is_empty() {
            let card = {
                // Locked, so that the turn can't end between: its end takes the
                // cards there are.
                let turns = self.turns();
                if !turns.contains_key(name) {
                    return Err("The turn has ended".to_owned());
                }
                self.cards.hold_questions(name, &turn.chat, shown.clone())
            };
            self.ask_in_chat_app(turn, shown.clone());
            let answers = self.cards.wait(card).await;
            for question in &shown {
                let id = question.prop("questionId");
                let given = answers.iter().flatten().find(|given| given.prop("questionId") == id);
                let kind = given.map_or(Js::str("cancelled"), |given| given.prop("kind"));
                said.push(respond(question, &kind.js_string(), given)?);
            }
        }
        // The order of the questions.
        let at = |said: &Js| {
            let id = said.prop("questionId");
            questions.iter().position(|question| question.prop("questionId") == id)
        };
        said.sort_by_key(at);
        Ok(Js::Arr(said))
    }

    /// Whether a chat app started the request of the turn, as Node asks its
    /// relay. It does not wait for messaging: if that is off, not started or
    /// failed to start, no chat app owns the turn.
    fn in_chat_app(&self, turn: &Turn, batch: Option<&str>) -> bool {
        let request = request_of(turn, batch);
        let started = self.stores.messaging.as_ref().zip(request);
        started.is_some_and(|(messaging, request)| messaging.started(&request))
    }

    /// What `system_one` may be asked about.
    async fn tool_calls(&self, turn: &Turn, query: Js) -> Result<Js, String> {
        let live = self.stores.chats.as_ref().and_then(|chats| chats.live_turns().get(&turn.chat));
        let (live, chat) = (live.map_or(Js::Undef, |live| live.live()), turn.chat.clone());
        let read = move |database: &Database| {
            let turns = get_conversation_turns_json(database, &chat).map_err(plain)?;
            let turns = Js::parse(&turns).ok_or("the chat's turns are not JSON")?;
            Ok(decisions::tool_calls(&live, &turns, &query))
        };
        self.projects.read(read).await
    }

    /// Asks the posted questions in the chat app too that the turn or its job
    /// came from. Approvals and secrets are answered on the pages only.
    fn ask_in_chat_app(&self, turn: &Turn, mut questions: Vec<Js>) {
        let Some(messaging) = self.stores.messaging.clone() else { return };
        let batch = questions.first().and_then(|first| string(first, "batchId"));
        let Some(request) = request_of(turn, batch) else { return };
        questions.retain(|question| {
            !question.prop("approval").truthy()
                && question.prop("type") != Js::str("sensitive-input")
        });
        if questions.is_empty() {
            return;
        }
        tokio::spawn(async move {
            if let Err(error) = messaging.ask(request, questions).await {
                eprintln!("[coc-server] a chat app does not ask a chat's questions: {error}");
            }
        });
    }

    /// Posts the card that asks for a repo or folder of the project (coc's
    /// `postProjectAccessQuestion`).
    async fn ask_access(&self, turn: &Turn, approval: Js) -> Result<Js, String> {
        let (batch, id) = (Uuid::new_v4().to_string(), Uuid::new_v4().to_string());
        let options = json!([
            { "value": "allow", "label": "Allow" }, { "value": "deny", "label": "Don't Allow" },
        ]);
        let question = Js::obj(vec![
            ("batchId", Js::str(&batch)),
            ("questionId", Js::str(&id)),
            ("question", Js::Str(project_access::question(&approval))),
            ("type", Js::str("select")),
            ("options", Js::from_value(&options)),
            ("turnIndex", Js::Num(turn.turn_index as f64)),
            ("index", Js::Num(0.0)),
            ("batchSize", Js::Num(1.0)),
            ("approval", approval),
        ]);
        let (chat, posted) = (turn.chat.clone(), vec![question.clone()]);
        let post = move |database: &Database| post(database, &chat, &posted).map_err(plain);
        if !self.projects.read(post).await? {
            return Err(format!("Process '{}' not found.", turn.chat));
        }
        self.projects
            .changes
            .tell("chat-changed", &json!({ "chatId": turn.chat, "change": "updated" }));
        self.cards.posted(&turn.chat, &[question]).await;
        Ok(Js::from_value(&json!({ "batchId": batch, "questionIds": [id] })))
    }

    async fn build(&self, request: &Value) -> Result<(Turn, bool, Value), String> {
        let chats = self.stores.chats.as_ref();
        let database = chats.and_then(ChatDatabase::get).ok_or("the chat database is not open")?;
        let chat = text(request, "chatId").ok_or("the turn has no chat")?.to_owned();
        let folder = text(request, "workingDirectory").map(str::to_owned);
        let first = request["first"] == true;
        let payload = request["payload"].clone();
        let writes = request["mode"] != "ask";
        let scripts = request["provider"] != "codex" && self.stores.tool_scripts.is_some();
        let (config, stores) = (self.config()?, self.stores.clone());
        let (data_dir, browsers) = (self.data_dir.clone(), self.browsers.clone());
        let identity = self.identity.clone();
        let work = move || {
            let head = get_process_head_json(&database, &chat, true).map_err(plain)?;
            let head = head.ok_or_else(|| format!("Process not found: {chat}"))?;
            let head = Js::parse(&head).unwrap_or(Js::Undef);
            let workspace = match first {
                true => text(&payload, "workspaceId").map(str::to_owned),
                false => later_workspace(&database, &head, folder.as_deref())?,
            };
            let place = Place::of(&database, &head, workspace.as_deref())?;
            // A first message is known by its task.
            let task = chat.strip_prefix(QUEUE_PREFIX).filter(|_| first);
            let relay = text(&payload, "relayRequestId").or(task).map(str::to_owned);
            let context = Js::from_value(&payload["context"]);
            let asked = Asked {
                chat: &chat,
                workspace: workspace.as_deref(),
                folder: folder.as_deref(),
                place: &place,
                relay: relay.as_deref(),
                browser_input: first
                    || context.prop("browserDemo").prop("inputAllowed") != Js::Bool(false),
                writes,
                scripts,
            };
            let offer = Offer {
                stores: &stores,
                config: &config,
                data_dir: &data_dir,
                identity: &identity,
                browsers: &browsers,
                asked,
            };
            // The chats with tools of their own ask nothing.
            let own = if first { offer.own_kind(&payload) } else { None };
            let standard = own.is_none();
            let mut built = own.unwrap_or_else(|| offer.standard(true));
            // One that a machine started asks on the phone it came from.
            let origin = head.prop("metadata").prop("messagingOrigin");
            let attended = standard
                && (first || automation_source(&context).is_none() || from_chat_app(&origin));
            let turn_index =
                if first { 1 } else { next_turn_index(&database, &chat).map_err(plain)? };
            offer.add_project_tools(&mut built, attended);
            let answer = offer.answer(&built)?;
            let gated = built.gated;
            let origin = from_chat_app(&origin).then(|| Origin::from_js(&origin)).flatten();
            let asks = relay.clone().filter(|_| !writes);
            let turn =
                Turn { chat, workspace, place, relay, gated, attended, turn_index, asks, origin };
            Ok((turn, standard, answer))
        };
        tokio::task::spawn_blocking(work).await.map_err(|error| error.to_string())?
    }
}

/// The tools that are off in a repo, and those the user has to approve.
fn policy(data_dir: &str, repo: Option<&str>) -> (Vec<String>, Vec<String>) {
    match repo.map(|repo| tool_policy(&repo_data_path(data_dir, repo, "preferences.json"))) {
        Some(policy) => (policy.disabled, policy.approval_required),
        None => (default_disabled(), Vec::new()),
    }
}

fn is_secret(question: &Js) -> bool {
    question.prop("type") == Js::str("sensitive-input")
}

fn plain(error: impl ToString) -> String {
    error.to_string()
}

/// What the card says of a tool call (`AskUserLlmToolApproval`).
fn tool_request(name: &str, arguments: &Value) -> Value {
    let args = match arguments {
        Value::Null => Js::Obj(Vec::new()),
        given => Js::from_value(given),
    };
    let (args, cut) = card_args(&args.to_pretty_json().unwrap_or_default());
    json!({
        "kind": "llm-tool",
        "toolName": name,
        "label": label(name),
        "argsJson": args,
        "argsTruncated": cut,
    })
}

fn ended(tool: &str) -> Value {
    let text = format!("The turn has ended; cannot call tool \"{tool}\"");
    json!({ "content": [{ "type": "text", "text": text }], "isError": true })
}

/// The request that a chat app may know: the turn's own, or the questions'
/// batch for a job with an origin.
fn request_of(turn: &Turn, batch: Option<&str>) -> Option<Request> {
    let batch = batch.filter(|_| turn.origin.is_some()).map(str::to_owned);
    let request_id = turn.asks.clone().or(batch)?;
    Some(Request { chat_id: turn.chat.clone(), request_id, origin: turn.origin.clone() })
}

/// Whether `origin` names the chat of a chat app that the job came from.
fn from_chat_app(origin: &Js) -> bool {
    let origin = origin.stringify().and_then(|origin| Val::parse(&origin));
    origin.is_some_and(|origin| is_job_origin(&origin))
}

/// Whether the switch at `path` is on.
fn on(config: &Js, path: &[&str]) -> bool {
    path.iter().fold(config.clone(), |value, key| value.prop(key)) == Js::Bool(true)
}

/// The repo of a later message: the chat's own, else the one its folder is
/// (coc's `resolveWorkspaceIdForPath`).
fn later_workspace(
    database: &Database,
    head: &Js,
    folder: Option<&str>,
) -> Result<Option<String>, String> {
    if let Js::Str(id) = head.prop("metadata").prop("workspaceId") {
        return Ok(Some(id).filter(|id| !id.is_empty()));
    }
    let Some(folder) = folder else { return Ok(None) };
    let all = get_workspaces_json(database).map_err(plain)?;
    let all: Vec<Value> = serde_json::from_str(&all).map_err(plain)?;
    let here = comparable(folder);
    let known = all
        .iter()
        .find(|repo| repo["rootPath"].as_str().is_some_and(|root| comparable(root) == here));
    let id = known.and_then(|repo| repo["id"].as_str()).map(str::to_owned);
    Ok(Some(id.unwrap_or_else(|| compute_workspace_id(Some(&hostname()), folder))))
}

/// Puts the tools of one turn together.
struct Offer<'a> {
    stores: &'a Stores,
    config: &'a Js,
    data_dir: &'a str,
    identity: &'a str,
    browsers: &'a str,
    asked: Asked<'a>,
}

impl Offer<'_> {
    /// The tools of a first message whose kind of chat has its own; `None` for
    /// the others.
    fn own_kind(&self, payload: &Value) -> Option<Built> {
        // Nothing in these asks the user, so no tool of theirs waits for a yes.
        let plain = |tools, guidance: &str| Built {
            tools,
            gated: Vec::new(),
            guidance: guidance.to_owned(),
            whole: false,
        };
        let mut built = match Kind::of(Some(payload)) {
            Kind::Ask | Kind::Autopilot => return None,
            Kind::Ralph => self.standard(false),
            Kind::Task => plain(Vec::new(), ""),
            Kind::Comments { .. } => plain(vec![("resolve_comment", json!({}))], ""),
            Kind::Note => self.reading(),
            Kind::Commit => {
                let mut built = self.reading();
                if let Some(tool) = self.diff_comments(payload) {
                    built.tools.insert(0, tool);
                    let own = format!("\n\n{ADD_DIFF_COMMENT_GUIDANCE}");
                    built.guidance.insert_str(0, &own);
                }
                built
            }
        };
        // Those that every chat has while the browser is on.
        let has = |built: &Built, name| built.tools.iter().any(|(tool, _)| *tool == name);
        if !has(&built, "browser") && self.browser_on() {
            let rest = [self.browser(false), self.pull_requests(), self.pad()];
            let more = self.chosen(rest.into_iter().flatten().collect());
            let new: Vec<_> =
                more.tools.into_iter().filter(|(tool, _)| !has(&built, tool)).collect();
            built.gated.extend(
                more.gated.into_iter().filter(|gated| new.iter().any(|(tool, _)| tool == gated)),
            );
            built.tools.extend(new);
        }
        Some(built)
    }

    /// Every other turn's; `asks` when it has questions and reactions.
    fn standard(&self, asks: bool) -> Built {
        let own = self.own_ids();
        let mut parts = Vec::new();
        parts.extend(self.browser(true));
        parts.extend(self.app().filter(|_| asks));
        parts.push(self.follow_ups());
        parts.push(self.conversations(self.stores.remote_servers.is_some()));
        let asked_from = self.asked.relay.is_some() && asks;
        let (chat, workspace) = (self.asked.chat, self.asked.workspace);
        let place = self.asked.place;
        let messages = place.messages(chat, workspace, (self.identity, &hostname()), asked_from);
        parts.push(Part::silent(messages));
        if asks {
            let chat = json!({ "processId": self.asked.chat });
            let asked = on(self.config, &["chat", "askUser", "enabled"]);
            parts.push(Part::silent(asked.then_some(("ask_user", chat)).into_iter().collect()));
            let shown = ["react", "update_checklist"].map(|tool| (tool, json!({})));
            parts.push(Part::silent(shown.to_vec()));
        }
        parts.push(web_search());
        if self.stores.chat_timers.is_some() {
            let chat = json!({ "processId": self.asked.chat });
            let timers = ["scheduleWakeup", "cron"].map(|tool| (tool, chat.clone()));
            parts.push(Part::silent(timers.to_vec()));
        }
        if let Some(own) = &own {
            let all = |tools: &[&'static str]| {
                Part::silent(tools.iter().map(|tool| (*tool, own.clone())).collect())
            };
            parts.push(all(&[
                "write_artifact",
                "save_artifact_file",
                "read_artifact",
                "read_canvas",
                "reply_artifact_comment",
            ]));
            if self.stores.comments.is_some() {
                parts.push(all(&["reply_page_comment"]));
            }
            if self.stores.canvas_extensions.is_some()
                && on(self.config, &["canvasExtensions", "enabled"])
            {
                parts.push(all(&CANVAS_TOOLS));
            }
            if on(self.config, &["kusto", "enabled"]) {
                parts.push(all(&["kusto_query", "execute_kusto_query", "execute_kusto_command"]));
            }
        }
        parts.extend(self.small_questions());
        parts.extend(self.pull_requests());
        parts.extend(self.pad());
        parts.extend(self.new_pull_requests());
        // `add_scripts` says what they may call.
        let scripts = self.asked.scripts.then_some((TOOL_NAME, Value::Null));
        parts.push(Part::silent(scripts.into_iter().collect()));
        Built { whole: true, ..self.chosen(parts) }
    }

    /// What the chats of a note or commit read with.
    fn reading(&self) -> Built {
        let parts = vec![self.follow_ups(), self.conversations(false), web_search()];
        Built { gated: Vec::new(), ..self.chosen(parts) }
    }

    /// The tools of `parts` that the repo's settings leave on.
    fn chosen(&self, parts: Vec<Part>) -> Built {
        let (mut disabled, asking) = policy(self.data_dir, self.asked.workspace);
        let names: Vec<Vec<String>> = (parts.iter())
            .map(|part| part.tools.iter().map(|(tool, _)| (*tool).to_owned()).collect())
            .collect();
        let addons: Vec<Addon<'_>> = (parts.iter().zip(&names))
            .map(|(part, names)| Addon { tool_names: names, suffix: &part.says })
            .collect();
        disabled.extend(self.asked.place.excluded().iter().map(|tool| (*tool).to_owned()));
        let (masks, guidance) = tool_preferences::apply(&addons, Some(&disabled));
        let tools: Vec<Offered> = (parts.into_iter().zip(masks))
            .flat_map(|(part, mask)| part.tools.into_iter().zip(mask))
            .filter_map(|(tool, kept)| kept.then_some(tool))
            .collect();
        let names: Vec<String> = tools.iter().map(|(tool, _)| (*tool).to_owned()).collect();
        // Not the ones that join after these.
        let mut gated = gated_tools(&asking, &names);
        gated.retain(|gated| names.contains(gated));
        Built { gated, tools, guidance, whole: false }
    }

    /// The tools of a project's chats, after all others.
    fn add_project_tools(&self, built: &mut Built, attended: bool) {
        let Some(workspace) = self.asked.workspace else { return };
        // The chats with tools of their own get them with the browser.
        if !built.whole && !self.browser_on() {
            return;
        }
        let linked = on(self.config, &["features", "linkedPullRequests"]);
        let moves = on(self.config, &["features", "moveThreads"]);
        let (place, chat) = (&self.asked.place, self.asked.chat);
        let more = place.tools(chat, workspace, built.whole, attended, linked, moves);
        built.tools.extend(more);
    }

    /// The ids most tools are bound to; `None` for a chat in no repo.
    fn own_ids(&self) -> Option<Value> {
        let workspace = self.asked.workspace?;
        Some(json!({ "workspaceId": workspace, "processId": self.asked.chat }))
    }

    fn browser_on(&self) -> bool {
        let desktop = self.stores.page_sockets.as_ref().and_then(|pages| pages.enabled());
        // The tool needs both, whichever takes the commands.
        desktop == Some(true) && self.stores.server_browser.is_some()
    }

    fn browser(&self, says: bool) -> Option<Part> {
        let mut own = self.own_ids().filter(|_| self.browser_on())?;
        let key = json!([self.browsers, own["workspaceId"], own["processId"]]).to_string();
        own["browserKey"] = json!(key);
        own["turnId"] = json!(Uuid::new_v4().to_string());
        if !self.asked.browser_input {
            own["inputAllowed"] = json!(false);
        }
        let opens = self.config.prop("browserControl").prop("openPagesEnabled") != Js::Bool(false);
        let says = says && opens && self.asked.browser_input;
        let says = if says { format!("\n\n{OPEN_PAGE_GUIDANCE}") } else { String::new() };
        Some(Part { tools: vec![("browser", own)], says })
    }

    fn app(&self) -> Option<Part> {
        let may = self.asked.writes && self.asked.browser_input && self.browser_on();
        let on = |key| on(self.config, &["browserControl", key]);
        let own = self
            .own_ids()
            .filter(|_| may && on("serverBrowserEnabled") && on("appPreviewEnabled"))?;
        let says = format!("\n\n{APP_PREVIEW_GUIDANCE}");
        Some(Part { tools: vec![("app_preview", own)], says })
    }

    fn follow_ups(&self) -> Part {
        let offered = on(self.config, &["chat", "followUpSuggestions", "enabled"]);
        let tool = offered.then(|| ("suggest_follow_ups", json!({})));
        Part::silent(tool.into_iter().collect())
    }

    /// `remote`: the chats of other servers too.
    fn conversations(&self, remote: bool) -> Part {
        let mut search = json!({
            "currentProcessId": self.asked.chat,
            "can": {
                "search": true, "recent": true, "summaries": true, "turns": true, "process": true,
                "summarize": false, "remoteSummaries": remote,
            },
        });
        if let Some(workspace) = self.asked.workspace {
            search["workspaceId"] = json!(workspace);
        }
        let thread = remote && self.asked.workspace.is_some_and(is_group_id);
        let read = json!({ "can": {
            "process": true, "turns": true, "remoteThread": thread, "remoteTurns": remote,
        } });
        Part::silent(vec![("search_conversations", search), ("get_conversation", read)])
    }

    fn small_questions(&self) -> Option<Part> {
        let on = on(self.config, &["LLMToolSystemOne", "enabled"]);
        let folder = self.asked.folder.filter(|_| on && self.stores.transforms.is_some())?;
        let context = json!({ "workingDirectory": folder });
        self.own_ids().map(|_| Part::silent(vec![("system_one", context)]))
    }

    fn new_pull_requests(&self) -> Option<Part> {
        let mut own = self.own_ids().filter(|_| self.asked.writes)?;
        if let Some(folder) = self.asked.folder {
            own["workingDirectory"] = json!(folder);
        }
        Some(Part::silent(vec![("create_pull_request", own)]))
    }

    fn pull_requests(&self) -> Option<Part> {
        self.own_ids().map(|_| Part::silent(vec![("query_pull_request", json!({}))]))
    }

    fn pad(&self) -> Option<Part> {
        let own = self.own_ids().filter(|_| on(self.config, &["features", "chatPad"]))?;
        Some(Part::silent(vec![("pad_set", own)]))
    }

    fn diff_comments(&self, payload: &Value) -> Option<Offered> {
        let commit = text(&payload["context"]["commitChat"], "commitHash")?;
        let (workspace, folder) = (self.asked.workspace?, self.asked.folder?);
        let context = json!({
            "workspaceId": workspace,
            "commitHash": commit,
            "parentHash": first_parent(folder, commit),
            "workingDirectory": folder,
        });
        Some(("add_diff_comment", context))
    }

    /// The answer to `turn-tools`.
    fn answer(&self, built: &Built) -> Result<Value, String> {
        let names: Vec<&str> = built.tools.iter().map(|(tool, _)| *tool).collect();
        let mut options = self.asked.place.options();
        options.set("sensitive", Js::Bool(on(self.config, &["features", "sensitiveInput"])));
        let tool = |(name, context): &Offered| {
            let known = definition(name, &options);
            let known = known.ok_or_else(|| format!("{name} has no definition"))?;
            Ok(json!({
                "name": name,
                "description": known.prop("description").js_string(),
                "inputSchema": to_value(&known.prop("parameters")),
                "context": context,
                "approval": built.gated.iter().any(|gated| gated == name),
            }))
        };
        let tools: Result<Vec<Value>, String> = built.tools.iter().map(tool).collect();
        let own_browser = on(self.config, &["browserControl", "serverBrowserEnabled"]);
        // `ask_user` takes the place of the one some agents bring.
        let overrides: Vec<_> = names.iter().filter(|name| **name == "ask_user").collect();
        Ok(json!({
            "tools": tools?,
            "overrides": overrides,
            "told": {
                "names": names,
                "guidance": built.guidance,
                "browserGuidance": own_browser.then_some(SERVER_BROWSER),
                "threadsDigest": "",
            },
        }))
    }
}

fn web_search() -> Part {
    let own = json!({ "timeoutMs": 30_000, "baseUrl": "https://api.tavily.com" });
    Part { tools: vec![("tavily_web_search", own)], says: web_search_guidance_suffix() }
}

/// The commit's first parent; empty for the first commit, or when Git can't
/// say.
fn first_parent(folder: &str, commit: &str) -> String {
    let args = ["log", "--pretty=%P", "-n1", commit].map(str::to_owned);
    let options =
        GitCommandOptions { timeout_ms: FIRST_PARENT_TIMEOUT_MS, ..GitCommandOptions::default() };
    let parents = run_git(Path::new(folder), &args, &options).unwrap_or_default();
    parents.split_whitespace().next().unwrap_or_default().to_owned()
}
