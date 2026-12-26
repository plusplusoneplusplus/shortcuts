//! The queue that Node sends to this process.

use std::sync::Arc;

use coc_server::internal::Registry;
use coc_server::services::pull_request_cache::now_ms;
use coc_server::task_queues::TaskQueues;
use serde_json::{json, Value};
use tokio::sync::Mutex;

/// What Node's queue of the workspace `w1` sends here.
#[derive(Clone)]
pub struct Queue(Arc<(Registry, Mutex<u64>)>);

impl Queue {
    pub fn new(queues: &TaskQueues) -> Queue {
        let mut registry = Registry::default();
        queues.register(&mut registry);
        Queue(Arc::new((registry, Mutex::default())))
    }

    pub async fn change(&self, op: &str, args: Value) {
        // Held until it is applied: Node sends one change after the other.
        let mut seq = self.0 .1.lock().await;
        *seq += 1;
        let op = json!({
            "queue": 1, "seq": *seq, "repoId": "w1", "rootPath": "/w1", "op": op,
            "args": args.to_string(), "made": "made", "now": now_ms(),
        });
        let apply = self.0 .0.get("queue", "apply").unwrap();
        assert!(apply(json!({ "ops": [op] })).await.is_ok());
    }

    /// As Node does while it answers.
    pub fn change_now(&self, op: &str, args: Value) {
        tokio::task::block_in_place(|| {
            tokio::runtime::Handle::current().block_on(self.change(op, args));
        });
    }

    pub async fn ends(&self, task: &str) {
        self.change("markStarted", json!([task])).await;
        self.change("markCompleted", json!([task, null])).await;
    }
}
