//! When the results of project threads are posted into the chat that started
//! them, held, posted together, and shown without waking the chat.

use std::sync::Mutex;

use coc_native_core::llm_tools::{Host, HostFuture};
use coc_native_core::ralph::json::Js;
use coc_native_core::sandboxes::run_reports::{batch_receipt, receipt, result, Reporter};
use serde_json::{json, Value};

const APP: &str = "https://github.com/acme/app/pull";
const SECOND: i64 = 1_000;
const START: i64 = 1_765_774_800_000;

fn js(value: &Value) -> Js {
    Js::parse(&value.to_string()).unwrap()
}

fn value(js: &Js) -> Value {
    js.stringify().map_or(Value::Null, |text| serde_json::from_str(&text).unwrap())
}

/// The chat that started the threads, and what it got.
struct Chat {
    parent: Mutex<Value>,
    task: Mutex<Value>,
    /// How it takes the next message or notice.
    takes: Mutex<Value>,
    posts: Mutex<Vec<Post>>,
}

#[derive(Clone, Debug)]
struct Post {
    notice: bool,
    receipt: String,
    content: String,
    steer: bool,
}

impl Post {
    /// The title and outcome of each result in it.
    fn results(&self) -> Vec<(String, String)> {
        let json = self.content.split_once("\n{").map(|(_, json)| format!("{{{json}"));
        let mut read = serde_json::Deserializer::from_str(json.as_deref().unwrap_or("null"))
            .into_iter::<Value>();
        let posted = read.next().unwrap().unwrap();
        let of = |result: &Value| {
            (result["title"].as_str().unwrap().into(), result["outcome"].as_str().unwrap().into())
        };
        posted["results"]
            .as_array()
            .map_or_else(|| vec![of(&posted)], |all| all.iter().map(of).collect())
    }
}

impl Host for Chat {
    fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a> {
        let answer = match op {
            "parent" => js(&self.parent.lock().unwrap()),
            "activeTask" => js(&self.task.lock().unwrap()),
            "deliver" | "notice" => {
                let answer = self.takes.lock().unwrap().clone();
                if answer["state"] == "delivered" {
                    let post = Post {
                        notice: op == "notice",
                        receipt: args[2].js_string(),
                        content: args[3].js_string(),
                        steer: args.get(4).is_some_and(Js::truthy),
                    };
                    let kept = json!({ "relayRequestId": post.receipt, "content": post.content });
                    if !post.notice {
                        let mut parent = self.parent.lock().unwrap();
                        parent["pendingMessages"].as_array_mut().unwrap().push(kept);
                    }
                    self.posts.lock().unwrap().push(post);
                }
                js(&answer)
            }
            _ => unreachable!("{op}"),
        };
        Box::pin(async move { Ok(answer) })
    }
}

/// A chat with a reporter, whose clock only the test moves.
struct Scene {
    chat: Chat,
    reporter: Reporter,
    now: i64,
    batching: Value,
}

impl Scene {
    fn new() -> Self {
        let parent = json!({
            "id": "main", "status": "completed", "workspaceId": "shop",
            "waitsForLimit": false, "userTurns": [], "pendingMessages": [],
        });
        let chat = Chat {
            parent: parent.into(),
            task: Value::Null.into(),
            takes: json!({ "state": "delivered" }).into(),
            posts: Mutex::default(),
        };
        let batching =
            json!({ "enabled": true, "windowMs": 30_000, "maxWaitMs": 180_000, "quietMs": 60_000 });
        Self { chat, reporter: Reporter::default(), now: START, batching }
    }

    fn set(&self, key: &str, to: Value) {
        self.chat.parent.lock().unwrap()[key] = to;
    }

    /// What the chat's queue runs now; `about` is the receipt it answers.
    fn runs(&self, about: Option<&str>) {
        *self.chat.task.lock().unwrap() = json!({ "status": "running", "relayRequestId": about });
    }

    fn is_idle(&self) {
        *self.chat.task.lock().unwrap() = Value::Null;
    }

    async fn report(&self, run: &Value) -> String {
        self.outcome(run).await["state"].as_str().unwrap().to_owned()
    }

    async fn outcome(&self, run: &Value) -> Value {
        let ctx = json!({ "nowMs": self.now, "batching": self.batching });
        value(&self.reporter.report(&js(run), &js(&ctx), &self.chat).await.unwrap())
    }

