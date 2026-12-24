//! Asks the questions of a turn in the WhatsApp group, as a reply to the
//! request that started it.

use async_trait::async_trait;
use coc_native_core::connector::whatsapp::{chunk_text, format_question, Question};
use coc_native_core::messaging::teams::Question as Layout;
use coc_native_core::messaging::whatsapp_receipts::ReceiptKey;

use super::{WhatsAppAnswers, MESSAGE_LIMIT};
use crate::messaging_channel::SendFailure;
use crate::question_relay::{Place, QuestionTransport, Request};

const NOT_CONNECTED: &str = "WhatsApp is not connected";

impl WhatsAppAnswers {
    /// The receipt of a request, its message and its group.
    fn request(&self, request: &Request) -> Option<(ReceiptKey, String, String)> {
        let receipts = self.receipts();
        let mut entries = receipts.entries();
        let (key, receipt) = entries.find(|(_, row)| {
            !row.released()
                && row.text("processId") == request.chat_id
                && row.text("taskId") == request.request_id
        })?;
        Some((key, receipt.text("inboundId").to_owned(), receipt.text("groupJid").to_owned()))
    }

    pub(super) fn may_ask(&self, group: &str) -> bool {
        let channel = &self.0.channel;
        channel.connected() && channel.chat_key().as_deref() == Some(group)
    }
}

/// The messages of a question. The last one has the whole hint.
fn parts(question: &Layout) -> Vec<String> {
    let mut parts = chunk_text(
        &format_question(&Question {
            progress: question.progress.as_deref(),
            question: &question.question,
            options: &question.options,
            draft: question.draft.as_deref(),
            hint: "",
        }),
        MESSAGE_LIMIT,
    );
    let units = |text: &str| text.encode_utf16().count();
    match parts.last_mut() {
        Some(last) if units(last) + units(&question.hint) <= MESSAGE_LIMIT => {
            last.push_str(&question.hint);
        }
        _ => parts.push(question.hint.clone()),
    }
    parts
}

#[async_trait]
impl QuestionTransport for WhatsAppAnswers {
    fn platform(&self) -> &'static str {
        "whatsapp"
    }

    fn locate(&self, request: &Request) -> Option<Place> {
        let group = match &request.origin {
            Some(origin) => {
                Some(origin.place.chat_key.clone()).filter(|group| self.may_ask(group))?
            }
            None => self.request(request)?.2,
        };
        Some(Place { chat_key: group, thread_id: None })
    }

    async fn post(
        &self,
        place: &Place,
        question: &Layout,
        request: &Request,
    ) -> Result<String, String> {
        let own = match request.origin {
            Some(_) => None,
            None => Some(self.request(request).ok_or(NOT_CONNECTED)?),
        };
        let reply_to = own.as_ref().map(|(_, message, _)| message.as_str());
        let mut asked = String::new();
        for part in parts(question) {
            if !self.may_ask(&place.chat_key) {
                return Err(NOT_CONNECTED.into());
            }
            let sent = self.0.channel.send(&part, reply_to).await;
            asked = sent.map_err(|failure| match failure {
                SendFailure::NotConnected => NOT_CONNECTED.to_owned(),
                SendFailure::Failed(error) => error,
            })?;
            if asked.is_empty() {
                return Err(NOT_CONNECTED.into());
            }
            match &own {
                Some((key, ..)) => self.receipts().record_question(*key, &asked)?,
                None => self.receipts().selection().record_outbound(&asked)?,
            }
        }
        Ok(asked)
    }

    fn is_past_question(&self, message_id: &str) -> bool {
        self.receipts().is_question(message_id)
    }
}
