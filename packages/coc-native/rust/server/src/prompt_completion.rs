//! The end of a prompt that someone is typing, shown behind the cursor:
//! `ChatService.CompletePrompt`, when this front has the chat database and
//! starts the agents' tools itself (`agent_catalog`). The same as coc's
//! `server/processes/prompt-autocomplete-service.ts` and
//! `prompt-suggestion-ops.ts`, which answer otherwise.
//!
//! History is the best earlier prompt that goes on from the text. The model
//! is asked through one Copilot CLI that is kept for this, since starting one
//! takes seconds; it gets no tools it could use without permission, and every
//! permission is refused. Nothing is suggested unless the user turned it on,
//! and a failure suggests nothing either.
//!
//! Node says which agent the server runs on; one other than Copilot is asked
//! by Node.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use coc_api::v1::{CompletePromptRequest, CompletePromptResponse};
use coc_native_core::chat_tools;
use coc_native_core::preferences::read_global_preferences;
use coc_native_core::ralph::json::Js;
use coc_native_core::storage_snapshot::layout::PREFERENCES_FILE_NAME;
use coc_native_core::store::prompt_history::{
    autocomplete_context, best_completion, trim_prefix, AutocompleteOptions,
};
use serde::Deserialize;
use serde_json::json;
use tokio::sync::mpsc;
use tokio::time::Instant;

use crate::agent_catalog::Launch;
use crate::chat_database::ChatDatabase;
use crate::copilot_cli::CopilotCli;
use crate::copilot_run::{Run, Shared};
use crate::rpc::{self, Upstream};
use crate::services::{failed, node_query_failed, Answer};

/// UTF-16 units of the typed text, without the space before it.
const PREFIX: std::ops::RangeInclusive<usize> = 3..=500;
const KEEP_FOUND: Duration = Duration::from_secs(30);
const KEEP_NOTHING: Duration = Duration::from_secs(8);
const WARM_UP_TIMEOUT_MS: f64 = 30_000.0;
/// Asked once at the start, so the first real one is quick.
const WARM_UP: &str = r#"Reply with JSON only: {"completion":null}"#;

/// Node's `prompt-completion` answer (coc's `server/processes/prompt-completion-front.ts`).
#[derive(Deserialize)]
struct Agent {
    /// The server runs on Copilot.
    copilot: bool,
    /// How Copilot's tool starts, when it was asked for.
    launch: Option<Launch>,
}

async fn ask_node(node: &Upstream, launch: bool) -> Result<Agent, Answer> {
    const ASKING: &str = "asking Node how prompts are completed";
    // Looking for the tool can take Node a while.
    let answer = rpc::slow_query(node, "prompt-completion", &json!({ "launch": launch })).await;
    let answer = answer.map_err(|error| node_query_failed(ASKING, error))?;
    serde_json::from_value(answer).map_err(|error| failed(ASKING, error))
}

/// Where a completion may come from.
#[derive(Clone, Copy, PartialEq)]
enum Mode {
    Ai,
    History,
    /// The model's, or else history's.
    Hybrid,
}

#[derive(Clone)]
pub struct PromptCompletion(Arc<Inner>);

struct Inner {
    chats: ChatDatabase,
    answers: Mutex<HashMap<String, (Instant, CompletePromptResponse)>>,
    /// Held while it starts.
    cli: tokio::sync::Mutex<Option<Arc<CopilotCli>>>,
    /// Which models the account turned out not to have.
    runs: Shared,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn text(value: &Js) -> &str {
    match value {
        Js::Str(text) => text,
        _ => "",
    }
}

fn number(value: &Js) -> f64 {
    match value {
        Js::Num(number) => *number,
        _ => 0.0,
    }
}

fn rule(op: &str, input: Vec<(&str, Js)>) -> Js {
    let mut op = vec![("op", Js::str(op))];
    op.extend(input);
    chat_tools::run(&Js::obj(op)).unwrap_or(Js::Null)
}

/// How the model is asked; `force`: also when the user turned that part off.
fn ai_settings(saved: &Js, force: bool) -> Js {
    rule("autocompleteSettings", vec![("ai", saved.prop("ai")), ("force", Js::Bool(force))])
}

impl Inner {
    /// The user's `promptAutocomplete` preference, when it is on.
    fn preference(&self) -> Option<Js> {
        let file = self.chats.data_dir()?.join(PREFERENCES_FILE_NAME);
        let saved = read_global_preferences(&file.to_string_lossy());
        let saved = Js::parse(&saved.get("promptAutocomplete")?.stringify()?)?;
        (saved.prop("enabled") == Js::Bool(true)).then_some(saved)
    }
}

impl PromptCompletion {
    pub fn new(chats: ChatDatabase) -> Self {
        let (answers, cli, runs) = Default::default();
        Self(Arc::new(Inner { chats, answers, cli, runs }))
    }

