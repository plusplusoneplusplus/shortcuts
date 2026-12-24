//! A plan of linked pull requests carried forward by this server: real
//! sandboxes and Git, with a stand-in for GitHub and for Node.

#![cfg(unix)]

mod common;

use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use coc_native_core::linked_prs::plans::{Plan, PlanPart, Plans};
use coc_native_core::linked_prs::PartState;
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::Database;
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process::delete_process;
use coc_native_core::store::process_ops::{get_process_json, insert_process_json};
use coc_server::agent_tools::AgentTools;
use coc_server::chat_database::ChatDatabase;
use coc_server::chat_delivery::ChatDelivery;
use coc_server::live_config::LiveConfig;
use coc_server::peer_links::PeerLinks;
use coc_server::remote_servers::RemoteServers;
use coc_server::sandboxes::Sandboxes;
use coc_server::services::linked_plans::LinkedPlans;
use coc_server::services::sandbox_thread_asks::{Parts, ThreadStarts};
use coc_server::stores::Stores;
use coc_server::task_queues::TaskQueues;
use common::{Answers, Front, NodeAnswer};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tokio::net::TcpListener;

const REPO: &str = "https://github.com/acme/app";
const LIST: &str = "ProjectService/ListLinkedPlans";
const RETRY: &str = "ProjectService/RetryLinkedPlanPart";
const DELETE: &str = "ProjectService/DeleteLinkedPlan";
const PROJECT: &str = "group-p";
const AT: &str = "2026-01-01T00:00:00.000Z";
const EVERY: Duration = Duration::from_millis(150);

fn git(cwd: &Path, args: &[&str]) -> String {
    let names = ["-c", "user.name=T", "-c", "user.email=t@example.com"];
    let output = Command::new("git").current_dir(cwd).args(names).args(args).output().unwrap();
    assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

fn commit(cwd: &Path, file: &str, text: &str) -> String {
    std::fs::write(cwd.join(file), text).unwrap();
    git(cwd, &["add", "."]);
    git(cwd, &["commit", "-qm", file]);
    git(cwd, &["rev-parse", "HEAD"])
}

/// A pull request of the stand-in; its head is its branch's in `remote`.
struct Pull {
    branch: &'static str,
    base: String,
    merged: bool,
    checks: &'static str,
}

struct GitHub {
    remote: PathBuf,
    pulls: Vec<Pull>,
    calls: Vec<String>,
}

impl GitHub {
    fn answer(&mut self, method: &str, path: &str, query: &str, body: &Value) -> Value {
        let path = path.strip_prefix("/repos/acme/app/").unwrap_or(path);
        if method != "GET" {
            self.calls.push(format!("{method} {path} {body}"));
        }
        let number = |text: &str| text.parse::<usize>().unwrap();
        match path.split('/').collect::<Vec<_>>()[..] {
            ["pulls"] => {
                let closed = query.contains("state=closed");
                let matching = (1..=self.pulls.len()).filter(|number| {
                    let pull = &self.pulls[number - 1];
                    let head = query.split('&').find(|pair| pair.starts_with("head=")).unwrap();
                    head.ends_with(&pull.branch.replace('/', "%2F")) && pull.merged == closed
                });
                matching.map(|number| self.pull(number)).collect()
            }
            ["pulls", at] => {
                if method == "PATCH" {
                    self.pulls[number(at) - 1].base = body["base"].as_str().unwrap().to_owned();
                }
                self.pull(number(at))
            }
            ["pulls", at, "merge"] => {
                let head = self.head(number(at));
                assert_eq!((&body["sha"], &body["merge_method"]), (&json!(head), &json!("squash")));
                self.pulls[number(at) - 1].merged = true;
                json!({ "merged": true, "sha": head })
            }
            ["commits", sha, "check-runs"] => {
                let at = (1..=self.pulls.len()).find(|number| self.head(*number) == sha);
                let checks = at.map_or("success", |at| self.pulls[at - 1].checks);
                let run = json!({
                    "id": 1, "name": "build", "status": "completed", "conclusion": checks,
                });
                json!({ "total_count": 1, "check_runs": [run] })
            }
            ["commits", _, "status"] => json!({ "state": "success", "statuses": [] }),
            ["commits", _, "statuses"] => json!([]),
            _ => panic!("{method} {path}?{query}"),
        }
    }

    fn head(&self, number: usize) -> String {
        git(&self.remote, &["rev-parse", &format!("refs/heads/{}", self.pulls[number - 1].branch)])
    }

    fn pull(&self, number: usize) -> Value {
        let (pull, repo) = (&self.pulls[number - 1], json!({ "full_name": "acme/app" }));
        json!({
            "id": number, "number": number, "title": "T", "merged": pull.merged,
            "state": if pull.merged { "closed" } else { "open" },
            "merged_at": if pull.merged { json!(AT) } else { Value::Null },
            "mergeable": true, "mergeable_state": "clean", "draft": false,
            "html_url": format!("{REPO}/pull/{number}"), "user": { "id": 1, "login": "me" },
            "head": { "sha": self.head(number), "ref": pull.branch, "repo": repo },
            "base": { "sha": "0", "ref": pull.base, "repo": repo },
            "created_at": AT, "updated_at": AT,
        })
    }
}

async fn serve(github: Arc<Mutex<GitHub>>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let github = Arc::clone(&github);
            let service = hyper::service::service_fn(move |req: Request<Incoming>| {
                let github = Arc::clone(&github);
                async move {
                    let (parts, body) = req.into_parts();
                    let body = body.collect().await.unwrap().to_bytes();
                    let body = serde_json::from_slice(&body).unwrap_or_default();
                    let answer = github.lock().unwrap().answer(
                        parts.method.as_str(),
                        parts.uri.path(),
                        parts.uri.query().unwrap_or_default(),
                        &body,
                    );
                    let response = Response::builder()
                        .header("content-type", "application/json")
                        .body(Full::new(Bytes::from(answer.to_string())));
                    Ok::<_, Infallible>(response.unwrap())
                }
            });
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let _ =
                    hyper::server::conn::http1::Builder::new().serve_connection(io, service).await;
            });
        }
    });
    url
}

