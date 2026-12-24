//! Hands the finished runs of project threads to the chats that started them,
//! when this front sends the chats their messages
//! (`COC_STORE_OWNER_CHAT_DELIVERY=server`). For `node` it is coc's
//! `server/sandboxes/thread-run-reports.ts`.
//!
//! What the chat reads, when results are held and posted together, and their
//! receipts are core's `sandboxes::run_reports`. This reads the chat and puts
//! the results into it through [`ChatDelivery`]. Node still finds the runs and
//! keeps them until the chat has them (`remote-project-chats.ts`): it offers
//! each one again (`chat_delivery/thread-result`) until this says so, and ends
//! each round with `chat_delivery/thread-results-end`. So held results are lost
//! by a restart, and come again.
//!
//! A result that joins a running turn goes in through Node (`message-steer`),
//! which knows the turn; one that no turn takes waits in the chat as usual.

use std::sync::{Arc, OnceLock};

use coc_base::store_owner::StoreId;
use coc_native_core::dreams::now_millis;
use coc_native_core::llm_tools::{Host, HostFuture, ToolError, ToolResult};
use coc_native_core::processes::waiting_message::{Kind, Note};
use coc_native_core::ralph::json::Js;
use coc_native_core::sandboxes::run_reports::{self, Reporter};
use coc_native_core::sqlite::Error;
use coc_native_core::store::process_ops::get_process_head_json;
use coc_native_core::store::queue::get_open_task_row;
use coc_native_core::store::relay::user_turns;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::chat_database::ChatDatabase;
use crate::chat_delivery::{ChatDelivery, Message, CANCELLED, STOPPED};
use crate::internal::{argument, ChannelError, ErrorCode, Registry};
use crate::rpc::{self, Upstream};
use crate::turn_end::to_value;

#[derive(Clone)]
pub struct ThreadResults(Arc<Inner>);

struct Inner {
    chats: ChatDatabase,
    delivery: ChatDelivery,
    reporter: Reporter,
    node: OnceLock<Upstream>,
}

/// JSON text, which keeps the order of its fields: receipts are made from it.
fn parse(text: &str) -> Result<Js, ChannelError> {
    let invalid = || ChannelError::new(ErrorCode::InvalidArgument, "invalid JSON");
    Js::parse(text).ok_or_else(invalid)
}

fn failed(error: ToolError) -> ChannelError {
    ChannelError::new(ErrorCode::Internal, error.message)
}

/// `settings` with the time of the call.
fn context(settings: &str) -> Result<Js, ChannelError> {
    Ok(parse(settings)?.spread(vec![("nowMs", Js::Num(now_millis() as f64))]))
}

impl ThreadResults {
    pub fn new(chats: ChatDatabase, delivery: ChatDelivery) -> Self {
        let (reporter, node) = (Reporter::default(), OnceLock::new());
        Self(Arc::new(Inner { chats, delivery, reporter, node }))
    }

    /// Node is up.
    pub fn start(&self, node: Upstream) {
        let _ = self.0.node.set(node);
    }

    /// The calls Node makes.
    pub fn register(&self, registry: &mut Registry) {
        /// The parts are JSON text; `settings` holds the live `batching`.
        #[derive(Deserialize)]
        struct Offer {
            report: String,
            settings: String,
        }
        /// `settings` also lists the `running` chats.
        #[derive(Deserialize)]
        struct End {
            settings: String,
        }
        let store = StoreId::ChatDelivery.as_str();
        let own = self.clone();
        registry.register(store, "thread-result", move |body| {
            let own = own.clone();
            async move {
                let Offer { report, settings } = argument(body)?;
                let (report, context) = (parse(&report)?, context(&settings)?);
                Ok(to_value(&own.offer(&report, &context).await?))
            }
        });
        let own = self.clone();
        registry.register(store, "thread-results-end", move |body| {
            let own = own.clone();
            async move {
                let context = context(&argument::<End>(body)?.settings)?;
                own.end_round(&context).await?;
                Ok(Value::Null)
            }
        });
    }

    /// The outcome of offering the finished run `report` to the chat that
    /// started its thread. `context` is the live `batching` and `nowMs`.
    pub(crate) async fn offer(&self, report: &Js, context: &Js) -> Result<Js, ChannelError> {
        self.0.reporter.report(report, context, &self.host()?).await.map_err(failed)
    }

