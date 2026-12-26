//! The cards that calls wait for when no Node server runs, for
//! [`crate::own_turn_tools`]: what coc's `askApproval` and `emitAndWait`
//! (`server/llm-tools/ask-user-tool.ts`) and the wiring in its
//! `chat-base-executor.ts` do.
//!
//! A card is kept with the chat (`pendingAskUser`) beside the questions that
//! `ask_user` posted, and shown on the live turn. A call goes on only when the
//! user picked one of the two approvals: a skip, any other answer, the end of
//! the turn and every failure refuse it. The cards of an earlier process hold
//! nothing any more: answering one is [`crate::own_questions`]'.
//!
//! A card with a `sensitive-input` question waits for the receipt of the
//! page that took the secret. What an answer to it may carry is fixed
//! ([`carries_more`]): the server never sees the value, and a client that
//! sends one anyway is refused with a text that says nothing of it.

use std::sync::atomic::{AtomicBool, Ordering};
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
    /// The server is stopping: no card is made any more.
    stopped: Arc<AtomicBool>,
}

/// A card that a call of `turn` waits for.
struct Held {
    turn: String,
    chat: String,
    batch: String,
    questions: Vec<Js>,
    said: Waiter,
}

enum Waiter {
    Approval(oneshot::Sender<Decision>),
    /// The checked answers of a batch.
    Answers(oneshot::Sender<Vec<Js>>),
}

/// What became of an answer to a card that a call waits for.
pub enum Settle {
    Taken,
    /// Not an answer to the card, which still waits.
    NotAnswer,
    /// A secret's card, and the answer is not one that may be given to it.
    SecretRefused,
}

/// The fixed text of [`Settle::SecretRefused`]. It repeats nothing of the
/// answer.
pub const SECRET_REFUSED: &str = "A sensitive-input question takes only a receipt, a skip or a request for more context. The answer was refused and not kept.";

