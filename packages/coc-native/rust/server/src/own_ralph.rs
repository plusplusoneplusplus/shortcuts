//! What the Ralph sessions of this process ask for (`services::ralph_runs`,
//! `ralph_starts` and `ralph_follow`, and the schedules that start one) when no
//! Node server runs: coc's `server/ralph/front-ralph.ts` and
//! `startScheduleRalph` of `server/schedule/schedule-executor.ts`.

use coc_native_core::ralph::json::Js;
use coc_native_core::ralph::session_store;
use coc_native_core::ralph::tasks::build_iteration_task;
use serde_json::{json, Value};

use crate::own_answers::OwnAnswers;
use crate::schedule_runs::blocking;
use crate::services::queue_rows::QUEUE_PREFIX;
use crate::services::ralph_runs::{group_chats, now, repo_limit};
use crate::services::ralph_starts::head_commit;

/// What a schedule's session starts with.
struct Scheduled {
    repo: String,
    session: String,
    goal: String,
    schedule: Js,
    run: String,
    model: Option<String>,
}

impl Scheduled {
    fn of(body: &Value) -> Option<Self> {
        let text = |key: &str| body[key].as_str().map(str::to_owned);
        Some(Self {
            repo: text("workspaceId")?,
            session: text("sessionId")?,
            goal: text("goal")?,
            schedule: Js::parse(body["schedule"].as_str()?)?,
            run: text("runId")?,
            model: text("model"),
        })
    }

    /// Make the session's files, for a repo at `commit`; its first task.
    fn begin(&self, data_dir: &str, commit: Option<String>) -> Result<Js, String> {
        let (repo, session) = (Js::str(&self.repo), Js::str(&self.session));
        let (goal, most) = (Js::str(&self.goal), Js::Num(repo_limit(data_dir, &self.repo)));
        let init = Js::obj(vec![
            ("originalGoal", goal.clone()),
            ("maxIterations", most.clone()),
            ("baselineSha", Js::opt_str(commit.as_deref())),
        ]);
        let op = Js::obj(vec![
            ("op", Js::str("initSession")),
            ("ws", repo.clone()),
            ("sid", session.clone()),
            ("init", init),
        ]);
        session_store::run(data_dir, &op, &now()).map_err(|error| error.message)?;
        let context = Js::obj(vec![
            ("scheduleId", self.schedule.prop("id")),
            ("scheduleRunId", Js::str(&self.run)),
            ("scheduleParams", self.schedule.prop("params")),
        ]);
        let name = format!("[Schedule:Ralph] {}", self.schedule.prop("name").js_string());
        let mut task = build_iteration_task(&Js::obj(vec![
            ("workspaceId", repo),
            ("workingDirectory", Js::str("")),
            ("sessionId", session),
            ("originalGoal", goal),
            ("iteration", Js::Num(1.0)),
            ("maxIterations", most),
            ("dataDir", Js::str(data_dir)),
            ("displayName", Js::Str(name)),
            ("provider", self.schedule.prop("provider")),
            ("extraContext", context),
        ]))?;
        task.set("config", Js::obj(vec![("model", Js::opt_str(self.model.as_deref()))]));
        // Without the fields that are undefined.
        task.stringify().as_deref().and_then(Js::parse).ok_or_else(|| "the task is no JSON".into())
    }
}

impl OwnAnswers {
    /// The answer to a query `ralph-*`; `None` for a body that is no such query.
    pub(crate) async fn ralph(&self, name: &str, body: &Value) -> Option<Result<Value, String>> {
        let setting = |key: &str| {
            let config = self.stores.settings.as_ref()?.snapshot()?.config;
            Some(config.prop("ralph").prop(key))
        };
        Some(match name {
            "ralph-capabilities" => {
                let on = setting("enabled")? == Js::Bool(true);
                Ok(json!({ "grilling": on, "version": 1, "approvedStart": on }))
            }
            "ralph-policy" => {
                let most = setting("finalCheck")?.prop("maxGapFixLoops").to_number();
                Ok(json!({ "maxGapFixLoops": most }))
            }
            "ralph-enqueue" => {
                let task = body["task"].as_str().and_then(Js::parse)?;
                let (queues, queue) = (self.queues.as_ref()?, body["queue"].as_u64());
                // One that follows another is where that was.
                if let (None, Js::Str(repo)) = (queue, task.prop("repoId")) {
                    let ready = self.places.folders.before_queueing(&repo).await;
                    if ready["refused"].is_string() {
                        return Some(Ok(ready));
                    }
                }
                self.show_queued(queues.add_ralph(task, queue).await, "refused")
            }
            "ralph-ended" => {
                let (session, reason) = (body["sessionId"].as_str()?, body["reason"].as_str()?);
                if let Some(runs) = &self.stores.schedule_runs {
                    runs.ralph_ended(session, reason.to_owned());
                }
                Ok(json!(true))
            }
            "ralph-awaiting-input" => {
                self.changes.tell("ralph-session-changed", body);
                Ok(json!(true))
            }
            // Nobody waits for it, in Node neither.
            "ralph-admitted" => Ok(json!(true)),
            _ => return None,
        })
    }

    /// `schedule-ralph`: start the session of a schedule's run, answering `{id}`
    /// of its first task or `{error}`, which the run records.
    pub(crate) async fn schedule_ralph(&self, body: &Value) -> Option<Result<Value, String>> {
        let (scheduled, queues) = (Scheduled::of(body)?, self.queues.as_ref()?);
        let database = self.stores.chats.as_ref()?.get()?;
        let shown = json!({ "workspaceId": scheduled.repo, "sessionId": scheduled.session });
        let commit = match scheduled.schedule.prop("params").prop("workingDirectory") {
            Js::Str(folder) if !folder.is_empty() => head_commit(folder).await,
            _ => None,
        };
        let data_dir = self.data_dir.clone();
        let task = blocking(move || {
            let task = scheduled.begin(&data_dir, commit)?;
            group_chats(&database, &data_dir, &scheduled.repo, &scheduled.session);
            Ok(task)
        });
        let queued = match task.await {
            Ok(task) => {
                self.changes.tell("ralph-session-changed", &shown);
                queues.add_ralph(task, None).await
            }
            Err(error) => Ok(Err(error)),
        };
        Some(self.show_queued(queued, "error"))
    }

    /// `{id}` of a task that was queued, which the pages see, or why it wasn't,
    /// as `refused`.
    fn show_queued(
        &self,
        queued: Result<Result<String, String>, String>,
        refused: &str,
    ) -> Result<Value, String> {
        Ok(match queued? {
            Ok(id) => {
                let chat = json!({ "chatId": format!("{QUEUE_PREFIX}{id}") });
                self.changes.tell("chat-changed", &chat);
                self.changes.tell("queue-changed", &Value::Null);
                json!({ "id": id })
            }
            Err(why) => json!({ refused: why }),
        })
    }
}
