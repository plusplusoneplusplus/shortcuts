//! `StopChat`, `AnswerQuestion`, `CompactChat` and `RetryNow`, for
//! `chat_queue`.
//!
//! What is asked is checked here, and in `chat_edits`; Node does it (`chat-act`, coc's
//! `processes/front-chat-acts.ts`), next to the running turn and under the
//! lock per chat that its own services share.

use std::sync::Arc;

use coc_api::v1::{
    Answer as Given, AnswerQuestionRequest, AnswerQuestionResponse, Chat, ChatState,
    CompactChatRequest, CompactChatResponse, CompactState, DeliveryMode, RetryNowRequest,
    RetryNowResponse, SendMessageRequest, StopChatRequest, StopChatResponse,
};
use coc_native_core::ralph::json::Js;
use serde::Deserialize;
use serde_json::{json, Value};

use super::chat_queue::{head, refuse, ChatQueue};
use super::chat_reads::blocking;
use super::chat_send::no_chat;
use super::queue_rows::QUEUE_PREFIX;
use super::{failed, node_query_failed, Answer, Code, ConnectError};
use crate::chat_messages::values::{int32, items, rounded, string, text, Read};
use crate::rpc::{query_and_wait, query_as};

/// What the id of a decision card begins with.
const DECISION_PREFIX: &str = "dec_";

#[derive(Deserialize)]
struct Cancelled {
    cancelled: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stopped {
    #[serde(default)]
    restored_messages: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Compacted {
    #[serde(default)]
    state: String,
    #[serde(default)]
    messages_removed: f64,
    #[serde(default)]
    tokens_removed: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Acted {
    Done(Value),
    Refused { status: u16, message: String, code: Option<String> },
}

fn refused(status: u16, message: String, code: Option<String>) -> ConnectError {
    let connect = match status {
        400 => Code::InvalidArgument,
        404 => Code::NotFound,
        409 | 422 => Code::FailedPrecondition,
        412 => Code::Aborted,
        429 => Code::ResourceExhausted,
        503 => Code::Unavailable,
        _ => Code::Internal,
    };
    ConnectError::new(connect, message).with_code(code)
}

pub(super) fn invalid(message: impl Into<String>) -> Answer {
    refuse(Code::InvalidArgument, message)
}

/// The value the question knows a picked label by.
fn value_of<'a>(question: &'a Js, label: &'a str) -> Read<&'a str> {
    let options = match question.prop("options").is_nullish() {
        true => &[],
        false => items(question, "options")?,
    };
    let is = |option: &&Js| ["label", "value"].iter().any(|key| string(option, key) == Some(label));
    Ok(options.iter().find(is).and_then(|option| string(option, "value")).unwrap_or(label))
}

/// What was picked or typed, as the asking tool takes it.
fn answer_value(question: &Js, given: &Given) -> Read<Value> {
    let needs = || invalid(format!("question {} needs an answer", text(question, "questionId")));
    let picked = given.options.first();
    match text(question, "type") {
        "yes-no" | "confirm" => {
            let said = picked.unwrap_or(&given.text);
            let is = |words: [&str; 2]| words.iter().any(|word| said.eq_ignore_ascii_case(word));
            Ok(json!(if is(["y", "yes"]) {
                "yes"
            } else if is(["n", "no"]) {
                "no"
            } else {
                said
            }))
        }
        "multi-select" => {
            let picked = given.options.iter().map(|label| value_of(question, label));
            let mut values = picked.collect::<Read<Vec<_>>>()?;
            values.extend(Some(&*given.text).filter(|text| !text.is_empty()));
            if values.is_empty() { Err(needs()) } else { Ok(json!(values)) }
        }
        _ => match value_of(question, picked.unwrap_or(&given.text))? {
            "" => Err(needs()),
            answer => Ok(json!(answer)),
        },
    }
}

/// An answer to a named batch, field for field.
fn as_given(given: &Given, questions: &[Js]) -> Value {
    let is = |question: &&Js| text(question, "questionId") == given.question_id;
    let of = questions.iter().find(is);
    let mut answer = json!({ "questionId": given.question_id });
    // A secret's card takes no value: one sent with its receipt or skip stays
    // in the answer, for the card to refuse.
    let secret = of.is_some_and(|question| text(question, "type") == "sensitive-input");
    if secret || (!given.skipped && !given.deferred && given.receipt.is_none()) {
        let takes_many = of.is_some_and(|question| text(question, "type") == "multi-select");
        let value = match (given.yes, &given.options[..]) {
            (Some(yes), _) => json!(yes),
            (None, [one]) if !takes_many => json!(one),
            (None, []) if given.text.is_empty() => Value::Null,
            (None, []) => json!(given.text),
            (None, many) => json!(many),
        };
        if !value.is_null() {
            answer["answer"] = value;
        }
    }
    for (key, set) in [("skipped", given.skipped), ("deferred", given.deferred)] {
        if set {
            answer[key] = json!(true);
        }
    }
    for (key, words) in [("reason", &given.reason), ("note", &given.note)] {
        if !words.is_empty() {
            answer[key] = json!(words);
        }
    }
    if let Some(receipt) = &given.receipt {
        answer["receipt"] = match receipt.ok {
            true => json!({ "ok": true, "count": receipt.count }),
            false => json!({ "ok": false, "reason": receipt.reason }),
        };
    }
    answer
}

/// The one batch all of `questions` were asked in.
fn batch_of<'a>(questions: &[&'a Js], several: &str) -> Read<&'a str> {
    let batch = text(questions[0], "batchId");
    match questions.iter().all(|question| text(question, "batchId") == batch) {
        true => Ok(batch),
        false => Err(invalid(several)),
    }
}

