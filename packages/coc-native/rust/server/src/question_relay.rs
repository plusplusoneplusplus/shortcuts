//! Sends the questions of a chat that somebody started from a chat app to that
//! app, one at a time, and reads the replies as answers: the Rust side of
//! coc's `server/messaging/ask-user-relay.ts`. Each bridge says through a
//! [`QuestionTransport`] where a request came from and how to ask there.
//!
//! Most questions wait in their chat. Their answers are collected here and
//! handed in together, the way the dashboard does it, so the first answer
//! wins. A turn that waits for its questions ([`HeldQuestions`]) gets each
//! answer at once. Nothing here is saved, and a question never times out.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use async_trait::async_trait;
use coc_native_core::messaging::questions::{
    layout, parse_reply, AnswerValue, QuestionReply, QuestionShape,
};
use coc_native_core::messaging::teams::Question as Layout;
use coc_native_core::ralph::json::Js;
use tokio::sync::watch;

use crate::chat_messages::values::text;

const ALREADY_ANSWERED: &str = "This question was already answered.";
const INACTIVE: &str = "This question is no longer active.";
const AMBIGUOUS: &str = "Multiple questions are waiting in this thread. \
                         Reply to a specific question or answer in the dashboard.";

/// How many messages are remembered of those that ended or were handled.
const MAX_REMEMBERED: usize = 2_000;

/// Where a job that a chat app started reports back to.
#[derive(Clone, Debug, PartialEq)]
pub struct Origin {
    /// `whatsapp` or `teams`.
    pub platform: String,
    pub place: Place,
}

impl Origin {
    pub fn from_js(saved: &Js) -> Option<Self> {
        let (platform, chat_key) = (text(saved, "connector"), text(saved, "chatKey"));
        let thread_id = Some(text(saved, "threadId").to_owned()).filter(|id| !id.is_empty());
        let place = Place { chat_key: chat_key.into(), thread_id };
        (!platform.is_empty()).then(|| Origin { platform: platform.into(), place })
    }

    /// As a job's saved row has it.
    pub fn to_js(&self) -> Js {
        let mut fields = vec![
            ("connector", Js::str(&self.platform)),
            ("chatKey", Js::str(&self.place.chat_key)),
        ];
        fields.extend(self.place.thread_id.as_ref().map(|thread| ("threadId", Js::str(thread))));
        Js::obj(fields)
    }
}

/// Where a question is asked.
#[derive(Clone, Debug, PartialEq)]
pub struct Place {
    /// The group or channel.
    pub chat_key: String,
    /// The first message of its thread, which every reply there names.
    pub thread_id: Option<String>,
}

/// The request whose turn asks.
#[derive(Clone, Debug, PartialEq)]
pub struct Request {
    pub chat_id: String,
    /// The bridge's request, or the questions' batch for a job with an origin.
    pub request_id: String,
    pub origin: Option<Origin>,
}

#[async_trait]
pub trait QuestionTransport: Send + Sync {
    fn platform(&self) -> &'static str;

    /// Where the request came from, if this bridge started it.
    fn locate(&self, request: &Request) -> Option<Place>;

    /// Asks one question, and answers the id of its message.
    async fn post(
        &self,
        place: &Place,
        question: &Layout,
        request: &Request,
    ) -> Result<String, String>;

    /// Whether this message asked a question before the last start.
    fn is_past_question(&self, _message_id: &str) -> bool {
        false
    }
}

/// The chats whose questions wait in them.
#[async_trait]
pub trait AskingChats: Send + Sync {
    /// The ids of the questions a chat still has open.
    async fn open_questions(&self, chat_id: &str) -> Result<Vec<String>, String>;

    /// Hands in the answers to all questions of a batch; `false` if they come
    /// too late.
    async fn submit(&self, chat_id: &str, batch_id: &str, answers: Vec<Js>)
        -> Result<bool, String>;
}

#[derive(Clone, Debug, PartialEq)]
pub enum Outcome {
    Answer(AnswerValue),
    Skipped,
    /// The question could not be asked, or its bridge is gone.
    Unavailable,
}

