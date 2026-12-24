//! What the parts of a chat turn that runs here hand each other. Every
//! provider's turn is the same four steps around its [`Provider`]:
//!
//! 1. `turn_settings` picks where and on what the turn runs: [`Ask`] to
//!    [`Settings`]. It comes first, since the prompt depends on the provider,
//!    the model and the folder.
//! 2. `turn_prompt` writes what the model is told: [`Ask`] and [`Settings`] to
//!    [`Prompt`].
//! 3. The provider runs it with [`send_options`], and reports on the way
//!    ([`Event`]) and at the end ([`Reply`]). It gets the three above as one
//!    [`Prepared`] turn, and [`Links`] to what goes on around it.
//! 4. `turn_end` handles those: it stores the final turn and the chat's new
//!    state, and gives the queue its [`crate::turns::Outcome`].
//!
//! A step that fails ends the turn with its message, which the user reads;
//! nothing is tried again in Node. [`crate::chat_runner`] takes the turns of the
//! providers whose `COC_TURN_OWNER_…` switch is on through these steps.

use std::sync::Arc;

use async_trait::async_trait;
use coc_native_core::ralph::json::Js;
use serde::Serialize;
use serde_json::{Map, Value};
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

use crate::one_shot::{Question, Reply as Answer};
use crate::turn_guard::Guard;
use crate::turns::Turn;

/// What starts the turn.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Start {
    /// The chat's first message.
    First,
    /// A later message.
    FollowUp,
    /// The answers to an `ask_user` card a restart left open. The chat's
    /// `pendingAskUserAnswer` holds them; the payload's prompt is a placeholder.
    Answers,
}

/// The queued task a turn is for, and its chat.
#[derive(Clone, Debug)]
pub struct Ask {
    pub turn: Turn,
    /// Node's `ChatPayload` and task config, as queued.
    pub payload: Value,
    pub config: Value,
    /// The chat as stored when the turn starts (Node's `AIProcess`), without
    /// anything the turn itself writes.
    pub chat: Value,
    pub start: Start,
}

impl Ask {
    pub fn new(turn: Turn, chat: Value) -> Result<Self, String> {
        let read = |name: &str, text: &str| -> Result<Value, String> {
            match serde_json::from_str(text) {
                Ok(value @ Value::Object(_)) => Ok(value),
                _ => Err(format!("The task's {name} could not be read.")),
            }
        };
        let payload = read("payload", &turn.payload)?;
        let config = read("config", &turn.config)?;
        let start = if payload["processId"].as_str().is_none_or(str::is_empty) {
            Start::First
        } else if payload["context"]["askUserResume"] == true {
            Start::Answers
        } else {
            Start::FollowUp
        };
        Ok(Self { turn, payload, config, chat, start })
    }

    /// The message as the user wrote it.
    pub fn text(&self) -> &str {
        self.payload["prompt"].as_str().unwrap_or_default()
    }
}

/// Where and on what a turn runs. Serialized, the fields are those of Node's
/// `SendMessageOptions`.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// `copilot`, `codex` or `claude`.
    #[serde(skip)]
    pub provider: String,
    /// CoC's mode for the turn: `ask`, `autopilot` or `ralph`.
    #[serde(skip)]
    pub chat_mode: String,
    /// The provider's mode for it: `interactive` or `autopilot`. Empty leaves it
    /// to the provider.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub mode: String,
    /// `None` for the provider's own default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// The model is the repo's default, not one picked for this chat.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub model_is_default: bool,
    /// The model's entry in the provider's list, when it is known.
    #[serde(skip)]
    pub model_info: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    /// What the chat's own effort becomes (`Some(None)`: it has none);
    /// `None` leaves it.
    #[serde(skip)]
    pub chat_effort: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_tier: Option<String>,
    /// The provider's session to resume. `None` starts a new one, and the
    /// prompt then carries what the chat holds so far.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// Fail when `session_id` can't be resumed, rather than start a new one.
    #[serde(skip)]
    pub strict_resume: bool,
    pub working_directory: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub additional_directories: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub read_only_directories: Vec<String>,
    /// What the model is told about the project the chat belongs to. The prompt
    /// carries it when the session does not have it yet.
    #[serde(skip)]
    pub project_context: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<Value>,
    /// The folder the attachments were saved in for this turn, to remove at
    /// its end.
    #[serde(skip)]
    pub attachments_dir: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugin_directories: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub environment_variables: Option<Map<String, Value>>,
    /// The only servers to use. `None` reads the user's and the folder's files.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mcp_servers: Option<Map<String, Value>>,
    /// `{enabled, backgroundCompactionThreshold?}`.
    pub infinite_sessions: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub codex_thread_config: Option<Value>,
    /// The proxy Codex sends its requests to (`codex.baseUrl`); empty for none.
    #[serde(skip)]
    pub codex_base_url: String,
    pub timeout_ms: f64,
    pub idle_timeout_ms: f64,
    /// Keep the provider's process for the chat's next turn, and never let it
    /// time out.
    #[serde(skip)]
    pub keep_warm: bool,
    #[serde(skip)]
    pub pin_warm: bool,
    /// Allow what the provider asks permission for; otherwise refuse it all.
    #[serde(skip)]
    pub approve_permissions: bool,
    /// Ask the user before a dangerous command, whatever is allowed.
    #[serde(skip)]
    pub guard_commands: bool,
    /// Someone wrote the message and can answer. Without anyone, as when a
    /// timer starts the turn, what would be asked is refused.
    #[serde(skip)]
    pub attended: bool,
    /// Look for MCP servers that want the user to sign in ([`Event::SignIn`]).
    #[serde(skip)]
    pub sign_ins: bool,
}