    /// A round ends, with or without another thread of the chat running.
    async fn end(&self, others_run: bool) {
        let running = if others_run { json!([["shop", "main"]]) } else { json!([]) };
        let ctx = json!({ "nowMs": self.now, "batching": self.batching, "running": running });
        self.reporter.end_pass(&js(&ctx), &self.chat).await.unwrap();
    }

    fn posts(&self) -> Vec<Post> {
        self.chat.posts.lock().unwrap().clone()
    }

    fn receipts(&self) -> Vec<String> {
        self.posts().into_iter().map(|post| post.receipt).collect()
    }
}

/// A finished run of the thread `id`.
fn run(id: &str) -> Value {
    json!({
        "projectId": "shop", "parentProcessId": "main", "key": "run:completed:1",
        "outcome": "completed", "summary": "Fixed it.", "serverIdentity": "far",
        "link": {
            "id": id, "projectId": "shop", "serverId": "devbox", "serverLabel": "Devbox",
            "title": id, "workspaceId": "sandbox", "processId": format!("chat-{id}"),
            "pullRequests": [{ "name": "app", "url": format!("{APP}/12"), "state": "open" }],
        },
    })
}

fn with(mut run: Value, more: Value) -> Value {
    run.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    run
}

/// A pull request of the thread `id` that got into this state.
fn pull_request(id: &str, state: &str) -> Value {
    let key = format!("pr:{APP}/12@{state}");
    with(run(id), json!({ "key": key, "outcome": "running", "initial": false }))
}

fn receipt_of(run: &Value) -> String {
    receipt(&js(run))
}

fn receipt_of_all(runs: &[Value]) -> String {
    batch_receipt(&Js::Arr(runs.iter().map(|run| Js::Str(receipt_of(run))).collect()))
}

fn titles(post: &Post) -> Vec<String> {
    post.results().into_iter().map(|(title, _)| title).collect()
}

#[tokio::test]
async fn a_lone_result_is_posted_at_the_end_of_the_round_and_once() {
    let scene = Scene::new();
    assert_eq!(scene.report(&run("a")).await, "wait");
    assert_eq!(scene.posts().len(), 0);
    scene.end(false).await;
    assert_eq!(scene.receipts(), [receipt_of(&run("a"))]);
    // The next round only hears that it arrived, also from a new server.
    assert_eq!(scene.report(&run("a")).await, "reported");
    let restarted = Scene { reporter: Reporter::default(), ..scene };
    assert_eq!(restarted.report(&run("a")).await, "reported");
    restarted.end(false).await;
    assert_eq!(restarted.posts().len(), 1);
}

#[tokio::test]
async fn results_go_together_once_no_new_one_came_for_a_while() {
    let mut scene = Scene::new();
    let (a, b) = (run("a"), run("b"));
    scene.report(&a).await;
    scene.report(&b).await;
    scene.end(true).await;
    assert_eq!(scene.posts().len(), 0);
    scene.now += 30 * SECOND;
    scene.end(true).await;
    let posts = scene.posts();
    assert_eq!(scene.receipts(), [receipt_of_all(&[a.clone(), b.clone()])]);
    assert_eq!(titles(&posts[0]), ["a", "b"]);
    assert!(posts[0].content.contains("**Done**, **Still working** and **Needs you**"));
    for run in [&a, &b] {
        assert_eq!(scene.report(run).await, "reported");
        // A new server finds it in the message for both.
        let restarted = Reporter::default();
        let ctx = js(&json!({ "nowMs": scene.now, "batching": scene.batching }));
        let answer = restarted.report(&js(run), &ctx, &scene.chat).await.unwrap();
        assert_eq!(value(&answer), json!({ "state": "reported" }));
    }
    assert_eq!(scene.posts().len(), 1);
}

#[tokio::test]
async fn results_that_keep_coming_are_posted_after_the_longest_wait() {
    let mut scene = Scene::new();
    scene.report(&run("a")).await;
    scene.now += 180 * SECOND - 1;
    scene.report(&run("b")).await;
    scene.end(true).await;
    assert_eq!(scene.posts().len(), 0);
    scene.now += 1;
    scene.end(true).await;
    assert_eq!(titles(&scene.posts()[0]), ["a", "b"]);
}

