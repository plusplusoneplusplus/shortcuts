//! `generate_message`, for which a model writes the message, and
//! `rebase_reorder`, which an Autopilot chat does: coc's
//! `server/git/commit-message-generator.ts` and `git-rebase-reorder-service.ts`.

use coc_api::v1::GenerateMessageOp;
use coc_native_core::ralph::json::Js;
use coc_native_core::server_git::git_rules;
use coc_native_core::server_git::rebase_prompt::build_rebase_reorder_prompt;
use serde_json::json;

use super::*;
use crate::rpc::query_and_wait;
use crate::services::chat_side_notes::{ask_text, quick_model};
use crate::services::node_query_failed;
use crate::task_queues::TaskQueues;
use crate::transforms::{Failure, Transforms};

const REORDER: &str = "rebase-reorder";

fn not_written(failure: Failure) -> Answer {
    let code = match failure {
        Failure::Unavailable { .. } => Code::Unavailable,
        _ => Code::Internal,
    };
    ConnectError::new(code, failure.to_string()).into()
}

impl Repo {
    /// A message for what the next commit would take. `data_dir` holds the
    /// repo's choice of a model.
    pub(super) async fn generate_message(
        &self,
        op: GenerateMessageOp,
        transforms: &Transforms,
        data_dir: &str,
    ) -> Result<RunResponse, Answer> {
        let context = self.tree("wt.getCommitContext", input(vec![])).await?;
        let files = context.get("files").and_then(Json::as_array).unwrap_or_default().len();
        let summary = RunResponse {
            commit_mode: string(&context, "mode"),
            file_count: files as i32,
            ..Default::default()
        };
        if files == 0 {
            return Ok(RunResponse { message: "Nothing to commit".into(), ..summary });
        }
        let prompt = Js::obj(vec![
            ("op", Js::str("commitPrompt")),
            ("repoRoot", Js::str(&self.root)),
            ("context", Js::parse(&context.stringify()).unwrap_or_default()),
            ("windows", Js::Bool(cfg!(windows))),
        ]);
        let rule = |op: &Js| git_rules::run(op).map_err(|error| failed_to("a Git rule", error));
        let prompt = rule(&prompt)?.js_string();
        let model = match js_trim(&op.model) {
            "" => quick_model(data_dir, &self.id).await?,
            model => Some(model.to_owned()),
        };
        let raw = ask_text(transforms, &self.node, &prompt, model.as_deref()).await;
        let raw = Js::Str(raw.map_err(not_written)?);
        let message = rule(&Js::obj(vec![("op", Js::str("cleanMessage")), ("raw", raw)]))?;
        let generated_message = message.js_string();
        if generated_message.is_empty() {
            let message = "AI returned an empty commit message";
            return Err(ConnectError::new(Code::Internal, message).into());
        }
        Ok(RunResponse { success: true, generated_message, ..summary })
    }

    /// Queue the chat that puts `shas`, oldest first, in this order. Its job
    /// runs until the chat's task has ended.
    pub(super) async fn reorder(
        &self,
        shas: Vec<String>,
        queues: &TaskQueues,
    ) -> Result<RunResponse, Answer> {
        if shas.is_empty() {
            return Err(invalid("Missing required fields: commits"));
        }
        for sha in &shas {
            coc_native_core::forge_git::check_commit(js_trim(sha))
                .map_err(|error| invalid(&error))?;
        }
        if self.is_running(REORDER).await? {
            let message = "A rebase-reorder operation is already running";
            return Err(ConnectError::new(Code::Aborted, message).into());
        }
        let job = self.record(REORDER).await?;
        // From before the task is there: it may end at once.
        let mut ended = queues.listen();
        let task = json!({
            "type": "chat",
            "priority": "normal",
            "displayName": format!("Reorder {} commit{}", shas.len(), if shas.len() == 1 { "" } else { "s" }),
            "payload": {
                "kind": "chat",
                "mode": "autopilot",
                "prompt": build_rebase_reorder_prompt(&self.root, &shas, cfg!(windows)),
                "workingDirectory": self.root,
                "workspaceId": self.id,
            },
            "config": { "retryOnFailure": false },
        });
        let task = json!({ "task": task.to_string() });
        let added = query_and_wait(&self.node, "queue-add", &task).await;
        let added = added.map_err(|error| node_query_failed("queueing the reorder", error));
        let task = added.and_then(|added| match added["id"].as_str() {
            Some(id) => Ok(id.to_owned()),
            None => Err(invalid(added["refused"].as_str().unwrap_or("the queue took no task"))),
        });
        let task = match task {
            Ok(task) => task,
            Err(refused) => {
                let error = Some(s("Failed to enqueue rebase-reorder task"));
                self.settle(REORDER, job, Err(error)).await;
                return Err(refused);
            }
        };
        let (repo, id, job_id) = (self.clone(), task.clone(), job.clone());
        tokio::spawn(async move {
            while let Some(done) = ended.recv().await {
                if done.task_id != id {
                    continue;
                }
                let (status, error) = match done.status.as_str() {
                    "completed" => ("success", None),
                    "failed" => ("failed", None),
                    "removed" => {
                        ("interrupted", Some("Rebase-reorder task was removed from the queue"))
                    }
                    _ => ("interrupted", Some("Rebase-reorder task was cancelled")),
                };
                return repo.settle_as(REORDER, job_id, status, error.map(s), None).await;
            }
        });
        Ok(RunResponse { success: true, job_id: job, task_id: task, ..Default::default() })
    }
}
