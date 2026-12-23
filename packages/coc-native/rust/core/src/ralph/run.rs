//! What happens after a Ralph task finishes (was coc `server/ralph/`
//! `orchestrate-{iteration,final-check,submit}.ts` and `record-iteration.ts`):
//! record the outcome in the session's journal, decide, and queue what comes
//! next or end the session.
//!
//! The caller is the [`RunHost`]: it owns the queue, the live events, the
//! process store, the repair turn and the log. Its answers come back before
//! the next step runs. Journal updates are best effort; a session's terminal
//! outcome must be saved before it is published, so a failed save ends the
//! run with its error and nothing is published.

use std::collections::HashSet;
use std::sync::{LazyLock, Mutex};

use super::final_check::decide_ralph_final_check_actions;
use super::iteration::decide_ralph_iteration_actions;
use super::json::Js;
use super::progress::parse_progress_sections;
use super::session_store::{session_paths, StoreError};
use super::submit::parse_ralph_submit_result;
use super::tasks::{
    assign, auto_routing_requested, build_final_check_task, build_iteration_task,
    inherit_task_config, items, spread, typed,
};

/// Why a run stopped.
#[derive(Clone, Debug, PartialEq)]
pub enum RunError {
    /// A session file could not be read or saved, or the run is not valid.
    Store(StoreError),
    /// Publishing threw; the host holds the error.
    Host,
}

impl From<StoreError> for RunError {
    fn from(error: StoreError) -> Self {
        RunError::Store(error)
    }
}

type Run<T> = Result<T, RunError>;

/// The caller's side of a run. A refusal carries the error's message.
pub trait RunHost {
    /// Run one session store operation ([`super::session_store::run`]).
    fn store(&mut self, op: &Js) -> Result<Js, StoreError>;
    /// Log one line at `debug`, `info` or `warn`.
    fn log(&mut self, level: &'static str, message: String);
    /// Queue a task; answers its id.
    fn enqueue(&mut self, task: Js) -> Result<Js, String>;
    /// Publish that a session ended.
    fn publish_complete(&mut self, event: Js) -> Run<()>;
    /// Publish that a session waits for the user.
    fn publish_awaiting_input(&mut self, event: Js) -> Result<(), String>;
    /// Mark the asking iteration's process as waiting for the user.
    fn mark_awaiting_input(&mut self, process_id: &Js) -> Result<(), String>;
    /// Ask the checker once more for its result; `false` when it cannot be asked.
    fn request_repair(&mut self, prompt: &Js) -> Result<bool, String>;
    /// The checked out commit of `cwd`, if it can be read.
    fn head_sha(&mut self, cwd: &str) -> Option<String>;
    /// `JSON.parse(raw)`'s error message.
    fn json_error(&mut self, raw: &str) -> String;
}

/// Whether a store operation wrote the session record (its answer) rather
/// than read it or appended to the journal.
pub fn writes_record(op: &Js) -> bool {
    let name = op.prop("op").js_string();
    !["read", "append", "progressMtimeAfter"].iter().any(|prefix| name.starts_with(prefix))
}

/// Run what follows one finished task. `job.kind` is `iteration`,
/// `finalCheck` or `submit`; `now` is the run's one clock reading.
pub fn run(host: &mut dyn RunHost, job: &Js, now: &str) -> Run<()> {
    let session = Session { host, job, now };
    match job.prop("kind").js_string().as_str() {
        "iteration" => session.iteration(),
        "finalCheck" => session.final_check(),
        "submit" => session.submit(),
        other => Err(plain(format!("unknown Ralph run {other}"))),
    }
}

fn plain(message: String) -> RunError {
    RunError::Store(StoreError::plain(message))
}

/// Final checks queued by this process, as `dataDir`, session and iteration.
/// Catches a repeated completion event before the first one is on disk.
static QUEUED_CHECKS: LazyLock<Mutex<HashSet<(String, String, String)>>> =
    LazyLock::new(Mutex::default);

struct Session<'a> {
    host: &'a mut dyn RunHost,
    job: &'a Js,
    now: &'a str,
}

