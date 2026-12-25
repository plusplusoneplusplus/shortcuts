//! Implement-plan chains that wait for their pull request: once a minute it is
//! looked at, for as long as its gate holds the repo's queue. A merge opens the
//! gate; one that can't merge by itself pauses the repo and says why. The Node
//! implementation is coc's `queue/implement-plan-pr-merge-watcher.ts`.
//!
//! The gates are in [`TaskQueues`]. Node says which repo it is and makes each
//! change of its queue first, as always (`queue-change`).

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::queue_state::RepoGate;
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::{Database, Error as SqliteError};
use coc_native_core::store::process_ops::{get_process_head_json, update_process_json};
use futures_util::future::BoxFuture;
use serde_json::json;
use tokio::task::JoinSet;
use tokio::time::Instant;

use crate::chat_database::ChatDatabase;
use crate::rpc::{self, Upstream};
use crate::services::pull_request_actions::{Actions, Failure};
use crate::task_queues::{change, TaskQueues};

/// Between two looks at a pull request.
const EVERY: Duration = Duration::from_secs(60);
/// How often the gates are looked at.
const TICK: Duration = Duration::from_secs(1);

/// The pull request a gate waits for.
#[derive(Clone, Debug, PartialEq)]
struct Wait {
    chain: String,
    number: f64,
    /// `None` while it is looked at.
    due: Option<Instant>,
}

#[derive(Clone)]
pub struct PlanPrWatches {
    queues: TaskQueues,
    chats: ChatDatabase,
    every: Duration,
    tick: Duration,
}

/// A pull request as it is now, or why its provider did not say.
#[derive(Clone)]
enum Looked {
    Snapshot(serde_json::Value),
    Error(String),
}

/// Looks at a repo's pull request. Fails when Node could not be asked.
type Look = Arc<dyn Fn(String, f64) -> BoxFuture<'static, Result<Looked, String>> + Send + Sync>;

impl PlanPrWatches {
    pub fn new(queues: TaskQueues, chats: ChatDatabase) -> Self {
        Self::with_pace(queues, chats, EVERY, TICK)
    }

    pub fn with_pace(
        queues: TaskQueues,
        chats: ChatDatabase,
        every: Duration,
        tick: Duration,
    ) -> Self {
        Self { queues, chats, every, tick }
    }

    /// Follows the gates for as long as this process runs.
    pub async fn run(self, node: Upstream) {
        let pull_requests = Actions::new(node.clone());
        let look = move |repo: String, number: f64| {
            let pull_requests = pull_requests.clone();
            Box::pin(async move { read(&pull_requests, &repo, number).await }) as BoxFuture<_>
        };
        self.follow(node, Arc::new(look)).await;
    }

    async fn follow(self, node: Upstream, read: Look) {
        let mut waits = BTreeMap::<u64, Wait>::new();
        let mut looks = JoinSet::new();
        loop {
            tokio::select! {
                () = tokio::time::sleep(self.tick) => {}
                Some(Ok((queue, chain))) = looks.join_next() => {
                    if let Some(wait) = waits.get_mut(&queue).filter(|wait| wait.chain == chain) {
                        wait.due = Some(Instant::now() + self.every);
                    }
                }
            }
            let gates: BTreeMap<_, _> = self.gates(None).into_iter().collect();
            waits.retain(|queue, wait| {
                gates.get(queue).is_some_and(|(_, gate)| gate.chain_id == wait.chain)
            });
            for (queue, (repo, gate)) in gates {
                let Some(number) = gate.progress.pr_number else { continue };
                let wait = waits.entry(queue).or_insert_with(|| Wait {
                    chain: gate.chain_id,
                    number,
                    due: Some(Instant::now() + self.every),
                });
                if wait.due.is_none_or(|due| due > Instant::now()) {
                    continue;
                }
                wait.due = None;
                let (watches, node, wait) = (self.clone(), node.clone(), wait.clone());
                let read = Arc::clone(&read);
                looks.spawn(async move {
                    let look = watches.look(&node, &read, queue, &repo, &wait);
                    if let Err(error) = look.await {
                        eprintln!(
                            "[coc-server] the pull request {repo} waits for was not looked at: {error}"
                        );
                    }
                    (queue, wait.chain)
                });
            }
        }
    }

