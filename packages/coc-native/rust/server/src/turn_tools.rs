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
//! Both end when the turn is over or stopped ([`TurnTools::end`]): a call that comes later fails, and an
//! open card goes away. A question with no answer, whether the turn was
//! stopped or a server went away, is an error or a refusal, never a yes.
//!
//! The calls a tool script makes, and how an approval of a CoC tool was
//! settled, Node puts on the chat's live turn (`turn_writes`).

use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use async_trait::async_trait;
use coc_base::CancellationToken;
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::agent_tools::{AgentTools, Tool};
use crate::chat_turns::{Ask, CocTools, Settings, Start};
use crate::rpc::{self, Upstream};
use crate::turn_guard::{Approver, Decision};
use crate::turn_prompt;

/// The tools of one turn, until [`TurnTools::end`] or its drop.
pub struct TurnTools {
    /// What the prompt says of them.
    pub told: turn_prompt::Tools,
    /// `None` when the turn has none.
    pub tools: Option<CocTools>,
    /// Asks before a dangerous command. `None` when nobody can answer.
    pub approver: Option<Arc<dyn Approver>>,
    open: Open,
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
    answered: AtomicBool,
    over: AtomicBool,
}

impl TurnTools {
    /// The model has replied. Without this, as when the turn fails or is
    /// stopped, the comments a "Resolve with AI" chat was given stay open.
    pub fn answered(&self) {
        self.open.answered.store(true, Ordering::Relaxed);
    }

    /// End them as a drop does, and wait until the open cards are off the chat.
    pub async fn end(&self) {
        if let Some(told) = self.open.end() {
            let _ = tokio::spawn(told).await;
        }
    }
}

impl Open {
    /// End the tools. What is left is to tell who keeps the cards; `None` when
    /// that was given out before.
    fn end(&self) -> Option<impl Future<Output = ()> + Send + 'static> {
        if self.over.swap(true, Ordering::Relaxed) {
            return None;
        }
        if self.keep {
            self.agent.end(&self.chat, &self.turn);
        } else {
            self.agent.close(&self.chat, &self.turn);
        }
        let ended = json!({ "turn": self.turn });
        let answered = self.answered.load(Ordering::Relaxed);
        let resolved = self.agent.resolved(&self.turn).filter(|_| answered);
        let (node, agent) = (self.node.clone(), self.agent.clone());
        Some(async move {
            if let Some(resolved) = resolved {
                agent.save_resolved(resolved).await;
            }
            rpc::send_event(&node, "turn-tools-ended", &ended).await;
        })
    }
}

impl Drop for Open {
    fn drop(&mut self) {
        if let (Some(told), Ok(runtime)) = (self.end(), tokio::runtime::Handle::try_current()) {
            runtime.spawn(told);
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
    stop: &CancellationToken,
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
        answered: AtomicBool::new(false),
        over: AtomicBool::new(false),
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
    if tools.iter().any(|tool| tool.name == "resolve_comment") {
        agent.resolves(&turn, &ask.payload);
    }
    let tools = if tools.is_empty() {
        None
    } else {
        let served = agent
            .offer(&open.chat, &turn, tools, stop)
            .map_err(|error| unavailable(error.to_string()))?;
        Some(CocTools {
            url: served.mcp_url,
            token: served.token,
            names: told.names.clone(),
            overrides,
        })
    };
    let approver = settings.attended.then(|| approver(node, &turn));
    Ok(TurnTools { told, tools, approver, open })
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
