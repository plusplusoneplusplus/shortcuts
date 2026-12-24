//! Compacts a chat here (`/compact`, or CoC on its own when the context fills
//! up): the provider shortens its session's history, the chat stays as it is
//! and gets a line that says so. What Node's
//! `packages/coc/src/server/processes/compact-process.ts` does once it holds
//! the chat and has found it idle; Node still does both, and queues a
//! compaction of a busy chat.
//!
//! The chat is `running` meanwhile, and its `metadata.compaction` says what is
//! going on: `running`, then `completed` or `failed` with the earlier status
//! back. Stopping the chat does not end a compaction.
//!
//! A database that cannot be written fails the compaction, naming
//! `COC_STORE_OWNER_SQLITE=server`.

use std::sync::Arc;

use coc_native_core::processes::chat_rules;
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::Database;
use coc_native_core::store::{conversation, process_ops};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::chat_turns::{CompactError, Compaction, Provider};
use crate::rpc::{send_event, Upstream};
use crate::turn_end::{active_session, blocking, now_iso, ordered, spread, text_of, to_value};

/// The compaction Node asks for.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub process_id: String,
    /// The status the chat gets back. Not the stored one: that is `queued`
    /// when the compaction waited in the queue.
    pub prior_status: String,
    pub instructions: Option<String>,
    /// The proxy Codex uses, if any. Node compacts Codex chats itself.
    #[serde(default)]
    pub codex_base_url: String,
}

/// The chat's database, and Node, whose pages hear of every change.
struct Chat<'a> {
    database: &'a Database,
    node: &'a Upstream,
    id: &'a str,
}

/// `{...metadata, compaction}` of the chat as it is now.
fn with_compaction(head: &Js, compaction: Js) -> Js {
    let kind = Js::str(text_of(&head.prop("type")).unwrap_or_else(|| "chat".into()));
    let metadata = match head.prop("metadata") {
        metadata @ Js::Obj(_) => metadata,
        _ => Js::obj(vec![("type", kind)]),
    };
    spread(&metadata, vec![("compaction", compaction)])
}

impl Chat<'_> {
    /// Store the state of the compaction with `fields`, and the chat's new
    /// last message, all at once.
    async fn store(
        &self,
        status: &str,
        compaction: Js,
        mut fields: Vec<(&'static str, Js)>,
        message: Option<Js>,
    ) -> Result<(), String> {
        fields.push(("status", Js::str(status)));
        let id = self.id.to_owned();
        blocking(self.database, "store the compaction", move |db| {
            db.transaction(|| {
                let head = process_ops::get_process_head_json(db, &id, false)?;
                let head = head.and_then(|head| Js::parse(&head)).unwrap_or(Js::Undef);
                fields.push(("metadata", with_compaction(&head, compaction)));
                let (json, keys) = ordered(fields);
                process_ops::update_process_json(db, &id, &json, &keys)?;
                let Some(mut message) = message else { return Ok(()) };
                let index = conversation::claim_turn_index(db, &id, false)?;
                message.set("turnIndex", Js::Num(index as f64));
                process_ops::insert_turn_json(db, &id, &message.stringify().unwrap_or_default())?;
                let now = text_of(&now_iso()).unwrap_or_default();
                conversation::touch_process(db, &id, &now, None).map(|_| ())
            })
        })
        .await?;
        let body = json!({ "chatId": self.id, "change": "updated" });
        send_event(self.node, "chat-changed", &body).await;
        Ok(())
    }

    async fn head(&self) -> Result<Js, String> {
        let id = self.id.to_owned();
        let head = blocking(self.database, "read the chat", move |db| {
            process_ops::get_process_head_json(db, &id, false)
        })
        .await?;
        head.and_then(|head| Js::parse(&head)).ok_or_else(|| "The chat is gone.".to_owned())
    }
}

/// `value`, or zero when the provider did not say.
fn count(value: Js) -> Js {
    if value.is_nullish() {
        Js::Num(0.0)
    } else {
        value
    }
}