/// Node's side of the engine, with its sign-ins in `data`.
fn host(data: String) -> NodeAnswer {
    NodeAnswer::reply(move |body| {
        let body: Value = serde_json::from_str(body).unwrap();
        let request: Value = serde_json::from_str(body["request"].as_str().unwrap()).unwrap();
        let answer = match request["op"].as_str().unwrap() {
            "settings" => json!({ "ok": { "maxSandboxes": 10 } }),
            "credentialScope" => json!({ "ok": {
                "dataDir": data, "context": null,
                "tokenStore": {
                    "namespace": "test", "file": format!("{data}/tokens.json"),
                    "coordinationDirectory": data, "osStore": false,
                },
            } }),
            _ => json!({}),
        };
        json!({ "result": answer.to_string() }).to_string()
    })
}

fn chat(id: &str, status: &str) -> Value {
    json!({
        "id": format!("queue_{id}"), "type": "chat", "status": status, "promptPreview": "",
        "startTime": AT, "workingDirectory": "/repo",
        "metadata": {
            "type": "chat", "workspaceId": format!("sandbox-{id}"), "mode": "autopilot",
            "provider": "codex",
        },
    })
}

struct Fixture {
    github: Arc<Mutex<GitHub>>,
    remote: PathBuf,
    root: PathBuf,
    plans: Plans,
    database: Database,
}

