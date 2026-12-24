//! Running a task the queue has started ([`crate::task_queues`]).
//!
//! The queue stores a task as running, then gives it to the first [`Runner`]
//! that [takes](Runner::takes) it. The runner does all the work: it writes the
//! turn, reports live output, keeps the turn's own timers and answers steering.
//! The queue only learns how it ended. A turn a runner took is never given to
//! another one: when it fails, it has failed, and only the task's own retry
//! setting makes a new attempt.
//!
//! [`crate::chat_runner`] runs chat turns and [`crate::dreams`] dreams; [`NodeRunner`] takes every turn no
//! other runner does. Node runs those in its
//! executors, and keeps their time limit.

use std::future::Future;

use async_trait::async_trait;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use crate::chat_runner::Providers;
use crate::rpc::{self, Upstream};

/// One attempt at a task.
#[derive(Clone, Debug, PartialEq)]
pub struct Turn {
    /// The queue the task is in, as `queue/apply` numbers them.
    pub queue: u64,
    pub task_id: String,
    /// Counts the attempts at the task from 1.
    pub attempt: u32,
    /// The chat the turn writes into.
    pub process_id: String,
    pub repo_id: String,
    pub root_path: String,
    pub task_type: String,
    /// `payload.kind` and `payload.provider`; empty when not given.
    pub kind: String,
    pub provider: String,
    /// The longest the turn may take; `None` for no limit. The runner's to keep.
    pub timeout_ms: Option<f64>,
    /// The task's payload and config, as JSON text.
    pub payload: String,
    pub config: String,
}

/// How an attempt ended.
#[derive(Clone, Debug, PartialEq)]
pub enum Outcome {
    /// With the task's result as JSON text, if it has one.
    Done(Option<String>),
    Failed(String),
    Cancelled,
}

#[async_trait]
pub trait Runner: Send + Sync {
    /// Whether this runner runs the turn. Decided before anything is done for it.
    fn takes(&self, turn: &Turn) -> bool;

    /// Run it to its end. `cancel` fires when the user stops the turn; the
    /// outcome must still come, and the task's place is free only then.
    async fn run(&self, turn: Turn, cancel: CancellationToken) -> Outcome;
}

/// A line of `run-task`: Node has done what comes before the turn, or the task is over.
#[derive(Deserialize)]
#[serde(untagged)]
enum Line<T> {
    Turn { turn: T },
    Ended(Ended),
}

/// Has Node run the task, which sends the turn of one of `providers` back for
/// `run_turn` to run. That answers Node's `ServerTurnEnd`.
pub(crate) async fn run_task<T, F>(
    node: &Upstream,
    turn: &Turn,
    providers: &Providers,
    run_turn: impl Fn(T) -> F + Send,
) -> Outcome
where
    T: DeserializeOwned + Send,
    F: Future<Output = Value> + Send,
{
    let providers: Vec<&str> = providers.iter().map(|(name, _)| *name).collect();
    let body = json!({ "queue": turn.queue, "task": turn.task_id, "providers": providers });
    let failed = |error| Outcome::Failed(format!("The Node server did not run the task: {error}"));
    let mut lines = match rpc::stream_and_wait(node, "run-task", &body).await {
        Ok(lines) => lines,
        Err(error) => return failed(error),
    };
    loop {
        match lines.next::<Line<T>>().await {
            Ok(Line::Ended(ended)) => return ended.into(),
            Ok(Line::Turn { turn: begun }) => {
                let end = json!({ "task": turn.task_id, "end": run_turn(begun).await });
                if let Err(error) = rpc::query_and_wait(node, "turn-ended", &end).await {
                    return failed(error);
                }
            }
            Err(error) => return failed(error),
        }
    }
}

/// Node's executors, over the stream `run-task` (coc's
/// `server/queue/queue-link.ts`). A stop starts in Node, which has ended the
/// turn there by the time `cancel` fires.
pub struct NodeRunner {
    pub node: Upstream,
}

/// The last line of `run-task`.
#[derive(Deserialize)]
#[serde(tag = "outcome", rename_all = "lowercase")]
pub(crate) enum Ended {
    Done { result: Option<String> },
    Failed { message: String },
    Cancelled,
}

impl From<Ended> for Outcome {
    fn from(ended: Ended) -> Self {
        match ended {
            Ended::Done { result } => Self::Done(result),
            Ended::Failed { message } => Self::Failed(message),
            Ended::Cancelled => Self::Cancelled,
        }
    }
}

#[async_trait]
impl Runner for NodeRunner {
    fn takes(&self, _turn: &Turn) -> bool {
        true
    }

    async fn run(&self, turn: Turn, _cancel: CancellationToken) -> Outcome {
        let body = json!({ "queue": turn.queue, "task": turn.task_id });
        let ended = match rpc::stream_and_wait(&self.node, "run-task", &body).await {
            Ok(mut lines) => lines.next::<Ended>().await,
            Err(error) => Err(error),
        };
        match ended {
            Ok(ended) => ended.into(),
            Err(error) => Outcome::Failed(format!("The Node server did not run the task: {error}")),
        }
    }
}