/// What the model is told. Serialized like [`Settings`].
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Prompt {
    pub prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub system_message: Option<Value>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub skill_directories: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub disabled_skills: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub available_tools: Option<Vec<String>>,
    /// The provider's own tools that are off.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub excluded_tools: Vec<String>,
    /// The names of CoC's tools the turn gets.
    #[serde(skip)]
    pub coc_tools: Vec<String>,
    /// A long message that was saved to a file. Step 4 deletes it.
    #[serde(skip)]
    pub paste_file: Option<String>,
    /// What step 4 records as the chat's style once the model has answered.
    #[serde(skip)]
    pub style: Option<Style>,
}

/// The chat's style for the turn.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Style {
    pub name: String,
    /// What the prompt starts with; `None` when the session still has it, and
    /// for the default style.
    pub block: Option<String>,
}

/// CoC's own tools, as an MCP server on this computer for the length of the
/// turn. No `Debug`: the token opens it.
#[derive(Clone)]
pub struct CocTools {
    /// The streamable HTTP endpoint.
    pub url: String,
    /// Its bearer token.
    pub token: String,
    /// The tools it offers.
    pub names: Vec<String>,
    /// Those of them that replace the provider's own tool of the same name.
    pub overrides: Vec<String>,
}

/// A turn that is ready to run.
#[derive(Clone)]
pub struct Prepared {
    pub ask: Ask,
    pub settings: Settings,
    pub prompt: Prompt,
    /// `None` when the turn gets none.
    pub tools: Option<CocTools>,
}

/// The turn as the providers' `run` operations take it: Node's
/// `SendMessageOptions`, without its callbacks. `writesTurn` and `processId`
/// have the provider write the reply into the chat's live turn itself.
pub fn send_options(ask: &Ask, settings: &Settings, prompt: &Prompt) -> Map<String, Value> {
    let fields = |part: serde_json::Result<Value>| match part {
        Ok(Value::Object(fields)) => fields,
        _ => unreachable!("a struct with text keys is an object"),
    };
    let mut options = fields(serde_json::to_value(settings));
    options.extend(fields(serde_json::to_value(prompt)));
    options.insert("processId".into(), ask.turn.process_id.clone().into());
    options.insert("writesTurn".into(), true.into());
    if ask.start != Start::First {
        match ask.payload.get("deliveryMode") {
            // A later round of a goal says nothing.
            Some(Value::Null) => {}
            mode => {
                let now = mode.is_some_and(|mode| mode == "immediate");
                let mode = if now { "immediate" } else { "enqueue" };
                options.insert("deliveryMode".into(), mode.into());
            }
        }
    }
    if settings.strict_resume {
        options.insert("strictSessionResume".into(), true.into());
    }
    if settings.mcp_servers.is_some() {
        options.insert("loadDefaultMcpConfig".into(), false.into());
    }
    if settings.keep_warm {
        options.insert("keepWarm".into(), true.into());
        options.insert("warmKey".into(), ask.turn.process_id.clone().into());
        if settings.pin_warm {
            options.insert("pinWarm".into(), true.into());
        }
    }
    options
}