    /// Every run of this round was offered; `context` also lists the
    /// `running` chats, as pairs of their project and id.
    pub(crate) async fn end_round(&self, context: &Js) -> Result<(), ChannelError> {
        self.0.reporter.end_pass(context, &self.host()?).await.map_err(failed)
    }

    fn host(&self) -> Result<Chats<'_>, ChannelError> {
        let starting = || ChannelError::new(ErrorCode::Unavailable, "still starting");
        let node = self.0.node.get().ok_or_else(starting)?;
        Ok(Chats { chats: &self.0.chats, delivery: &self.0.delivery, node })
    }
}

/// The chats as the reporter reads and writes them.
struct Chats<'a> {
    chats: &'a ChatDatabase,
    delivery: &'a ChatDelivery,
    node: &'a Upstream,
}

fn state(state: &str, reason: Option<&str>) -> Js {
    Js::obj(vec![("state", Js::str(state)), ("reason", Js::opt_str(reason))])
}

/// A result as a message to `chat`. The agent reads it as it reads a reply.
fn message<'a>(chat: &'a str, receipt: &'a str, text: &'a str) -> Message<'a> {
    let note = Note { receipt, text, model: None, source: Js::Undef, kind: Kind::Reply };
    Message { chat, note, name: None }
}

impl Chats<'_> {
    async fn parent(&self, chat: &str) -> Result<Js, String> {
        let id = chat.to_owned();
        let read = self.chats.transaction(move |database| {
            let head = get_process_head_json(database, &id, true)?;
            let Some(head) = head.as_deref().and_then(Js::parse) else { return Ok(None) };
            let turns = user_turns(database, &id, run_reports::receipt_prefix())?;
            Ok::<_, Error>(Some(run_reports::parent(&head, turns)))
        });
        let Some(parent) = read.await? else { return Ok(Js::Undef) };
        // A restart may have cut off the queue's part: the result is in the
        // chat, so the reporter counts it as delivered.
        for receipt in run_reports::waiting(&parent) {
            self.delivery.hand_on(self.node, &message(chat, &receipt, "")).await?;
        }
        Ok(parent)
    }

    async fn active_task(&self, chat: &str) -> Result<Js, String> {
        let id = chat.to_owned();
        let row = self.chats.transaction(move |database| get_open_task_row(database, &id)).await?;
        let text = |value| match value {
            Some(coc_native_core::sqlite::Value::Text(text)) => Js::Str(text),
            _ => Js::Undef,
        };
        Ok(row.map_or(Js::Undef, |mut row| {
            Js::obj(vec![
                ("status", text(row.remove("status"))),
                ("relayRequestId", text(row.remove("relay_request_id"))),
            ])
        }))
    }

    async fn deliver(
        &self,
        project: &str,
        chat: &str,
        receipt: &str,
        content: &str,
        steer: bool,
    ) -> Result<Js, String> {
        if steer {
            let body = json!({
                "workspaceId": project, "chatId": chat, "receipt": receipt, "content": content,
            });
            let taken = rpc::query_and_wait(self.node, "message-steer", &body).await;
            if taken.map_err(|error| error.to_string())? == Value::Bool(true) {
                return Ok(state("delivered", None));
            }
        }
        let sent = self.delivery.hand_over(self.node, &message(chat, receipt, content)).await?;
        Ok(match sent {
            // Somebody took it out of the chat, so it did arrive.
            Ok(()) => state("delivered", None),
            Err(why) if why == CANCELLED => state("delivered", None),
            Err(why) if why == STOPPED => state("stopped", Some(&why)),
            Err(why) => state("rejected", Some(&why)),
        })
    }

    async fn run(&self, op: &str, args: Vec<Js>) -> Result<Js, String> {
        let text = |at: usize| args.get(at).map(Js::js_string).unwrap_or_default();
        match op {
            "parent" => self.parent(&text(1)).await,
            "activeTask" => self.active_task(&text(0)).await,
            "notice" => {
                let there = self.delivery.post(self.node, &text(1), &text(2), &text(3)).await?;
                Ok(state(if there { "delivered" } else { "deferred" }, None))
            }
            "deliver" => {
                let steer = args.get(4).is_some_and(Js::truthy);
                self.deliver(&text(0), &text(1), &text(2), &text(3), steer).await
            }
            other => Err(format!("unknown operation {other}")),
        }
    }
}

impl Host for Chats<'_> {
    fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a> {
        Box::pin(async move { self.run(op, args).await.map_err(ToolError::new) as ToolResult })
    }
}