/// The batch that answers without a batch id are for, and what it is told.
fn to_waiting(waiting: &[Js], given: &[Given]) -> Read<(String, Vec<Value>)> {
    let question = |given: &Given| {
        let found = waiting.iter().find(|q| text(q, "questionId") == given.question_id);
        found.ok_or_else(|| {
            let message = format!("question {} is not waiting", given.question_id);
            refuse(Code::FailedPrecondition, message)
        })
    };
    let id = |question: &Js| text(question, "questionId").to_owned();
    let of = |batch: &str| {
        let batch = batch.to_owned();
        waiting.iter().filter(move |question| text(question, "batchId") == batch)
    };
    if given.iter().all(|given| given.skipped) {
        // Dismissed: the whole set the questions belong to.
        let asked = given.iter().map(question).collect::<Read<Vec<_>>>()?;
        let batch = batch_of(&asked, "dismiss one batch of questions at a time")?;
        let skipped = of(batch).map(|q| json!({ "questionId": id(q), "skipped": true }));
        return Ok((batch.to_owned(), skipped.collect()));
    }
    let mut asked = Vec::new();
    let mut answers = Vec::new();
    for given in given {
        let question = question(given)?;
        let answer = answer_value(question, given)?;
        answers.push(json!({ "questionId": id(question), "answer": answer }));
        asked.push(question);
    }
    let batch = batch_of(&asked, "answer one batch of questions at a time")?;
    let missing = of(batch).map(id).filter(|id| !asked.iter().any(|q| text(q, "questionId") == id));
    let missing: Vec<String> = missing.collect();
    if !missing.is_empty() {
        let missing = missing.join(", ");
        return Err(invalid(format!("answer every question asked together; missing {missing}")));
    }
    Ok((batch.to_owned(), answers))
}

impl ChatQueue {
    /// Have Node do `act`, and wait until it has.
    pub(super) async fn act(&self, chat: &str, act: &str, args: Value) -> Result<Value, Answer> {
        self.act_or(chat, act, args, |status, message, code| refused(status, message, code).into())
            .await
    }