/// What a provider reports before its turn ends. Text and tool calls are not
/// here: it writes those into the live turn.
#[derive(Clone, Debug, PartialEq)]
pub enum Event {
    /// The provider's session exists; from here the chat can be resumed.
    Session(String),
    /// Node's `TokenUsage`, so far.
    Usage(Value),
    /// Node's `BackgroundTasksInfo`, whenever it changes.
    BackgroundTasks(Value),
    /// Node's `CompactionEvent`.
    Compaction(Value),
    /// The tools the session has, as Node's `RuntimeToolInventory`.
    Tools(Value),
    /// Node's `McpOAuthRequiredEvent`: a server wants the user to sign in.
    SignIn(Value),
    /// How the guard settled a dangerous command: `{ruleId, decision,
    /// fromSessionApproval, timestamp}`, for the chat's audit trail.
    Guarded(Value),
}

/// A message the user sent into the running turn.
pub struct Steer {
    pub text: String,
    /// As in [`Settings::attachments`].
    pub attachments: Vec<Value>,
    /// Says whether the turn took it; one it did not take waits in the queue.
    pub taken: oneshot::Sender<bool>,
}

/// What goes on around a running turn.
pub struct Links {
    pub events: mpsc::UnboundedSender<Event>,
    pub steers: mpsc::UnboundedReceiver<Steer>,
    /// Fires when the user stops the turn.
    pub cancel: CancellationToken,
    /// Asked before every shell command the provider wants permission for.
    pub guard: Guard,
    pub mcp_tokens: Arc<dyn McpTokens>,
}

/// Signs in to the MCP servers whose account CoC keeps (Microsoft Teams).
#[async_trait]
pub trait McpTokens: Send + Sync {
    /// `request` and the answer are those of Node's `onMcpAuthRequest`.
    async fn answer(&self, request: &Value) -> Result<Value, String>;
}

/// How a provider's turn ended.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Reply {
    /// `None` when it answered; otherwise what went wrong, for the user.
    pub error: Option<String>,
    /// The answer, or what there was of it.
    pub text: String,
    pub session_id: Option<String>,
    /// The model that ran it, if the provider says.
    pub model: Option<String>,
    /// Node's `TokenUsage`.
    pub usage: Option<Value>,
    /// Copilot's id of the user's message, which a rewind goes back to.
    pub user_message_event_id: Option<String>,
    /// The turn's tool calls as they are stored, when the provider knows more
    /// of them than the live turn has: Copilot's say what was permitted.
    pub tool_calls: Option<Vec<Js>>,
}

/// A chat whose history its provider shortens.
#[derive(Clone, Debug)]
pub struct Compaction {
    pub chat: String,
    /// The chat's session, of which no turn is running.
    pub session_id: String,
    /// Empty when the chat has no folder.
    pub working_directory: String,
    /// What the summary should keep or leave out, in the user's words.
    pub instructions: Option<String>,
    /// Where Codex sends its requests; empty for its own place.
    pub codex_base_url: String,
}

/// A chat that goes back to before one of its messages.
#[derive(Clone, Debug)]
pub struct Rewind {
    pub chat: String,
    /// The chat's session, of which no turn is running.
    pub session_id: String,
    /// Empty when the chat has no folder.
    pub working_directory: String,
    /// The provider's id of the message. It and all after it go.
    pub event_id: String,
}

/// Why a history was not shortened.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CompactError {
    /// The provider has no such thing.
    Unsupported,
    /// What went wrong, for the user.
    Failed(String),
}

impl From<String> for CompactError {
    fn from(message: String) -> Self {
        Self::Failed(message)
    }
}

/// Runs a prepared turn on one provider.
#[async_trait]
pub trait Provider: Send + Sync {
    /// Run it to its end. When it is stopped, the provider ends its work and
    /// still replies with what there was. The live turn is begun before this
    /// and finished after it.
    async fn run(&self, turn: &Prepared, links: Links) -> Reply;

    /// Waits for what a stopped turn of the chat still ran when `run` replied:
    /// the reply is stored first, or the user's next message could come
    /// before it.
    async fn work_ended(&self, _chat: &str) {}

    /// Shorten the history of a chat's session in place. Answers Node's
    /// `CompactResult`; one without `success` found nothing to shorten.
    async fn compact(&self, _compaction: &Compaction) -> Result<Js, CompactError> {
        Err(CompactError::Unsupported)
    }

