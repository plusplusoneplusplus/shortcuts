//! The end of a prompt that someone is typing, shown behind the cursor:
//! `ChatService.CompletePrompt`, when this front has the chat database and
//! starts the agents' tools itself (`agent_catalog`). The same as coc's
//! `server/processes/prompt-autocomplete-service.ts` and
//! `prompt-suggestion-ops.ts`, which answer otherwise.
//!
//! History is the best earlier prompt that goes on from the text. The model is
//! that of the agent the server runs on ([`crate::one_shot`]). One Copilot CLI
//! is kept for this, since starting one takes seconds. Copilot gets no tools it
//! could use without permission, and every permission is refused. Nothing is
//! suggested unless the user turned it on, and a failure suggests nothing
//! either.
//!
//! Node says which agent that is, and asks Freehand itself.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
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
use tokio::time::Instant;

use crate::agent_catalog::{AgentCatalog, Launch};
use crate::chat_database::ChatDatabase;
use crate::copilot_cli::CopilotCli;
use crate::internal::{ChannelError, ErrorCode, Registry};
use crate::one_shot::{OneShots, Question, COPILOT_BACKSTOP};
use crate::rpc::{self, Upstream};
use crate::services::{failed, node_query_failed, Answer};

/// UTF-16 units of the typed text, without the space before it.
const PREFIX: std::ops::RangeInclusive<usize> = 3..=500;
const KEEP_FOUND: Duration = Duration::from_secs(30);
const KEEP_NOTHING: Duration = Duration::from_secs(8);
const COPILOT: &str = "copilot";
const WARM_UP_TIMEOUT_MS: f64 = 30_000.0;
/// Asked once at the start, so the first real one is quick.
const WARM_UP: &str = r#"Reply with JSON only: {"completion":null}"#;

/// Node's `prompt-completion` answer (coc's `server/processes/prompt-completion-front.ts`).
#[derive(Deserialize)]
struct Agent {
    /// The agent the server runs on; `None` for one that only Node can ask.
    provider: Option<String>,
    /// How its tool starts, when that was asked for.
    launch: Option<Launch>,
}

async fn ask_node(node: &Upstream, launch: bool) -> Result<Agent, Answer> {
    const ASKING: &str = "asking Node how prompts are completed";
    // Looking for the tool can take Node a while.
    let answer = rpc::slow_query(node, "prompt-completion", &json!({ "launch": launch })).await;
    let answer = answer.map_err(|error| node_query_failed(ASKING, error))?;
    serde_json::from_value(answer).map_err(|error| failed(ASKING, error))
}

/// How the agent's tool starts.
async fn launch(node: &Upstream) -> Result<Launch, String> {
    agent(node).await.map(|(_, launch)| launch)
}

/// The agent the server runs on, and how its tool starts.
pub(crate) async fn agent(node: &Upstream) -> Result<(String, Launch), String> {
    let agent = ask_node(node, true).await.map_err(|error| format!("{error:?}"))?;
    let provider = agent.provider.ok_or("coc-server can't ask the agent this server runs on")?;
    Ok((provider, agent.launch.ok_or("Node did not say how it starts")?))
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
    models: OneShots,
    catalog: AgentCatalog,
    health: Mutex<ModelHealth>,
    served_by: OnceLock<Upstream>,
}

#[derive(Default)]
struct ModelHealth {
    error: Option<(String, String, String)>,
    unusable: HashMap<(String, String), u32>,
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
    pub fn new(chats: ChatDatabase, catalog: AgentCatalog) -> Self {
        let (answers, cli, models) = Default::default();
        Self(Arc::new(Inner {
            chats,
            answers,
            cli,
            models,
            catalog,
            health: Mutex::new(ModelHealth::default()),
            served_by: OnceLock::new(),
        }))
    }

    pub fn serve(&self, node: Upstream) {
        let _ = self.0.served_by.set(node);
    }

    /// Settings can still be Node's when this process completes prompts.
    pub fn register(&self, registry: &mut Registry) {
        let this = self.clone();
        registry.register("prompt_completion", "status", move |_| {
            let this = this.clone();
            async move {
                match this.served_status().await {
                    Ok(Some(status)) => {
                        let status: serde_json::Value = serde_json::from_str(&status.to_json())
                            .map_err(|error| {
                                ChannelError::new(ErrorCode::Internal, error.to_string())
                            })?;
                        Ok(json!({ "status": status }))
                    }
                    Ok(None) | Err(Answer::Decline) => Ok(json!({ "status": null })),
                    Err(error) => Err(ChannelError::new(ErrorCode::Internal, format!("{error:?}"))),
                }
            }
        });
    }

