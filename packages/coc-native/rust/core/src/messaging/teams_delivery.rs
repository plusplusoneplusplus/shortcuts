//! Sending a finished request's answer to its Teams thread, part by part.
//!
//! The receipt is saved as `sending` before each send and settled after it,
//! so a crash between the two leaves an outcome nobody knows. Such an answer
//! is `ambiguous` and never sent again by itself. The caller does the sending
//! and answers each [`Step`].

use sha2::{Digest, Sha256};

use super::files::count;
use super::js::{slice_to, string, units};
use super::teams::{escape, format_answer_chunks, AnswerError, AnswerLabels, ANSWER_MAX_BYTES};
use super::teams_receipts::{is_message_id, TeamsReceipts, MAX_CONTEXT};
use crate::canvas_extensions::hex;
use crate::preferences::Val;

/// What is known about a request and its chat.
#[derive(Clone, Copy, Debug, Default)]
pub struct RequestState<'a> {
    /// The request continued a chat rather than starting it.
    pub follow_up: bool,
    pub task_status: Option<&'a str>,
    /// How the receipt says the task ended.
    pub receipt_status: Option<&'a str>,
    /// `None` when the chat isn't stored.
    pub chat_status: Option<&'a str>,
    /// The chat has the request's own turn.
    pub turn_found: bool,
    /// A settled reply follows that turn.
    pub answered: bool,
    /// A later message of the user bounds the request.
    pub closed: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// Not settled yet, or not provably this request's.
    Wait,
    Answer,
    Failed,
    Cancelled,
}

impl Outcome {
    pub fn name(self) -> &'static str {
        match self {
            Outcome::Wait => "wait",
            Outcome::Answer => "answer",
            Outcome::Failed => "failed",
            Outcome::Cancelled => "cancelled",
        }
    }

    fn stopped(status: Option<&str>) -> Option<Outcome> {
        match status {
            Some("failed") => Some(Outcome::Failed),
            Some("cancelled") => Some(Outcome::Cancelled),
            _ => None,
        }
    }
}

/// What to tell the thread about a request.
pub fn outcome(state: &RequestState<'_>) -> Outcome {
    let RequestState { follow_up, task_status, receipt_status, chat_status, .. } = *state;
    let task = task_status.or(receipt_status);
    let stopped = Outcome::stopped;
    if follow_up {
        // A chat's own failure is the request's only while nothing came after it.
        let chat_stopped = chat_status.filter(|_| !state.closed && stopped(chat_status).is_some());
        if chat_status.is_none()
            || (!state.turn_found && stopped(task).is_none())
            || (receipt_status.is_none()
                && chat_stopped.is_none()
                && !(state.answered && chat_status == Some("completed")))
        {
            return Outcome::Wait;
        }
        if let Some(outcome) = stopped(receipt_status.or(chat_stopped)) {
            return outcome;
        }
        if state.answered {
            return Outcome::Answer;
        }
        let agreed =
            state.turn_found && task_status.is_none_or(|status| Some(status) == chat_status);
        return stopped(chat_status).filter(|_| agreed).unwrap_or(Outcome::Wait);
    }
    let status = task.or(chat_status);
    if !matches!(status, Some("completed" | "failed" | "cancelled"))
        || (task_status == Some("completed") && chat_status.is_none())
        || (!state.turn_found && stopped(task).is_none())
    {
        return Outcome::Wait;
    }
    stopped(status)
        .or(state.answered.then_some(Outcome::Answer))
        .or_else(|| stopped(task_status.or(chat_status)))
        .unwrap_or(Outcome::Wait)
}

/// An answer being sent.
pub struct Delivery {
    text: String,
    label: String,
    parts: Vec<String>,
    /// The repo and chat the answer came from, once a part must name them.
    source: Option<String>,
    /// Posted before `next` when replies in the thread moved to another chat.
    notice: Option<String>,
    notice_sent: bool,
    /// The parts name the source, or can't start to.
    has_context: bool,
    next: usize,
}

