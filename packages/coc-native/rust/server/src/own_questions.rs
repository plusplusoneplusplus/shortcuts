//! The user's answers to a chat's questions that no call waits for, when no
//! Node server runs: the cards `ask_user` and `add_project_repo` posted, and
//! those a restart left open. What coc's `answerQuestions`
//! (`server/processes/turn-actions-ops.ts`) and `answerAskUserQuestions`
//! (`server/queue/queue-executor-bridge.ts`) do. The cards that a call waits
//! for are [`crate::own_cards`]'.
//!
//! The answers are stored with the chat (`pendingAskUserAnswer`) in the
//! transaction that takes the card away, so a card is answered once. A queued
//! turn then hands the agent all that are stored; the next start queues it when
//! this process ends before it could ([`answers_task`]).

use std::sync::{Arc, OnceLock};

use bytes::Bytes;
use coc_native_core::ralph::json::Js;
use coc_native_core::shared_runtime;
use coc_native_core::sqlite::Database;
use serde_json::{json, Value};

use crate::agent_tools::questions::{list, rule as question_rule, ANSWERS};
use crate::agent_tools::AgentTools;
use crate::chat_database::ChatDatabase;
use crate::chat_delivery::{ChatDelivery, ChatLocks};
use crate::own_chat_edits::{answered, bad, change_held, refused, rule, Fail};
use crate::own_queues::OwnQueues;
use crate::restart_recovery::answers_task;
use crate::running_work::{head, update};
use crate::services::opened_pull_requests::reason;
use crate::services::project_service::CREATE_REPO;
use crate::services::{Answer, Codec, Registry};
use crate::stores::Stores;
use crate::turn_end::{now_iso, to_value};

/// Coc's `PROJECT_ACCESS_ALLOW`.
const ALLOW: &str = "allow";

pub struct ChatQuestions {
    chats: ChatDatabase,
    locks: ChatLocks,
    queues: OwnQueues,
    tools: Option<AgentTools>,
    served: Arc<OnceLock<Registry>>,
}

/// An answer to one card, checked, and the chat's cards.
struct Given {
    head: Js,
    /// The questions of the card.
    asked: Vec<Js>,
    /// The other open questions.
    open: Vec<Js>,
    record: Js,
}

fn is(value: &Js, key: &str) -> bool {
    value.prop(key).truthy()
}

fn not_open() -> Fail {
    refused(404, Some("NOT_FOUND"), "Question batch not found or already answered")
}

/// What the user says to the card `batch` as the chat stores it.
fn read(database: &Database, chat: &str, batch: &str, answers: Js) -> Result<Given, Fail> {
    let answers = rule(vec![("op", Js::str("answers")), ("answers", answers)])?.prop("answers");
    let head = head(database, chat)?.ok_or_else(not_open)?;
    let pending = list(head.prop("pendingAskUser"));
    let (asked, open): (Vec<Js>, Vec<Js>) =
        pending.into_iter().partition(|question| question.prop("batchId") == Js::str(batch));
    for answer in list(answers.clone()) {
        let drafts = asked.iter().any(|question| {
            question.prop("questionId") == answer.prop("questionId")
                && question.prop("type") == Js::str("textarea")
        });
        if drafts && !is(&answer, "skipped") && !is(&answer, "deferred") {
            let draft = to_value(&answer.prop("answer"));
            let error = shared_runtime::call("textareaAnswerError", &json!([draft]))
                .map_err(|error| Fail::Failed(error.to_owned()))?;
            if let Some(error) = error.as_str() {
                return Err(bad(error));
            }
        }
    }
    let record = question_rule(
        "askUser.answerRecord",
        vec![
            ("pending", Js::Arr(asked.clone())),
            ("batchId", Js::str(batch)),
            ("answers", answers),
            ("submittedAt", now_iso()),
        ],
    );
    let record = record.map_err(|error| Fail::Failed(error.message))?;
    if !record.truthy() {
        return Err(not_open());
    }
    Ok(Given { head, asked, open, record })
}