/// The line the chat gets. The model is not told of it (`displayOnly`).
fn message(session: &Js, messages: &Js, tokens: &Js, summary: &Js) -> Js {
    let number = |value: &Js| value.stringify().unwrap_or_default();
    let s = if *messages == Js::Num(1.0) { "" } else { "s" };
    let content = format!(
        "Context compacted — removed {} message{s}, freed ~{} tokens",
        number(messages),
        number(tokens)
    );
    Js::obj(vec![
        ("role", Js::str("assistant")),
        ("content", Js::str(content)),
        ("timestamp", now_iso()),
        ("turnIndex", Js::Num(0.0)),
        ("timeline", Js::Arr(Vec::new())),
        ("displayOnly", Js::Bool(true)),
        ("provider", session.prop("provider")),
        ("segmentId", session.prop("segmentId")),
        ("compactionSummary", summary.clone()),
    ])
}

/// Compact the chat with the provider of its session, one of `find`. Answers
/// `{result, usage}` (Node's `CompactResult`, and the chat's new context
/// usage), or `{error, unsupported}` when the provider could not; the chat
/// then says so too.
pub async fn run(
    database: &Database,
    node: &Upstream,
    find: impl Fn(&str) -> Option<Arc<dyn Provider>>,
    request: Request,
) -> Result<Value, String> {
    let chat = Chat { database, node, id: &request.process_id };
    let head = chat.head().await?;
    let session = active_session(&head)?;
    let name = text_of(&session.prop("provider")).unwrap_or_default();
    let provider = find(&name).ok_or_else(|| format!("coc-server does not run {name} turns."))?;
    let instructions = request.instructions.filter(|text| !text.trim().is_empty());

    let earlier = head.prop("metadata").prop("compaction");
    let queued = matches!(text_of(&earlier.prop("state")).as_deref(), Some("queued" | "running"));
    let began = vec![
        ("taskId", if queued { earlier.prop("taskId") } else { Js::Undef }),
        ("state", Js::str("running")),
        ("priorStatus", Js::str(&request.prior_status)),
        ("startedAt", now_iso()),
    ];
    // The fields of a compaction, in the order Node stores them.
    let state = |state: &str, rest: Vec<(&str, Js)>| {
        let mut fields = began.clone();
        fields[1].1 = Js::str(state);
        if state != "running" {
            fields.push(("completedAt", now_iso()));
        }
        fields.push(("customInstructions", Js::opt_str(instructions.as_deref())));
        Js::obj(fields).spread(rest)
    };
    chat.store("running", state("running", Vec::new()), Vec::new(), None).await?;

    let compacted = provider
        .compact(&Compaction {
            chat: request.process_id.clone(),
            session_id: text_of(&session.prop("sessionId")).unwrap_or_default(),
            working_directory: text_of(&head.prop("workingDirectory")).unwrap_or_default(),
            instructions: instructions.clone(),
            codex_base_url: request.codex_base_url,
        })
        .await;
    let result = match compacted {
        Ok(result) => result,
        Err(error) => {
            let (message, unsupported) = match error {
                CompactError::Unsupported => {
                    (format!("Compaction is not supported for provider '{name}'."), true)
                }
                CompactError::Failed(message) => (message, false),
            };
            let failed = state("failed", vec![("error", Js::str(&message))]);
            chat.store(&request.prior_status, failed, Vec::new(), None).await?;
            return Ok(json!({ "error": message, "unsupported": unsupported }));
        }
    };

    let (messages, tokens) =
        (count(result.prop("messagesRemoved")), count(result.prop("tokensRemoved")));
    let summary = match result.prop("summaryContent") {
        Js::Str(text) if !text.trim().is_empty() => Js::Str(text),
        _ => Js::Undef,
    };
    let usage = chat_rules::run(&Js::obj(vec![
        ("op", Js::str("compactionUsage")),
        ("prior", head.clone()),
        ("result", result.clone()),
        ("tokensRemoved", tokens.clone()),
    ]))?;
    let completed = state(
        "completed",
        vec![
            ("messagesRemoved", messages.clone()),
            ("tokensRemoved", tokens.clone()),
            ("summary", summary.clone()),
        ],
    );
    let fields = [
        "tokenLimit",
        "currentTokens",
        "systemTokens",
        "toolDefinitionsTokens",
        "conversationTokens",
    ]
    .into_iter()
    .filter(|key| usage.prop(key) != Js::Undef)
    .map(|key| (key, usage.prop(key)))
    .collect();
    let message = message(&session, &messages, &tokens, &summary);
    chat.store(&request.prior_status, completed, fields, Some(message)).await?;
    Ok(json!({ "result": to_value(&result), "usage": to_value(&usage) }))
}