impl Outcome {
    /// As Node's `messaging-held-answer` has it.
    pub fn to_js(self) -> Js {
        match self {
            Outcome::Answer(answer) => Js::obj(vec![("answer", value(answer))]),
            Outcome::Skipped => Js::obj(vec![("skipped", Js::Bool(true))]),
            Outcome::Unavailable => Js::obj(vec![("unavailable", Js::Bool(true))]),
        }
    }
}

/// The questions a turn waits for. The turn keeps its chat's list of open
/// questions up to date. Called while the relay is locked, so it must not call
/// the relay back.
#[async_trait]
pub trait HeldQuestions: Send + Sync {
    fn is_pending(&self, question_id: &str) -> bool;

    /// `false` if the question no longer waits.
    fn settle(&self, question_id: &str, outcome: Outcome) -> bool;

    /// Returns once the question no longer waits, whoever answered it.
    async fn settled(&self, question_id: &str);
}

/// A message somebody sent in a chat app.
#[derive(Clone, Debug, Default)]
pub struct Reply {
    pub chat_key: String,
    pub message_id: String,
    pub reply_to: Option<String>,
    pub text: String,
}

/// What came of a message.
#[derive(Clone, Debug, PartialEq)]
pub enum Handled {
    /// It answers no question: it is a new request.
    No,
    /// It was handled before.
    Before,
    /// It answered a question; the bridge shows that on the message.
    Answered,
    /// It is about a question, and this is what to reply.
    Say(String),
}

/// Questions asked together; [`QuestionRelay::turn_ended`] takes it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct BatchKey(u64);

#[derive(Clone)]
pub struct QuestionRelay(Arc<Shared>);

struct Shared {
    transports: Vec<Arc<dyn QuestionTransport>>,
    chats: Arc<dyn AskingChats>,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    last_key: u64,
    /// The questions that were asked, in order.
    asked: Vec<Asked>,
    /// Those with questions that still wait, or are still to be asked.
    batches: HashMap<BatchKey, Batch>,
    /// Question messages whose batch ended.
    cleared: Remembered,
    /// Messages that were about a question.
    handled: Remembered,
}

/// A question somebody can reply to.
#[derive(Clone)]
struct Asked {
    batch: BatchKey,
    transport: Arc<dyn QuestionTransport>,
    place: Place,
    request: Request,
    question_id: String,
    shape: QuestionShape,
    hint: String,
    message_id: String,
    /// It waits in its chat, not for a turn.
    in_chat: bool,
    answered: bool,
    /// Not answered by a reply here.
    elsewhere: bool,
}

struct Batch {
    chat_id: String,
    id: String,
    held: Option<Arc<dyn HeldQuestions>>,
    questions: Vec<String>,
    /// The answers of questions that wait in their chat.
    answers: HashMap<String, Js>,
    closed: bool,
    /// Told of each answer, and of the end.
    changed: watch::Sender<()>,
}

/// The answers to a whole batch, to hand in.
struct Complete {
    chat_id: String,
    batch_id: String,
    answers: Vec<Js>,
}

/// The newest messages of those added.
#[derive(Default)]
struct Remembered {
    known: HashSet<String>,
    order: VecDeque<String>,
}

impl Remembered {
    fn add(&mut self, platform: &str, message_id: &str) {
        let key = format!("{platform}:{message_id}");
        if self.known.insert(key.clone()) {
            self.order.push_back(key);
        }
        if self.order.len() > MAX_REMEMBERED {
            if let Some(oldest) = self.order.pop_front() {
                self.known.remove(&oldest);
            }
        }
    }

    fn has(&self, platform: &str, message_id: &str) -> bool {
        self.known.contains(&format!("{platform}:{message_id}"))
    }
}