fn questions(open: &[Js]) -> Js {
    if open.is_empty() {
        Js::Undef
    } else {
        Js::Arr(open.to_vec())
    }
}

impl Given {
    /// Nothing waits for a posted card that was skipped.
    fn wakes(&self) -> bool {
        let posted = self.asked.first().is_some_and(|question| is(question, "detached"));
        !posted || list(self.record.prop("answers")).iter().any(|answer| !is(answer, "skipped"))
    }

    fn asks_access(&self) -> bool {
        self.asked.iter().any(|question| access(question).is_some())
    }
}

/// The repo or folder that a card asks to add to the project.
fn access(question: &Js) -> Option<Js> {
    let approval = question.prop("approval");
    (approval.prop("kind") == Js::str("project-access")).then_some(approval)
}

/// A card with a `sensitive-input` question that no call waits for any more
/// (an earlier process's) is taken away, and what is left open returned. The
/// answer to it is dropped unread: it can only be a receipt that nothing
/// needs, or a secret that was sent by mistake, and neither is kept.
fn drop_secret_card(database: &Database, chat: &str, batch: &str) -> Result<Option<Vec<Js>>, Fail> {
    let Some(head) = head(database, chat)? else { return Ok(None) };
    let (asked, open): (Vec<Js>, Vec<Js>) = list(head.prop("pendingAskUser"))
        .into_iter()
        .partition(|question| question.prop("batchId") == Js::str(batch));
    if !asked.iter().any(|question| question.prop("type") == Js::str("sensitive-input")) {
        return Ok(None);
    }
    update(database, chat, vec![("pendingAskUser", questions(&open))])?;
    Ok(Some(open))
}

/// Keep `answers` for the chat's next turn, behind those that wait already, and
/// on the message with the card, which then shows them.
fn keep(database: &Database, chat: &str, batch: &str, given: &Given) -> Result<(), Fail> {
    let head = head(database, chat)?.ok_or_else(not_open)?;
    let earlier = head.prop("pendingAskUserAnswer");
    let new = given.record.prop("answers");
    let mut all = list(earlier.prop("answers"));
    all.extend(list(new.clone()));
    let record = match earlier {
        // It says how many of them a running turn was given.
        Js::Obj(_) => {
            let new = given.record.spread_entries();
            earlier.spread(new.iter().map(|(key, value)| (key.as_str(), value.clone())).collect())
        }
        _ => given.record.clone(),
    };
    let record = record.spread(vec![("answers", Js::Arr(all))]);
    let ask = |op, args| question_rule(op, args).map_err(|error| Fail::Failed(error.message));
    let notes = ask("askUser.notes", vec![("batchId", Js::str(batch)), ("answers", new)])?;
    let metadata = head.prop("metadata");
    let noted = ask(
        "askUser.addNotes",
        vec![
            ("existing", metadata.prop(ANSWERS)),
            ("notes", notes),
            ("pending", Js::Arr(given.asked.clone())),
        ],
    )?;
    let fields = vec![
        ("pendingAskUserAnswer", record),
        ("metadata", metadata.spread(vec![(ANSWERS, noted)])),
    ];
    Ok(update(database, chat, fields)?)
}

impl ChatQuestions {
    pub fn new(
        stores: &Stores,
        queues: Option<OwnQueues>,
        served: Arc<OnceLock<Registry>>,
    ) -> Option<Self> {
        Some(Self {
            chats: stores.chats.clone()?,
            locks: stores.chat_delivery.as_ref().map(ChatDelivery::locks).unwrap_or_default(),
            queues: queues?,
            tools: stores.agent_tools.clone(),
            served,
        })
    }

