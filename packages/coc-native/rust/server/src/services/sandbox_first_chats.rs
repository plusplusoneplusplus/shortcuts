//! The first chat of a sandbox another server asks for, for `sandbox_writes`.
//! Was `startFirstChat` of coc's `server/sandboxes/sandbox-service.ts`, which
//! Node still uses for the ones left `pending` when the server starts again,
//! unless `sandbox_thread_asks` starts them all.
//!
//! The request is stored as `pending` when the sandbox is made, and queued once
//! the sandbox is ready. The chat's id comes from the sandbox's, so a start
//! that is tried again never queues a second one.

use std::sync::Arc;

use coc_api::v1::SandboxFirstChat;
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::llm_tools::run_ready;
use coc_native_core::processes::auto_compact::{parse_auto_compact_settings, settings_json};
use coc_native_core::ralph::json::Js;
use coc_native_core::store::documents::Documents;
use coc_native_core::transcripts::json::Json;
use tokio::sync::Notify;

use super::chat_queue::ChatQueue;
use super::queue_rows::QUEUE_PREFIX;
use super::sandbox_messages::{items, text};
use super::sandbox_reads::{rule, Reads};
use super::sandbox_service::{blocking, invalid, NoHost};
use super::{failed, Answer, Code};
use crate::sandboxes::RECORDS_KEY;

/// The first chat of a call, as another server sends it.
pub fn sent(asked: SandboxFirstChat) -> Js {
    let auto_compact = asked.auto_compact.map(|settings| {
        Js::obj(vec![
            ("enabled", Js::Bool(settings.enabled)),
            ("thresholdTokens", Js::Num(settings.threshold_tokens as f64)),
        ])
    });
    Js::obj(vec![
        ("content", Js::Str(asked.content)),
        ("mode", Js::Str(asked.mode)),
        ("provider", Js::Str(asked.provider)),
        ("model", Js::Str(asked.model)),
        ("reasoningEffort", Js::Str(asked.reasoning_effort)),
        ("effortTier", Js::Str(asked.effort_tier)),
        ("timeZone", Js::Str(asked.time_zone)),
        ("autoCompact", auto_compact.unwrap_or(Js::Undef)),
        ("attachments", Js::parse(&asked.attachments_json).unwrap_or(Js::Undef)),
    ])
}

/// The checked request, as it is stored.
pub fn read(mut request: Js) -> Result<Js, Answer> {
    let auto_compact = request.prop("autoCompact").stringify().map(|settings| {
        match parse_auto_compact_settings(Json::parse(&settings).as_ref()) {
            Ok(settings) => Js::parse(&settings_json(settings).stringify()).unwrap_or(Js::Undef),
            Err(refused) => Js::str(refused),
        }
    });
    let files = request.prop("attachments");
    request.remove("attachments");
    let args = vec![("request", request), ("autoCompact", auto_compact.unwrap_or(Js::Undef))];
    let mut chat = rule("host.firstChat", Js::obj(args)).map_err(|message| invalid(&message))?;
    // As in Node, files that are no JSON list are left out.
    if !items(&files).is_empty() {
        chat.set("attachments", files);
    }
    Ok(chat)
}

/// The task of the chat `asked` for in the sandbox `record`.
pub(super) fn task(record: &Js, asked: &Js) -> Result<Js, String> {
    let model = asked.prop("model");
    let tier = if model.truthy() { Js::Undef } else { asked.prop("effortTier") };
    let args = Js::obj(vec![
        ("workspaceId", record.prop("workspaceId")),
        ("mode", asked.prop("mode")),
        ("content", asked.prop("content")),
        ("autoCompact", asked.prop("autoCompact")),
        ("priority", Js::str("normal")),
        ("title", record.prop("title")),
        ("provider", asked.prop("provider")),
        ("model", model),
        ("reasoningEffort", asked.prop("reasoningEffort")),
        ("effortTier", tier),
        ("timeZone", asked.prop("timeZone")),
    ]);
    let made = run_ready("chats.taskSpec", &args, &Js::obj(vec![]), &NoHost);
    let made = made.ok_or("chats.taskSpec had to wait")?;
    let mut task = made.map_err(|error| error.message)?;
    let files = asked.prop("attachments");
    if files.truthy() {
        let mut payload = task.prop("payload");
        payload.set("attachments", files);
        task.set("payload", payload);
    }
    Ok(task)
}