impl State {
    fn is_pending(&self, key: BatchKey, question_id: &str) -> bool {
        let Some(batch) = self.batches.get(&key).filter(|batch| !batch.closed) else {
            return false;
        };
        match &batch.held {
            Some(held) => held.is_pending(question_id),
            None => !batch.answers.contains_key(question_id),
        }
    }

    /// Whether the question still waited; the last answer completes its batch.
    fn settle(
        &mut self,
        key: BatchKey,
        question_id: &str,
        outcome: Outcome,
    ) -> (bool, Option<Complete>) {
        if !self.is_pending(key, question_id) {
            return (false, None);
        }
        let Some(batch) = self.batches.get_mut(&key) else { return (false, None) };
        if let Some(held) = &batch.held {
            return (held.settle(question_id, outcome), None);
        }
        let given = match outcome {
            Outcome::Answer(answer) => ("answer", value(answer)),
            Outcome::Skipped => ("skipped", Js::Bool(true)),
            Outcome::Unavailable => {
                // The batch stays open in the dashboard, with nothing handed in.
                self.close(key);
                return (true, None);
            }
        };
        let answer = Js::obj(vec![("questionId", Js::str(question_id)), given]);
        batch.answers.insert(question_id.to_owned(), answer);
        batch.changed.send_replace(());
        let answers = batch.questions.iter().map(|id| batch.answers.get(id).cloned());
        let complete = answers.collect::<Option<Vec<_>>>().map(|answers| Complete {
            chat_id: batch.chat_id.clone(),
            batch_id: batch.id.clone(),
            answers,
        });
        (true, complete)
    }

    /// Ends a batch, answered or not: a later reply hears that it did.
    fn close(&mut self, key: BatchKey) {
        if let Some(batch) = self.batches.get_mut(&key) {
            batch.closed = true;
            batch.changed.send_replace(());
        }
        let (ended, asked) =
            std::mem::take(&mut self.asked).into_iter().partition(|q| q.batch == key);
        self.asked = asked;
        let ended: Vec<Asked> = ended;
        for question in ended {
            self.cleared.add(question.transport.platform(), &question.message_id);
        }
    }

    fn asked(&mut self, of: &Asked) -> Option<&mut Asked> {
        self.asked.iter_mut().find(|q| q.batch == of.batch && q.question_id == of.question_id)
    }
}

fn value(answer: AnswerValue) -> Js {
    match answer {
        AnswerValue::Flag(flag) => Js::Bool(flag),
        AnswerValue::Text(text) => Js::Str(text),
        AnswerValue::List(list) => Js::Arr(list.into_iter().map(Js::Str).collect()),
    }
}

