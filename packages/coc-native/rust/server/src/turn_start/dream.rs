//! A dream's task when no Node server runs. Its chat is stored as coc's
//! `ProcessLifecycleRunner` stores that of any task, the dream goes to
//! [`crate::dreams`] as Node hands it over (`ServerTurns.dream`, with the
//! options of coc's `DreamTaskExecutor`), and the run's line closes the chat
//! (`appendFinalConversationTurn`).

use coc_native_core::executors::process_lifecycle::dream_process_ids;
use coc_native_core::preferences::{read_repo_preferences, ToolPolicy, Val};
use coc_native_core::processes::restart_intent::is_stale_restart_error;
use coc_native_core::storage_snapshot::layout::repo_data_path;
use coc_native_core::store::tool_output::process_result_text;

use super::*;
use crate::turn_end::text_of;

const DREAM_FAILED: &str = "The dream failed in coc-server";

impl Inner {
    pub(super) async fn dream(
        &self,
        started: &Started,
        lines: &mpsc::UnboundedSender<Value>,
    ) -> Value {
        let job = match self.begin_dream(started).await {
            Ok(Some(job)) => job,
            Ok(None) => return cancelled(),
            Err(message) => return failed(&message),
        };
        let job = match self.may_dream(&job) {
            Ok(()) => job,
            Err(message) => return self.dream_failed(started, message).await,
        };
        let (ended, end) = oneshot::channel();
        let workspace = text(&started.task.prop("payload"), "workspaceId").to_owned();
        let tools = tools_of(&started.chat, &workspace, String::new(), 0.0);
        let (chat, payload) = (started.chat.clone(), started.task.prop("payload"));
        let turn = Begun { chat, ended: Some(ended), tools, payload, metadata: None };
        self.turns().insert(started.id.clone(), turn);
        let _handed = Handed(self, &started.id);
        let codex = match self.settings.snapshot() {
            Some(open) => match open.config.prop("codex").prop("baseUrl") {
                Js::Str(url) => url.trim().to_owned(),
                _ => String::new(),
            },
            None => String::new(),
        };
        let _ = lines.send(json!({ "turn": { "job": job.stringify(), "codexBaseUrl": codex } }));
        let end = tokio::select! {
            end = end => end.ok(),
            () = lines.closed() => None,
        };
        match end.unwrap_or(End::Failed { message: None }) {
            End::Done { response: Some(response), .. } => match Js::parse(&response) {
                Some(result) => self.dream_done(started, result).await,
                None => self.dream_failed(started, DREAM_FAILED.to_owned()).await,
            },
            End::Done { response: None, .. } => {
                self.dream_failed(started, DREAM_FAILED.to_owned()).await
            }
            End::Failed { message } => {
                self.dream_failed(started, message.unwrap_or_else(|| DREAM_FAILED.to_owned())).await
            }
            End::Cancelled => cancelled(),
        }
    }

    /// Store the dream's chat, and give the task what its run is given: the
    /// job, or `None` when the task was stopped meanwhile.
    async fn begin_dream(&self, started: &Started) -> Result<Option<Js>, String> {
        let database = self.database()?;
        let config = self.settings.snapshot().ok_or("the settings are not open")?.config;
        let (task, folder) = (started.task.clone(), started.folder.clone());
        let of = database.clone();
        let plan = tokio::task::spawn_blocking(move || plan(&of, &config, &task, &folder)).await;
        let plan = plan.map_err(|error| error.to_string())??;
        let metadata = plan.record.iter().find(|(key, _)| *key == "metadata");
        let model = metadata.map_or(Js::Undef, |(_, metadata)| metadata.prop("model"));
        let provider = plan.provider.clone();
        let _held = self.locks.hold(&started.chat).await;
        if !self.still_runs(started) {
            return Ok(None);
        }
        let (chat, id) = (started.chat.clone(), started.id.clone());
        blocking(&database, "the start of a dream", move |database| {
            database.transaction(|| {
                if get_process_head_json(database, &chat, true)?.is_some() {
                    return register(database, &chat, &id, plan).map(drop);
                }
                // With its turns, as coc's `addProcess`: a task's message is no preview.
                let Plan { record, turns, .. } = plan;
                let turns = turns.into_iter().enumerate().map(|(index, mut turn)| {
                    turn.set("turnIndex", Js::Num(index as f64));
                    turn
                });
                let turns = Js::Arr(turns.collect());
                let record = std::iter::once(("id", Js::str(&*chat))).chain(record).collect();
                let record = Js::obj(record).stringify().unwrap_or_default();
                insert_process_json(database, &record, &turns.stringify().unwrap_or_default())
                    .map(drop)
            })
        })
        .await?;
        // What the run is given is on the task, as Node puts it there.
        let (payload, asked) = (started.task.prop("payload"), started.task.prop("config"));
        let mut known = vec![("provider", Js::str(&*provider))];
        if model != Js::Undef {
            known.push(("model", model));
        }
        for key in ["reasoningEffort", "timeoutMs"] {
            if !asked.prop(key).is_nullish() {
                known.push((key, asked.prop(key)));
            }
        }
        let payload = payload.spread(known);
        let named =
            Js::obj(vec![("processId", Js::str(&*started.chat)), ("payload", payload.clone())]);
        self.queues.make(started.queue, "amendTask", &[Js::str(&*started.id), named])?;
        Ok(Some(job_of(&payload, &asked, &started.chat)))
    }