    /// [`Self::act`], with the error that a refusal is.
    pub(super) async fn act_or(
        &self,
        chat: &str,
        act: &str,
        args: Value,
        refused: fn(u16, String, Option<String>) -> Answer,
    ) -> Result<Value, Answer> {
        let what = "asking Node to change the chat's work";
        let body = json!({ "chatId": chat, "act": act, "args": args });
        let acted = query_and_wait(&self.reads.node, "chat-act", &body)
            .await
            .map_err(|error| node_query_failed(what, error))?;
        match serde_json::from_value(acted).map_err(|error| failed(what, error))? {
            Acted::Done(done) => Ok(done),
            Acted::Refused { status, message, code } => Err(refused(status, message, code)),
        }
    }

    /// The stored record of a chat.
    pub(super) async fn stored(&self, id: &str) -> Read<Option<Js>> {
        let (database, id) = (self.reads.store()?.database, id.to_owned());
        blocking(move || head(&database, &id)).await
    }

    /// The light view, without the pad, which only `GetChat` carries.
    pub(super) async fn chat(&self, id: &str) -> Read<Chat> {
        let light = self.reads.light(id.to_owned()).await?.ok_or_else(|| no_chat(id))?;
        Ok(Chat { pad: None, ..light.chat })
    }

    pub async fn stop(self: Arc<Self>, req: StopChatRequest) -> Result<StopChatResponse, Answer> {
        let id = req.id;
        let task = id.strip_prefix(QUEUE_PREFIX);
        if req.force_fail {
            return self.force_fail(&id, task, &req.reason).await;
        }
        // Waits for the changes made so far.
        self.context("", false).await?;
        let Some(chat) = self.stored(&id).await? else {
            let known = |task: &&str| {
                self.queues.read(None, |queue| queue.tasks.task(task).is_some()).contains(&true)
            };
            let task = task.filter(known).ok_or_else(|| no_chat(&id))?;
            return self.cancel_waiting(&id, task).await;
        };
        let runs = matches!(text(&chat, "status"), "running" | "queued")
            || !self.chat(&id).await?.background_commands.is_empty();
        let mut restored_messages = Vec::new();
        if runs {
            let stopped = self.act(&id, "stop", Value::Null).await?;
            let stopped: Stopped = serde_json::from_value(stopped)
                .map_err(|error| failed("reading how the chat stopped", error))?;
            restored_messages = stopped.restored_messages;
        }
        Ok(StopChatResponse { chat: Some(self.chat(&id).await?), restored_messages })
    }

    /// Stop a chat that has not started: its task leaves the queue.
    async fn cancel_waiting(&self, id: &str, task: &str) -> Result<StopChatResponse, Answer> {
        let done: Cancelled =
            query_as(&self.reads.node, "queue-cancel", &json!({ "task": task }))
                .await
                .map_err(|error| node_query_failed("cancelling the task", error))?;
        if !done.cancelled {
            return Err(refuse(Code::NotFound, "Task not found or not cancellable"));
        }
        eprintln!("[Queue] cancel task={task}");
        let chat = Chat { id: id.to_owned(), state: ChatState::Idle as i32, ..Default::default() };
        Ok(StopChatResponse { chat: Some(chat), ..Default::default() })
    }

    /// Fail a running task whose turn is lost.
    async fn force_fail(
        &self,
        id: &str,
        task: Option<&str>,
        reason: &str,
    ) -> Result<StopChatResponse, Answer> {
        let task = task.ok_or_else(|| {
            refuse(Code::FailedPrecondition, format!("chat {id} is not a queued task"))
        })?;
        let reason = Some(reason).filter(|reason| !reason.is_empty());
        self.act(id, "force-fail", json!({ "task": task, "reason": reason })).await?;
        let chat = match self.reads.light(id.to_owned()).await? {
            Some(light) => Some(light.chat),
            None => self.waiting_chat(id, task).await?,
        };
        let failed =
            || Chat { id: id.to_owned(), state: ChatState::Failed as i32, ..Default::default() };
        let chat = Some(chat.unwrap_or_else(failed));
        Ok(StopChatResponse { chat, ..Default::default() })
    }