impl QuestionRelay {
    pub fn new(transports: Vec<Arc<dyn QuestionTransport>>, chats: Arc<dyn AskingChats>) -> Self {
        Self(Arc::new(Shared { transports, chats, state: Mutex::default() }))
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn locate(&self, request: &Request) -> Option<(Arc<dyn QuestionTransport>, Place)> {
        let origin = request.origin.as_ref().map(|origin| origin.platform.as_str());
        let mut transports = self.0.transports.iter();
        transports.find_map(|transport| {
            if origin.is_some_and(|platform| platform != transport.platform()) {
                return None;
            }
            Some((transport.clone(), transport.locate(request)?))
        })
    }

    /// Where the request came from, if a bridge started it. Its questions can
    /// be asked there.
    pub fn origin(&self, request: &Request) -> Option<Origin> {
        let (transport, place) = self.locate(request)?;
        Some(Origin { platform: transport.platform().into(), place })
    }

    /// Asks the questions where the request came from; `None` if no bridge
    /// started it.
    pub fn ask(
        &self,
        request: Request,
        questions: Vec<Js>,
        held: Option<Arc<dyn HeldQuestions>>,
    ) -> Option<BatchKey> {
        let (transport, place) = self.locate(&request)?;
        let id = |question: &Js| text(question, "questionId").to_owned();
        let batch = Batch {
            chat_id: request.chat_id.clone(),
            id: questions.first().map_or("", |first| text(first, "batchId")).to_owned(),
            held,
            questions: questions.iter().map(id).collect(),
            answers: HashMap::new(),
            closed: false,
            changed: watch::Sender::new(()),
        };
        let key = {
            let mut state = self.state();
            state.last_key += 1;
            let key = BatchKey(state.last_key);
            state.batches.insert(key, batch);
            key
        };
        let relay = self.clone();
        tokio::spawn(async move {
            for (index, question) in questions.iter().enumerate() {
                let shape = QuestionShape::read(question);
                let shown = layout(&shape, text(question, "question"), index, questions.len());
                let asked = Asked {
                    batch: key,
                    transport: transport.clone(),
                    place: place.clone(),
                    request: request.clone(),
                    question_id: id(question),
                    shape,
                    hint: shown.hint.clone(),
                    message_id: String::new(),
                    in_chat: false,
                    answered: false,
                    elsewhere: false,
                };
                relay.ask_one(asked, &shown).await;
            }
            relay.state().batches.remove(&key);
        });
        Some(key)
    }

    /// Asks one question, and returns once it no longer waits.
    async fn ask_one(&self, mut asked: Asked, shown: &Layout) {
        let (key, transport) = (asked.batch, asked.transport.clone());
        let (platform, id) = (transport.platform(), asked.question_id.clone());
        if !self.state().is_pending(key, &id) {
            return;
        }
        let sent = transport.post(&asked.place, shown, &asked.request).await;
        let sent = sent.and_then(|message_id| match &*message_id {
            "" => Err("Send returned no message id".into()),
            _ => Ok(message_id),
        });
        let (held, mut changed) = {
            let mut state = self.state();
            match sent {
                Ok(message_id) => asked.message_id = message_id,
                Err(error) => {
                    eprintln!(
                        "[ask-user-relay] Could not post {platform} question; \
                         resolving as unavailable: {error}"
                    );
                    state.settle(key, &id, Outcome::Unavailable);
                    return;
                }
            }
            if !state.is_pending(key, &id) {
                state.cleared.add(platform, &asked.message_id);
                return;
            }
            let Some(batch) = state.batches.get(&key) else { return };
            let waits = (batch.held.clone(), batch.changed.subscribe());
            asked.in_chat = batch.held.is_none();
            state.asked.push(asked.clone());
            waits
        };
        if let Some(held) = held {
            held.settled(&id).await;
        } else {
            while self.state().is_pending(key, &id) && changed.changed().await.is_ok() {}
        }
        if let Some(asked) = self.state().asked(&asked).filter(|asked| !asked.answered) {
            (asked.answered, asked.elsewhere) = (true, true);
        }
    }

    /// How many questions wait for a reply.
    pub fn waiting(&self) -> usize {
        self.state().asked.iter().filter(|asked| !asked.answered).count()
    }

    /// The turn that asked these ended: its questions wait no longer.
    pub fn turn_ended(&self, batch: BatchKey) {
        self.state().close(batch);
    }

    /// Reads a message as the answer to a question, if it is one.
    pub async fn answer(&self, platform: &str, reply: &Reply) -> Handled {
        if self.state().handled.has(platform, &reply.message_id) {
            return Handled::Before;
        }
        self.forget_moved(platform, &reply.chat_key);
        let asked = match self.find(platform, reply) {
            Ok(asked) => asked,
            Err(handled) => return handled,
        };
        let already = || Handled::Say(ALREADY_ANSWERED.into());
        if asked.in_chat && !self.is_still_open(&asked).await {
            let mut state = self.state();
            state.close(asked.batch);
            return already();
        }
        let outcome = match parse_reply(&asked.shape, &reply.text) {
            QuestionReply::Invalid(error) => {
                return Handled::Say(format!("{error}\n{}", asked.hint));
            }
            QuestionReply::Skip => Outcome::Skipped,
            QuestionReply::Answer { value, .. } => Outcome::Answer(value),
        };
        let (accepted, complete) = {
            // One lock, so that the question never looks answered elsewhere.
            let mut state = self.state();
            let settled = state.settle(asked.batch, &asked.question_id, outcome);
            if let Some(asked) = state.asked(&asked) {
                asked.answered = true;
            }
            settled
        };
        if let Some(complete) = complete {
            tokio::spawn(self.clone().submit(complete));
        }
        if accepted {
            Handled::Answered
        } else {
            already()
        }
    }

    /// Ends the questions of requests that no longer belong to the chat they
    /// were asked in.
    fn forget_moved(&self, platform: &str, chat_key: &str) {
        let asked = self.state().asked.clone();
        let here = |q: &&Asked| q.transport.platform() == platform && q.place.chat_key == chat_key;
        for question in asked.iter().filter(here) {
            if question.transport.locate(&question.request).as_ref() == Some(&question.place) {
                continue;
            }
            let mut state = self.state();
            let is_it =
                |q: &Asked| q.batch == question.batch && q.question_id == question.question_id;
            state.asked.retain(|q| !is_it(q));
            state.cleared.add(question.transport.platform(), &question.message_id);
            state.settle(question.batch, &question.question_id, Outcome::Unavailable);
        }
    }

    /// The question a message answers, or what else came of the message.
    fn find(&self, platform: &str, reply: &Reply) -> Result<Asked, Handled> {
        let transport = self.0.transports.iter().find(|of| of.platform() == platform);
        let Some(transport) = transport else { return Err(Handled::No) };
        let reply_to = reply.reply_to.as_deref().filter(|id| !id.is_empty());
        let is_past = reply_to.is_some_and(|id| transport.is_past_question(id));
        let mut state = self.state();
        if state.handled.has(platform, &reply.message_id) {
            return Err(Handled::Before);
        }
        let own = state
            .asked
            .iter()
            .filter(|q| q.transport.platform() == platform && q.place.chat_key == reply.chat_key);
        let own: Vec<&Asked> = own.collect();
        let named = |q: &Asked| reply_to == Some(q.message_id.as_str());
        let in_thread = |q: &Asked| reply_to.is_some() && q.place.thread_id.as_deref() == reply_to;
        let waiting: Vec<&Asked> = own.iter().copied().filter(|q| !q.answered).collect();
        let mut threads = waiting.iter().filter(|q| in_thread(q));
        let direct = waiting.iter().find(|q| named(q));
        let (first, second) = (threads.next(), threads.next());
        let found = match (direct, first, second) {
            (Some(direct), ..) => Ok(direct),
            (None, Some(_), Some(_)) => Err(AMBIGUOUS),
            (None, Some(only), None) => Ok(only),
            (None, None, _) if reply_to.is_none() && waiting.len() == 1 => Ok(&waiting[0]),
            _ if own.iter().any(|q| named(q) || in_thread(q) && q.elsewhere) => {
                Err(ALREADY_ANSWERED)
            }
            _ if is_past || reply_to.is_some_and(|id| state.cleared.has(platform, id)) => {
                Err(INACTIVE)
            }
            _ => return Err(Handled::No),
        };
        let found = found.map(|asked| Asked::clone(asked));
        state.handled.add(platform, &reply.message_id);
        found.map_err(|say| Handled::Say(say.into()))
    }

    /// Whether the dashboard has not answered it.
    async fn is_still_open(&self, asked: &Asked) -> bool {
        let open = self.0.chats.open_questions(&asked.request.chat_id).await;
        open.map_or(true, |open| open.contains(&asked.question_id))
    }

    async fn submit(self, complete: Complete) {
        let Complete { chat_id, batch_id, answers } = complete;
        let accepted = match &*batch_id {
            "" => Ok(false),
            batch_id => self.0.chats.submit(&chat_id, batch_id, answers).await,
        };
        match accepted {
            Ok(true) => {}
            Ok(false) => {
                eprintln!("[ask-user-relay] Relayed answers were not accepted (already answered?)")
            }
            Err(error) => {
                eprintln!("[ask-user-relay] Could not submit relayed answers: {error}");
            }
        }
    }
}
