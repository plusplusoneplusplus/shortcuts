//! The queues as they were before a restart: their pauses, what waited and what
//! ran (coc's `server/queue/sqlite-queue-persistence.ts`). Core's
//! `queue_persistence` plans it. What finished is deleted, except what another
//! server still waits for the result of.

use std::collections::HashMap;

use coc_native_core::store::queue::set_queue_control_state;
use coc_native_core::store::queue_persistence::{
    QueuePersistence, RepoControlRestore, RestoreGroup, RunningRestore,
};

use super::*;
use crate::project_replies::awaited_tasks;

impl OwnQueues {
    /// Bring back the queues that the last run left, which start nothing before
    /// [`Self::begin`].
    pub fn restore(&self) -> Result<(), String> {
        self.0.restore()
    }

    /// Forget every task and pause, before an import replaces all data.
    pub async fn reset(&self) -> Result<(), String> {
        self.blocking(|inner| {
            let mut state = inner.lock();
            // The folders of the repos come with the import.
            state.loaded = false;
            (1..=state.folders.len() as u64)
                .try_for_each(|queue| inner.queues.make(queue, "reset", &[]).map(drop))
        })
        .await
    }

    /// Read the stored queues again, which an import replaced.
    pub async fn read_again(&self) -> Result<(), String> {
        self.blocking(Inner::restore).await?;
        self.begin().await
    }

    /// Forget all queues, once their data is deleted for good.
    pub async fn empty(&self) -> Result<(), String> {
        self.reset().await?;
        self.read_again().await
    }

    /// Let the queues that were brought back start tasks.
    pub async fn begin(&self) -> Result<(), String> {
        self.blocking(|inner| {
            let restored = std::mem::take(&mut inner.lock().restored);
            restored
                .into_iter()
                .try_for_each(|queue| inner.start_processing(queue, inner.options.restart_delay))
        })
        .await
    }
}

fn plain(error: impl ToString) -> String {
    error.to_string()
}

fn items(group: &RestoreGroup) -> Vec<Js> {
    let Some(Js::Arr(items)) = Js::parse(&group.items_json) else { return Vec::new() };
    items
        .into_iter()
        .map(|item| if item.get("kind").is_some() { item } else { known(item) })
        .collect()
}

/// The task, without what its context can't mean about the provider CoC picked
/// (coc's `parseAutoProviderRoutingContext`).
fn known(mut task: Js) -> Js {
    let mut payload = task.prop("payload");
    let Some(context) = payload.get("context").cloned() else { return task };
    if !matches!(context, Js::Obj(_)) {
        payload.remove("context");
        task.set("payload", payload);
        return task;
    }
    let mut context = context;
    let mut routing = context.prop("autoProviderRouting");
    if matches!(routing, Js::Obj(_)) {
        let flag = |value: &Js| matches!(value, Js::Bool(_));
        let texts = |value: &Js| matches!(value, Js::Arr(all) if all.iter().all(|text| matches!(text, Js::Str(_))));
        for (key, valid) in [
            ("requested", flag(&routing.prop("requested"))),
            ("selectedByAuto", flag(&routing.prop("selectedByAuto"))),
            ("fallbackUsed", flag(&routing.prop("fallbackUsed"))),
            ("provider", provider(&routing.prop("provider")).is_some()),
            ("warnings", texts(&routing.prop("warnings"))),
            ("decisions", matches!(routing.prop("decisions"), Js::Arr(_))),
        ] {
            if !valid {
                routing.remove(key);
            }
        }
        context.set("autoProviderRouting", routing);
    } else {
        context.remove("autoProviderRouting");
    }
    payload.set("context", context);
    task.set("payload", payload);
    task
}

impl Inner {
    fn restore(&self) -> Result<(), String> {
        let mut state = self.lock();
        // Knows the repos' folders first.
        self.workspaces(&mut state)?;
        let database = self.database()?;
        let mut stored = QueuePersistence::new(database.clone()).map_err(plain)?;
        stored.load_repo_paths().map_err(plain)?;
        let now = now_millis() as f64;
        for plan in stored.repo_control_plans(now).map_err(plain)? {
            if plan.apply {
                self.restore_control(&mut state, &plan)?;
            }
            if let Some(control) = &plan.expired_fix {
                set_queue_control_state(&database, &plan.repo_id, control).map_err(plain)?;
            }
        }
        let waited = stored.queued_groups().map_err(plain)?;
        let ran = stored.running_groups().map_err(plain)?;
        let mut count = 0;
        for group in &waited {
            let Some(queue) = self.restored_queue(&mut state, group)? else { continue };
            self.queues.make(queue, "restoreQueueItems", &[Js::Arr(items(group))])?;
            count += group.count;
        }
        for group in &ran {
            let Some(queue) = self.restored_queue(&mut state, group)? else { continue };
            for task in items(group) {
                count += u32::from(self.restore_running(&stored, queue, &group.repo_id, &task)?);
            }
        }
        if count > 0 {
            eprintln!("[Queue] brought back {count} item(s) from before the restart");
        }
        let cleaned = self.clean_finished(&stored)?;
        if cleaned > 0 {
            eprintln!("[Queue] cleaned up {cleaned} finished task(s)");
        }
        Ok(())
    }

