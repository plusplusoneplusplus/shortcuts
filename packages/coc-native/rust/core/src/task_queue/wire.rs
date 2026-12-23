//! The queue's operations by the names and arguments of forge's
//! `TaskQueueManager` methods, as the Node server sends them to `coc-server`.

use super::{Outcome, TaskQueue};
use crate::queue_scheduler::DelayScope;
use crate::queue_state::{RepoGate, RepoGateUpdate};
use crate::ralph::json::Js;
use crate::shared_runtime;

const STALE: &str = "Task was force-failed (assumed stale)";

/// Whether a task runs alone in its repository: autopilot and Ralph chats, and
/// every other task whose type doesn't say it is shared.
pub fn default_is_exclusive(task: &Js) -> bool {
    let payload = task.prop("payload");
    let is = |value: Js, text: &str| matches!(value, Js::Str(value) if value == text);
    if is(payload.prop("kind"), "compact") {
        return false;
    }
    if is(payload.prop("kind"), "chat") {
        return is(payload.prop("mode"), "autopilot") || is(payload.prop("mode"), "ralph");
    }
    let kind = task.prop("type").js_string();
    let kind = shared_runtime::call("getTaskDef", &serde_json::json!([kind]));
    kind.ok().and_then(|def| def["exclusive"].as_bool()).unwrap_or(true)
}

/// An argument that may be left out.
fn given(args: &[Js], at: usize) -> Option<&Js> {
    args.get(at).filter(|arg| !arg.is_nullish())
}

fn text(args: &[Js], at: usize) -> Option<&str> {
    match given(args, at) {
        Some(Js::Str(text)) => Some(text),
        _ => None,
    }
}

/// A length or a time; `NaN` for a value that is no number.
fn number(args: &[Js], at: usize) -> Option<f64> {
    given(args, at).map(|arg| match arg {
        Js::Num(number) => *number,
        _ => f64::NAN,
    })
}

/// The fields to assign, then the names of those to remove.
fn updates(args: &[Js]) -> Vec<(String, Js)> {
    let mut updates = args.get(1).map(Js::spread_entries).unwrap_or_default();
    if let Some(Js::Arr(removed)) = args.get(2) {
        updates.extend(removed.iter().map(|key| (key.js_string(), Js::Undef)));
    }
    updates
}