    /// The repos whose gate waits for a pull request, by their queue.
    fn gates(&self, only: Option<u64>) -> Vec<(u64, (String, RepoGate))> {
        let waiting = self.queues.read(only, |queue| {
            let gate = queue.tasks.state().gates().get(queue.repo_id)?;
            let progress = &gate.progress;
            let waits = progress.submission_status.as_deref() == Some("submitted")
                && progress.pr_number.is_some();
            waits.then(|| (queue.id, (queue.repo_id.to_owned(), gate.clone())))
        });
        waiting.into_iter().flatten().collect()
    }

    /// Fails when Node could not be asked; the next look tries again.
    async fn look(
        &self,
        node: &Upstream,
        read: &Look,
        queue: u64,
        repo: &str,
        wait: &Wait,
    ) -> Result<(), String> {
        let gate = self.gates(Some(queue)).pop().map(|(_, (_, gate))| gate);
        let Some(gate) = gate.filter(|gate| gate.chain_id == wait.chain) else { return Ok(()) };
        let failed = |error: rpc::RpcError| error.to_string();
        let blocked = match read(repo.to_owned(), wait.number).await? {
            Looked::Error(error) => Some(format!("status unavailable ({error})")),
            Looked::Snapshot(snapshot) => {
                let snapshot = Js::from_value(&snapshot);
                if snapshot.prop("prStatus") == Js::str("merged") {
                    self.note_merged(node, &gate, wait.number).await;
                    let args = [Js::str(repo), Js::str(&*wait.chain)];
                    change(node, queue, "releaseRepoGate", args.into()).await.map_err(failed)?;
                    return change(node, queue, "resumeRepo", vec![Js::str(repo)])
                        .await
                        .map_err(failed);
                }
                blocked_state(&snapshot)
            }
        };
        let Some(blocked) = blocked else { return Ok(()) };
        let number = Js::Num(wait.number).js_string();
        let reason = Js::obj(vec![
            ("taskId", Js::str(&*gate.implement_task_id)),
            ("displayName", Js::str(format!("Holding for PR #{number}: {blocked}"))),
            ("failedAt", Js::str(iso_from_millis(now_millis()))),
        ]);
        change(node, queue, "pauseRepo", vec![Js::str(repo), reason]).await.map_err(failed)
    }

    /// Shows the merge on the chat that made the pull request. The queue goes
    /// on without it.
    async fn note_merged(&self, node: &Upstream, gate: &RepoGate, number: f64) {
        let Some(url) = gate.progress.pr_url.as_deref().filter(|url| !url.is_empty()) else {
            return;
        };
        let warn = |why: &str| {
            eprintln!("[coc-server] cannot record a merged implementation pull request: {why}");
        };
        let chat = gate.progress.implement_process_id.clone().filter(|chat| !chat.is_empty());
        let Some(chat) = chat else { return warn("implement process id is missing") };
        let mark = Js::obj(vec![
            ("chainId", Js::str(&*gate.chain_id)),
            ("prUrl", Js::str(url)),
            ("prNumber", Js::Num(number)),
            ("prState", Js::str("merged")),
        ]);
        let of = chat.clone();
        let marked = self.chats.transaction(move |database| annotate(database, &of, mark)).await;
        match marked {
            Ok(true) => {
                let body = json!({ "chatId": chat, "change": "updated" });
                rpc::send_event(node, "chat-changed", &body).await;
            }
            Ok(false) => warn(&format!("process {chat} was not found")),
            Err(error) => warn(&error.to_string()),
        }
    }
}

/// The pull request as it is now. Fails when Node could not be asked.
async fn read(pull_requests: &Actions, repo: &str, number: f64) -> Result<Looked, String> {
    match pull_requests.checks_of(repo, &Js::Num(number).js_string()).await {
        Ok(snapshot) => Ok(Looked::Snapshot(snapshot)),
        Err(Failure::Query(error)) => Err(error.message),
        // Only a repo that isn't registered; a provider's 404 is its own error.
        Err(Failure::Status { status: 404, .. }) => {
            Ok(Looked::Error(format!("Workspace {repo} not found")))
        }
        Err(error) => Ok(Looked::Error(error.message())),
    }
}

