//! Posts the notices of jobs in the channel. Each starts a thread of its own
//! where replies continue the job: in the thread of the chat that started the
//! job they would go to that chat.

use async_trait::async_trait;
use coc_native_core::messaging::notices::Operation;
use coc_native_core::messaging::teams::{
    escape, format_answer_chunks, AnswerError, AnswerLabels, ANSWER_MAX_BYTES,
};
use coc_native_core::messaging::teams_receipts::{is_message_id, ThreadChat};

use super::{SendFailure, TeamsAnswers};
use crate::job_notices::{Notice, NoticeTransport};
use crate::services::pull_request_cache::now_ms;

fn messages(notice: &Notice) -> Result<Vec<String>, String> {
    let line = notice.line();
    let Some(body) = &notice.body else {
        let paragraph = |text: &String| format!("<p>{}</p>", escape(text));
        let detail = notice.detail.as_ref().filter(|detail| !detail.is_empty());
        return Ok(vec![paragraph(&line) + &detail.map(paragraph).unwrap_or_default()]);
    };
    let labels = AnswerLabels {
        request: "result",
        context: Some(&line),
        reserved_context: None,
        legacy_attribution: false,
        max_bytes: ANSWER_MAX_BYTES as f64,
    };
    format_answer_chunks(body, &labels).map_err(|error| match error {
        AnswerError::Range(message) | AnswerError::Type(message) => message.to_owned(),
    })
}

#[async_trait]
impl NoticeTransport for TeamsAnswers {
    fn platform(&self) -> &'static str {
        "teams"
    }

    fn connected(&self, chat_key: &str) -> bool {
        self.named(chat_key).is_some()
    }

    async fn post(&self, chat_key: &str, notice: &Notice) -> Result<Option<String>, String> {
        let mut last = None;
        for message in messages(notice)? {
            let Some(target) = self.named(chat_key) else {
                return match last {
                    None => Ok(None),
                    // After a first part the notice can't start over.
                    Some(_) => Err("Teams route unavailable after partial result delivery".into()),
                };
            };
            let thread = notice.thread_id.as_deref();
            let sent = match TeamsAnswers::post(self, &target, &message, true, thread).await {
                Ok(sent) => sent,
                Err(SendFailure::NotSent) if last.is_none() => return Ok(None),
                Err(failure) => return Err(failure.message()),
            };
            if !is_message_id(&sent) {
                return Err("Teams send confirmation missing".into());
            }
            if thread.is_none() && notice.operation == Operation::Job {
                let job = ThreadChat {
                    selected: true,
                    workspace_id: notice.owner.workspace_id.clone(),
                    process_id: Some(notice.owner.chat_id.clone()),
                    task_id: None,
                    released: false,
                    chat_released: false,
                };
                let root = [&*target.team, &*target.channel, &*sent];
                self.receipts().select(root, &job, None, now_ms())?;
            }
            last = Some(sent);
        }
        Ok(last)
    }
}