    /// Start the CLI and ask it something small, when the user has this on.
    pub async fn warm_up(self, node: Upstream) {
        let Some(saved) = self.0.preference() else { return };
        let ai = ai_settings(&saved, false);
        if ai.prop("enabled").truthy() && ask_node(&node, false).await.is_ok_and(|a| a.copilot) {
            self.ask_model(&node, WARM_UP, text(&ai.prop("model")), WARM_UP_TIMEOUT_MS).await;
        }
    }

    pub async fn complete(
        &self,
        node: &Upstream,
        req: CompletePromptRequest,
    ) -> Result<CompletePromptResponse, Answer> {
        self.0.chats.get().ok_or(Answer::Decline)?;
        let typed = trim_prefix(&req.prefix).encode_utf16().count();
        let saved = self.0.preference().filter(|_| PREFIX.contains(&typed));
        let Some(saved) = saved else { return Ok(CompletePromptResponse::default()) };
        let mode = match req.mode.as_str() {
            "ai" => Mode::Ai,
            "history" => Mode::History,
            _ => Mode::Hybrid,
        };
        let ai = ai_settings(&saved, mode == Mode::Ai);
        let ai = Some(ai).filter(|ai| mode != Mode::History && ai.prop("enabled").truthy());
        if ai.is_some() && !ask_node(node, false).await?.copilot {
            return Err(Answer::Decline);
        }
        let (this, node) = (self.clone(), node.clone());
        // On its own task: what the model says to one that went on typing is
        // kept for when the text comes back.
        let found = tokio::spawn(async move { this.find(&node, mode, ai, &req).await }).await;
        Ok(found.ok().flatten().unwrap_or_default())
    }

    async fn find(
        &self,
        node: &Upstream,
        mode: Mode,
        ai: Option<Js>,
        req: &CompletePromptRequest,
    ) -> Option<CompletePromptResponse> {
        let past = if mode == Mode::Ai { None } else { self.past_prompt(&req.prefix).await };
        let Some(ai) = ai else { return past };
        let (model, everywhere) = (ai.prop("model"), ai.prop("includeGlobalHistory").truthy());
        let given = |id: &str| Some(id.to_owned()).filter(|id| !id.is_empty());
        let options = AutocompleteOptions {
            workspace_id: given(&req.project_id),
            process_id: given(&req.chat_id),
            limit: Some(number(&ai.prop("maxHistoryItems"))),
            include_global_history: everywhere,
        };
        let (database, prefix) = (self.0.chats.get()?, req.prefix.clone());
        let history =
            tokio::task::spawn_blocking(move || autocomplete_context(&database, &prefix, &options));
        let history = history.await.ok()?.ok()?;

        let surface = Some(req.surface.as_str()).filter(|s| matches!(*s, "queue" | "follow-up"));
        let key = [
            req.project_id.as_str(),
            &req.chat_id,
            surface.unwrap_or_default(),
            if mode == Mode::Ai { "ai" } else { "hybrid" },
            trim_prefix(&req.prefix),
            &history.history_fingerprint,
            text(&model),
        ]
        .join("\x1f");
        if let Some(answer) = self.kept(&key) {
            return Some(answer);
        }
        let prompt = rule(
            "completionPrompt",
            vec![
                ("prefix", Js::str(&req.prefix)),
                ("context", Js::parse(&history.to_json()).unwrap_or(Js::Null)),
            ],
        );
        let limit = number(&ai.prop("timeoutMs"));
        let said = self.ask_model(node, text(&prompt), text(&model), limit).await;
        let completion = said.map(|said| {
            let max = ai.prop("maxCompletionChars");
            let prefix = Js::str(&req.prefix);
            rule(
                "completion",
                vec![("response", Js::Str(said)), ("prefix", prefix), ("maxChars", max)],
            )
        });
        let answer = match completion {
            Some(Js::Str(completion)) if !completion.is_empty() => {
                CompletePromptResponse { completion, source: "ai".into(), ..Default::default() }
            }
            _ => past.unwrap_or_default(),
        };
        self.keep(key, &answer);
        Some(answer)
    }

