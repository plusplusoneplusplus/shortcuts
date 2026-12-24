//! The approval cards that calls wait for when no Node server runs, for
//! [`crate::own_turn_tools`]: what coc's `askApproval`
//! (`server/llm-tools/ask-user-tool.ts`) and the wiring in its
//! `chat-base-executor.ts` do.
//!
//! A card is kept with the chat (`pendingAskUser`) beside the questions that
//! `ask_user` posted, and shown on the live turn. A call goes on only when the
//! user picked one of the two approvals: a skip, any other answer, the end of
//! the turn and every failure refuse it. The cards of an earlier process hold
//! nothing any more: answering one is [`crate::own_questions`]'.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use coc_native_core::llm_tools::run_ready;
use coc_native_core::ralph::json::Js;
use serde_json::{json, Value};
use tokio::sync::oneshot;

use crate::agent_tools::questions::{keep_held, list, rule};
use crate::chat_database::ChatDatabase;
use crate::own_changes::OwnChanges;
use crate::services::sandbox_service::NoHost;
use crate::turn_guard::Decision;

pub struct Cards {
    chats: Option<ChatDatabase>,
    changes: Arc<OwnChanges>,
    /// The oldest first.
    held: Arc<Mutex<Vec<Held>>>,
}

/// A card that a call of `turn` waits for.
struct Held {
    turn: String,
    chat: String,
    batch: String,
    question: Js,
    said: oneshot::Sender<Decision>,
}

/// A card that was made and not shown yet, for [`Cards::answer`].
pub struct Card {
    chat: String,
    batch: String,
    said: oneshot::Receiver<Decision>,
}

fn event(kind: &str, question: Option<&Js>) -> Js {
    let mut event = vec![("type", Js::str(kind))];
    event.extend(question.map(|question| ("askUser", question.clone())));
    Js::obj(event)
}

impl Cards {
    pub fn new(chats: Option<ChatDatabase>, changes: Arc<OwnChanges>) -> Self {
        Self { chats, changes, held: Arc::default() }
    }

    fn held(&self) -> MutexGuard<'_, Vec<Held>> {
        self.held.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Make the card for `request` (`AskUserApprovalRequest`).
    pub fn hold(
        &self,
        turn: &str,
        chat: &str,
        turn_index: i64,
        request: &Value,
    ) -> Result<Card, String> {
        let context = Js::obj(vec![("turnIndex", Js::Num(turn_index as f64))]);
        let question = run_ready("askUser.approval", &Js::from_value(request), &context, &NoHost)
            .ok_or("no rule answered")?
            .map_err(|error| error.message)?;
        let batch = question.prop("batchId").js_string();
        let (said, answer) = oneshot::channel();
        self.held().push(Held {
            turn: turn.to_owned(),
            chat: chat.to_owned(),
            batch: batch.clone(),
            question,
            said,
        });
        Ok(Card { chat: chat.to_owned(), batch, said: answer })
    }

    /// Show the card, and wait until the user has answered it or its turn is
    /// over.
    pub async fn answer(&self, card: Card) -> Decision {
        match self.store(&card.chat).await {
            Ok(_) => self.show(&card),
            Err(error) => {
                eprintln!("[coc-server] an approval card was not kept with its chat: {error}");
                self.held().retain(|held| held.batch != card.batch);
            }
        }
        card.said.await.unwrap_or(Decision::Deny)
    }

    /// Unless the turn ended meanwhile, which took the card away.
    fn show(&self, card: &Card) {
        let held = self.held();
        if let Some(held) = held.iter().find(|held| held.batch == card.batch) {
            self.publish(&card.chat, event("ask-user", Some(&held.question)));
        }
    }

