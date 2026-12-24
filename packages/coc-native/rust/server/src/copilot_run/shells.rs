//! Stop, and the shell commands a turn leaves running
//! (`copilot-background-shells.ts`).
//!
//! Copilot runs shell commands inside its runtime, and `session.abort` does
//! not end them. Stop therefore lists the session's own shells first and,
//! after giving the CLI a moment, ends what is left of their process trees.
//! A CLI in WSL ends with all it started instead ([`crate::wsl_agent`]): its
//! process ids mean nothing on this computer.

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use coc_native_core::agent_rules;
use coc_native_core::process_tree::{capture, terminate, Snapshot, SystemHost, DEFAULT_GRACE};
use coc_native_core::ralph::json::Js;
use serde_json::json;

use super::{number, render, Run};

/// How long the CLI may take to list its tasks when a turn ends, and on Stop.
const LIST_TIMEOUT: Duration = Duration::from_secs(2);
const STOP_LIST_TIMEOUT: Duration = Duration::from_secs(1);
/// How long Stop leaves the CLI to end its own shells.
const EXIT_GRACE: Duration = Duration::from_secs(1);

impl Run {
    /// The shells the session is running, or none when the CLI cannot say.
    async fn running_shells(&self, limit: Duration) -> Vec<Js> {
        let list = self.call("session.tasks.list", Vec::new());
        let Ok(Ok(answer)) = tokio::time::timeout(limit, list).await else { return Vec::new() };
        let tasks = Js::obj(vec![("tasks", answer.prop("tasks"))]);
        match agent_rules::run("copilot.runningShells", &tasks) {
            Ok(Js::Arr(shells)) => shells,
            _ => Vec::new(),
        }
    }

    /// After a turn: tell Node about shells that outlive it, so the chat still
    /// reads as busy.
    pub(super) async fn report_leftover_shells(&self) {
        let shells = self.running_shells(LIST_TIMEOUT).await;
        if !shells.is_empty() {
            let shells = render(&Js::Arr(shells));
            self.emit(json!({ "kind": "backgroundTasks", "shells": shells }));
        }
    }

    /// Note the session's shells, run `abort`, then end the shells the CLI
    /// leaves running (in the background).
    pub(super) async fn abort_with_shells<T>(
        self: &Arc<Self>,
        abort: impl Future<Output = Result<T, String>>,
    ) -> Result<T, String> {
        if self.flag("inWsl") {
            return abort.await;
        }
        let shells = self.running_shells(STOP_LIST_TIMEOUT).await;
        let pids: Vec<u32> = shells.iter().map(|s| number(&s.prop("pid")) as u32).collect();
        let trees = tokio::task::spawn_blocking(move || {
            let trees = pids.into_iter().map(|pid| capture(pid, &SystemHost));
            trees.filter(|tree| !tree.members.is_empty()).collect::<Vec<Snapshot>>()
        })
        .await
        .unwrap_or_default();
        let result = abort.await;
        if !trees.is_empty() {
            let run = Arc::clone(self);
            self.tokio.spawn(async move {
                tokio::time::sleep(EXIT_GRACE).await;
                run.end_shells(trees).await;
            });
        }
        result
    }

    async fn end_shells(&self, trees: Vec<Snapshot>) {
        for tree in trees {
            let ended =
                tokio::task::spawn_blocking(move || terminate(&tree, DEFAULT_GRACE, &SystemHost));
            let Ok(ended) = ended.await else { continue };
            if !ended.signalled.is_empty() || !ended.survivors.is_empty() {
                self.log(
                    "info",
                    "Ended a shell command of a stopped Copilot turn",
                    json!({
                        "signalled": ended.signalled.len(),
                        "survivors": ended.survivors.len(),
                    }),
                );
            }
        }
    }
}
