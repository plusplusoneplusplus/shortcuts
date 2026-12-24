//! How this server ends when no Node server runs (`without_node`; coc's
//! `commands/serve.ts` and `buildCloseHandler`). It first writes down the runs
//! that its end may cut off, which `restart_recovery` continues at the next
//! start. Then the queues take nothing new and get time to finish, unless
//! `--no-drain` was given or a second request to stop comes.

use std::time::Duration;

use coc_native_core::canvas::js;
use coc_native_core::dreams::now_millis;
use coc_native_core::processes::restart_intent::record_restart_intent;
use coc_native_core::ralph::json::Js;
use coc_native_core::transcripts::json::Json;
use serde_json::Value;
use tokio::io::{AsyncBufRead, AsyncBufReadExt};
use tokio::sync::mpsc::UnboundedSender;

use crate::own_queues::OwnQueues;

/// The code that asks whoever started this server to start it again.
pub const RESTART_EXIT: i32 = 75;
/// How long the queues get to finish when nothing else is said.
pub const DRAIN: Duration = Duration::from_secs(30);
const LOOK_EVERY: Duration = Duration::from_millis(100);

/// Tells `asked` what a parent's control channel asks for: a shutdown, and
/// whether the queues may finish first. The channel's end is one that may not.
/// The desktop app writes one JSON message a line (its `server-front.ts`).
pub async fn listen(control: impl AsyncBufRead + Unpin, asked: UnboundedSender<bool>) {
    let mut lines = control.lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let message: Value = serde_json::from_str(&line).unwrap_or_default();
        if message["type"] == "shutdown" {
            let _ = asked.send(message["drain"] == true);
        }
    }
    let _ = asked.send(false);
}

impl OwnQueues {
    /// Write down the runs that ending now cuts off; how many there are.
    /// `reason`: `restart` or `shutdown`.
    pub fn note_cut_off(&self, data_dir: &str, reason: &str) -> Result<usize, String> {
        let plain = |task: &Js| task.stringify().and_then(|text| js::parse(&text));
        let of = self.tasks().read(None, |queue| {
            let running: Vec<Json> = queue.tasks.running().filter_map(plain).collect();
            let failed: Vec<Json> = queue.tasks.history(Some("failed")).filter_map(plain).collect();
            (running, failed)
        });
        let (running, failed): (Vec<_>, Vec<_>) = of.into_iter().unzip();
        let (running, failed) = (running.concat(), failed.concat());
        // Every turn here belongs to a task of a queue.
        let (now, pid) = (now_millis() as f64, f64::from(std::process::id()));
        record_restart_intent(data_dir, &running, &failed, &[], reason, now, pid)
            .map(|_| running.len())
            .ok_or_else(|| "the runs that this stop cuts off could not be saved".to_owned())
    }

    /// Take no new tasks and wait up to `limit` for those there are; whether
    /// all of them ended.
    pub async fn drain(&self, limit: Duration) -> bool {
        for queue in self.tasks().read(None, |queue| queue.id) {
            if let Err(error) = self.tasks().make(queue, "enterDrainMode", &[]) {
                eprintln!("[Queue] {error}");
            }
        }
        let idle = async {
            while self.tasks().read(None, |queue| queue.tasks.state().is_idle()).contains(&false) {
                tokio::time::sleep(LOOK_EVERY).await;
            }
        };
        tokio::time::timeout(limit, idle).await.is_ok()
    }
}

#[cfg(test)]
mod tests;