    /// `chat-act` with an answer, and the questions that are still open when
    /// it was taken; `None`: it is about something else.
    pub async fn act(&self, body: &Value) -> Option<(Result<Value, String>, Option<Vec<Js>>)> {
        if body["act"] != "answer" {
            return None;
        }
        let (chat, args) = (body["chatId"].as_str()?, &body["args"]);
        Some(match self.take(chat, args["batch"].as_str()?, &args["answers"]).await {
            Ok(open) => (answered(Ok(Value::Null)), Some(open)),
            Err(fail) => (answered(Err(fail)), None),
        })
    }

    /// Take the answer; the questions that are still open.
    async fn take(&self, chat: &str, batch: &str, answers: &Value) -> Result<Vec<Js>, Fail> {
        let _held = self.locks.hold(chat).await;
        let (answers, card) = (Js::from_value(answers), batch.to_owned());
        let taken = change_held(&self.chats, chat, move |database, chat| {
            if let Some(open) = drop_secret_card(database, chat, &card)? {
                return Ok(Err(open));
            }
            let given = read(database, chat, &card, answers)?;
            update(database, chat, vec![("pendingAskUser", questions(&given.open))])?;
            // What to say of a repo is known once it is added.
            if given.wakes() && !given.asks_access() {
                keep(database, chat, &card, &given)?;
            }
            Ok(Ok(given))
        });
        let mut given = match taken.await? {
            Ok(given) => given,
            Err(open) => return Ok(open),
        };
        let (head, open) = (given.head.clone(), given.open.clone());
        if !given.wakes() {
            return Ok(open);
        }
        if given.asks_access() {
            let mut entries = list(given.record.prop("answers"));
            for entry in &mut entries {
                self.settle_access(&given.asked, entry).await;
            }
            given.record.set("answers", Js::Arr(entries));
            let card = batch.to_owned();
            let kept = move |database: &Database, chat: &str| keep(database, chat, &card, &given);
            change_held(&self.chats, chat, kept).await?;
        }
        // One that waits already hands over these too.
        if !self.queues.continued(true).contains(chat) {
            self.queues.add(answers_task(chat, &head)).await??;
        }
        Ok(open)
    }

    /// Add the repo or folder that the user allowed, and note with the answer
    /// what happened, for the agent.
    async fn settle_access(&self, asked: &[Js], entry: &mut Js) {
        let id = entry.prop("questionId");
        let question = asked.iter().find(|question| question.prop("questionId") == id);
        let Some(approval) = question.and_then(access).filter(|_| !is(entry, "deferred")) else {
            return;
        };
        let name = approval.prop("name").js_string();
        let how = if is(&approval, "readOnly") { "read only" } else { "read and write" };
        let outcome = if entry.prop("answer") != Js::str(ALLOW) {
            format!("the user did not allow it, so {name} was not added. Do not ask again unless the user wants it.")
        } else {
            match self.add(approval).await {
                Ok(()) => format!("{name} is now in the project ({how}). It is already added; do not call add_project_repo for it."),
                Err(error) => format!("the user allowed it, but adding {name} failed: {error}. Tell the user."),
            }
        };
        entry.set("outcome", Js::Str(outcome));
    }

    async fn add(&self, mut approval: Js) -> Result<(), String> {
        let tools =
            self.tools.as_ref().ok_or("project changes are not available on this server")?;
        if !is(&approval, "workspaceId") && approval.prop("item") == Js::str("folder") {
            // One that was registered since keeps its name.
            let served = self.served.get().and_then(|served| served.handler(CREATE_REPO));
            let create = served.ok_or("folders are not registered on this server")?;
            let folder = json!({ "rootPath": approval.prop("location").js_string() }).to_string();
            let created = match create(Codec::Json, Bytes::from(folder)).await {
                Answer::Message(created) => created,
                failed => return Err(reason(failed)),
            };
            let created: Value =
                serde_json::from_slice(&created).map_err(|error| error.to_string())?;
            approval.set("workspaceId", Js::from_value(&created["repo"]["id"]));
        }
        let project = approval.prop("projectId").js_string();
        tools.add_to_project(project, approval).await.map(drop).map_err(|error| error.message)
    }
}