/// What the caller does next.
#[derive(Debug, PartialEq)]
pub enum Step {
    /// Say where the answer came from, then ask again.
    NameSource,
    /// Send this to the thread, then report how it went.
    Send(String),
    /// Nothing more to do now.
    Done,
    /// The answer can't be finished safely; why, for the log.
    Stopped(&'static str),
}

fn chunks(
    text: &str,
    label: &str,
    context: Option<&str>,
    reserved: Option<&str>,
    legacy: bool,
) -> Result<Vec<String>, String> {
    let labels = AnswerLabels {
        request: label,
        context,
        reserved_context: reserved,
        legacy_attribution: legacy,
        max_bytes: ANSWER_MAX_BYTES as f64,
    };
    format_answer_chunks(text, &labels).map_err(|error| match error {
        AnswerError::Range(message) | AnswerError::Type(message) => message.to_owned(),
    })
}

fn continuation(label: &str, source: &str) -> String {
    format!("<p><strong>Request {label} · Continuation</strong></p><p>{}</p>", escape(source))
}

impl TeamsReceipts {
    /// Starts sending `text` as the answer of a receipt, or goes on where an
    /// earlier attempt stopped. `source` names the repo and chat, when asked
    /// for. The caller runs one attempt per receipt at a time.
    pub fn start_answer(
        &mut self,
        file: &str,
        text: &str,
        source: Option<&str>,
    ) -> Result<Step, String> {
        let receipt = self.get(file).ok_or("Teams answer binding missing")?;
        let saved =
            |key: &str| receipt.text(key).filter(|value| !value.is_empty()).map(str::to_owned);
        let (hash, saved_source, saved_context) =
            (saved("answerHash"), saved("sourceContext"), saved("answerContext"));
        let number = |key| count(receipt.value.get(key)).unwrap_or(0) as usize;
        let (sent, saved_parts) = (number("nextPart"), number("partCount"));
        let compact = saved("attribution").is_some();
        let notice_sent = receipt.value.get("continuationNoticeSent") == Some(&Val::Bool(true));
        let label = receipt.label();
        let switched = self.switched(receipt);

        let plain = if hash.is_none() && !switched {
            Some(chunks(text, &label, None, None, false)?)
        } else {
            None
        };
        let needs_source = switched
            || saved_context.is_some()
            || saved_source.is_some()
            || plain.as_ref().is_some_and(|parts| parts.len() > 1);
        let source = if needs_source {
            match saved_source.clone().or(saved_context.clone()).or(source.map(str::to_owned)) {
                Some(source) => Some(source),
                None => return Ok(Step::NameSource),
            }
        } else {
            None
        };
        // Parts sent before answers named their source must stay as they were.
        let unnamed =
            hash.is_some() && sent > 0 && saved_source.is_none() && saved_context.is_none();
        let context = saved_context.clone().or(source.clone().filter(|_| switched && !unnamed));
        let notice = source
            .as_deref()
            .filter(|_| unnamed && switched && !notice_sent)
            .map(|source| continuation(&label, source));
        let reserved = source.as_deref().filter(|_| hash.is_none() || saved_source.is_some());
        let parts = match plain {
            Some(parts) if source.is_none() => parts,
            _ => chunks(text, &label, context.as_deref(), reserved, false)?,
        };
        if hash.is_some() && !compact && sent > 0 {
            // Equal part counts alone do not prove that a confirmed boundary is unchanged.
            let reserved = source.as_deref().filter(|_| saved_source.is_some());
            if chunks(text, &label, context.as_deref(), reserved, true)? != parts {
                self.update(file, "ambiguous", Vec::new())?;
                return Ok(Step::Stopped(
                    "Saved chunk boundaries changed; manual reconciliation required",
                ));
            }
        }
        let answer_hash = hex(&Sha256::digest(text.as_bytes()));
        if hash
            .as_ref()
            .is_some_and(|hash| *hash != answer_hash || (sent > 0 && saved_parts != parts.len()))
        {
            return self.changed(file);
        }
        let set = |key: &str, value: Val| (key.to_owned(), value);
        let text_of = |value: &str| Val::Str(value.to_owned());
        if hash.is_none() || (sent == 0 && (saved_parts != parts.len() || saved_context != context))
        {
            let mut patch = vec![
                set("answerHash", Val::Str(answer_hash)),
                set("attribution", text_of("compact")),
                set("partCount", Val::Num(parts.len() as f64)),
                set("nextPart", Val::Num(0.0)),
            ];
            if let Some(source) = &source {
                patch.push(set("sourceContext", text_of(source)));
            }
            if let Some(context) = &context {
                patch.push(set(
                    "answerContext",
                    Val::Str(string(slice_to(&units(context), MAX_CONTEXT))),
                ));
            }
            self.update(file, "awaiting", patch)?;
        } else if !compact
            || (saved_source.is_some() && context.is_some() && saved_context != context)
        {
            let mut patch = vec![set("attribution", text_of("compact"))];
            if let Some(context) = context.as_deref().filter(|_| saved_source.is_some()) {
                patch.push(set("answerContext", text_of(context)));
            }
            self.update(file, "awaiting", patch)?;
        }
        let delivery = Delivery {
            text: text.into(),
            label,
            parts,
            source,
            notice,
            notice_sent,
            has_context: context.is_some() || (hash.is_some() && saved_source.is_none()),
            next: sent,
        };
        self.deliveries.insert(file.into(), delivery);
        self.next_part(file, None)
    }