impl TaskQueue {
    /// Run the method `op` of the manager with its arguments at time `now`.
    /// `made` is the id it gave a new task or marker. Answers what the method
    /// does, `Undef` for nothing; `Err` is why it refused.
    ///
    /// Arguments differ where a caller can't send the manager's: tasks are
    /// named by id, `updateTask` and `amendTask` name the fields to remove
    /// after the ones to assign, and `replaceBotControl` has no expected value.
    pub fn apply(
        &mut self,
        op: &str,
        args: &[Js],
        made: Option<&str>,
        now: f64,
    ) -> Result<Js, String> {
        let first = || text(args, 0).ok_or_else(|| format!("{op} needs an id"));
        let new_id = || made.ok_or_else(|| format!("{op} needs the new id"));
        let task = |task: Option<Js>| Ok(task.unwrap_or(Js::Undef));
        let answer = |answer: bool| Ok(Js::Bool(answer));
        match op {
            "enqueue" => {
                let mut input = args.first().cloned().unwrap_or(Js::Undef);
                if !matches!(input, Js::Obj(_)) {
                    return Err("enqueue needs a task".into());
                }
                if !input.prop("id").truthy() {
                    input.set("id", Js::str(new_id()?));
                }
                let before = args
                    .get(1)
                    .is_some_and(|options| options.prop("beforeQueuedProcessTasks").truthy());
                let id = input.prop("id");
                self.enqueue(input, before, now)?;
                return Ok(id);
            }
            "restoreQueueItems" => match args.first() {
                Some(Js::Arr(items)) => self.restore(items.clone()),
                _ => return Err("restoreQueueItems needs a list".into()),
            },
            "beginExecution" => {
                let task = self.task(first()?).cloned();
                task.iter().for_each(|task| self.begin_execution(task))
            }
            "endExecution" => self.end_execution(first()?),
            "updateTask" => return answer(self.update(first()?, &updates(args))),
            "amendTask" => return answer(self.amend(first()?, &updates(args))),
            "replaceBotControl" => {
                let control = given(args, 1).cloned().unwrap_or(Js::Undef);
                return answer(self.update(first()?, &[("botControl".into(), control)]));
            }
            "removeTask" => return answer(self.remove(first()?)),
            "cancelTask" => return answer(self.cancel(first()?, now)),
            "markStarted" => return task(self.start(first()?, now)),
            "markCompleted" => {
                let result = given(args, 1).cloned().unwrap_or(Js::Undef);
                return task(self.finish(first()?, Outcome::Completed(result), now));
            }
            "markFailed" => {
                let error = text(args, 1).ok_or("markFailed needs an error")?;
                return task(self.finish(first()?, Outcome::Failed(error.to_owned()), now));
            }
            "forceFailTask" => {
                let error = text(args, 1).unwrap_or(STALE).to_owned();
                return answer(self.finish(first()?, Outcome::Failed(error), now).is_some());
            }
            "forceFailRunning" => {
                let failed = self.fail_running(text(args, 0).unwrap_or(STALE), now);
                return Ok(Js::Num(failed as f64));
            }
            "markRetry" => {
                return task(self.retry(first()?, args.get(1) != Some(&Js::Bool(false))))
            }
            "requeueFromHistory" => return answer(self.requeue_finished(first()?)),
            "returnToHistory" => return answer(self.return_finished(first()?, now)),
            "reActivate" => return answer(self.reactivate(first()?, now)),
            "removeHistoryEntry" => return answer(self.remove_finished(first()?)),
            "freezeTask" => {
                // Only a missing length is "until thawed"; null is refused.
                let hours = args.get(1).map(|_| number(args, 1).unwrap_or(f64::NAN));
                return answer(self.freeze(first()?, hours, now)?);
            }
            "unfreezeTask" => return answer(self.unfreeze(first()?)),
            "admitTask" => return answer(self.admit(first()?, true)),
            "unadmitTask" => return answer(self.admit(first()?, false)),
            "insertPauseMarker" => {
                let after = number(args, 0).ok_or("insertPauseMarker needs a place")?;
                let id = new_id()?;
                let mut marker = Js::obj(vec![
                    ("kind", Js::str("pause-marker")),
                    ("id", Js::str(id)),
                    ("createdAt", Js::Num(now)),
                ]);
                for (at, key) in [(1, "durationHours"), (2, "scope")] {
                    if let Some(value) = given(args, at) {
                        marker.set(key, value.clone());
                    }
                }
                self.insert_marker(after, marker);
                return Ok(Js::str(id));
            }
            "removePauseMarker" => return answer(self.remove_marker(first()?)),
            "moveToTop" => return answer(self.move_to_top(first()?)),
            "moveUp" => return answer(self.move_up(first()?)),
            "moveDown" => return answer(self.move_down(first()?)),
            "moveToPosition" => {
                let target = number(args, 1).ok_or("moveToPosition needs a place")?;
                return answer(self.move_to(first()?, target));
            }
            "pause" => self.pause(number(args, 0)),
            "resume" => self.resume(),
            "pauseAutopilot" => self.pause_autopilot(number(args, 0)),
            "resumeAutopilot" => self.resume_autopilot(),
            "setTaskDelayMinutes" | "skipTaskDelay" => {
                let scope = match first()? {
                    "autopilot" => DelayScope::Autopilot,
                    _ => DelayScope::All,
                };
                match op {
                    "skipTaskDelay" => self.skip_task_delay(scope, now),
                    _ => self.set_task_delay(scope, number(args, 1))?,
                }
            }
            "pauseRepo" => {
                let reason = given(args, 1).filter(|reason| reason.truthy()).map(Js::to_json);
                self.pause_repo(first()?, reason.as_deref())
            }
            "resumeRepo" => self.resume_repo(first()?),
            "restoreRepoGate" => {
                let gate = args.get(1).and_then(RepoGate::from_record);
                self.restore_gate(first()?, gate.ok_or("this is no gate")?)
            }
            "recordRepoGateBaseline" | "recordRepoGateCompletion" | "recordRepoGateSubmission" => {
                let chain = text(args, 1).ok_or_else(|| format!("{op} needs a chain"))?;
                let (task, update) = match op {
                    "recordRepoGateBaseline" => {
                        let sha = args.get(3).cloned().unwrap_or(Js::Undef);
                        (text(args, 2), Js::obj(vec![("baselineSha", sha)]))
                    }
                    "recordRepoGateCompletion" => {
                        (text(args, 2), args.get(3).cloned().unwrap_or(Js::Undef))
                    }
                    _ => (None, args.get(2).cloned().unwrap_or(Js::Undef)),
                };
                let update = RepoGateUpdate::from_record(&update);
                return answer(self.update_gate(first()?, chain, task, &update));
            }
            "releaseRepoGate" => return answer(self.release_gate(first()?, text(args, 1))),
            "enterDrainMode" => self.set_draining(true),
            "exitDrainMode" => self.set_draining(false),
            "clear" => self.clear(now),
            "clearHistory" => self.clear_history(),
            "reset" => self.reset(),
            _ => return Err(format!("the queue has no operation {op}")),
        }
        Ok(Js::Undef)
    }
}
