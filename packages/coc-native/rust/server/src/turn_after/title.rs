//! A chat's title after a turn that ran here, when this process does what
//! follows a turn (`COC_STORE_OWNER_TURN_AFTER=server`): coc's
//! `TitleGenerationService` (`server/executors/title-generator.ts`), which
//! Node's `process-lifecycle-runner.ts` starts after each chat turn, also one
//! that failed or was stopped.
//!
//! A chat that has a title keeps it; its task in the queue is named after it
//! again (the custom title first). Otherwise the chat's own provider names it
//! with its cheapest model (`title_generation_policy`), from the first message
//! and the first reply, if any: the same question in a new session that the
//! /goal checker asks ([`Provider::answer`]). A provider that doesn't run here
//! leaves the chat untitled and says why in the log, as a title that failed in
//! Node does; nothing asks Node instead. One chat is named once at a time.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use coc_native_core::executors::title::{
    clean_title, title_generation_policy, title_model_mismatch, title_prompt, TitlePolicy,
};
use coc_native_core::queue_ops::create::provider as chat_provider;
use coc_native_core::ralph::json::Js;
use coc_native_core::shared_chat::visible_prompt_text;
use coc_native_core::store::process_ops::{get_process_json, update_process_json};
use serde_json::{json, Map, Value};

use super::TurnAfter;
use crate::chat_runner::Providers;
use crate::chat_turns::Provider;
use crate::one_shot::Question;
use crate::rpc::{self, Upstream};
use crate::services::queue_rows::QUEUE_PREFIX;
use crate::task_queues;

/// `TITLE_GENERATION_TIMEOUT_MS`.
const LIMIT: Duration = Duration::from_millis(30_000);

/// What the turn knows that naming its chat needs.
#[derive(Default)]
pub struct Naming {
    /// The provider of the turn, for a chat that recorded none.
    pub provider: String,
    pub codex_base_url: String,
    /// The chat's saved environment, for Claude and Codex.
    pub environment: Option<Map<String, Value>>,
}

/// The chats being named now.
#[derive(Default)]
pub(super) struct Busy(Mutex<HashSet<String>>);

/// What naming a chat comes to, before any model is asked.
#[derive(Debug, PartialEq)]
enum Plan {
    /// No user text to name it by.
    Nothing,
    /// It has a title: name its task after it.
    Named(String),
    /// Ask `policy` with `prompt`.
    Ask { policy: TitlePolicy, prompt: String },
    /// No provider has a title model.
    NoModel(String),
}

fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

fn text(value: &Js) -> String {
    match value {
        Js::Str(text) => text.to_string(),
        _ => String::new(),
    }
}

/// The first `role` turn's content.
fn first(turns: &Js, role: &str) -> String {
    let Js::Arr(turns) = turns else { return String::new() };
    let found = turns.iter().find(|turn| turn.prop("role") == Js::str(role));
    found.map(|turn| text(&turn.prop("content"))).unwrap_or_default()
}

/// The title a chat shows: the custom one first.
fn shown(chat: &Js) -> String {
    let custom = text(&chat.prop("customTitle"));
    if custom.is_empty() {
        text(&chat.prop("title"))
    } else {
        custom
    }
}

/// `resolveRecordedProvider`, else the turn's, else Copilot.
fn recorded(chat: &Js, turn: &str) -> String {
    let session = chat.prop("activeProviderSession").prop("provider");
    let recorded = match session {
        Js::Undef | Js::Null => chat.prop("metadata").prop("provider"),
        session => session,
    };
    // Node's default provider, for a turn that never got its settings.
    let turn = if turn.is_empty() { "copilot" } else { turn };
    chat_provider(&recorded).unwrap_or(turn).to_owned()
}

fn plan(chat: &Js, turn_provider: &str) -> Plan {
    let turns = chat.prop("conversationTurns");
    let user = first(&turns, "user");
    if visible_prompt_text(&units(&user)).is_empty() {
        return Plan::Nothing;
    }
    if !text(&chat.prop("title")).is_empty() {
        return Plan::Named(shown(chat));
    }
    let provider = recorded(chat, turn_provider);
    let Some(policy) = title_generation_policy(&provider) else {
        return Plan::NoModel(provider);
    };
    let prompt = title_prompt(&units(&user), &units(&first(&turns, "assistant")));
    Plan::Ask { policy, prompt: String::from_utf16_lossy(&prompt) }
}

impl TurnAfter {
    /// Name the chat `chat` after its turn, unless it has a name or is being
    /// named; on its own, as Node's `setTimeout` does.
    pub fn name_chat(&self, node: &Upstream, chat: &str, providers: Providers, naming: Naming) {
        let mut busy = self.0.naming.0.lock().unwrap_or_else(PoisonError::into_inner);
        if !busy.insert(chat.to_owned()) {
            return;
        }
        drop(busy);
        let (this, node, chat) = (self.clone(), node.clone(), chat.to_owned());
        tokio::spawn(async move {
            if let Err(error) = this.name(&node, &chat, &providers, &naming).await {
                eprintln!("[QueueExecutor] Title generation failed for {chat}: {error}");
            }
            let mut busy = this.0.naming.0.lock().unwrap_or_else(PoisonError::into_inner);
            busy.remove(&chat);
        });
    }

