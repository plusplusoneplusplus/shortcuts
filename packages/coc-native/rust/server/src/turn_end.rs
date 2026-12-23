//! STAND-IN until the real one lands: stores the reply and publishes `complete`.
use std::sync::Arc;

use serde_json::{json, Value};

use crate::chat_database::ChatDatabase;
use crate::chat_turns::{Ask, Event, Prepared, Prompt, Reply, Settings};
use crate::rpc::Upstream;
use crate::turn_writes::{LiveTurn, TurnWrites};
use crate::turns::Outcome;
use coc_native_core::ralph::json::Js;

pub struct TurnEnd {
    chats: ChatDatabase,
    live: Arc<LiveTurn>,
}

impl TurnEnd {
    pub fn begin(chats: &ChatDatabase, _node: &Upstream, ask: &Ask) -> Self {
        Self { chats: chats.clone(), live: chats.live_turns().begin(&ask.turn.process_id) }
    }

    pub async fn event(&self, turn: &Prepared, event: Event) {
        if let (Event::Session(id), Ok(database)) = (event, TurnWrites::database(&self.chats)) {
            let updates = json!({ "sdkSessionId": id }).to_string();
            let _ = coc_native_core::store::process_ops::update_process_json(
                &database,
                &turn.ask.turn.process_id,
                &updates,
                &["sdkSessionId".into()],
            );
        }
    }

    pub async fn end(
        self,
        settings: Option<&Settings>,
        _prompt: Option<&Prompt>,
        reply: Reply,
        cancelled: bool,
    ) -> Outcome {
        if let Some(dir) = settings.and_then(|settings| settings.attachments_dir.as_ref()) {
            coc_native_core::attachments::remove_temp(dir);
        }
        let live = self.live.live();
        let timeline =
            if matches!(live, Js::Null) { Js::Arr(vec![]) } else { live.prop("timeline") };
        let mut turn = Js::from_value(&json!({
            "role": "assistant", "content": reply.text,
            "timestamp": "2026-01-01T00:00:00.000Z",
        }));
        turn.set("timeline", timeline);
        let status = match (&reply.error, cancelled) {
            (_, true) => "cancelled",
            (Some(_), _) => "failed",
            _ => "completed",
        };
        let updates = json!({ "status": status, "error": reply.error, "result": reply.text, "sdkSessionId": reply.session_id });
        let keys = updates
            .as_object()
            .unwrap()
            .iter()
            .filter(|(_, v)| **v != Value::Null)
            .map(|(k, _)| k.clone())
            .collect();
        let database = match TurnWrites::database(&self.chats) {
            Ok(database) => database,
            Err(error) => return Outcome::Failed(error),
        };
        let stored =
            self.live.finish(database, turn, Some((updates.to_string(), keys)), true, None).await;
        self.live.publish(Js::from_value(&json!({ "type": "complete", "status": status })));
        match (stored, reply.error, cancelled) {
            (Err(error), ..) => Outcome::Failed(error),
            (_, _, true) => Outcome::Cancelled,
            (_, Some(error), _) => Outcome::Failed(error),
            _ => Outcome::Done(Some(reply.text)),
        }
    }
}