#[tokio::test]
async fn what_needs_the_user_is_posted_while_other_threads_run() {
    for outcome in ["failed", "waiting"] {
        let scene = Scene::new();
        let run =
            with(run("a"), json!({ "outcome": outcome, "key": "x", "summary": "Which one?" }));
        assert_eq!(scene.report(&run).await, "wait");
        scene.end(true).await;
        let posts = scene.posts();
        assert_eq!(posts[0].results(), [("a".to_owned(), outcome.to_owned())]);
        assert!(posts[0].content.contains("Which one?"));
    }
}

#[tokio::test]
async fn nothing_interrupts_an_answer_to_the_user() {
    let mut scene = Scene::new();
    scene.runs(None);
    scene.report(&run("a")).await;
    scene.end(false).await;
    scene.is_idle();
    let turn = |at: i64, more: Value| with(json!({ "at": at }), more);
    scene.set("userTurns", json!([turn(scene.now - 10 * SECOND, json!({}))]));
    scene.end(false).await;
    assert_eq!(scene.posts().len(), 0);
    scene.now += 50 * SECOND;
    // What a server or another chat wrote is not the user.
    let others = [json!({ "relayRequestId": "r" }), json!({ "turnSource": "cron" })];
    let mut turns = vec![turn(START - 10 * SECOND, json!({}))];
    turns.extend(others.map(|more| turn(scene.now, more)));
    scene.set("userTurns", json!(turns));
    scene.end(false).await;
    assert_eq!(scene.posts().len(), 1);
}

#[tokio::test]
async fn a_result_joins_a_turn_about_results_and_none_waits_without_batching() {
    let mut scene = Scene::new();
    scene.runs(Some(&receipt_of(&run("b"))));
    assert_eq!(scene.report(&run("a")).await, "reported");
    scene.is_idle();
    scene.batching["enabled"] = false.into();
    assert_eq!(scene.report(&run("c")).await, "reported");
    let steered: Vec<_> = scene.posts().iter().map(|post| post.steer).collect();
    assert_eq!(steered, [true, false]);
}

#[tokio::test]
async fn a_pull_request_event_is_replaced_by_newer_news_of_its_thread() {
    let mut scene = Scene::new();
    let (opened, merged) = (pull_request("a", "open"), pull_request("a", "merged"));
    scene.report(&opened).await;
    scene.report(&run("b")).await;
    scene.report(&merged).await;
    scene.now += 30 * SECOND;
    scene.end(true).await;
    assert_eq!(scene.receipts(), [receipt_of_all(&[run("b"), merged.clone()])]);
    let news = [("b", "completed"), ("a", "running")].map(|(a, b)| (a.to_owned(), b.to_owned()));
    assert_eq!(scene.posts()[0].results(), news);

    // The result of the run lists its pull requests itself.
    let scene = Scene::new();
    scene.report(&opened).await;
    scene.report(&run("a")).await;
    scene.end(false).await;
    assert_eq!(scene.receipts(), [receipt_of(&run("a"))]);

    // On its own it is posted once.
    let scene = Scene::new();
    for _ in 0..3 {
        scene.report(&opened).await;
        scene.end(false).await;
    }
    assert_eq!(scene.receipts(), [receipt_of(&opened)]);
}

#[tokio::test]
async fn results_wait_out_a_usage_limit_and_join_the_turn_that_ends_it() {
    for batching in [true, false] {
        for restart in [true, false] {
            let mut scene = Scene::new();
            scene.batching["enabled"] = batching.into();
            scene.set("status", "failed".into());
            scene.set("waitsForLimit", true.into());
            let runs = [run("a"), run("b"), with(run("c"), json!({ "outcome": "failed" }))];
            for round in 0..2 {
                if round == 1 && restart {
                    scene.reporter = Reporter::default();
                }
                for run in &runs {
                    assert_eq!(scene.report(run).await, "wait");
                }
                scene.end(false).await;
            }
            assert_eq!(scene.posts().len(), 0);

            scene.set("status", "running".into());
            scene.set("waitsForLimit", false.into());
            scene.runs(Some("retry-turn"));
            scene.end(false).await;
            scene.end(false).await;
            let posts = scene.posts();
            assert_eq!(posts.len(), 1);
            assert!(posts[0].steer);
            assert_eq!(titles(&posts[0]), ["a", "b", "c"]);
        }
    }
}