impl Session<'_> {
    fn arg(&self, key: &str) -> Js {
        self.job.prop(key)
    }

    fn text(&self, key: &str) -> String {
        self.arg(key).js_string()
    }

    /// Whether the run has session files to work on.
    fn has_journal(&self) -> bool {
        ["dataDir", "workspaceId", "sessionId"].iter().all(|key| self.arg(key).truthy())
    }

    /// One operation on this session's files.
    fn store(&mut self, op: &str, args: Vec<(&str, Js)>) -> Result<Js, StoreError> {
        let mut entries = vec![
            ("op", Js::str(op)),
            ("ws", self.arg("workspaceId")),
            ("sid", self.arg("sessionId")),
        ];
        entries.extend(args);
        self.host.store(&Js::obj(entries))
    }

    fn debug(&mut self, message: String) {
        self.host.log("debug", message);
    }

    fn warn(&mut self, message: String) {
        self.host.log("warn", message);
    }

    fn event(&self, process_id: Js, total_iterations: Js, reason: Js) -> Js {
        Js::obj(vec![
            ("workspaceId", self.arg("workspaceId")),
            ("sessionId", self.arg("sessionId")),
            ("processId", process_id),
            ("totalIterations", total_iterations),
            ("reason", reason),
        ])
    }

    fn publish_stored(&mut self, completion: &Js) -> Run<()> {
        let event = self.event(
            completion.prop("processId"),
            completion.prop("totalIterations"),
            completion.prop("reason"),
        );
        self.host.publish_complete(event)
    }

    /// Save the session's outcome, then publish the saved one: the first
    /// outcome wins when two are reported.
    fn finish(&mut self, total_iterations: Js, reason: Js) -> Run<()> {
        let process_id = self.arg("processId");
        if !self.has_journal() {
            let event = self.event(process_id, total_iterations, reason);
            return self.host.publish_complete(event);
        }
        let completion = Js::obj(vec![
            ("reason", reason),
            ("processId", process_id),
            ("totalIterations", total_iterations),
            ("completedAt", Js::str(self.now)),
        ]);
        let record = self.store("recordCompletion", vec![("completion", completion)])?;
        self.publish_stored(&record.prop("completion"))
    }

    // ── After an iteration ──────────────────────────────────────────────────

    fn iteration(mut self) -> Run<()> {
        if self.has_journal() {
            let record = self.store("readSessionRecord", vec![])?;
            if record.truthy()
                && !["workspaceId", "sessionId"]
                    .iter()
                    .all(|key| record.prop(key).strict_eq(&self.arg(key)))
            {
                return Err(plain(format!(
                    "Ralph session {} does not belong to workspace {}",
                    self.text("sessionId"),
                    self.text("workspaceId")
                )));
            }
            if record.prop("completion").truthy() {
                return self.publish_stored(&record.prop("completion"));
            }
        }
        let sections = self.recent_sections();
        let max_iterations = self.live_max_iterations();
        let mut input = Js::obj(vec![("taskId", self.arg("completedTaskId"))]);
        for key in [
            "responseText",
            "processId",
            "workspaceId",
            "sessionId",
            "originalGoal",
            "currentIteration",
            "iterationStartMs",
        ] {
            input.set(key, self.arg(key));
        }
        input.set("maxIterations", max_iterations);
        input.set("recentProgressSections", sections);
        let decision = decide_ralph_iteration_actions(&typed(&input).map_err(plain)?, &mut |raw| {
            self.host.json_error(raw)
        });

        for action in items(&decision.prop("actions")) {
            match action.prop("type").js_string().as_str() {
                "recordIteration" => {
                    if let Err(error) = self.record_iteration(&action) {
                        let process = self.text("processId");
                        self.debug(format!(
                            "[Ralph] journal persist failed for {process}: {}",
                            error.message
                        ));
                    }
                }
                "enqueueNextIteration" => {
                    self.enqueue_next(&action, &decision.prop("currentIteration"))?
                }
                "surfaceTerminalReason" => self.log_terminal_reason(&action),
                "enqueueFinalCheck" => self.enqueue_final_check(&action)?,
                "awaitInput" => self.await_input(&action),
                "completeSession" => {
                    let total = action.prop("totalIterations");
                    self.debug(format!(
                        "[Ralph] Session complete for {} (reason: {}, iterations: {})",
                        self.text("processId"),
                        action.prop("completionReason").js_string(),
                        total.js_string()
                    ));
                    if self.arg("workspaceId").truthy() {
                        let no_signal =
                            action.prop("terminalReason").strict_eq(&Js::str("NO_SIGNAL"));
                        let reason = if no_signal {
                            Js::str("no-signal")
                        } else {
                            action.prop("completionReason")
                        };
                        self.finish(total, reason)?;
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }

    /// The last three journal sections, plus this iteration's own when later
    /// ones pushed it out: its signal is recovered from there.
    fn recent_sections(&mut self) -> Js {
        if !self.has_journal() {
            return Js::Undef;
        }
        let progress = match self.store("readProgress", vec![]) {
            Ok(progress) => progress.js_string(),
            Err(error) => {
                let session = self.text("sessionId");
                self.debug(format!(
                    "[Ralph] Could not read recent progress sections for {session}: {}",
                    error.message
                ));
                return Js::Undef;
            }
        };
        let sections = parse_progress_sections(&progress);
        let (earlier, recent) = sections.split_at(sections.len().saturating_sub(3));
        let current = self.arg("currentIteration");
        let own = earlier.iter().filter(|s| Js::Num(s.iteration).strict_eq(&current));
        Js::Arr(recent.iter().chain(own).map(|section| section.to_js()).collect())
    }

    /// The iteration cap in `session.json`, which can be edited while an
    /// iteration runs; else the one the task was queued with.
    fn live_max_iterations(&mut self) -> Js {
        let queued = self.arg("maxIterations");
        if !self.has_journal() {
            return queued;
        }
        match self.store("readSessionRecord", vec![]) {
            Ok(record) => match record.prop("maxIterations") {
                Js::Num(cap) if cap.is_finite() && cap >= 1.0 => Js::Num(cap.floor()),
                _ => queued,
            },
            Err(error) => {
                let session = self.text("sessionId");
                self.debug(format!(
                    "[Ralph] Could not read live maxIterations for {session}: {}",
                    error.message
                ));
                queued
            }
        }
    }

    /// Write the iteration into the journal and `session.json`. The agent
    /// usually writes its own section; one is added only when the journal did
    /// not change since the iteration started.
    fn record_iteration(&mut self, action: &Js) -> Result<(), StoreError> {
        if !self.has_journal() {
            return Ok(());
        }
        let started = action.prop("iterationStartMs");
        let agent_wrote = matches!(started, Js::Num(_))
            && self.store("progressMtimeAfter", vec![("thresholdMs", started)])?.truthy();
        if !agent_wrote {
            let body = match action.prop("progressBody") {
                body if body.truthy() => body,
                _ => Js::str("(no RALPH_PROGRESS body provided)"),
            };
            let section = Js::obj(vec![
                ("iteration", action.prop("iteration")),
                ("signal", action.prop("signal")),
                ("timestamp", Js::str(self.now)),
                ("body", body),
            ]);
            self.store("appendProgressSection", vec![("section", section)])?;
        }

        // A PR submit ends its commit range at this HEAD. A session in a
        // worktree is read there: the workspace's HEAD says nothing about it.
        let worktree = self
            .store("readSessionRecord", vec![])
            .map_or(Js::Undef, |record| record.prop("worktree").prop("path"));
        let cwd = if worktree.is_nullish() { self.arg("workingDirectory") } else { worktree };
        let head = if cwd.truthy() { self.host.head_sha(&cwd.js_string()) } else { None };

        let mut outcome = Js::obj(vec![("nowIso", Js::str(self.now))]);
        for key in [
            "iteration",
            "maxIterations",
            "signal",
            "taskId",
            "processId",
            "shouldContinue",
            "terminalReason",
            "originalGoal",
        ] {
            outcome.set(key, action.prop(key));
        }
        if let Some(head) = head {
            outcome.set("headSha", Js::Str(head));
        }
        self.store("recordIterationOutcome", vec![("input", outcome)])?;
        Ok(())
    }

    /// What every task queued by this run takes from the finished one.
    fn follow_on_fields(&self, context: &Js) -> (bool, Js) {
        let auto = auto_routing_requested(context);
        let mut fields = Js::Obj(Vec::new());
        for key in ["workspaceId", "sessionId", "workingDirectory", "folderPath", "dataDir"] {
            fields.set(key, self.arg(key));
        }
        fields.set("provider", if auto { Js::Undef } else { self.arg("provider") });
        fields.set("autoProviderRouting", Js::Bool(auto));
        fields.set("extraContext", context.clone());
        (auto, fields)
    }

    fn enqueue_next(&mut self, action: &Js, current_iteration: &Js) -> Run<()> {
        let session = action.prop("sessionId");
        self.debug(format!(
            "[Ralph] Enqueuing iteration {}/{} for session {}",
            action.prop("iteration").js_string(),
            action.prop("maxIterations").js_string(),
            session.js_string()
        ));
        let queued =
            self.next_iteration_task(action).and_then(|task| self.host.enqueue(task).map(|_| ()));
        if let Err(message) = queued {
            let process = self.text("processId");
            self.warn(format!("[Ralph] Failed to enqueue next iteration for {process}: {message}"));
            if self.arg("workspaceId").truthy() {
                self.finish(current_iteration.clone(), Js::str("iteration-enqueue-failed"))?;
            }
        }
        Ok(())
    }

    fn next_iteration_task(&self, action: &Js) -> Result<Js, String> {
        let existing = self.arg("existingPayloadContext");
        let (auto, mut input) = self.follow_on_fields(&existing);
        for key in
            ["sessionId", "originalGoal", "iteration", "maxIterations", "continuationOfSessionId"]
        {
            input.set(key, action.prop(key));
        }
        input.set("displayName", action.prop("displayName"));
        let mut task = build_iteration_task(&input)?;

        let mut payload = task.prop("payload");
        let mut context = payload.prop("context");
        let own_ralph = context.prop("ralph");
        assign(&mut context, &existing);
        // Human answers belong only to the iteration that resumed from them.
        let mut ralph = spread(&self.arg("ralphCtx"));
        ralph.remove("humanInput");
        assign(&mut ralph, &own_ralph);
        context.set("ralph", ralph);
        payload.set("context", context);
        task.set("repoId", self.arg("repoId"));
        task.set("payload", payload);
        task.set("config", inherit_task_config(&self.arg("existingTaskConfig"), auto));
        Ok(task)
    }

    fn log_terminal_reason(&mut self, action: &Js) {
        let process = self.text("processId");
        if action.prop("signalSource").strict_eq(&Js::str("journal")) {
            self.host.log(
                "info",
                format!(
                    "[Ralph] Recovered signal '{}' from journal for iteration {} of {process} (response carried no inline token)",
                    action.prop("signal").js_string(),
                    action.prop("iteration").js_string()
                ),
            );
        }
        self.debug(format!(
            "[Ralph] Terminal reason for {process}: {} ({})",
            action.prop("terminalReason").js_string(),
            action.prop("completionReason").js_string()
        ));
    }

    /// Queue the final check of a finished goal, once per iteration.
    fn enqueue_final_check(&mut self, action: &Js) -> Run<()> {
        if !self.arg("workspaceId").truthy() || !self.arg("sessionId").truthy() {
            return Ok(());
        }
        let source = action.prop("sourceIteration");
        let completed_task = self.arg("completedTaskId");
        if !self.arg("dataDir").truthy() {
            let event = self.event(completed_task, source, action.prop("completionReason"));
            return self.host.publish_complete(event);
        }
        let session_id = self.text("sessionId");
        let key = (self.text("dataDir"), session_id.clone(), source.js_string());
        let queued = || QUEUED_CHECKS.lock().unwrap_or_else(|p| p.into_inner());
        if queued().contains(&key) {
            self.debug(format!(
                "[Ralph/FinalCheck] Duplicate completion event ignored for {session_id}:{}",
                key.2
            ));
            return Ok(());
        }

        let record = self.store("readSessionRecord", vec![])?;
        if !record.truthy() {
            self.warn(format!(
                "[Ralph/FinalCheck] Session record missing for {session_id}; skipping final-check enqueue."
            ));
            let event = self.event(completed_task, source, Js::str("final-check-session-missing"));
            return self.host.publish_complete(event);
        }
        let checks = items(&record.prop("finalChecks"));
        if checks.iter().any(|check| check.prop("sourceIteration").strict_eq(&source)) {
            self.debug(format!(
                "[Ralph/FinalCheck] Persistent duplicate: check for {session_id}:{} already exists.",
                key.2
            ));
            return Ok(());
        }

        let check_index = Js::Num(checks.len() as f64 + 1.0);
        let loop_index = match self.arg("ralphCtx").prop("loopIndex") {
            Js::Undef | Js::Null => last_loop_index(&record).unwrap_or(Js::Num(1.0)),
            index => index,
        };
        let (auto, mut input) = self.follow_on_fields(&self.arg("existingPayloadContext"));
        let paths = session_paths(&key.0, &self.text("workspaceId"), &session_id);
        input.set("originalGoal", record.prop("originalGoal"));
        input.set("checkIndex", check_index.clone());
        input.set("sourceIteration", source.clone());
        input.set("loopIndex", loop_index.clone());
        input.set("progressPath", Js::Str(paths.progress_path));
        input.set("repoId", self.arg("repoId"));
        input.set("config", inherit_task_config(&self.arg("existingTaskConfig"), auto));
        let task = build_final_check_task(&input).map_err(plain)?;
        let task_id = match self.host.enqueue(task) {
            Ok(id) => id,
            Err(message) => {
                self.warn(format!("[Ralph/FinalCheck] Enqueue failed for {session_id}: {message}"));
                return self.finish(source, Js::str("final-check-enqueue-failed"));
            }
        };
        queued().insert(key);

        // Saved now, so the check shows as queued before it answers.
        let check = check_index.js_string();
        let start = Js::obj(vec![
            ("checkIndex", check_index.clone()),
            ("loopIndex", loop_index),
            ("sourceIteration", source),
            ("taskId", task_id.clone()),
            ("processId", Js::Undef),
            ("startedAt", Js::str(self.now)),
            ("status", Js::str("queued")),
        ]);
        let args = vec![("checkIndex", check_index), ("partial", start)];
        if let Err(error) = self.store("upsertFinalCheckRecord", args) {
            self.debug(format!(
                "[Ralph/FinalCheck] Failed to persist start record: {}",
                error.message
            ));
        }
        self.debug(format!(
            "[Ralph/FinalCheck] Enqueued final-check task {} (check {check}) for session {session_id}",
            task_id.js_string()
        ));
        Ok(())
    }

    /// Park the session on the agent's questions. Nothing is queued and the
    /// session does not end, so a scheduled run stays active meanwhile.
    fn await_input(&mut self, action: &Js) {
        let process = action.prop("processId");
        let process_text = process.js_string();
        if !self.has_journal() {
            self.warn(format!(
                "[Ralph] RALPH_NEEDS_INPUT from {process_text} cannot be persisted (no journal); session left idle."
            ));
            return;
        }
        let session_id = self.text("sessionId");
        let pending = Js::obj(vec![
            ("iteration", action.prop("iteration")),
            ("taskId", action.prop("taskId")),
            ("processId", process.clone()),
            ("requestedAt", Js::str(self.now)),
            ("request", action.prop("request")),
        ]);
        if let Err(error) = self.store("setPendingInput", vec![("pending", pending)]) {
            self.warn(format!(
                "[Ralph] Failed to persist pending input for {session_id}: {}",
                error.message
            ));
            return;
        }
        self.host.log(
            "info",
            format!(
                "[Ralph] Session {session_id} awaiting user input after iteration {}",
                action.prop("iteration").js_string()
            ),
        );
        if let Err(message) = self.host.mark_awaiting_input(&process) {
            self.debug(format!(
                "[Ralph] Failed to mark process {process_text} awaiting input: {message}"
            ));
        }
        let event = Js::obj(vec![
            ("workspaceId", self.arg("workspaceId")),
            ("sessionId", self.arg("sessionId")),
            ("processId", process),
            ("iteration", action.prop("iteration")),
        ]);
        if let Err(message) = self.host.publish_awaiting_input(event) {
            self.debug(format!(
                "[Ralph] Failed to broadcast awaiting-input for {session_id}: {message}"
            ));
        }
    }

    // ── After a final check ─────────────────────────────────────────────────

    fn final_check(mut self) -> Run<()> {
        let record = self.store("readSessionRecord", vec![])?;
        if record.prop("completion").truthy() {
            return self.publish_stored(&record.prop("completion"));
        }
        let mut input = Js::obj(vec![("session", record), ("nowIso", Js::str(self.now))]);
        for key in [
            "responseText",
            "taskId",
            "processId",
            "workspaceId",
            "sessionId",
            "checkIndex",
            "loopIndex",
            "sourceIteration",
            "maxGapFixLoops",
        ] {
            input.set(key, self.arg(key));
        }
        let decision =
            decide_ralph_final_check_actions(&typed(&input).map_err(plain)?, &mut |raw| {
                self.host.json_error(raw)
            });

        let session_id = self.text("sessionId");
        let result = decision.prop("result");
        let status = result.prop("status").js_string();
        let (started, cap) =
            (decision.prop("existingGapFixLoops"), decision.prop("maxGapFixLoops"));
        if status == "unparseable" || status == "invalid" {
            let error = match result.prop("error") {
                Js::Undef | Js::Null => String::new(),
                error => error.js_string(),
            };
            self.warn(format!(
                "[Ralph/FinalCheck] Check {} {status} for {session_id}: {error}",
                self.text("checkIndex")
            ));
        } else if result.prop("hasGaps").truthy() && started.to_number() >= cap.to_number() {
            self.debug(format!(
                "[Ralph/FinalCheck] Cap reached ({}/{}) for session {session_id}; stopping automation.",
                started.js_string(),
                cap.js_string()
            ));
        }

        for action in items(&decision.prop("actions")) {
            match action.prop("type").js_string().as_str() {
                "appendFinalCheckSection" => {
                    self.append_check_section(&action.prop("section"), "progress")
                }
                "upsertFinalCheckRecord" => self.save_check(action.prop("record")),
                "broadcastSessionComplete" => {
                    self.finish(action.prop("totalIterations"), action.prop("reason"))?
                }
                "requestFinalCheckRepair" => self.request_repair(&action)?,
                "startGapFixLoop" => self.start_gap_loop(&action)?,
                _ => {}
            }
        }
        Ok(())
    }

    fn append_check_section(&mut self, section: &Js, what: &str) {
        if let Err(error) =
            self.store("appendFinalCheckSection", vec![("content", section.clone())])
        {
            let session = self.text("sessionId");
            self.warn(format!(
                "[Ralph/FinalCheck] Failed to append {what} section for {session}: {}",
                error.message
            ));
        }
    }

    fn save_check(&mut self, partial: Js) {
        let args = vec![("checkIndex", self.arg("checkIndex")), ("partial", partial)];
        if let Err(error) = self.store("upsertFinalCheckRecord", args) {
            self.warn(format!(
                "[Ralph/FinalCheck] Failed to persist metadata for {} check {}: {}",
                self.text("sessionId"),
                self.text("checkIndex"),
                error.message
            ));
        }
    }

    /// Ask the checker for one more turn that holds only its result. The
    /// attempt is saved before it is made: after a crash in between, the
    /// check must not be repairable forever.
    fn request_repair(&mut self, action: &Js) -> Run<()> {
        self.save_check(action.prop("pendingRecord"));
        let (session, check) = (self.text("sessionId"), self.text("checkIndex"));
        let requested =
            self.host.request_repair(&action.prop("repairPrompt")).unwrap_or_else(|message| {
                self.host.log(
                    "warn",
                    format!(
                        "[Ralph/FinalCheck] Repair turn request threw for {session}: {message}"
                    ),
                );
                false
            });
        if requested {
            self.debug(format!(
                "[Ralph/FinalCheck] Requested result-format repair turn for {session} check {check}."
            ));
            return Ok(());
        }
        self.warn(format!(
            "[Ralph/FinalCheck] Could not request repair turn for {session} check {check}; failing the check."
        ));
        self.append_check_section(&action.prop("failureSection"), "failure");
        self.fail_check(action, "failureReason")
    }

    /// Save the check's failure record and end the session.
    fn fail_check(&mut self, action: &Js, reason: &str) -> Run<()> {
        self.save_check(action.prop("failureRecord"));
        self.finish(self.arg("sourceIteration"), action.prop(reason))
    }

    /// Start a new loop in the same session whose goal is only the gaps.
    fn start_gap_loop(&mut self, action: &Js) -> Run<()> {
        let session_id = self.text("sessionId");
        let started = self.store(
            "startNewLoop",
            vec![
                ("goal", action.prop("gapFixGoal")),
                ("additionalIterations", self.arg("additionalIterations")),
                ("nowIso", Js::str(self.now)),
            ],
        );
        let record = match started {
            Ok(record) => record,
            Err(error) => {
                self.warn(format!(
                    "[Ralph/FinalCheck] startNewLoop failed for {session_id}: {}",
                    error.message
                ));
                return self.fail_check(action, "startFailureReason");
            }
        };
        let loop_index =
            last_loop_index(&record).unwrap_or_else(|| self.arg("loopIndex").add(&Js::Num(1.0)));

        let mut context = spread(&self.arg("extraContext"));
        context.set("ralph", Js::obj(vec![("loopIndex", loop_index.clone())]));
        let (auto, mut input) = self.follow_on_fields(&context);
        input.set("originalGoal", action.prop("gapFixGoal"));
        input.set("iteration", record.prop("currentIteration").add(&Js::Num(1.0)));
        input.set("maxIterations", record.prop("maxIterations"));
        input.set("continuationOfSessionId", self.arg("sessionId"));
        let mut task = build_iteration_task(&input).map_err(plain)?;
        task.set("config", inherit_task_config(&self.arg("existingTaskConfig"), auto));
        let task_id = match self.host.enqueue(task) {
            Ok(id) => id,
            Err(message) => {
                self.warn(format!(
                    "[Ralph/FinalCheck] enqueue gap-fix failed for {session_id}: {message}"
                ));
                return self.fail_check(action, "enqueueFailureReason");
            }
        };
        self.debug(format!(
            "[Ralph/FinalCheck] Gap-fix loop {} enqueued as task {} for session {session_id}.",
            loop_index.js_string(),
            task_id.js_string()
        ));
        let record = action.prop("successRecordBase").spread(vec![("gapLoopIndex", loop_index)]);
        self.save_check(record);
        Ok(())
    }

    // ── After a PR submit ───────────────────────────────────────────────────

    /// Record a submit's result. It never queues more work and never fails.
    fn submit(mut self) -> Run<()> {
        let process = self.arg("processId");
        // The process id first, so its chat can be opened whatever follows.
        self.save_submit(vec![
            ("status", Js::str("running")),
            ("taskId", self.arg("taskId")),
            ("processId", process.clone()),
        ]);
        let result = parse_ralph_submit_result(&self.text("responseText"), &mut |raw| {
            self.host.json_error(raw)
        });
        let status = result.prop("status").js_string();
        let submitted = status == "submitted";
        let error = result.prop("error");
        let mut patch = vec![
            ("status", Js::str(if submitted { "completed" } else { "failed" })),
            ("completedAt", Js::str(self.now)),
            ("processId", process),
        ];
        if submitted {
            patch.push(("prUrl", result.prop("prUrl")));
            patch.push(("prNumber", result.prop("prNumber")));
        } else if status == "unparseable" {
            self.warn(format!(
                "[Ralph/Submit] Submit {} for {} produced no parseable RALPH_SUBMIT_RESULT: {}",
                self.text("submitIndex"),
                self.text("sessionId"),
                error.js_string()
            ));
            patch.push(("error", Js::str("unparseable")));
        } else {
            patch.push(("error", if error.is_nullish() { Js::str("failed") } else { error }));
        }
        patch.push(("commitShas", result.prop("commitShas")));
        patch.retain(|(_, value)| !matches!(value, Js::Undef));
        self.save_submit(patch);
        Ok(())
    }

    fn save_submit(&mut self, partial: Vec<(&str, Js)>) {
        let args = vec![("submitIndex", self.arg("submitIndex")), ("partial", Js::obj(partial))];
        if let Err(error) = self.store("upsertSubmitRecord", args) {
            self.warn(format!(
                "[Ralph/Submit] Failed to persist submit {} for {}: {}",
                self.text("submitIndex"),
                self.text("sessionId"),
                error.message
            ));
        }
    }
}

fn last_loop_index(record: &Js) -> Option<Js> {
    let index = items(&record.prop("loops")).last()?.prop("loopIndex");
    (!index.is_nullish()).then_some(index)
}