impl Fixture {
    /// The thread and the sandbox of a part, on its branch in a checkout.
    fn thread(&self, id: &str, base: &str, status: &str) {
        let path = self.checkout(id);
        let link = json!({
            "id": format!("rc{id}"), "projectId": PROJECT, "serverId": "local", "title": id,
            "sandboxId": id, "workspaceId": format!("sandbox-{id}"), "state": "started",
            "processId": format!("queue_{id}"), "createdAt": AT, "updatedAt": AT,
        });
        self.documents("remote-project-chats")
            .put(PROJECT, &format!("rc{id}"), &link.to_string(), 0)
            .unwrap();
        let record = json!({
            "id": id, "title": id, "status": "ready", "branch": format!("coc/{id}"),
            "workspaceId": format!("sandbox-{id}"), "rootPath": self.root.join(id), "local": true,
            "createdAt": AT, "updatedAt": AT,
            "repos": [{ "name": "app", "url": REPO, "path": path, "readOnly": false, "baseSha": base }],
        });
        self.documents("sandboxes").put("_server", id, &record.to_string(), 0).unwrap();
        self.chat_is(id, status);
    }

    fn checkout(&self, id: &str) -> PathBuf {
        self.root.join(id).join("app")
    }

    fn chat_is(&self, id: &str, status: &str) {
        delete_process(&self.database, &format!("queue_{id}")).unwrap();
        insert_process_json(&self.database, &chat(id, status).to_string(), "[]").unwrap();
    }

    fn documents(&self, collection: &'static str) -> Documents {
        Documents::new(self.database.clone(), collection).unwrap()
    }

    /// What waits in the chat of a part.
    fn told(&self, id: &str) -> String {
        let chat = get_process_json(&self.database, &format!("queue_{id}")).unwrap().unwrap();
        Js::parse(&chat).unwrap().prop("pendingMessages").stringify().unwrap_or_default()
    }

    fn part(&self, id: &str) -> PlanPart {
        let plan = self.plans.get(PROJECT, "p").unwrap().unwrap();
        plan.parts.into_iter().find(|part| part.id == id).unwrap()
    }

    fn calls(&self) -> Vec<String> {
        self.github.lock().unwrap().calls.clone()
    }

    fn head(&self, branch: &str) -> String {
        git(&self.remote, &["rev-parse", branch])
    }
}

