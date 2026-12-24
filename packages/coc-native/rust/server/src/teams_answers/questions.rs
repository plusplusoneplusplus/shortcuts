//! Asks the questions of a turn in the thread of the request that started it.

use async_trait::async_trait;
use coc_native_core::messaging::teams::{format_question_chunks, Question as Layout};

use super::{SendFailure, Target, TeamsAnswers};
use crate::question_relay::{Place, QuestionTransport, Request};

impl TeamsAnswers {
    /// The thread of the request whose turn asks.
    fn asking(&self, request: &Request) -> Option<Place> {
        let receipts = self.receipts();
        let receipt = receipts.asking(&request.chat_id, &request.request_id)?;
        Some(Place {
            chat_key: Target::of(receipt).chat_key(),
            thread_id: receipt.text("rootId").map(str::to_owned),
        })
    }

    /// The channel in use, if `chat_key` names it.
    pub(super) fn named(&self, chat_key: &str) -> Option<Target> {
        self.0.target().filter(|target| target.chat_key() == chat_key)
    }
}

#[async_trait]
impl QuestionTransport for TeamsAnswers {
    fn platform(&self) -> &'static str {
        "teams"
    }

    fn locate(&self, request: &Request) -> Option<Place> {
        match &request.origin {
            Some(origin) => self.named(&origin.place.chat_key).map(|_| origin.place.clone()),
            None => self.asking(request),
        }
    }

    async fn post(
        &self,
        place: &Place,
        question: &Layout,
        request: &Request,
    ) -> Result<String, String> {
        let not_sent = || SendFailure::NotSent.message();
        let asks_there = request.origin.is_some() || self.asking(request).as_ref() == Some(place);
        let target = self.named(&place.chat_key).filter(|_| asks_there).ok_or_else(not_sent)?;
        let mut asked = String::new();
        for part in format_question_chunks(question) {
            if !self.0.reaches(&target) {
                return Err(not_sent());
            }
            let sent = TeamsAnswers::post(self, &target, &part, true, place.thread_id.as_deref());
            asked = sent.await.map_err(SendFailure::message)?;
            if asked.is_empty() {
                return Err(not_sent());
            }
        }
        Ok(asked)
    }
}