    pub async fn served_status(&self) -> Result<Option<Js>, Answer> {
        let Some(node) = self.0.served_by.get() else { return Ok(None) };
        self.status(node).await.map(Some)
    }

    /// Settings-only diagnostics; never sent to the typing surface.
    pub async fn status(&self, node: &Upstream) -> Result<Js, Answer> {
        let Some(saved) = self.0.preference() else { return Ok(Js::obj(vec![])) };
        let ai = ai_settings(&saved, false);
        if !ai.prop("enabled").truthy() {
            return Ok(Js::obj(vec![]));
        }
        let provider = ask_node(node, false).await?.provider.ok_or(Answer::Decline)?;
        let mut status = self.resolve_model(node, &provider, &ai.prop("model")).await;
        status.remove("reasoningEffort");
        if status.prop("error").is_nullish() {
            if let Some((agent, model, error)) = &lock(&self.0.health).error {
                if agent == &provider && text(&status.prop("model")) == model {
                    status.set("error", Js::str(error));
                }
            }
        }
        Ok(status)
    }

    async fn resolve_model(&self, node: &Upstream, provider: &str, requested: &Js) -> Js {
        let models = match launch(node).await {
            Ok(launch) => Js::Arr(self.0.catalog.models(provider, &launch).await.as_ref().clone()),
            Err(error) => {
                let model = text(requested);
                let error =
                    if model.is_empty() { error } else { format!("Model \"{model}\": {error}") };
                return Js::obj(vec![("model", requested.clone()), ("error", Js::str(error))]);
            }
        };
        let health = lock(&self.0.health);
        let failures: Vec<_> = health
            .unusable
            .iter()
            .filter(|((agent, _), _)| agent == provider)
            .map(|((_, model), count)| (model.clone(), Js::Num(*count as f64)))
            .collect();
        let had_failures = !failures.is_empty();
        let selected = rule(
            "autocompleteModel",
            vec![
                ("models", models),
                ("requested", requested.clone()),
                ("failures", Js::Obj(failures)),
            ],
        );
        if selected.prop("model").is_nullish() && had_failures {
            if let Some((agent, model, error)) = &health.error {
                if agent == provider {
                    return Js::obj(vec![("model", Js::str(model)), ("error", Js::str(error))]);
                }
            }
        }
        selected
    }

    fn record_valid(&self, provider: &str, model: &str) {
        let mut health = lock(&self.0.health);
        health.unusable.remove(&(provider.to_owned(), model.to_owned()));
        if health
            .error
            .as_ref()
            .is_some_and(|(agent, failed, _)| agent == provider && failed == model)
        {
            health.error = None;
        }
    }

    fn record_unusable(&self, provider: &str, model: &str) {
        let mut health = lock(&self.0.health);
        let count = health.unusable.entry((provider.to_owned(), model.to_owned())).or_default();
        *count = count.saturating_add(1);
        let error = format!("Model \"{model}\" answered, but not with a usable suggestion.");
        eprintln!("[coc-server] {error}");
        health.error = Some((provider.to_owned(), model.to_owned(), error));
    }