async fn until(what: &str, mut seen: impl FnMut() -> bool) {
    for _ in 0..400 {
        if seen() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("never: {what}");
}

#[tokio::test(flavor = "multi_thread")]
async fn carries_a_plan_with_real_sandboxes_and_git() {
    let _signed_out = common::AzureCli::on_path();
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    let (remote, root) = (dir.path().join("remote.git"), data.join("sandboxes"));
    std::fs::create_dir_all(&root).unwrap();
    // GitHub's repo is a folder here. Only this test reads these.
    let config = dir.path().join("gitconfig");
    let instead = format!("[url \"{}\"]\n\tinsteadOf = {REPO}\n", remote.display());
    let user = "[user]\n\tname = T\n\temail = t@example.com\n";
    std::fs::write(&config, instead + user).unwrap();
    std::env::set_var("GIT_CONFIG_GLOBAL", &config);

    let seed = dir.path().join("seed");
    git(dir.path(), &["init", "-q", "-b", "main", "seed"]);
    let main = commit(&seed, "shared", "one\n");
    git(dir.path(), &["clone", "-q", "--bare", "seed", "remote.git"]);
    let providers = json!({ "providers": { "github": { "token": "fake-token" } } }).to_string();
    std::fs::write(data.join("providers.json"), providers).unwrap();
    let folder = data.join("repos").join(PROJECT);
    std::fs::create_dir_all(&folder).unwrap();
    let group = json!({ "name": "P", "members": [], "remoteRepos": [{ "url": REPO }] });
    std::fs::write(folder.join("group.json"), group.to_string()).unwrap();

    let pulls = vec![
        Pull { branch: "coc/a", base: "main".into(), merged: false, checks: "failure" },
        Pull { branch: "coc/b", base: "coc/a".into(), merged: false, checks: "success" },
    ];
    let github = GitHub { remote: remote.clone(), pulls, calls: vec![] };
    let github = Arc::new(Mutex::new(github));
    std::env::set_var("COC_TEST_GITHUB_API", serve(Arc::clone(&github)).await);

    let chats = ChatDatabase::default();
    chats.open(data.to_str().unwrap()).unwrap();
    let database = chats.get().unwrap();
    let plans = Plans::new(database.clone()).unwrap();
    let f = Fixture { github, remote, root, plans, database };

    // a on main, b on a; c, on b, has no thread yet.
    for id in ["a", "b"] {
        std::fs::create_dir_all(f.root.join(id)).unwrap();
        git(&f.root.join(id), &["clone", "-q", f.remote.to_str().unwrap(), "app"]);
    }
    git(&f.checkout("a"), &["switch", "-qc", "coc/a"]);
    let a = commit(&f.checkout("a"), "a", "a\n");
    git(&f.checkout("a"), &["push", "-q", "origin", "coc/a"]);
    git(&f.checkout("b"), &["fetch", "-q"]);
    git(&f.checkout("b"), &["switch", "-qc", "coc/b", "origin/coc/a"]);
    let b = commit(&f.checkout("b"), "b", "b\n");
    git(&f.checkout("b"), &["push", "-q", "origin", "coc/b"]);
    f.thread("a", &main, "completed");
    f.thread("b", &a, "completed");
    let part = |id: &str, on: Option<&str>| PlanPart {
        id: id.into(),
        title: format!("Part {id}"),
        brief: format!("Do {id}"),
        builds_on: on.map(Into::into),
        thread: (id != "c").then(|| format!("rc{id}")),
        sits_on: on.map(Into::into),
        ..PlanPart::default()
    };
    let plan = Plan {
        id: "p".into(),
        title: "Big".into(),
        repo_url: REPO.into(),
        main_branch: "main".into(),
        parts: vec![part("a", None), part("b", Some("a")), part("c", Some("b"))],
        chat: Some("project-chat".into()),
        told: None,
        times_told: 0,
    };
    f.plans.add(PROJECT, &plan, 0).unwrap();

    let settings = LiveConfig::default();
    let switch = |on: bool| {
        let config = json!({ "features": { "linkedPullRequests": on } }).to_string();
        settings.open(data.join("config.yaml").to_str().unwrap(), Js::parse(&config)).unwrap();
    };
    switch(false);
    let queue = TaskQueues::new(chats.clone());
    let (sandboxes, links) = (Sandboxes::new(chats.clone()), PeerLinks::default());
    let servers = RemoteServers::new(chats.clone(), Default::default());
    let delivery = ChatDelivery::new(chats.clone(), queue.clone());
    let starts = ThreadStarts::new(Parts {
        chats: chats.clone(),
        sandboxes: sandboxes.clone(),
        queues: queue.clone(),
        transforms: None,
        servers: servers.clone(),
        links: links.clone(),
    });
    let linked = LinkedPlans {
        chats: chats.clone(),
        sandboxes: sandboxes.clone(),
        starts: starts.clone(),
        delivery: delivery.clone(),
        settings: settings.clone(),
        every: EVERY,
    };
    let parts = (Default::default(), None, Default::default(), Default::default());
    let tools = AgentTools::new(chats.clone(), parts.0, parts.1, parts.2, parts.3)
        .with_linked_plans(Some(linked.clone()));
    let stores = Stores {
        agent_tools: Some(tools),
        chats: Some(chats),
        queue: Some(queue),
        chat_delivery: Some(delivery),
        sandboxes: Some(sandboxes),
        remote_servers: Some(servers),
        peer_channel: Some(links),
        thread_starts: Some(starts),
        linked_plans: Some(linked.clone()),
        ..Stores::default()
    };
    let here = json!({ "label": "This computer", "reachable": true, "origin": "me" });
    let known = json!({ "threads": true, "machine": "Box", "host": here.to_string() });
    let context = json!({ "queue": 1, "global": {}, "commands": [], "botControl": false });
    let settings = json!({
        "autoRouting": false, "defaultProvider": "codex", "browser": false, "tiers": null,
        "models": null,
    });
    // The first message of c's thread, which then works on it.
    let (first, database) = (Arc::new(Mutex::new(Value::Null)), f.database.clone());
    let queued = Arc::clone(&first);
    let add = NodeAnswer::reply(move |body| {
        let body: Value = serde_json::from_str(body).unwrap();
        let task: Value = serde_json::from_str(body["task"].as_str().unwrap()).unwrap();
        let mut chat = chat("c", "running");
        chat["id"] = json!(format!("queue_{}", task["id"].as_str().unwrap()));
        chat["metadata"]["workspaceId"] = task["payload"]["workspaceId"].clone();
        insert_process_json(&database, &chat.to_string(), "[]").unwrap();
        *queued.lock().unwrap() = task["payload"]["prompt"].clone();
        json!({ "result": { "id": task["id"] } }).to_string()
    });
    let answers = Answers::from([
        ("queue-new-chat", settings.into()),
        ("queue-add", add),
        ("sandbox-context", json!({ "host": true, "enabled": true }).into()),
        ("sandbox-host", host(data.to_string_lossy().into_owned())),
        ("sandbox-thread-host", known.into()),
        ("queue-context", context.into()),
        ("queue-change", json!({ "results": ["id"] }).into()),
    ]);
    let front = Front::start_with("PROJECT_SERVICE", stores, answers, None).await;
    let open = json!({
        "queue": 1, "seq": 1, "repoId": "sandbox-a", "rootPath": "/repo", "op": "open",
        "args": "[100]", "made": "made", "now": 0,
    });
    front.store("queue/apply", json!({ "ops": [open] })).await;
    let ready = json!({ "dataDir": data, "op": "ensureReady", "args": "{\"id\":\"none\"}" });
    front.store("sandboxes/call", ready).await;

    tokio::time::sleep(EVERY * 3).await;
    assert!(f.told("a").is_empty() && f.calls().is_empty(), "it is off");
    switch(true);

    until("a's thread hears of its failed checks", || {
        f.told("a").contains("Checks of your pull request failed")
    })
    .await;
    // c starts from b's branch.
    until("c's branch", || f.part("c").own_from.as_deref() == Some(&b)).await;

    let first = first.lock().unwrap().as_str().unwrap().to_owned();
    for text in ["Do c", "Open one pull request for your work, against coc/b,"] {
        assert!(first.contains(text), "{first}");
    }

    // Someone merges a while b's thread works: b waits.
    f.chat_is("a", "completed");
    f.chat_is("b", "running");
    git(&seed, &["remote", "add", "origin", f.remote.to_str().unwrap()]);
    let merged = commit(&seed, "a", "a\n");
    git(&seed, &["push", "-q", "origin", "main"]);
    f.github.lock().unwrap().pulls[0].merged = true;
    until("a is merged", || f.part("a").merged).await;
    tokio::time::sleep(EVERY * 3).await;
    assert_eq!(f.head("coc/b"), b, "a turn runs in its checkout");

    f.chat_is("b", "completed");
    until("b is merged", || f.part("b").merged).await;
    assert_eq!(f.head("coc/b~1"), merged, "only its own commit, on the new main");
    assert_eq!(git(&f.checkout("b"), &["rev-parse", "coc/b"]), f.head("coc/b"));
    let calls = f.calls();
    let [retargeted, merge] = &calls[..] else { panic!("{calls:?}") };
    assert_eq!(retargeted, "PATCH pulls/2 {\"base\":\"main\"}");
    assert!(merge.starts_with("PUT pulls/2/merge"), "{merge}");

    // The project chat proposes another one, and the user starts it.
    assert!(linked.repo(PROJECT, Some("https://github.com/acme/other".into())).await.is_err());
    let orchestrator = json!({
        "id": "project-chat", "type": "chat", "status": "completed", "promptPreview": "",
        "startTime": AT, "metadata": { "type": "chat", "workspaceId": PROJECT },
    });
    insert_process_json(&f.database, &orchestrator.to_string(), "[]").unwrap();
    let context = json!({ "projectId": PROJECT, "processId": "project-chat" });
    let tool = json!({
        "name": "propose_linked_pull_requests", "description": "", "inputSchema": {},
        "context": context,
    });
    let turn = json!({ "id": "r", "turn": "t", "tools": [tool] });
    let agent = front.store("agent_tools/register", turn).await["result"].clone();
    let parts = json!([
        { "title": "One", "brief": "Do one" }, { "title": "Two", "brief": "Do two", "builds_on": 1 },
    ]);
    let call = json!({
        "name": "propose_linked_pull_requests", "arguments": { "title": "Next", "parts": parts },
    });
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let url = format!("{}/call", agent["endpoint"].as_str().unwrap());
    let sent = client.post(url).bearer_auth(agent["token"].as_str().unwrap());
    let answer = sent.body(call.to_string()).send().await.unwrap().text().await.unwrap();
    let answer: Value = serde_json::from_str(&answer).unwrap();
    let card: Value =
        serde_json::from_str(answer["content"][0]["text"].as_str().unwrap()).expect("a card");
    let tap = json!({
        "tool": "decisions.answer", "args": { "id": card["decision_id"], "chosen": 0 },
        "context": { "processId": "project-chat" },
    });
    let plans = || f.plans.list(PROJECT).unwrap();
    switch(false);
    let refused = front.store("agent_tools/run", tap.clone()).await;
    assert!(refused["result"]["error"].as_str().unwrap().contains("turned off"), "{refused}");
    assert_eq!(plans().len(), 1);
    switch(true);
    front.store("agent_tools/run", tap).await;
    let started = plans().into_iter().find(|plan| plan.title == "Next").unwrap();
    assert_eq!((started.repo_url.as_str(), started.main_branch.as_str()), (REPO, "main"));

    // The project page shows what the parts do, and the user puts one right.
    let shown = |plans: Value, id: &str| {
        plans["plans"].as_array().unwrap().iter().find(|plan| plan["id"] == id).cloned()
    };
    let project = json!({ "projectId": PROJECT });
    let big = shown(front.rpc(LIST, project.clone()).await, "p").unwrap();
    let first = json!({
        "id": "a", "title": "Part a", "state": "LINKED_PART_STATE_MERGED",
        "threadId": "sandbox:rca", "pullRequestUrl": format!("{REPO}/pull/1"),
    });
    assert_eq!((&big["title"], &big["parts"][0]), (&json!("Big"), &first));
    let stop = json!({ "projectId": PROJECT, "planId": started.id });
    assert_eq!(front.rpc(DELETE, stop).await, json!({}));
    assert_eq!(shown(front.rpc(LIST, project.clone()).await, &started.id), None);

    let lost = f.part("c").thread.unwrap();
    assert!(f.documents("remote-project-chats").delete(PROJECT, &lost).unwrap());
    until("c is stuck", || f.part("c").lost).await;
    until("c shows it", || f.part("c").state == PartState::Stuck).await;
    let big = shown(front.rpc(LIST, project.clone()).await, "p").unwrap();
    assert_eq!(big["parts"][2]["stuckReason"], "Its thread was deleted.");
    let news = || {
        let chat = get_process_json(&f.database, "project-chat").unwrap().unwrap();
        chat.matches("Part c: Its thread was deleted.").count()
    };
    until("the project chat hears of it", || news() == 1).await;
    tokio::time::sleep(EVERY * 3).await;
    assert_eq!(news(), 1, "once");
    let again = json!({ "projectId": PROJECT, "planId": "p", "partId": "c" });
    assert_eq!(front.rpc(RETRY, again).await, json!({}));
    until("c has a new thread", || f.part("c").thread.is_some_and(|thread| thread != lost)).await;
    switch(false);
    assert_eq!(front.rpc(LIST, project).await, json!({}));

    let group = json!({
        "name": "P", "members": [], "remoteRepos": [{ "url": REPO }], "runOn": { "serverId": "far" },
    });
    std::fs::write(folder.join("group.json"), group.to_string()).unwrap();
    let refused = linked.repo(PROJECT, None).await.unwrap_err();
    assert!(refused.contains("another server"), "{refused}");
}