    /// The queue of `group`'s repo; `None` when nobody knows its folder.
    fn restored_queue(
        &self,
        state: &mut State,
        group: &RestoreGroup,
    ) -> Result<Option<u64>, String> {
        let Some(root) = &group.root_path else {
            eprintln!(
                "[Queue] skipped {} item(s) of the repo '{}', whose folder is not known",
                group.count, group.repo_id
            );
            return Ok(None);
        };
        self.stopped_queue(state, root).map(Some)
    }

    /// The queue of the folder `root`, which starts nothing yet when it is made.
    fn stopped_queue(&self, state: &mut State, root: &str) -> Result<u64, String> {
        let before = state.folders.len();
        let queue = self.queue_in(state, root)?;
        if state.folders.len() > before {
            state.restored.push(queue);
        }
        Ok(queue)
    }

    fn restore_control(&self, state: &mut State, plan: &RepoControlRestore) -> Result<(), String> {
        let queue = self.stopped_queue(state, &plan.root_path)?;
        let repo = || Js::str(&*plan.repo_id);
        let json = |text: &Option<String>| text.as_deref().and_then(Js::parse).unwrap_or(Js::Undef);
        let make = |op: &str, args: &[Js]| self.queues.make(queue, op, args).map(drop);
        if plan.pause_repo {
            make("pauseRepo", &[repo(), json(&plan.pause_reason_json)])?;
        }
        if plan.queue_pause_active {
            make("pause", &[Js::opt_num(plan.queue_paused_until)])?;
        }
        if plan.autopilot_pause_active {
            make("pauseAutopilot", &[Js::opt_num(plan.autopilot_paused_until)])?;
        }
        for (scope, minutes) in
            [("all", plan.task_delay_minutes), ("autopilot", plan.autopilot_task_delay_minutes)]
        {
            if let Some(minutes) = minutes {
                make("setTaskDelayMinutes", &[Js::str(scope), Js::Num(minutes)])?;
            }
        }
        if plan.pr_gate_json.is_some() {
            make("restoreRepoGate", &[repo(), json(&plan.pr_gate_json)])?;
        }
        Ok(())
    }

    /// Queue a task again that the restart cut off, unless it has to end.
    fn restore_running(
        &self,
        stored: &QueuePersistence,
        queue: u64,
        repo: &str,
        task: &Js,
    ) -> Result<bool, String> {
        let (policy, now) = (self.options.restart_policy, now_millis() as f64);
        let json = task.stringify().unwrap_or_default();
        let plan =
            |awaited| stored.plan_running_restore(&json, repo, policy, awaited, now).map_err(plain);
        let mut planned = plan(None)?;
        if planned == RunningRestore::NeedRetention {
            let awaited = awaited_tasks(stored.database(), &self.data_dir, text(task, "repoId"));
            // Kept when nobody can say.
            planned = plan(Some(awaited.map_or(true, |all| all.contains(text(task, "id")))))?;
        }
        let RunningRestore::Requeue { chat, process_id, history_cutoff_turn_index } = planned
        else {
            return Ok(false);
        };
        let process =
            if chat { Js::opt_str(process_id.as_deref()) } else { task.prop("processId") };
        let mut payload = task.prop("payload");
        if let Some(cutoff) = history_cutoff_turn_index {
            // Goes on in its chat, whose record and first message are there.
            payload.set("processId", process.clone());
            payload.set("historyCutoffTurnIndex", Js::Num(cutoff));
        }
        // Under its own id, so that one write turns the running task into a
        // waiting one: a stop in between can neither lose nor repeat it.
        let mut again = Js::obj(vec![("id", task.prop("id"))]);
        if chat {
            again.set("processId", process);
        }
        again.set("priority", Js::str("high"));
        again.set("payload", payload);
        for key in ["type", "config", "displayName", "repoId", "botControl"] {
            if let Some(value) = task.get(key) {
                again.set(key, value.clone());
            }
        }
        self.queues.make(queue, "enqueue", &[again])?;
        Ok(true)
    }

    fn clean_finished(&self, stored: &QueuePersistence) -> Result<u32, String> {
        let mut awaited = HashMap::new();
        for repo in stored.terminal_workspaces().map_err(plain)? {
            match awaited_tasks(stored.database(), &self.data_dir, &repo) {
                Ok(tasks) => _ = awaited.insert(repo, tasks),
                // Its tasks stay.
                Err(error) => eprintln!("[Queue] cannot tell which results are awaited: {error}"),
            }
        }
        stored.clean_terminal_tasks(&awaited).map_err(plain)
    }
}