    /// Take a chat's session back to before a message, and end what it keeps
    /// running for it. Answers the id of the session that the chat goes on
    /// with when that is a new one. Files stay as they are.
    async fn rewind(&self, _rewind: &Rewind) -> Result<Option<String>, CompactError> {
        Err(CompactError::Unsupported)
    }

    /// The answer to a question outside any chat, asked in a new session
    /// without CoC's tools. Copilot and Claude may do nothing there; Codex keeps
    /// its own tools, as with Node, and sends its requests to
    /// `codex_base_url`, if any. Dropping the call stops the model.
    async fn answer(&self, _question: Question, _codex_base_url: &str) -> Result<Answer, String> {
        Err("This provider answers no questions outside a chat.".to_owned())
    }

    /// End what it keeps running for the chat's next turn, which runs elsewhere.
    async fn leave(&self, _chat: &str) {}

    /// End the clients held for any of these chats.
    async fn leave_many(&self, chats: &[&str]) {
        for chat in chats {
            self.leave(chat).await;
        }
    }

    /// End everything it keeps running: this process stops.
    async fn stop(&self) {}
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn ask(payload: Value) -> Result<Ask, String> {
        let turn = Turn {
            queue: 1,
            task_id: "task".into(),
            attempt: 1,
            process_id: "chat".into(),
            repo_id: "repo".into(),
            root_path: "/repo".into(),
            task_type: "chat".into(),
            kind: "chat".into(),
            provider: "copilot".into(),
            timeout_ms: None,
            payload: payload.to_string(),
            config: "{}".into(),
        };
        Ask::new(turn, json!({}))
    }

    #[test]
    fn an_ask_knows_what_started_it() {
        let first = ask(json!({ "prompt": "hi" })).unwrap();
        assert_eq!((first.start, first.text()), (Start::First, "hi"));
        assert_eq!(ask(json!({ "processId": "" })).unwrap().start, Start::First);
        assert_eq!(ask(json!({ "processId": "chat" })).unwrap().start, Start::FollowUp);
        let answers = json!({ "processId": "chat", "context": { "askUserResume": true } });
        assert_eq!(ask(answers).unwrap().start, Start::Answers);
        assert_eq!(ask(json!("no")).unwrap_err(), "The task's payload could not be read.");
    }

    #[test]
    fn options_have_nodes_names_and_leave_out_what_is_not_set() {
        let ask = ask(json!({ "prompt": "hi" })).unwrap();
        let mut settings = Settings {
            provider: "copilot".into(),
            mode: "interactive".into(),
            working_directory: "/repo".into(),
            infinite_sessions: json!({ "enabled": true }),
            timeout_ms: 5.0,
            idle_timeout_ms: 2.0,
            ..Settings::default()
        };
        let mut prompt = Prompt { prompt: "Hi!".into(), ..Prompt::default() };
        assert_eq!(
            Value::Object(send_options(&ask, &settings, &prompt)),
            json!({
                "prompt": "Hi!", "mode": "interactive", "workingDirectory": "/repo",
                "infiniteSessions": { "enabled": true }, "timeoutMs": 5.0, "idleTimeoutMs": 2.0,
                "processId": "chat", "writesTurn": true,
            })
        );

        let mut ask = ask;
        ask.start = Start::FollowUp;
        settings.strict_resume = true;
        settings.mcp_servers = Some(Map::new());
        settings.keep_warm = true;
        settings.pin_warm = true;
        settings.session_id = Some("s".into());
        prompt.excluded_tools = vec!["store_memory".into()];
        let options = Value::Object(send_options(&ask, &settings, &prompt));
        assert_eq!(options["mcpServers"], json!({}));
        assert_eq!(options["loadDefaultMcpConfig"], false);
        assert_eq!(options["strictSessionResume"], true);
        assert_eq!(options["deliveryMode"], "enqueue");
        ask.payload["deliveryMode"] = "immediate".into();
        assert_eq!(send_options(&ask, &settings, &prompt)["deliveryMode"], "immediate");
        assert_eq!((&options["warmKey"], &options["pinWarm"]), (&json!("chat"), &json!(true)));
        assert_eq!(options["sessionId"], "s");
        assert_eq!(options["excludedTools"], json!(["store_memory"]));
    }
}
