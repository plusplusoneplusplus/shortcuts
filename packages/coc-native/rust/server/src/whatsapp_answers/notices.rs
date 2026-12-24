//! Posts the notices of jobs in the WhatsApp group. A reply to one continues
//! its job, so each message is recorded like a request.

use async_trait::async_trait;
use coc_native_core::connector::whatsapp::chunk_text;
use coc_native_core::messaging::request_answer::answered_request;
use coc_native_core::messaging::whatsapp::format_answer;
use coc_native_core::messaging::whatsapp_receipts::Receipt;
use coc_native_core::ralph::json::Js;

use super::{WhatsAppAnswers, MESSAGE_LIMIT};
use crate::chat_messages::values::text;
use crate::job_notices::{Authority, Notice, NoticeTransport, Owner};
use crate::messaging_channel::SendFailure;
use crate::question_relay::Place;

impl WhatsAppAnswers {
    /// The request of a chat that `matches`, if it came from the group in use.
    fn receipt(&self, owner: &Owner, matches: impl Fn(&Receipt) -> bool) -> Option<Receipt> {
        let channel = &self.0.channel;
        let group = channel.chat_key().filter(|group| channel.enabled() && !group.is_empty())?;
        let receipts = self.receipts();
        let mut entries = receipts.entries().map(|(_, row)| row);
        let found = entries.find(|row| {
            row.text("groupJid") == group
                && row.text("workspaceId") == owner.workspace_id
                && row.text("processId") == owner.chat_id
                && !row.flag("notice")
                && !row.flag("admissionPending")
                && !row.released()
                && matches(row)
        });
        found.cloned()
    }

    fn may_post(&self, group: &str, notice: &Notice) -> bool {
        let follows = |message: &String| {
            let place = Place { chat_key: group.into(), thread_id: Some(message.clone()) };
            self.compaction_authority(&place, &notice.owner) == Authority::Ready
        };
        self.may_ask(group) && notice.follows.as_ref().is_none_or(follows)
    }
}

fn message(notice: &Notice) -> String {
    let line = notice.line();
    match (&notice.body, &notice.detail) {
        (Some(body), _) => format!("{line}\n\n{}", format_answer(body)),
        (None, Some(detail)) => format!("{line}\n{detail}"),
        (None, None) => line,
    }
}

#[async_trait]
impl NoticeTransport for WhatsAppAnswers {
    fn platform(&self) -> &'static str {
        "whatsapp"
    }

    fn connected(&self, chat_key: &str) -> bool {
        self.may_ask(chat_key)
    }

    async fn post(&self, chat_key: &str, notice: &Notice) -> Result<Option<String>, String> {
        let mut last = None;
        for part in chunk_text(&message(notice), MESSAGE_LIMIT) {
            let sent = if self.may_post(chat_key, notice) {
                self.0.channel.send(&part, None).await
            } else {
                Err(SendFailure::NotConnected)
            };
            let sent = match sent {
                Ok(sent) => sent,
                // After a first part the notice can't start over.
                Err(SendFailure::NotConnected) if last.is_none() => return Ok(None),
                Err(SendFailure::NotConnected) => return Err("WhatsApp is not connected".into()),
                Err(SendFailure::Failed(error)) => return Err(error),
            };
            let Owner { workspace_id, chat_id } = &notice.owner;
            self.receipts().record_notice(chat_key, workspace_id, chat_id, &sent)?;
            last = Some(sent);
        }
        Ok(last)
    }

    fn compaction_place(&self, chat: &Js, turn_index: f64) -> Option<Place> {
        let request = answered_request(chat, turn_index)?;
        let owner = Owner {
            workspace_id: text(&chat.prop("metadata"), "workspaceId").into(),
            chat_id: text(chat, "id").into(),
        };
        let receipt = self.receipt(&owner, |row| row.text("taskId") == request)?;
        Some(Place {
            chat_key: receipt.text("groupJid").into(),
            thread_id: Some(receipt.text("inboundId").into()),
        })
    }

    fn compaction_authority(&self, place: &Place, owner: &Owner) -> Authority {
        let Some(message) = &place.thread_id else { return Authority::Suppress };
        let Some(receipt) = self.receipt(owner, |row| row.text("inboundId") == message) else {
            return Authority::Suppress;
        };
        if receipt.text("groupJid") != place.chat_key {
            return Authority::Suppress;
        }
        match receipt.text("status") {
            "queued" => Authority::Wait,
            "sending" if self.is_delivering(message) => Authority::Wait,
            _ => Authority::Ready,
        }
    }
}