    pub async fn answer_question(
        self: Arc<Self>,
        req: AnswerQuestionRequest,
    ) -> Result<AnswerQuestionResponse, Answer> {
        // On its own: a client that goes away after a decision is stored must
        // not keep it from the chat.
        let answered = tokio::spawn(async move {
            let id = req.chat_id.clone();
            Arc::clone(&self).take_answer(req).await?;
            Ok(AnswerQuestionResponse { chat: Some(self.chat(&id).await?) })
        });
        answered.await.unwrap_or_else(|error| Err(failed("answering the question", error)))
    }

    async fn take_answer(self: Arc<Self>, req: AnswerQuestionRequest) -> Result<(), Answer> {
        let id = req.chat_id;
        let chat = self.stored(&id).await?.ok_or_else(|| no_chat(&id))?;
        if req.batch_id.is_empty() && req.question_id.starts_with(DECISION_PREFIX) {
            let picked = req.answers.first().and_then(|answer| answer.options.first());
            let label = Some(&req.answer).filter(|answer| !answer.is_empty()).or(picked);
            let label = label.map_or("", String::as_str);
            return self.decide(id, &chat, &req.question_id, label).await;
        }
        let waiting = match chat.prop("pendingAskUser").is_nullish() {
            true => &[],
            false => items(&chat, "pendingAskUser")?,
        };
        let (batch, answers) = if !req.batch_id.is_empty() {
            let answers = req.answers.iter().map(|given| as_given(given, waiting));
            (req.batch_id, answers.collect())
        } else if req.answers.is_empty() {
            let (question_id, text) = (req.question_id, req.answer);
            to_waiting(waiting, &[Given { question_id, text, ..Default::default() }])?
        } else {
            to_waiting(waiting, &req.answers)?
        };
        self.act(&id, "answer", json!({ "batch": batch, "answers": answers })).await?;
        Ok(())
    }

    /// Record the pick on a decision card, then tell the chat: it joins the
    /// running turn, or starts the next one.
    async fn decide(
        self: Arc<Self>,
        chat_id: String,
        chat: &Js,
        decision: &str,
        label: &str,
    ) -> Result<(), Answer> {
        let cards = match chat.prop("decisions").is_nullish() {
            true => &[],
            false => items(chat, "decisions")?,
        };
        let card = cards.iter().find(|card| text(card, "id") == decision);
        let card = card.ok_or_else(|| {
            refuse(Code::NotFound, format!("decision {decision} not found"))
        })?;
        let options = items(card, "options")?;
        let chosen = options.iter().position(|option| string(option, "label") == Some(label));
        let chosen = chosen.ok_or_else(|| {
            invalid(format!("\"{label}\" is not an option of decision {decision}"))
        })?;
        let args = json!({ "decision": decision, "chosen": chosen });
        let Value::String(message) = self.act(&chat_id, "decide", args).await? else {
            return Err(failed("recording the decision", "Node answered no message"));
        };
        let mut request = SendMessageRequest { chat_id, text: message, ..Default::default() };
        request.set_delivery(DeliveryMode::Steer);
        self.send(request).await?;
        Ok(())
    }

    pub async fn compact(
        self: Arc<Self>,
        req: CompactChatRequest,
    ) -> Result<CompactChatResponse, Answer> {
        let id = req.chat_id;
        self.stored(&id).await?.ok_or_else(|| no_chat(&id))?;
        if req.cancel {
            self.act(&id, "cancel-compaction", Value::Null).await?;
            return Ok(CompactChatResponse {
                chat: Some(self.chat(&id).await?),
                state: CompactState::Cancelled as i32,
                ..Default::default()
            });
        }
        let done = self.act(&id, "compact", json!({ "instructions": req.instructions })).await;
        let done = done.map_err(|answer| match answer {
            // No provider session yet.
            Answer::Error(error) if error.code == Code::InvalidArgument => {
                refuse(Code::FailedPrecondition, error.message)
            }
            answer => answer,
        })?;
        let done: Compacted = serde_json::from_value(done)
            .map_err(|error| failed("reading the compaction's result", error))?;
        let state = match &*done.state {
            "queued" => CompactState::Queued,
            "running" => CompactState::Running,
            _ => CompactState::Completed,
        };
        Ok(CompactChatResponse {
            chat: Some(self.chat(&id).await?),
            state: state as i32,
            messages_removed: int32("messagesRemoved", done.messages_removed)?,
            tokens_removed: rounded(done.tokens_removed),
        })
    }

