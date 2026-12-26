//! Node's queue: what it sends to this process, and what it answers.

use std::sync::Arc;

use coc_server::internal::Registry;
use coc_server::queue_place;
use coc_server::services::pull_request_cache::now_ms;
use coc_server::task_queues::TaskQueues;
use serde_json::{json, Value};
use tokio::sync::Mutex;

use super::{Answers, NodeAnswer};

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

    /// Answers as Node does: it puts each task in this queue, unless
    /// `instead`, which hears of all of them, has an answer of its own.
    pub fn answers(
        &self,
        instead: impl Fn(&Value) -> Option<Value> + Send + Sync + 'static,
    ) -> Answers {
        let (adding, changing) = (self.clone(), self.clone());
        let add = NodeAnswer::reply(move |body| {
            let body: Value = serde_json::from_str(body).unwrap();
            let mut task: Value = serde_json::from_str(body["task"].as_str().unwrap()).unwrap();
            task["repoId"] = json!("w1");
            let answer = instead(&task).unwrap_or_else(|| {
                adding.change_now("enqueue", json!([task]));
                json!({ "result": { "id": task["id"] } })
            });
            answer.to_string()
        });
        let change = NodeAnswer::reply(move |body| {
            let body: Value = serde_json::from_str(body).unwrap();
            assert_eq!((&body["queue"], &body["op"]), (&json!(1), &json!("enqueue")));
            let args: Value = serde_json::from_str(body["args"].as_str().unwrap()).unwrap();
            changing.change_now("enqueue", args);
            json!({ "result": { "results": [true] } }).to_string()
        });
        let settings = json!({
            "autoRouting": false, "defaultProvider": "copilot", "browser": false, "tiers": null,
            "models": null,
        });
        Answers::from([
            ("queue-add", add),
            ("queue-change", change),
            ("queue-context", json!({ "queue": 1 }).into()),
            ("queue-new-chat", settings.into()),
            // Asked only for a sandbox or a workspace with no folder.
            (queue_place::QUERY, json!({ "cwd": "/srv", "sandbox": null }).into()),
        ])
    }

    pub async fn ends(&self, task: &str) {
        self.change("markStarted", json!([task])).await;
        self.change("markCompleted", json!([task, null])).await;
    }
}