    async fn name(
        &self,
        node: &Upstream,
        chat: &str,
        providers: &Providers,
        naming: &Naming,
    ) -> Result<(), String> {
        let read = || -> Result<Js, String> {
            let database = self.0.chats.get().ok_or("the chat database is not open")?;
            let found = get_process_json(&database, chat).map_err(|error| error.to_string())?;
            Ok(found.as_deref().and_then(Js::parse).unwrap_or(Js::Undef))
        };
        let record = read()?;
        if record.is_nullish() {
            return Ok(());
        }
        let (policy, prompt) = match plan(&record, &naming.provider) {
            Plan::Nothing => return Ok(()),
            Plan::Named(title) => return self.name_task(node, chat, &title).await,
            Plan::NoModel(provider) => return Err(format!("{provider} has no model for titles")),
            Plan::Ask { policy, prompt } => (policy, prompt),
        };
        let provider: &Arc<dyn Provider> = providers
            .iter()
            .find(|(id, _)| *id == policy.provider)
            .map(|(_, provider)| provider)
            .ok_or_else(|| format!("{} does not run its chats here", policy.provider))?;
        // Copilot's direct transport takes no environment.
        let environment = naming.environment.clone().filter(|_| policy.provider != "copilot");
        let question = Question {
            prompt,
            model: Some(policy.model.to_owned()),
            effort: policy.reasoning_effort.map(str::to_owned),
            limit: LIMIT,
            text_only: true,
            environment,
            ..Question::default()
        };
        let answer = provider.answer(question, &naming.codex_base_url).await?;
        if let Some(mismatch) = title_model_mismatch(answer.model.as_deref(), policy.model) {
            return Err(mismatch);
        }
        let title = String::from_utf16_lossy(&clean_title(&units(&answer.text)));
        if title.is_empty() {
            return Ok(());
        }
        let database = self.0.chats.get().ok_or("the chat database is not open")?;
        let update = json!({ "title": title }).to_string();
        update_process_json(&database, chat, &update, &["title".to_owned()])
            .map_err(|error| error.to_string())?;
        let changed = json!({ "chatId": chat, "change": "updated" });
        rpc::send_event(node, "chat-changed", &changed).await;
        let named = read()?;
        let shown = shown(&named);
        self.name_task(node, chat, if shown.is_empty() { &title } else { &shown }).await
    }

    /// `syncQueueDisplayName`: the chat's task, if it is still queued here.
    async fn name_task(&self, node: &Upstream, chat: &str, title: &str) -> Result<(), String> {
        let Some(task) = chat.strip_prefix(QUEUE_PREFIX) else { return Ok(()) };
        let found = self.0.queues.read(None, |queue| queue.tasks.task(task).map(|_| queue.id));
        let Some(queue) = found.into_iter().flatten().next() else { return Ok(()) };
        let update = Js::obj(vec![("displayName", Js::str(title))]);
        task_queues::change(node, queue, "updateTask", vec![Js::str(task), update])
            .await
            .map_err(|error| error.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chat(value: Value) -> Js {
        Js::parse(&value.to_string()).unwrap()
    }

    fn turns(user: &str, assistant: Option<&str>) -> Value {
        let mut turns = vec![json!({ "role": "user", "content": user })];
        if let Some(reply) = assistant {
            turns.push(json!({ "role": "assistant", "content": reply }));
        }
        Value::Array(turns)
    }

    #[test]
    fn a_titled_chat_names_its_task_after_its_custom_title_first() {
        let titled = chat(json!({ "title": "T", "conversationTurns": turns("hi", None) }));
        assert_eq!(plan(&titled, "copilot"), Plan::Named("T".into()));
        let custom = chat(json!({
            "title": "T", "customTitle": "Mine", "conversationTurns": turns("hi", None),
        }));
        assert_eq!(plan(&custom, "copilot"), Plan::Named("Mine".into()));
    }

    #[test]
    fn a_chat_with_no_user_text_is_not_named() {
        assert_eq!(plan(&chat(json!({ "conversationTurns": [] })), "copilot"), Plan::Nothing);
        let blank = chat(json!({ "conversationTurns": turns("   ", Some("reply")) }));
        assert_eq!(plan(&blank, "copilot"), Plan::Nothing);
    }

    #[test]
    fn the_chat_s_recorded_provider_names_it_with_its_cheapest_model() {
        let session = chat(json!({
            "activeProviderSession": { "provider": "claude" },
            "metadata": { "provider": "codex" },
            "conversationTurns": turns("Fix the build", Some("Done")),
        }));
        let Plan::Ask { policy, prompt } = plan(&session, "copilot") else { panic!() };
        assert_eq!(policy, title_generation_policy("claude").unwrap());
        let expected = title_prompt(&units("Fix the build"), &units("Done"));
        assert_eq!(prompt, String::from_utf16_lossy(&expected));
        let metadata = chat(json!({
            "metadata": { "provider": "codex" }, "conversationTurns": turns("Fix", None),
        }));
        let Plan::Ask { policy, .. } = plan(&metadata, "copilot") else { panic!() };
        assert_eq!(policy.provider, "codex");
        // Neither recorded: the turn's provider.
        let none = chat(json!({ "conversationTurns": turns("Fix", None) }));
        let Plan::Ask { policy, .. } = plan(&none, "claude") else { panic!() };
        assert_eq!(policy.provider, "claude");
        // Freehand's chats are named by Copilot.
        let freehand = chat(json!({
            "metadata": { "provider": "freehand" }, "conversationTurns": turns("Fix", None),
        }));
        let Plan::Ask { policy, .. } = plan(&freehand, "copilot") else { panic!() };
        assert_eq!(policy.provider, "copilot");
    }
}