    /// Hand in the user's answers; `false` if they don't answer the card, which
    /// then still waits. `None`: no call waits for this card.
    pub async fn settle(&self, chat: &str, batch: &str, answers: &Value) -> Option<bool> {
        let is_it = |held: &Held| held.chat == chat && held.batch == batch;
        let question = self.held().iter().find(|held| is_it(held))?.question.clone();
        let given =
            vec![("questions", Js::Arr(vec![question])), ("answers", Js::from_value(answers))];
        let read = rule("askUser.validate", given).unwrap_or(Js::Undef);
        if !read.prop("valid").truthy() {
            return Some(false);
        }
        let decision = decided(&list(read.prop("answers")));
        let held = {
            let mut cards = self.held();
            let at = cards.iter().position(is_it)?;
            cards.remove(at)
        };
        self.changed(chat).await;
        // An error means that nothing waits any more.
        let _ = held.said.send(decision);
        Some(true)
    }

    /// The turn is over: its cards go away, and their calls are refused.
    pub async fn end(&self, turn: &str, chat: &str) {
        let gone = {
            let mut cards = self.held();
            let before = cards.len();
            cards.retain(|held| held.turn != turn);
            before != cards.len()
        };
        if gone {
            self.changed(chat).await;
        }
    }

    /// `ask_user` posted `questions`, which replaced the cards kept so far.
    pub async fn posted(&self, chat: &str, questions: &[Js]) {
        if self.held().iter().any(|held| held.chat == chat) {
            if let Err(error) = self.store(chat).await {
                eprintln!("[coc-server] an approval card was not kept with its chat: {error}");
            }
        }
        for question in questions {
            self.publish(chat, event("ask-user", Some(question)));
        }
    }

    /// Show what is left open: the first card, as one shows at a time.
    pub fn show_open(&self, chat: &str, open: &[Js]) {
        let Some(first) = open.first().map(|question| question.prop("batchId")) else {
            return self.publish(chat, event("ask-user-cleared", None));
        };
        for question in open.iter().filter(|question| question.prop("batchId") == first) {
            self.publish(chat, event("ask-user", Some(question)));
        }
    }

    /// Fewer cards are held than the chat's record and the pages say.
    async fn changed(&self, chat: &str) {
        match self.store(chat).await {
            Ok(open) => self.show_open(chat, &open),
            Err(error) => {
                eprintln!("[coc-server] an approval card was not taken off its chat: {error}");
            }
        }
    }

    /// Bring the chat's record up to date. Answers its open questions.
    async fn store(&self, chat: &str) -> Result<Vec<Js>, String> {
        let database = self.chats.as_ref().and_then(ChatDatabase::get);
        let database = database.ok_or("the chat database is not open")?;
        let (held, id) = (self.held.clone(), chat.to_owned());
        let keep = move || {
            // Read inside the transaction, so that the last write has the
            // newest cards.
            let of_chat = || {
                let held = held.lock().unwrap_or_else(PoisonError::into_inner);
                let of_chat = held.iter().filter(|held| held.chat == id);
                of_chat.map(|held| held.question.clone()).collect()
            };
            keep_held(&database, &id, of_chat)
        };
        let open = tokio::task::spawn_blocking(keep).await.map_err(|error| error.to_string())?;
        let open = open.map_err(|error| error.to_string())?.ok_or("the chat is gone")?;
        self.changes.tell("chat-changed", &json!({ "chatId": chat, "change": "updated" }));
        Ok(open)
    }

    fn publish(&self, chat: &str, event: Js) {
        let live = self.chats.as_ref().and_then(|chats| chats.live_turns().get(chat));
        if let Some(live) = live {
            live.publish(event);
        }
    }
}

/// The one answer of an approval card. Anything but a yes is a no.
fn decided(answers: &[Js]) -> Decision {
    match answers {
        [answer] if answer.prop("kind") == Js::str("answered") => match answer.prop("answer") {
            Js::Str(said) if said == Decision::ApproveOnce.as_str() => Decision::ApproveOnce,
            Js::Str(said) if said == Decision::ApproveSession.as_str() => Decision::ApproveSession,
            _ => Decision::Deny,
        },
        _ => Decision::Deny,
    }
}
