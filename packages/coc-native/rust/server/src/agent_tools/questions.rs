//! The cards `ask_user` posts: kept with the chat (`pendingAskUser`) and taken
//! off it here, in one transaction with the answers given in chat
//! (`metadata.askUserAnswers`). Node shows a change to the pages and to the
//! messaging app the chat came from.
//!
//! Left to Node (`agent-tool-op`): what it knows of the running turn
//! (`askUser.turn`), and a card with a secret, which holds the call until the
//! user answers (`askUser.wait`).

use coc_native_core::llm_tools::run_ready;
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::{Database, Error as SqliteError};
use coc_native_core::store::process_ops::update_process_json;
use serde_json::json;

use super::{head, BoundHost, ToolError, ToolResult};
use crate::rpc;
use crate::services::sandbox_service::NoHost;

/// Where the answers to posted cards are noted, in the chat's metadata.
pub(crate) const ANSWERS: &str = "askUserAnswers";

/// One of core's `askUser` operations, which ask nothing of a host.
pub(crate) fn rule(op: &str, args: Vec<(&str, Js)>) -> ToolResult {
    run_ready(op, &Js::obj(args), &Js::Undef, &NoHost)
        .unwrap_or_else(|| Err(ToolError::new(format!("{op} did not answer"))))
}

pub(crate) fn list(value: Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items,
        _ => Vec::new(),
    }
}

/// Keep a posted batch beside those that still wait. False without the chat.
/// What a call of an earlier turn was held for is over, so it goes.
pub(crate) fn post(database: &Database, chat: &str, batch: &[Js]) -> Result<bool, SqliteError> {
    database.transaction(|| {
        let Some(chat_head) = head(database, chat)? else { return Ok(false) };
        let mut open = list(chat_head.prop("pendingAskUser"));
        open.retain(|question| question.prop("detached").truthy());
        let detached = |question: &Js| question.spread(vec![("detached", Js::Bool(true))]);
        open.extend(batch.iter().map(detached));
        let updates = Js::obj(vec![("pendingAskUser", Js::Arr(open))]);
        write(database, chat, &updates, &["pendingAskUser"])?;
        Ok(true)
    })
}

/// Keep the cards that calls wait for now (`held`) beside the posted ones, in
/// place of those that nothing waits for any more. Answers all the open ones;
/// `None` without the chat.
pub(crate) fn keep_held(
    database: &Database,
    chat: &str,
    held: impl FnOnce() -> Vec<Js>,
) -> Result<Option<Vec<Js>>, SqliteError> {
    database.transaction(|| {
        let Some(chat_head) = head(database, chat)? else { return Ok(None) };
        let before = list(chat_head.prop("pendingAskUser"));
        let posted = before.iter().filter(|question| question.prop("detached").truthy());
        let mut open: Vec<Js> = posted.cloned().collect();
        open.extend(held());
        if open != before {
            let kept = if open.is_empty() { Js::Undef } else { Js::Arr(open.clone()) };
            let updates = Js::obj(vec![("pendingAskUser", kept)]);
            write(database, chat, &updates, &["pendingAskUser"])?;
        }
        Ok(Some(open))
    })
}

/// What a close answers, and the questions that stay open when it closed any.
type Closed = Result<(Js, Option<Js>), ToolError>;

/// Take the questions the user answered in chat off their cards.
fn close(database: &Database, chat: &str, requests: Js) -> Result<Closed, SqliteError> {
    database.transaction(|| {
        let chat_head = head(database, chat)?.unwrap_or(Js::Undef);
        let pending = chat_head.prop("pendingAskUser");
        let asked = vec![("pending", pending.clone()), ("requests", requests)];
        let settled = match rule("askUser.close", asked) {
            Ok(settled) => settled,
            Err(error) => return Ok(Err(error)),
        };
        let (remaining, result) = (settled.prop("remaining"), settled.prop("result"));
        let closed = list(result.prop("closed"));
        if closed.is_empty() {
            return Ok(Ok((result, None)));
        }
        let open = list(pending.clone());
        let notes = closed.iter().map(|item| {
            let id = item.prop("questionId");
            let question = open.iter().find(|question| question.prop("questionId") == id);
            Js::obj(vec![
                ("questionId", id),
                ("batchId", question.map_or(Js::Undef, |question| question.prop("batchId"))),
                ("answer", item.prop("answer")),
                ("inChat", Js::Bool(true)),
            ])
        });
        let metadata = chat_head.prop("metadata");
        let noted = vec![
            ("existing", metadata.prop(ANSWERS)),
            ("notes", Js::Arr(notes.collect())),
            ("pending", pending),
        ];
        let noted = match rule("askUser.addNotes", noted) {
            Ok(noted) => noted,
            Err(error) => return Ok(Err(error)),
        };
        let updates = Js::obj(vec![
            ("pendingAskUser", remaining.clone()),
            ("metadata", metadata.spread(vec![(ANSWERS, noted)])),
        ]);
        write(database, chat, &updates, &["pendingAskUser", "metadata"])?;
        Ok(Ok((result, Some(remaining))))
    })
}

/// A key without a value is cleared.
fn write(
    database: &Database,
    chat: &str,
    updates: &Js,
    keys: &[&str],
) -> Result<bool, SqliteError> {
    let keys: Vec<String> = keys.iter().map(|key| (*key).to_owned()).collect();
    update_process_json(database, chat, &updates.stringify().unwrap_or_default(), &keys)
}

impl BoundHost<'_> {
    /// `None`: Node answers it.
    pub(super) async fn question_answer(&self, op: &str, args: &[Js]) -> Option<ToolResult> {
        let first = args.first().cloned().unwrap_or(Js::Undef);
        Some(match op {
            "askUser.post" => self.post_card(first).await,
            "askUser.close" => self.close_questions(first).await,
            _ => return None,
        })
    }

    async fn post_card(&self, payloads: Js) -> ToolResult {
        let (chat, batch) = (self.chat.clone(), list(payloads.clone()));
        let kept = self.host.tools.database(move |database| post(database, &chat, &batch)).await?;
        if !kept {
            return Err(ToolError::new(format!("Process '{}' not found.", self.chat)));
        }
        self.show_questions("askUser.posted", payloads).await;
        Ok(Js::Undef)
    }

    async fn close_questions(&self, requests: Js) -> ToolResult {
        let chat = self.chat.clone();
        let closing = move |database: &Database| close(database, &chat, requests);
        let (result, remaining) = self.host.tools.database(closing).await??;
        if let Some(remaining) = remaining {
            self.show_questions("askUser.closed", remaining).await;
        }
        Ok(result)
    }

    /// The change is stored, so a page that is not told now sees it when it
    /// reads the chat again: the agent must not ask twice because of that.
    async fn show_questions(&self, op: &str, questions: Js) {
        if let Some(node) = self.host.tools.0.node.get() {
            let changed = json!({ "chatId": self.chat, "change": "updated" });
            rpc::send_event(node, "chat-changed", &changed).await;
        }
        if let Err(error) = self.host.node(op, vec![questions]).await {
            eprintln!("[coc-server] a question card was not shown: {}", error.message);
        }
    }
}