/// Show the pull request `mark` in the chat of its plan; false without such a chat.
pub(crate) fn annotate(database: &Database, chat: &str, mark: Js) -> Result<bool, SqliteError> {
    let head = get_process_head_json(database, chat, true)?;
    let Some(head) = head.as_deref().and_then(Js::parse) else { return Ok(false) };
    let mut metadata = match head.prop("metadata") {
        metadata @ Js::Obj(_) => metadata,
        _ => Js::obj(vec![("type", head.prop("type"))]),
    };
    metadata.set("implementationPr", mark);
    let updates = Js::obj(vec![("metadata", metadata)]).stringify().unwrap_or_default();
    update_process_json(database, chat, &updates, &["metadata".to_owned()])?;
    Ok(true)
}

/// Why a pull request will not merge by itself, if so.
fn blocked_state(snapshot: &Js) -> Option<String> {
    let is = |value: &Js, text: &str| *value == Js::str(text);
    let status = snapshot.prop("prStatus");
    if is(&status, "closed") {
        return Some("closed without merging".into());
    }
    if is(&status, "draft") {
        return Some("PR is still a draft".into());
    }
    let auto_merge = snapshot.prop("autoMerge");
    let state = auto_merge.prop("state");
    if !auto_merge.prop("enabled").truthy() || is(&state, "not-enabled") {
        return Some("auto-merge is not enabled".into());
    }
    if is(&state, "blocked") {
        let reason = auto_merge.prop("blockedReason");
        return Some(match reason.truthy() {
            true => format!("auto-merge blocked ({})", reason.js_string()),
            false => "auto-merge blocked".into(),
        });
    }
    let Js::Arr(checks) = snapshot.prop("checks") else { return None };
    let fails = checks.iter().any(|check| is(&check.prop("status"), "failure"));
    fails.then(|| "failing checks".into())
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::sync::Mutex;

    use coc_native_core::store::process_ops::insert_process_json;
    use serde_json::Value;

    use super::*;
    use crate::task_queues::tests::{serve, until, Node};

    const URL: &str = "https://github.com/acme/repo/pull/123";

    #[test]
    fn says_why_a_pull_request_is_held_as_node_does() {
        let cases = include_str!("../tests/fixtures/plan-pr-states.json");
        let Some(Js::Arr(cases)) = Js::parse(cases) else { panic!("{cases}") };
        assert!(cases.len() > 8);
        for case in cases {
            let blocked = blocked_state(&case.prop("snapshot")).map_or(Js::Null, Js::Str);
            assert_eq!(blocked, case.prop("blocked"), "{:?}", case.stringify());
        }
    }

    fn open(status: &str) -> Looked {
        let auto_merge = json!({ "enabled": true, "state": "armed", "mergeMethod": "squash" });
        let snapshot = json!({ "prStatus": status, "autoMerge": auto_merge, "checks": [] });
        Looked::Snapshot(snapshot)
    }

    fn gate(chain: &str, status: &str) -> Value {
        let mut gate = json!({ "chainId": chain, "implementTaskId": "implement-1",
            "implementProcessId": "queue_implement-1", "submissionStatus": status });
        if status == "submitted" {
            gate["prUrl"] = URL.into();
            gate["prNumber"] = 123.into();
        }
        gate
    }

    /// Node with the implementing chat.
    fn node() -> Arc<Mutex<Node>> {
        let node = Node::new();
        let chat = json!({ "id": "queue_implement-1", "type": "chat", "status": "completed",
            "promptPreview": "go", "startTime": "2025-06-15T00:00:00.000Z",
            "metadata": { "type": "chat", "mode": "autopilot" } });
        insert_process_json(&node.chats().get().unwrap(), &chat.to_string(), "[]").unwrap();
        Arc::new(Mutex::new(node))
    }

    /// Watches with these answers about the pull request; the last one stays.
    /// Each look is noted beside what Node is asked.
    async fn watch(node: &Arc<Mutex<Node>>, answers: Vec<Looked>) {
        let (queues, chats) = {
            let node = node.lock().unwrap();
            (node.queues.clone(), node.chats().clone())
        };
        let pace = Duration::from_millis(5);
        let watches = PlanPrWatches::with_pace(queues, chats, 4 * pace, pace);
        let (looked, answers) = (Arc::clone(node), Mutex::new(VecDeque::from(answers)));
        let look = move |repo: String, number: f64| {
            let body = json!({ "workspaceId": repo, "prNumber": number });
            looked.lock().unwrap().asked.push(("look".to_owned(), body));
            let mut answers = answers.lock().unwrap();
            let answer = match answers.len() {
                1 => answers[0].clone(),
                _ => answers.pop_front().unwrap(),
            };
            Box::pin(async move { Ok(answer) }) as BoxFuture<_>
        };
        tokio::spawn(watches.follow(serve(Arc::clone(node)).await, Arc::new(look)));
    }

    fn metadata(node: &Arc<Mutex<Node>>) -> Value {
        let database = node.lock().unwrap().chats().get().unwrap();
        let head = get_process_head_json(&database, "queue_implement-1", true).unwrap().unwrap();
        serde_json::from_str::<Value>(&head).unwrap()["metadata"].take()
    }

    /// The names of what Node was asked and told, and how often in a row.
    fn asked(node: &Arc<Mutex<Node>>) -> Vec<String> {
        node.lock().unwrap().asked.iter().map(|(name, _)| name.clone()).collect()
    }

    fn count(node: &Arc<Mutex<Node>>, name: &str) -> usize {
        asked(node).iter().filter(|asked| *asked == name).count()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_merge_is_shown_on_the_chat_and_then_opens_the_gate() {
        let node = node();
        // As a restart finds it, with the repo held by an earlier look.
        node.lock().unwrap().send("restoreRepoGate", json!(["repo", gate("chain-1", "submitted")]));
        node.lock().unwrap().send("pauseRepo", json!(["repo", null]));
        watch(&node, vec![open("open"), open("open"), open("merged")]).await;
        until(|| count(&node, "resumeRepo") == 1).await;
        assert_eq!(
            asked(&node),
            ["look", "look", "look", "chat-changed", "releaseRepoGate", "resumeRepo"]
        );
        let look = json!({ "workspaceId": "repo", "prNumber": 123.0 });
        assert_eq!(node.lock().unwrap().asked[0].1, look);
        let mark =
            json!({ "chainId": "chain-1", "prUrl": URL, "prNumber": 123, "prState": "merged" });
        assert_eq!(
            metadata(&node),
            json!({ "type": "chat", "mode": "autopilot", "implementationPr": mark })
        );
        node.lock().unwrap().queues.read(None, |queue| {
            assert_eq!(queue.tasks.state().gates().get("repo"), None);
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(asked(&node).len(), 6, "nothing waits any more");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_pull_request_that_is_stuck_holds_the_repo_and_is_looked_at_again() {
        let unread = Looked::Error("Workspace repo not found".into());
        let node = node();
        node.lock().unwrap().send("restoreRepoGate", json!(["repo", gate("chain-1", "submitted")]));
        watch(&node, vec![open("closed"), unread, open("open")]).await;
        until(|| count(&node, "look") > 4).await;
        let node = node.lock().unwrap();
        let pauses = node.asked.iter().filter(|(name, _)| name == "pauseRepo");
        let pauses: Vec<_> = pauses
            .map(|(_, args)| {
                assert!(args[1]["failedAt"].as_str().unwrap().ends_with('Z'));
                (args[0].clone(), args[1]["taskId"].clone(), args[1]["displayName"].clone())
            })
            .collect();
        let held = |why: &str| {
            (json!("repo"), json!("implement-1"), json!(format!("Holding for PR #123: {why}")))
        };
        assert_eq!(
            pauses,
            [held("closed without merging"), held("status unavailable (Workspace repo not found)")]
        );
        node.queues.read(None, |queue| {
            assert!(queue.tasks.state().gates().get("repo").is_some());
        });
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn looks_only_once_a_pull_request_is_submitted_and_follows_a_new_chain() {
        let node = node();
        node.lock().unwrap().send("restoreRepoGate", json!(["repo", gate("chain-1", "pending")]));
        watch(&node, vec![open("open")]).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(asked(&node), [""; 0]);
        let mut next = gate("chain-2", "submitted");
        next["prNumber"] = 124.into();
        for gate in [gate("chain-1", "submitted"), next] {
            node.lock().unwrap().send("restoreRepoGate", json!(["repo", gate]));
            let looked = |node: &Node| {
                node.asked
                    .last()
                    .is_some_and(|(_, body)| body["prNumber"] == gate["prNumber"].as_f64().unwrap())
            };
            until(|| looked(&node.lock().unwrap())).await;
        }
    }
}