/// A card of questions that was made and not shown yet, for [`Cards::wait`].
pub struct Questions {
    chat: String,
    batch: String,
    said: oneshot::Receiver<Vec<Js>>,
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
        Self { chats, changes, held: Arc::default(), stopped: Arc::default() }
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
        let (questions, said) = (vec![question], Waiter::Approval(said));
        let mut held = self.held();
        if self.stopped.load(Ordering::SeqCst) {
            // The dropped sender refuses the call.
            return Ok(Card { chat: chat.to_owned(), batch, said: answer });
        }
        held.push(Held {
            turn: turn.to_owned(),
            chat: chat.to_owned(),
            batch: batch.clone(),
            questions,
            said,
        });
        Ok(Card { chat: chat.to_owned(), batch, said: answer })
    }

    /// Make the card for the questions of one batch (`emitAndWait`).
    pub fn hold_questions(&self, turn: &str, chat: &str, questions: Vec<Js>) -> Questions {
        let batch = questions.first().map(|first| first.prop("batchId").js_string());
        let batch = batch.unwrap_or_default();
        let (said, answers) = oneshot::channel();
        let mut held = self.held();
        if !self.stopped.load(Ordering::SeqCst) {
            held.push(Held {
                turn: turn.to_owned(),
                chat: chat.to_owned(),
                batch: batch.clone(),
                questions,
                said: Waiter::Answers(said),
            });
        }
        Questions { chat: chat.to_owned(), batch, said: answers }
    }

    /// Show the card, and wait until the user has answered it or its turn is
    /// over.
    pub async fn answer(&self, card: Card) -> Decision {
        self.open(&card.chat, &card.batch).await;
        card.said.await.unwrap_or(Decision::Deny)
    }

    /// Show the card, and wait for the checked answers of all its questions.
    /// `None`: the turn is over, or the card could not be kept.
    pub async fn wait(&self, card: Questions) -> Option<Vec<Js>> {
        self.open(&card.chat, &card.batch).await;
        card.said.await.ok()
    }

    async fn open(&self, chat: &str, batch: &str) {
        match self.store(chat).await {
            Ok(_) => self.show(chat, batch),
            Err(error) => {
                eprintln!("[coc-server] a card was not kept with its chat: {error}");
                self.held().retain(|held| held.batch != batch);
            }
        }
    }

    /// Unless the turn ended meanwhile, which took the card away.
    fn show(&self, chat: &str, batch: &str) {
        let held = self.held();
        if let Some(held) = held.iter().find(|held| held.batch == batch) {
            for question in &held.questions {
                self.publish(chat, event("ask-user", Some(question)));
            }
        }
    }

    /// Hand in the user's answers. An answer that is none leaves the card
    /// waiting. `None`: no call waits for this card.
    pub async fn settle(&self, chat: &str, batch: &str, answers: &Value) -> Option<Settle> {
        let is_it = |held: &Held| held.chat == chat && held.batch == batch;
        let questions = self.held().iter().find(|held| is_it(held))?.questions.clone();
        let answers = Js::from_value(answers);
        let secret = questions.iter().any(is_secret);
        if secret && carries_more(&questions, &answers) {
            return Some(Settle::SecretRefused);
        }
        // The rule reads the domain beside the sink.
        let flat = |question: &Js| {
            question.spread(vec![("domain", question.prop("sinkArgs").prop("domain"))])
        };
        let flat = questions.iter().map(flat).collect();
        let given = vec![("questions", Js::Arr(flat)), ("answers", answers)];
        let read = rule("askUser.validate", given).unwrap_or(Js::Undef);
        if !read.prop("valid").truthy() {
            return Some(if secret { Settle::SecretRefused } else { Settle::NotAnswer });
        }
        let answers = list(read.prop("answers"));
        let held = {
            let mut cards = self.held();
            let at = cards.iter().position(is_it)?;
            cards.remove(at)
        };
        self.changed(chat).await;
        // An error means that nothing waits any more.
        match held.said {
            Waiter::Approval(said) => {
                let _ = said.send(decided(&answers));
            }
            Waiter::Answers(said) => {
                let _ = said.send(answers);
            }
        }
        Some(Settle::Taken)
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

    /// The server is stopping: every card goes away, the calls that wait for
    /// them are refused (approvals) or cancelled (questions), and no card is
    /// made after this.
    pub async fn end_all(&self) {
        let chats: Vec<String> = {
            let mut cards = self.held();
            self.stopped.store(true, Ordering::SeqCst);
            let chats = cards.iter().map(|held| held.chat.clone()).collect();
            cards.clear();
            chats
        };
        let mut seen = Vec::new();
        for chat in chats.into_iter().filter(|chat| {
            let new = !seen.contains(chat);
            seen.push(chat.clone());
            new
        }) {
            self.changed(&chat).await;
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
                of_chat.flat_map(|held| held.questions.clone()).collect()
            };
            keep_held(&database, &id, of_chat)
        };
        let open = tokio::task::spawn_blocking(keep).await.map_err(|error| error.to_string())?;
        let open = open.map_err(|error| error.to_string())?.ok_or("the chat is gone")?;
        self.changes.tell("chat-changed", &json!({ "chatId": chat, "change": "updated" }));
        Ok(open)
    }

    fn publish(&self, chat: &str, event: Js) {
        if let Some(chats) = &self.chats {
            chats.live_turns().tell(chat, event);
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

fn is_secret(question: &Js) -> bool {
    question.prop("type") == Js::str("sensitive-input")
}

/// Whether `answers` give a `sensitive-input` question of `questions` more than
/// a receipt, a skip or a request for more context: any other field, such as
/// the value or its options, or a reason that is none of those two. A note is
/// for the agent, and only with a request for more context, which is no
/// receipt and no skip.
fn carries_more(questions: &[Js], answers: &Js) -> bool {
    const FIELDS: [&str; 5] = ["questionId", "skipped", "deferred", "reason", "receipt"];
    list(answers.clone()).iter().any(|answer| {
        let id = answer.prop("questionId");
        let secret =
            questions.iter().any(|asked| is_secret(asked) && asked.prop("questionId") == id);
        let reason = answer.prop("reason");
        let reasons = [Js::Undef, Js::str("unavailable"), Js::str("needs-context")];
        let asks_context = answer.prop("deferred") == Js::Bool(true)
            && answer.prop("skipped") != Js::Bool(true)
            && answer.prop("receipt") == Js::Undef;
        let allowed = |key: &str| FIELDS.contains(&key) || (key == "note" && asks_context);
        secret
            && (answer.spread_entries().iter().any(|(key, _)| !allowed(key))
                || !reasons.contains(&reason))
    })
}