#[tokio::test]
async fn a_cancelled_run_or_a_stopped_chat_gets_a_notice_that_wakes_nobody() {
    let cancelled = with(run("a"), json!({ "outcome": "cancelled", "key": "x" }));
    let scene = Scene::new();
    *scene.chat.takes.lock().unwrap() = json!({ "state": "deferred" });
    assert_eq!(scene.report(&cancelled).await, "wait");
    *scene.chat.takes.lock().unwrap() = json!({ "state": "delivered" });
    assert_eq!(scene.report(&cancelled).await, "reported");
    let [post] = &scene.posts()[..] else { panic!() };
    assert!(post.notice && post.content.contains(r#"Thread "a" was cancelled."#));
    assert!(!post.content.contains("Fixed it."));
    assert!(post.content.contains("(#chat-references/far/sandbox/chat-a)"));

    let scene = Scene::new();
    scene.set("status", "cancelled".into());
    assert_eq!(scene.report(&run("a")).await, "reported");
    let [post] = &scene.posts()[..] else { panic!() };
    assert!(post.notice && post.content.contains(&format!("Pull request (app): {APP}/12")));
}

#[tokio::test]
async fn a_thread_at_its_usage_limit_gets_one_notice_per_wait() {
    for (provider, name) in [("codex", "Codex"), ("claude", "Claude"), ("copilot", "Copilot")] {
        let scene = Scene::new();
        let limit = json!({
            "outcome": "waiting", "key": "limit:1",
            "usageLimitRetry": { "provider": provider, "firesAt": "2026-12-21T09:07:00Z" },
        });
        let waiting = with(run("a"), limit);
        assert_eq!(scene.report(&waiting).await, "reported");
        assert_eq!(scene.report(&waiting).await, "reported");
        let next = with(waiting, json!({ "key": "limit:2" }));
        assert_eq!(scene.report(&next).await, "reported");
        let posts = scene.posts();
        // The chat keeps one of two with the same receipt.
        assert_eq!(posts[0].receipt, posts[1].receipt);
        assert_ne!(posts[0].receipt, posts[2].receipt);
        let text = format!(
            r#"Thread "a" hit its {name} usage limit and retries at 2026-12-21T09:07:00Z."#
        );
        assert!(posts.iter().all(|post| post.notice && post.content.contains(&text)), "{posts:?}");
        // It takes nothing from the real result.
        scene.report(&run("a")).await;
        scene.end(false).await;
        assert_eq!(scene.receipts()[3], receipt_of(&run("a")));
    }
}

#[tokio::test]
async fn nothing_goes_to_a_chat_that_is_gone_archived_or_of_another_project() {
    for (key, to) in
        [("workspaceId", json!("other")), ("id", json!("next")), ("archived", json!(true))]
    {
        let scene = Scene::new();
        scene.set(key, to);
        assert_eq!(scene.report(&run("a")).await, "failed", "{key}");
        assert_eq!(scene.posts().len(), 0);
    }
    let mut scene = Scene::new();
    scene.batching["enabled"] = false.into();
    *scene.chat.takes.lock().unwrap() = json!({ "state": "rejected", "reason": "No room" });
    let refused = scene.outcome(&run("a")).await;
    assert_eq!(refused, json!({ "state": "failed", "reason": "No room" }));
}

#[test]
fn a_result_names_only_what_is_known() {
    let of = |run: Value| value(&result(&js(&run)));
    let kept = "artifact://b?server=other&workspace=w&chat=c";
    let report =
        with(run("a"), json!({ "summary": format!("[r](artifact://a). canvas://q\n{kept}") }));
    let here = "?server=far&workspace=sandbox&chat=chat-a";
    let summary = of(report.clone())["summary"].as_str().unwrap().to_owned();
    assert_eq!(summary, format!("[r](artifact://a{here}). canvas://q{here}\n{kept}"));
    let unknown = with(report, json!({ "serverIdentity": null }));
    assert!(of(unknown.clone())["summary"].as_str().unwrap().contains("(artifact://a)"));
    assert_eq!(of(unknown)["links"][0], format!("{APP}/12"));

    let cut = "\n…[cut: the rest of this report is in the thread]";
    let long = of(with(run("a"), json!({ "summary": "Changed it. ".repeat(600) })));
    let summary = long["summary"].as_str().unwrap();
    assert!(summary.ends_with(cut) && summary.chars().count() <= 4_000 + cut.chars().count());
    assert!(!long["links"].as_array().unwrap().is_empty());

    for (state, known) in [("open", json!(true)), ("draft", Value::Null)] {
        let heard =
            json!({ "knownPullRequests": [{ "url": format!("{APP}/12"), "state": state }] });
        assert_eq!(of(with(run("a"), heard))["pullRequests"][0]["known"], known);
    }
}
