//! One question outside any chat ([`crate::one_shot`]), as a turn of its own.

use coc_native_core::ralph::json::Js;

use super::prepare::{self, Asker};
use super::provider::StopOnDrop;
use super::Runs;
use crate::agent_catalog::Launch;
use crate::one_shot::{Question, Reply};

impl Runs {
    /// Claude's answer. Dropping the call stops the CLI.
    pub(crate) async fn ask(&self, launch: &Launch, question: &Question) -> Result<Reply, String> {
        self.ask_with(&Asker::Catalog(launch), question).await
    }

    pub(super) async fn ask_with(
        &self,
        asker: &Asker<'_>,
        question: &Question,
    ) -> Result<Reply, String> {
        // Once more when the CLI never took the prompt, as Node does.
        match self.ask_once(asker, question).await {
            Err((_, true)) => self.ask_once(asker, question).await,
            answer => answer,
        }
        .map_err(|(error, _)| error)
    }

    /// An error, and whether the CLI never took the prompt.
    async fn ask_once(&self, asker: &Asker<'_>, asked: &Question) -> Result<Reply, (String, bool)> {
        let request = prepare::question(asker, asked).map_err(|error| (error, false))?;
        let run = format!("question:{}", request.session_id);
        let (handle, mut lines) =
            self.start(run, request).map_err(|error| (error.message, false))?;
        let _stop = StopOnDrop(handle);
        while let Some(line) = lines.recv().await {
            if line["kind"] != "done" {
                continue;
            }
            let result = &line["result"];
            let text = |key: &str| result[key].as_str().unwrap_or_default().to_owned();
            return match result["success"] == true {
                true => Ok(Reply {
                    text: text("response"),
                    session_id: text("sessionId"),
                    usage: result["tokenUsage"].as_str().and_then(Js::parse).unwrap_or(Js::Undef),
                    ..Reply::default()
                }),
                false => Err((text("error"), line["retry"] == true)),
            };
        }
        Err(("Claude ended without a result".to_owned(), false))
    }
}