pub(super) fn reason(answer: Answer) -> String {
    match answer {
        Answer::Error(error) => error.message,
        _ => "this server cannot do it yet".to_owned(),
    }
}

impl Reads {
    /// Keep the first chat of a new sandbox and queue it when the sandbox is
    /// ready. A request sent again finds its chat here already.
    pub async fn keep_first_chat(
        &self,
        queue: Arc<ChatQueue>,
        id: String,
        asked: Js,
    ) -> Result<(), Answer> {
        let store = self.store()?;
        let (engine, _) = self.engine()?;
        let (sandbox, request) = (id.clone(), asked.clone());
        let kept = blocking(move || {
            let chats = store.first_chats()?;
            let pending = Js::obj(vec![
                ("sandboxId", Js::str(&*sandbox)),
                ("state", Js::str("pending")),
                ("request", request),
            ]);
            let keep = || {
                let new = chats.get(RECORDS_KEY, &sandbox)?.is_none();
                if new {
                    put(&chats, &sandbox, &pending)?;
                }
                Ok(new)
            };
            chats.transaction_with(keep).and_then(|kept| kept).map_err(|error| error.to_string())
        });
        if !kept.await.map_err(|error| failed("keeping the sandbox's first chat", error))? {
            return Ok(());
        }
        if let Some(prepared) = self.prepared.clone() {
            self.tell_when_prepared(id, prepared);
            return Ok(());
        }
        let reads = self.clone();
        tokio::spawn(async move {
            // How the preparing ended is in the record.
            let _ = engine.call("waitForPrepared", Js::obj(vec![("id", Js::str(&*id))])).await;
            if let Err(error) = reads.start_first_chat(&queue, &id, asked).await {
                eprintln!("[coc-server] starting the first chat of sandbox {id} failed: {error}");
            }
        });
        Ok(())
    }

    /// Has `sandbox_thread_asks` look at the first chats once the sandbox is prepared.
    pub(super) fn tell_when_prepared(&self, id: String, prepared: Arc<Notify>) {
        let Ok((engine, _)) = self.engine() else { return };
        tokio::spawn(async move {
            let _ = engine.call("waitForPrepared", Js::obj(vec![("id", Js::Str(id))])).await;
            prepared.notify_one();
        });
    }

    pub(super) async fn start_first_chat(
        &self,
        queue: &ChatQueue,
        id: &str,
        asked: Js,
    ) -> Result<(), String> {
        let store = self.store().map_err(reason)?;
        let sandbox = id.to_owned();
        let record = blocking(move || store.record(&sandbox)).await?;
        let status = text(&record.prop("status"));
        let ended = match status.as_str() {
            "ready" => {
                let task_id = format!("first-{id}");
                match queue.add_task(task(&record, &asked)?, Some(&task_id)).await {
                    Ok(task) => vec![
                        ("state", Js::str("started")),
                        ("processId", Js::Str(format!("{QUEUE_PREFIX}{task}"))),
                        ("queuedAt", Js::Str(iso_from_millis(now_millis()))),
                    ],
                    // Stays waiting: it is looked at again.
                    Err(Answer::Error(error))
                        if self.prepared.is_some() && error.code == Code::Unavailable =>
                    {
                        return Err(error.message)
                    }
                    Err(error) => {
                        vec![("state", Js::str("failed")), ("error", Js::Str(reason(error)))]
                    }
                }
            }
            "" | "failed" | "removed" => {
                let error = match record.prop("error") {
                    Js::Str(error) => error,
                    _ => "The sandbox could not be prepared".into(),
                };
                vec![("state", Js::str("failed")), ("error", Js::Str(error))]
            }
            _ => return Ok(()),
        };
        let mut chat = vec![("sandboxId", Js::str(id))];
        chat.extend(ended);
        let (store, id) = (self.store().map_err(reason)?, id.to_owned());
        blocking(move || {
            put(&store.first_chats()?, &id, &Js::obj(chat)).map_err(|error| error.to_string())
        })
        .await
    }
}

fn put(chats: &Documents, id: &str, chat: &Js) -> coc_native_core::sqlite::Result<()> {
    chats.put(RECORDS_KEY, id, &chat.stringify().unwrap_or_default(), now_millis())
}