    /// Start the CLI and ask it something small, when the user has this on.
    pub async fn warm_up(self, node: Upstream) {
        let Some(saved) = self.0.preference() else { return };
        let ai = ai_settings(&saved, false);
        if !ai.prop("enabled").truthy() {
            return;
        }
        let provider = ask_node(&node, false).await.ok().and_then(|agent| agent.provider);
        // Only Copilot's CLI is kept, so only that one gains by it.
        if provider.as_deref() == Some(COPILOT) {
            let status = self.resolve_model(&node, COPILOT, &ai.prop("model")).await;
            if !status.prop("error").is_nullish() {
                return;
            }
            let model = status.prop("model");
            let effort = status.prop("reasoningEffort");
            let effort = Some(text(&effort)).filter(|effort| !effort.is_empty());
            self.ask_model(&node, COPILOT, WARM_UP, text(&model), effort, WARM_UP_TIMEOUT_MS).await;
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
        let ai = match ai {
            Some(ai) => Some((ask_node(node, false).await?.provider.ok_or(Answer::Decline)?, ai)),
            None => None,
        };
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
        ai: Option<(String, Js)>,
        req: &CompletePromptRequest,
    ) -> Option<CompletePromptResponse> {
        let past = if mode == Mode::Ai { None } else { self.past_prompt(&req.prefix).await };
        let Some((provider, ai)) = ai else { return past };
        let status = self.resolve_model(node, &provider, &ai.prop("model")).await;
        if !status.prop("error").is_nullish() {
            return past;
        }
        let (model, everywhere) = (status.prop("model"), ai.prop("includeGlobalHistory").truthy());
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
            &provider,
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
        let effort = status.prop("reasoningEffort");
        let effort = Some(text(&effort)).filter(|effort| !effort.is_empty());
        let said =
            self.ask_model(node, &provider, text(&prompt), text(&model), effort, limit).await;
        let completion = said.map(|said| {
            let max = ai.prop("maxCompletionChars");
            let prefix = Js::str(&req.prefix);
            rule(
                "completionResult",
                vec![("response", Js::Str(said)), ("prefix", prefix), ("maxChars", max)],
            )
        });
        let answer = match completion {
            Some(result) => match text(&result.prop("kind")) {
                "suggestion" => {
                    self.record_valid(&provider, text(&model));
                    CompletePromptResponse {
                        completion: text(&result.prop("completion")).to_owned(),
                        source: "ai".into(),
                        ..Default::default()
                    }
                }
                "empty" => {
                    self.record_valid(&provider, text(&model));
                    past.unwrap_or_default()
                }
                _ => {
                    self.record_unusable(&provider, text(&model));
                    past.unwrap_or_default()
                }
            },
            None => past.unwrap_or_default(),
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
        provider: &str,
        prompt: &str,
        model: &str,
        effort: Option<&str>,
        limit: f64,
    ) -> Option<String> {
        let limit = Duration::try_from_secs_f64(limit / 1000.0).unwrap_or_default();
        let copilot = provider == COPILOT;
        let question = Question {
            prompt: prompt.to_owned(),
            model: Some(model.to_owned()).filter(|model| !model.is_empty()),
            effort: effort.map(str::to_owned),
            // Copilot's is the deadline below, which also stops the model.
            limit: if copilot { COPILOT_BACKSTOP } else { limit },
            ..Question::default()
        };
        let reply = if copilot {
            let deadline = Instant::now() + limit;
            let (this, from) = (self.clone(), node.clone());
            // One that is slow to start is there for the next text.
            let cli = tokio::spawn(async move { this.cli(&from).await });
            match tokio::time::timeout_at(deadline, cli).await.ok()?.ok()? {
                Ok(cli) => {
                    self.0.models.ask_copilot(cli.conn(), &question, Js::Undef, deadline).await?
                }
                Err(error) => Err(error),
            }
        } else {
            match launch(node).await {
                Ok(launch) => self.0.models.ask(provider, &launch, &question).await,
                Err(error) => Err(error),
            }
        };
        if let Err(error) = &reply {
            lock(&self.0.health).error = Some((
                provider.to_owned(),
                model.to_owned(),
                if error.contains(&format!("\"{model}\"")) {
                    error.clone()
                } else {
                    format!("Model \"{model}\": {error}")
                },
            ));
            self.0.catalog.forget_models(Some(provider));
            eprintln!("[coc-server] asking {provider} to complete a prompt: {error}");
        }
        reply.ok().map(|reply| reply.text)
    }

    /// The CLI kept for this, started when there is none that runs.
    async fn cli(&self, node: &Upstream) -> Result<Arc<CopilotCli>, String> {
        let mut kept = self.0.cli.lock().await;
        if let Some(cli) = kept.as_ref().filter(|cli| cli.is_running()) {
            return Ok(Arc::clone(cli));
        }
        *kept = None;
        let launch = launch(node).await?;
        if let Some(error) = launch.error {
            return Err(error);
        }
        let cli = Arc::new(CopilotCli::start(&launch).await?);
        *kept = Some(Arc::clone(&cli));
        Ok(cli)
    }
}