    /// Dreams must be on, for all and for the repo (coc's `DreamRunExecutor`).
    fn may_dream(&self, job: &Js) -> Result<(), String> {
        let config = self.settings.snapshot().ok_or("the settings are not open")?.config;
        if config.prop("dreams").prop("enabled") != Js::Bool(true) {
            return Err("Dreaming is disabled by global config".into());
        }
        let repo = text(job, "workspaceId");
        let file = repo_data_path(&self.data_dir, repo, "preferences.json");
        let preferences = read_repo_preferences(&file, &ToolPolicy::current());
        let enabled = preferences.get("dreams").and_then(|dreams| dreams.get("enabled"));
        if !matches!(enabled, Some(Val::Bool(true))) {
            return Err(format!("Dreaming is not enabled for workspace '{repo}'"));
        }
        Ok(())
    }

    async fn dream_failed(&self, started: &Started, message: String) -> Value {
        if let Err(error) = self.settle(started, &message).await {
            eprintln!("[coc-server] could not record the failed dream: {error}");
        }
        failed(&message)
    }

    /// Close the chat with the run's line, its result and the steps' chats.
    async fn dream_done(&self, started: &Started, result: Js) -> Value {
        let stopped = !self.still_runs(started);
        let (chat, kind) = (started.chat.clone(), text(&started.task, "type").to_owned());
        let of = result.clone();
        let written = match self.database() {
            Ok(database) => {
                blocking(&database, "the end of a dream", move |database| {
                    database.transaction(|| close(database, &chat, &kind, &of, stopped))
                })
                .await
            }
            Err(error) => Err(error),
        };
        if let Err(error) = written {
            eprintln!("[coc-server] could not record the end of a dream: {error}");
        }
        done(Some(to_value(&result)))
    }
}

/// What coc's `DreamRunExecutor.runQueued` hands over, from the task's payload
/// and settings as coc's `dreamOptionsFromPayload` reads them.
fn job_of(payload: &Js, asked: &Js, chat: &str) -> Js {
    let number = |value: Js| matches!(value, Js::Num(_)).then_some(value);
    let named = |value: Js| matches!(value, Js::Str(_)).then_some(value);
    let truthy = |value: Js| value.truthy().then_some(value);
    let mut job = Vec::new();
    let mut put = |key, value: Option<Js>| {
        if let Some(value) = value {
            job.push((key, value));
        }
    };
    put("provider", truthy(payload.prop("provider")));
    put("model", named(asked.prop("model")).or_else(|| truthy(payload.prop("model"))));
    put(
        "reasoningEffort",
        named(asked.prop("reasoningEffort")).or_else(|| truthy(payload.prop("reasoningEffort"))),
    );
    put("timeoutMs", number(payload.prop("timeoutMs")).or_else(|| number(asked.prop("timeoutMs"))));
    for key in ["confidenceThreshold", "maxCandidates", "conversationLimit", "minIdleMs"] {
        put(key, number(payload.prop(key)));
    }
    put("parentProcessId", Some(Js::str(chat)));
    put("workspaceId", Some(Js::str(text(payload, "workspaceId").trim())));
    put("trigger", Some(payload.prop("trigger")));
    Js::obj(job)
}

fn close(database: &Database, chat: &str, kind: &str, result: &Js, stopped: bool) -> Stored<()> {
    let Some(current) = head(database, chat)? else { return Ok(()) };
    let reply = Js::obj(vec![
        ("role", Js::str("assistant")),
        ("content", Js::str(text(result, "response"))),
        ("timestamp", now_iso()),
        ("timeline", Js::Arr(Vec::new())),
    ]);
    append_turn(database, chat, reply, &iso_from_millis(now_millis()))?;
    let status = settled_status(Outcome::Success, string(&current, "status"), stopped);
    let Some(status) = status else { return Ok(()) };
    let metadata = current.prop("metadata");
    let own_kind = metadata.prop("type");
    let mut metadata = spread(
        &metadata,
        vec![("type", if own_kind.is_nullish() { Js::str(kind) } else { own_kind })],
    );
    let json = |value: Js| Some(to_value(&value)).filter(|value| !value.is_null());
    let ids = dream_process_ids(
        json(metadata.prop("dream")).as_ref(),
        json(result.prop("processes")).as_ref(),
    );
    if let Some((analyzer, critic)) = ids {
        let mut dream = Vec::new();
        for (key, id) in [("analyzerProcessId", analyzer), ("criticProcessId", critic)] {
            if let Some(id) = id {
                dream.push((key, Js::Str(id)));
            }
        }
        metadata = spread(&metadata, vec![("dream", metadata.prop("dream").spread(dream))]);
    }
    let result = process_result_text(&result.stringify().unwrap_or_default());
    let mut fields = vec![("status", Js::str(status)), ("endTime", now_iso())];
    let error = current.prop("error");
    if status == "completed" && is_stale_restart_error(text_of(&error).as_deref()) {
        fields.push(("error", Js::Null));
    }
    fields.push(("result", Js::Str(result)));
    fields.push(("metadata", metadata));
    update(database, chat, fields)
}
