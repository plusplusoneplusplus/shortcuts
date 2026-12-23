//! CoC's tools and approval cards of a chat turn that runs here (see
//! `chat_turns`). [`open`] comes after the turn's settings and before its
//! prompt, which says what the tools are for.
//!
//! Node builds the tools, as for its own turns (coc's
//! `server/executors/front-turn-tools.ts`), and does so once per turn: it notes
//! on the chat which of a project's threads the model has been told of.
//! [`AgentTools`] serves exactly those to the agent, and Node puts an approval
//! on an `ask_user` card of the chat, where the user's answer reaches it as for
//! any other card.
//!
//! Both end when [`TurnTools`] is dropped: a call that comes later fails, and an
//! open card goes away. A question with no answer, whether the turn was
//! stopped or a server went away, is an error or a refusal, never a yes.
//!
//! Not here yet: the first message of a commit, note, comment, task or Ralph
//! chat is refused; and the calls a tool script makes, and how an approval of a
//! CoC tool was settled, are not shown in the turn's timeline.

use std::sync::Arc;

use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::agent_tools::{AgentTools, Tool};
use crate::chat_turns::{Ask, CocTools, Settings, Start};
use crate::rpc::{self, Upstream};
use crate::turn_guard::{Approver, Decision};
use crate::turn_prompt;

/// The tools of one turn, until it is dropped.
pub struct TurnTools {
    /// What the prompt says of them.
    pub told: turn_prompt::Tools,
    /// `None` when the turn has none.
    pub tools: Option<CocTools>,
    /// Asks before a dangerous command. `None` when nobody can answer.
    pub approver: Option<Arc<dyn Approver>>,
    _open: Open,
}

/// What ends with the turn.
struct Open {
    node: Upstream,
    agent: AgentTools,
    chat: String,
    turn: String,
    /// The provider's process may stay for the next turn, and keeps the
    /// address and token.
    keep: bool,
}

impl Drop for Open {
    fn drop(&mut self) {
        if self.keep {
            self.agent.end(&self.chat, &self.turn);
        } else {
            self.agent.close(&self.chat, &self.turn);
        }
        let (node, turn) = (self.node.clone(), std::mem::take(&mut self.turn));
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                rpc::send_event(&node, "turn-tools-ended", &json!({ "turn": turn })).await;
            });
        }
    }
}

#[derive(Deserialize)]
struct Built {
    tools: Vec<Tool>,
    overrides: Vec<String>,
    told: turn_prompt::Tools,
}

/// Build and serve the turn's tools. An error is for the user.
pub async fn open(
    node: &Upstream,
    agent: &AgentTools,
    ask: &Ask,
    settings: &Settings,
) -> Result<TurnTools, String> {
    let turn = Uuid::new_v4().to_string();
    let mut payload = ask.payload.clone();
    if let Value::Object(fields) = &mut payload {
        // Files that no tool depends on.
        fields.remove("images");
        fields.remove("attachments");
    }
    let open = Open {
        node: node.clone(),
        agent: agent.clone(),
        chat: ask.turn.process_id.clone(),
        turn: turn.clone(),
        keep: settings.keep_warm,
    };
    let body = json!({
        "turn": turn,
        "sessionId": settings.session_id,
        "request": {
            "chatId": ask.turn.process_id,
            "taskId": ask.turn.task_id,
            "first": ask.start == Start::First,
            "payload": payload,
            "provider": settings.provider,
            "mode": settings.chat_mode,
            "workingDirectory": settings.working_directory,
            "sessionCarriesHistory": settings.session_id.is_some(),
        },
    });
    let unavailable = |error: String| format!("CoC's tools are not available: {error}");
    let answer = rpc::query_and_wait(node, "turn-tools", &body)
        .await
        .map_err(|error| unavailable(error.to_string()))?;
    if let Some(error) = answer["error"].as_str() {
        return Err(error.to_owned());
    }
    let Built { tools, overrides, told } =
        serde_json::from_value(answer).map_err(|error| unavailable(error.to_string()))?;
    let tools = if tools.is_empty() {
        None
    } else {
        let served = agent
            .offer(&open.chat, &turn, tools)
            .map_err(|error| unavailable(error.to_string()))?;
        Some(CocTools {
            url: served.mcp_url,
            token: served.token,
            names: told.names.clone(),
            overrides,
        })
    };
    let approver = settings.attended.then(|| approver(node, &turn));
    Ok(TurnTools { told, tools, approver, _open: open })
}

/// Asks on a card in the chat of the turn that Node knows as `turn`.
pub fn approver(node: &Upstream, turn: &str) -> Arc<dyn Approver> {
    Arc::new(Card { node: node.clone(), turn: turn.to_owned() })
}

struct Card {
    node: Upstream,
    turn: String,
}

#[async_trait]
impl Approver for Card {
    async fn ask(&self, request: &Value) -> Result<Decision, String> {
        let body = json!({ "turn": self.turn, "request": request });
        let answer = rpc::query_and_wait(&self.node, "turn-approval", &body)
            .await
            .map_err(|error| error.to_string())?;
        match answer.as_str() {
            Some("approve-once") => Ok(Decision::ApproveOnce),
            Some("approve-session") => Ok(Decision::ApproveSession),
            _ => Ok(Decision::Deny),
        }
    }
}