    async fn past_prompt(&self, prefix: &str) -> Option<CompletePromptResponse> {
        let (database, prefix) = (self.0.chats.get()?, prefix.to_owned());
        let best = tokio::task::spawn_blocking(move || {
            best_completion(&database, &prefix, *PREFIX.start() as f64)
        });
        let best = best.await.ok()?;
        let best = best.inspect_err(|error| {
            eprintln!("[coc-server] looking for an earlier prompt: {error}");
        });
        best.ok().flatten().map(|best| CompletePromptResponse {
            completion: best.text,
            source: "history".into(),
            history_source: best.source,
        })
    }

    fn kept(&self, key: &str) -> Option<CompletePromptResponse> {
        let answers = lock(&self.0.answers);
        let (until, answer) = answers.get(key)?;
        (Instant::now() < *until).then(|| answer.clone())
    }

    fn keep(&self, key: String, answer: &CompletePromptResponse) {
        let now = Instant::now();
        let time = if answer.completion.is_empty() { KEEP_NOTHING } else { KEEP_FOUND };
        let mut answers = lock(&self.0.answers);
        answers.retain(|_, (until, _)| now < *until);
        answers.insert(key, (now + time, answer.clone()));
    }

    /// The model's whole reply to `prompt`, within `limit` ms.
    async fn ask_model(
        &self,
        node: &Upstream,
        prompt: &str,
        model: &str,
        limit: f64,
    ) -> Option<String> {
        let limit = Duration::try_from_secs_f64(limit / 1000.0).unwrap_or_default();
        let deadline = Instant::now() + limit;
        let (this, from) = (self.clone(), node.clone());
        // One that is slow to start is there for the next text.
        let cli = tokio::spawn(async move { this.cli(&from).await });
        let cli = match tokio::time::timeout_at(deadline, cli).await.ok()?.ok()? {
            Ok(cli) => cli,
            Err(error) => {
                eprintln!("[coc-server] starting Copilot to complete prompts: {error}");
                return None;
            }
        };
        // Behind the deadline below, which also stops the model.
        let backstop = 2.0 * WARM_UP_TIMEOUT_MS;
        let request = Js::obj(vec![
            ("prompt", Js::str(prompt)),
            ("model", Js::str(model)),
            ("timeoutMs", Js::Num(backstop)),
            ("idleTimeoutMs", Js::Num(backstop)),
        ]);
        let (lines, mut told) = mpsc::unbounded_channel();
        let run = Run::new(cli.conn(), self.0.runs.clone(), request, lines, None);
        // It ends the session in the CLI, also when nobody waits any more.
        tokio::spawn(Arc::clone(&run).drive());
        let reply = async {
            while let Some(lines) = told.recv().await {
                for line in lines {
                    match line["kind"].as_str() {
                        // Every question is for a permission.
                        Some("ask") => run.answer(
                            line["id"].as_u64().unwrap_or_default(),
                            Ok(Js::obj(vec![("kind", Js::str("reject"))])),
                        ),
                        Some("done") => return line["result"].as_str().and_then(Js::parse),
                        _ => {}
                    }
                }
            }
            None
        };
        let Ok(result) = tokio::time::timeout_at(deadline, reply).await else {
            run.cancel();
            return None;
        };
        let result = result?;
        let response = text(&result.prop("response")).to_owned();
        (result.prop("success").truthy() && !response.is_empty()).then_some(response)
    }

    /// The CLI kept for this, started when there is none that runs.
    async fn cli(&self, node: &Upstream) -> Result<Arc<CopilotCli>, String> {
        let mut kept = self.0.cli.lock().await;
        if let Some(cli) = kept.as_ref().filter(|cli| cli.is_running()) {
            return Ok(Arc::clone(cli));
        }
        *kept = None;
        let agent = ask_node(node, true).await.map_err(|error| format!("{error:?}"))?;
        let launch = agent.launch.ok_or("Node did not say how it starts")?;
        if let Some(error) = launch.error {
            return Err(error);
        }
        let cli = Arc::new(CopilotCli::start(&launch).await?);
        *kept = Some(Arc::clone(&cli));
        Ok(cli)
    }
}