    pub async fn retry_now(
        self: Arc<Self>,
        req: RetryNowRequest,
    ) -> Result<RetryNowResponse, Answer> {
        let id = req.chat_id;
        let act = match self.chat(&id).await?.restart_resume {
            Some(_) => "resume-restart",
            None => "retry-usage-limit",
        };
        if self.act(&id, act, Value::Null).await? != Value::Bool(true) {
            let message = "the chat is not waiting for a usage limit or a restart resume";
            return Err(refuse(Code::FailedPrecondition, message));
        }
        Ok(RetryNowResponse { chat: Some(self.chat(&id).await?) })
    }
}

#[cfg(test)]
mod tests {
    use coc_api::v1::SensitiveInputReceipt;

    use super::*;

    fn questions() -> Vec<Js> {
        let questions = r#"[
            {"questionId":"sure","batchId":"one","type":"yes-no"},
            {"questionId":"which","batchId":"one","type":"select","options":[{"label":"Red","value":"r"},{"label":"Blue","value":"b"}]},
            {"questionId":"all","batchId":"two","type":"multi-select","options":[{"label":"Red","value":"r"}]},
            {"questionId":"key","batchId":"three","type":"sensitive-input","sink":"browser.cookies"}
        ]"#;
        let Some(Js::Arr(questions)) = Js::parse(questions) else { panic!("not an array") };
        questions
    }

    fn given(id: &str, options: &[&str], text: &str) -> Given {
        let options = options.iter().map(|&option| option.to_owned()).collect();
        Given { question_id: id.into(), options, text: text.into(), ..Default::default() }
    }

    fn told(answers: &[Given]) -> Result<(String, Value), String> {
        match to_waiting(&questions(), answers) {
            Ok((batch, answers)) => Ok((batch, json!(answers))),
            Err(Answer::Error(error)) => Err(error.message),
            Err(_) => panic!("not an error"),
        }
    }

    #[test]
    fn an_answer_is_the_value_behind_what_was_picked() {
        let both = [given("sure", &[], "Y"), given("which", &["Blue"], "")];
        let answers = json!([
            { "questionId": "sure", "answer": "yes" },
            { "questionId": "which", "answer": "b" },
        ]);
        assert_eq!(told(&both), Ok(("one".into(), answers)));
        let many = told(&[given("all", &["Red", "Green"], "Pink")]);
        let answers = json!([{ "questionId": "all", "answer": ["r", "Green", "Pink"] }]);
        assert_eq!(many, Ok(("two".into(), answers)));
    }

    #[test]
    fn questions_asked_together_are_answered_together() {
        let sure = given("sure", &["no"], "");
        let missing = "answer every question asked together; missing which";
        assert_eq!(told(std::slice::from_ref(&sure)), Err(missing.into()));
        let several = "answer one batch of questions at a time";
        assert_eq!(told(&[sure.clone(), given("all", &["Red"], "")]), Err(several.into()));
        assert_eq!(told(&[given("gone", &[], "x")]), Err("question gone is not waiting".into()));
        let empty = told(&[sure, given("which", &[], "")]);
        assert_eq!(empty, Err("question which needs an answer".into()));
        let skipped = Given { skipped: true, ..given("which", &[], "") };
        let whole = json!([
            { "questionId": "sure", "skipped": true },
            { "questionId": "which", "skipped": true },
        ]);
        assert_eq!(told(&[skipped]), Ok(("one".into(), whole)));
    }

    #[test]
    fn an_answer_to_a_named_batch_stays_as_given() {
        let answer = |given: Given| as_given(&given, &questions());
        assert_eq!(answer(given("which", &["Red"], ""))["answer"], json!("Red"));
        assert_eq!(answer(given("all", &["Red"], ""))["answer"], json!(["Red"]));
        let yes = Given { yes: Some(false), ..given("sure", &["x"], "") };
        assert_eq!(answer(yes)["answer"], json!(false));
        let later = Given {
            deferred: true,
            reason: "needs-context".into(),
            note: "Why?".into(),
            ..given("sure", &["no"], "")
        };
        assert_eq!(
            answer(later),
            json!({ "questionId": "sure", "deferred": true, "reason": "needs-context", "note": "Why?" })
        );
        let receipt = Some(SensitiveInputReceipt { ok: true, count: 2, ..Default::default() });
        assert_eq!(
            answer(Given { receipt, ..given("key", &[], "") }),
            json!({ "questionId": "key", "receipt": { "ok": true, "count": 2 } })
        );
    }

    #[test]
    fn a_value_sent_for_a_secret_stays_in_the_answer_for_the_card_to_refuse() {
        let answer = |given: Given| as_given(&given, &questions());
        let receipt = || Some(SensitiveInputReceipt { ok: true, count: 1, ..Default::default() });
        let with_text = Given { receipt: receipt(), ..given("key", &[], "made-up-cookie-1") };
        assert_eq!(answer(with_text)["answer"], json!("made-up-cookie-1"));
        let with_option = Given { receipt: receipt(), ..given("key", &["made-up-cookie-1"], "") };
        assert_eq!(answer(with_option)["answer"], json!("made-up-cookie-1"));
        let skipped = Given { skipped: true, ..given("key", &["made-up-cookie-1"], "") };
        assert_eq!(answer(skipped)["answer"], json!("made-up-cookie-1"));
        let skipped_text = Given { skipped: true, ..given("key", &[], "made-up-cookie-1") };
        assert_eq!(answer(skipped_text)["answer"], json!("made-up-cookie-1"));

        // Plain ones are as before.
        let plain = Given { receipt: receipt(), ..given("key", &[], "") };
        let expected = json!({ "questionId": "key", "receipt": { "ok": true, "count": 1 } });
        assert_eq!(answer(plain), expected);
        let skip = Given { skipped: true, ..given("key", &[], "") };
        assert_eq!(answer(skip), json!({ "questionId": "key", "skipped": true }));

        // Other types do not keep a value beside a skip or a receipt.
        let skip = Given { skipped: true, ..given("which", &["Red"], "made-up-text-1") };
        assert_eq!(answer(skip), json!({ "questionId": "which", "skipped": true }));
        let with_receipt = Given { receipt: receipt(), ..given("which", &["Red"], "") };
        let only = answer(with_receipt);
        assert!(only.get("answer").is_none(), "{only}");
    }

    #[test]
    fn a_text_for_a_secret_without_a_batch_reaches_the_card_and_is_not_repeated() {
        let (batch, answers) = told(&[given("key", &[], "made-up-cookie-1")]).unwrap();
        assert_eq!(batch, "three");
        assert_eq!(answers, json!([{ "questionId": "key", "answer": "made-up-cookie-1" }]));
        let tries = [
            told(&[given("key", &[], "made-up-cookie-1"), given("sure", &["no"], "")]),
            told(&[given("key", &["made-up-cookie-1"], ""), given("gone", &[], "made-up-cookie-1")]),
            told(&[given("sure", &["no"], "made-up-cookie-1")]),
        ];
        for tried in tries {
            if let Err(message) = tried {
                assert!(!message.contains("made-up-cookie-1"), "{message}");
            }
        }
        let empty = told(&[given("key", &[], "")]);
        assert_eq!(empty, Err("question key needs an answer".into()));
    }
}