    /// The next part to send, saved as being sent. When the thread moved to
    /// another chat meanwhile, the rest says where the answer came from.
    pub fn next_part(&mut self, file: &str, source: Option<&str>) -> Result<Step, String> {
        let (Some(delivery), Some(receipt)) = (self.deliveries.get(file), self.get(file)) else {
            return Ok(Step::Done);
        };
        if receipt.released() || delivery.next >= delivery.parts.len() {
            return Ok(Step::Done);
        }
        let switched = self.switched(receipt);
        let unannounced = delivery.next > 0 && delivery.source.is_none() && !delivery.notice_sent;
        if switched && unannounced && source.is_none() {
            return Ok(Step::NameSource);
        }
        let Some(delivery) = self.deliveries.get_mut(file) else { return Ok(Step::Done) };
        if let Some(source) = source.filter(|_| switched && unannounced) {
            delivery.source = Some(source.into());
            delivery.notice = Some(continuation(&delivery.label, source));
        }
        if let Some(notice) = delivery.notice.clone() {
            self.update(file, "sending", Vec::new())?;
            return Ok(Step::Send(notice));
        }
        if let Some(source) = delivery.source.clone().filter(|_| switched && !delivery.has_context)
        {
            let named =
                chunks(&delivery.text, &delivery.label, Some(&source), Some(&source), false)?;
            if named.len() != delivery.parts.len() {
                return self.changed(file);
            }
            delivery.parts = named;
            delivery.has_context = true;
            self.update(file, "awaiting", vec![("answerContext".into(), Val::Str(source))])?;
        }
        let part = self.deliveries[file].parts[self.deliveries[file].next].clone();
        self.update(file, "sending", Vec::new())?;
        Ok(Step::Send(part))
    }

    fn changed(&mut self, file: &str) -> Result<Step, String> {
        self.update(file, "ambiguous", Vec::new())?;
        Ok(Step::Stopped("Saved answer changed during delivery"))
    }

    /// Teams accepted the last [`Step::Send`] as `message_id`. Returns whether
    /// the id proves it; without proof the answer is left `ambiguous`.
    pub fn part_sent(&mut self, file: &str, message_id: &str, now: f64) -> Result<bool, String> {
        if !is_message_id(message_id) {
            self.update(file, "ambiguous", Vec::new())?;
            return Ok(false);
        }
        let delivery = self.deliveries.get_mut(file).ok_or("Teams answer binding missing")?;
        let accepted = ("acceptedMessageId".to_owned(), Val::Str(message_id.into()));
        if delivery.notice.take().is_some() {
            delivery.notice_sent = true;
            let sent = ("continuationNoticeSent".to_owned(), Val::Bool(true));
            self.update(file, "awaiting", vec![sent, accepted])?;
            return Ok(true);
        }
        delivery.next += 1;
        let (next, last) = (delivery.next, delivery.next == delivery.parts.len());
        let status = if last { "delivered" } else { "awaiting" };
        self.update(file, status, vec![("nextPart".into(), Val::Num(next as f64)), accepted])?;
        if last {
            self.compact(now);
        }
        Ok(true)
    }

    /// Ends the attempt started by [`start_answer`](Self::start_answer).
    pub fn end_answer(&mut self, file: &str) {
        self.deliveries.remove(file);
    }
}
