//! `ReviewTestingService` over real repositories.

mod common;

use std::convert::Infallible;
use std::path::Path;
use std::process::Command;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::Database;
use coc_server::live_config::LiveConfig;
use coc_server::stores::Stores;
use common::{Front, NodeAnswer};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tokio::net::TcpListener;

fn git(cwd: &Path, args: &[&str]) {
    let names = ["-c", "user.name=T", "-c", "user.email=t@example.com"];
    let output = Command::new("git").current_dir(cwd).args(names).args(args).output().unwrap();
    assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
}

fn commit(cwd: &Path, title: &str, file: &str, text: &str) {
    std::fs::write(cwd.join(file), text).unwrap();
    git(cwd, &["add", "."]);
    git(cwd, &["commit", "-qm", title]);
}

fn node() -> String {
    std::env::var("NODE").unwrap_or_else(|_| "node".into())
}

fn has_node() -> bool {
    Command::new(node()).arg("--version").output().is_ok_and(|output| output.status.success())
}

const GITHUB: &str = "https://github.com/acme/app.git";

/// GitHub, where a new pull request becomes number 7, and what it was asked for.
async fn github() -> (String, Arc<Mutex<Value>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let asked = Arc::new(Mutex::new(Value::Null));
    let record = Arc::clone(&asked);
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let record = Arc::clone(&record);
            let service = hyper::service::service_fn(move |req: Request<Incoming>| {
                let record = Arc::clone(&record);
                async move {
                    let creates = req.method() == "POST";
                    let body = req.into_body().collect().await.unwrap().to_bytes();
                    let mut answer = json!([]);
                    if creates {
                        let asked: Value = serde_json::from_slice(&body).unwrap();
                        let at = "2026-01-01T00:00:00Z";
                        answer = json!({
                            "id": 1, "number": 7, "title": asked["title"], "state": "open",
                            "html_url": "https://github.com/acme/app/pull/7",
                            "user": { "id": 1, "login": "me" },
                            "head": { "sha": "bbb", "ref": asked["head"] },
                            "base": { "sha": "aaa", "ref": asked["base"] },
                            "created_at": at, "updated_at": at,
                        });
                        *record.lock().unwrap() = asked;
                    }
                    let response = Response::builder()
                        .status(if creates { 201 } else { 200 })
                        .header("content-type", "application/json")
                        .body(Full::new(Bytes::from(answer.to_string())));
                    Ok::<_, Infallible>(response.unwrap())
                }
            });
            let io = TokioIo::new(stream);
            tokio::spawn(hyper::server::conn::http1::Builder::new().serve_connection(io, service));
        }
    });
    (url, asked)
}

struct Server {
    front: Front,
    data: tempfile::TempDir,
}

impl Server {
    /// The repo `app` with two past bugs and one clean pull request, and
    /// `other` without any.
    async fn start(switch: bool) -> Self {
        let data = tempfile::tempdir().unwrap();
        let settings = LiveConfig::default();
        let config = json!({ "features": { "reviewTesting": switch } }).to_string();
        let file = data.path().join("config.yaml");
        settings.open(file.to_str().unwrap(), Js::parse(&config)).unwrap();
        let stores = Stores { settings: Some(settings), ..Stores::default() };
        let (tool, log) = (data.path().join("reviewer.cjs"), data.path().join("log"));
        std::fs::write(&tool, REVIEWER).unwrap();
        let launch = NodeAnswer::reply(move |asked| {
            let asked: Value = serde_json::from_str(asked).unwrap();
            let launch = match asked["provider"] == "claude" {
                true => json!({ "command": node(), "args": [tool], "set": { "REVIEW_LOG": log } }),
                false => json!({ "error": "it is not turned on" }),
            };
            json!({ "result": launch }).to_string()
        });
        let answer =
            |value: Value| NodeAnswer::reply(move |_| json!({ "result": value }).to_string());
        let folder = data.path().to_string_lossy().into_owned();
        let tokens = json!({
            "namespace": "test", "file": format!("{folder}/tokens.json"),
            "coordinationDirectory": folder, "osStore": false,
        });
        let account = json!({
            "dataDir": folder, "tokenStore": tokens, "context": { "remoteUrl": GITHUB },
        });
        let answers = [("agent-launch", launch), ("account-context", answer(account))].into();
        let front = Front::start_with("SETTING_SERVICE", stores, answers, None).await;
        front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
        let database = Database::open(data.path().join("processes.db"), false).unwrap();
        for repo in ["app", "other"] {
            let root = data.path().join(repo);
            std::fs::create_dir(&root).unwrap();
            git(&root, &["init", "-q", "-b", "main"]);
            commit(&root, "Start", "README.md", "hi\n");
            let root = root.to_str().unwrap().replace('\'', "''");
            let add = format!("INSERT INTO workspaces (id, name, root_path, remote_url) VALUES ('{repo}', '{repo}', '{root}', 'https://github.com/acme/{repo}')");
            database.exec(&add).unwrap();
        }
        let app = data.path().join("app");
        commit(&app, "Add a (#1)", "a.ts", "bad();\n");
        commit(&app, "Add b (#2)", "b.ts", "worse();\n");
        commit(&app, "Add c (#3)", "c.ts", "fine();\n");
        commit(&app, "Fix a (#4)", "a.ts", "good();\n");
        commit(&app, "Fix nothing old (#5)", "d.ts", "new();\n");
        commit(&app, "Fix b (#6)", "b.ts", "better();\n");
        Self { front, data }
    }

    async fn rpc(&self, method: &str, body: Value) -> Value {
        self.front.rpc(&format!("ReviewTestingService/{method}"), body).await
    }

    /// Has Claude review with each of `models`.
    async fn start_test(&self, models: &[&str]) -> Value {
        let named = models.iter().map(|model| json!({ "provider": "claude", "model": model }));
        let reviewers: Vec<Value> = named.collect();
        self.rpc("StartReviewTest", json!({ "repoId": "app", "reviewers": reviewers })).await
    }

    /// The latest test, once `is` holds for it.
    /// It fails with the last state it saw, which names what each review
    /// ended with.
    async fn test_when(&self, is: impl Fn(&Value) -> bool) -> Value {
        let mut test = Value::Null;
        for _ in 0..600 {
            test = self.rpc("GetReviewTest", json!({ "repoId": "app" })).await["test"].take();
            if is(&test) {
                return test;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        panic!("the test did not get there: {test:#}");
    }

    /// Both bugs of `app`.
    async fn pick_all(&self) {
        let found = self.rpc("ListPastBugs", json!({ "repoId": "app" })).await;
        let fixes = found["bugs"].as_array().unwrap().iter().map(|bug| &bug["fix"]["commitSha"]);
        let fixes: Vec<_> = fixes.collect();
        let pick = json!({ "repoId": "app", "fixCommitShas": fixes });
        let picked = self.rpc("SetReviewTestCases", pick).await;
        assert_eq!(numbers(&picked["cases"]["bugs"]), [(2, 6), (1, 4)]);
    }

    /// What the reviewers were started with and saw.
    fn log(&self) -> Vec<Value> {
        let log = std::fs::read_to_string(self.data.path().join("log")).unwrap_or_default();
        log.lines().map(|line| serde_json::from_str(line).unwrap()).collect()
    }
}

fn numbers(bugs: &Value) -> Vec<(i64, i64)> {
    let number = |bug: &Value, side: &str| bug[side]["number"].as_i64().unwrap();
    let bugs = bugs.as_array().into_iter().flatten();
    bugs.map(|bug| (number(bug, "cause"), number(bug, "fix"))).collect()
}

#[tokio::test]
async fn finds_past_bugs_page_by_page_and_keeps_the_picked_ones() {
    let server = Server::start(true).await;
    let first = server.rpc("ListPastBugs", json!({ "repoId": "app", "pageSize": 2 })).await;
    assert_eq!(numbers(&first["bugs"]), [(2, 6)], "{first}");
    assert_eq!((&first["checkedFixes"], &first["totalFixes"]), (&json!(2), &json!(3)));
    let bug = &first["bugs"][0];
    assert_eq!((&bug["cause"]["title"], &bug["confidence"]), (&json!("Add b"), &json!(1)));
    assert!(bug["cause"]["mergedAt"].is_string(), "{bug}");

    // A fix merged in between doesn't move the next page.
    commit(&server.data.path().join("app"), "Fix c (#7)", "e.ts", "more();\n");
    let next = json!({ "repoId": "app", "pageSize": 2, "pageToken": first["nextPageToken"] });
    let last = server.rpc("ListPastBugs", next).await;
    assert_eq!(numbers(&last["bugs"]), [(1, 4)]);
    assert_eq!(last["nextPageToken"], Value::Null);

    let fix = &last["bugs"][0]["fix"]["commitSha"];
    let pick = json!({ "repoId": "app", "fixCommitShas": [fix, fix] });
    let picked = server.rpc("SetReviewTestCases", pick).await;
    assert_eq!(numbers(&picked["cases"]["bugs"]), [(1, 4)]);
    assert_eq!(picked["cases"]["clean"][0]["number"], 3);
    assert_eq!(server.rpc("GetReviewTestCases", json!({ "repoId": "app" })).await, picked);
    let none = json!({ "cases": {} });
    assert_eq!(server.rpc("GetReviewTestCases", json!({ "repoId": "other" })).await, none);
    assert_eq!(server.rpc("SetReviewTestCases", json!({ "repoId": "app" })).await, none);
    assert_eq!(server.rpc("GetReviewTestCases", json!({ "repoId": "app" })).await, none);
}

#[tokio::test]
async fn refuses_what_it_cannot_do() {
    let off = Server::start(false).await;
    for method in ["ListPastBugs", "SetReviewTestCases", "GetReviewTest", "StopReviewTest"] {
        let refused = off.rpc(method, json!({ "repoId": "app" })).await;
        assert_eq!(refused["code"], "failed_precondition", "{method}: {refused}");
    }

    let server = Server::start(true).await;
    let root = server.data.path().join("other");
    let head = Command::new("git").current_dir(&root).args(["rev-parse", "HEAD"]).output().unwrap();
    std::fs::write(root.join(".git/shallow"), head.stdout).unwrap();
    let many = vec!["x"; 51];
    for (method, body, code) in [
        ("ListPastBugs", json!({}), "invalid_argument"),
        ("ListPastBugs", json!({ "repoId": "nope" }), "not_found"),
        ("ListPastBugs", json!({ "repoId": "app", "pageToken": "x" }), "invalid_argument"),
        ("ListPastBugs", json!({ "repoId": "app", "pageSize": -1 }), "invalid_argument"),
        ("ListPastBugs", json!({ "repoId": "other" }), "failed_precondition"),
        (
            "SetReviewTestCases",
            json!({ "repoId": "app", "fixCommitShas": ["x"] }),
            "invalid_argument",
        ),
        (
            "SetReviewTestCases",
            json!({ "repoId": "app", "fixCommitShas": many }),
            "invalid_argument",
        ),
    ] {
        let refused = server.rpc(method, body.clone()).await;
        assert_eq!(refused["code"], code, "{method} {body}: {refused}");
    }
}

/// Plays Claude Code: it reviews what is in its folder as its model says, and
/// notes how it was started and what it saw.
const REVIEWER: &str = r#"
const fs = require('fs');
const given = name => (process.argv.find(arg => arg.startsWith(`${name}=`)) ?? '').slice(name.length + 1);
const write = message => process.stdout.write(`${JSON.stringify({ ...message, session_id: 's' })}\n`);
const read = name => fs.readFileSync(name, 'utf8');
function answer() {
    const seen = fs.readdirSync('.').sort();
    fs.appendFileSync(process.env.REVIEW_LOG, `${JSON.stringify({ model: given('--model'), seen, args: process.argv.slice(2) })}\n`);
    if (seen.includes('1')) return JSON.stringify(read('1/change.diff').includes('worse') ? ['Look for worse  code.'] : ['Look for bad code.']);
    if (seen.includes('fix.diff')) {
        const found = JSON.parse(read('findings.json')).find(({ text }) => read('fix.diff').includes(`-${text}`));
        return JSON.stringify({ finding: found?.id ?? null });
    }
    const found = read('change.diff').split('\n').filter(line => /^\+[a-z]/.test(line)).map(line => line.slice(1));
    const rules = seen.includes('REVIEW.md') ? read('REVIEW.md') : '';
    const wanted = { 'claude-learns': () => rules.includes('- Look for'), 'claude-good': text => /bad|worse/.test(text), 'claude-loud': () => true, 'claude-blind': () => false }[given('--model')];
    return JSON.stringify(found.filter(wanted).map(text => ({ file: 'x.ts', line: 1, serious: true, text })));
}
require('readline').createInterface({ input: process.stdin }).on('line', line => {
    const message = JSON.parse(line);
    if (message.type === 'control_request') {
        return write({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } });
    }
    if (message.type !== 'user' || given('--model') === 'claude-slow') return;
    if (given('--model') === 'claude-broken') return write({ type: 'result', subtype: 'error_during_execution', is_error: true, result: "" });
    const text = `Done.\n\n\`\`\`json\n${answer()}\n\`\`\``;
    write({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm', role: 'assistant', content: [{ type: 'text', text }] } });
    write({ type: 'result', subtype: 'success', is_error: false, result: text, usage: { input_tokens: 1, output_tokens: 1 }, num_turns: 1 });
}).on('close', () => process.exit(0));
"#;

fn state_is(state: &'static str) -> impl Fn(&Value) -> bool {
    move |test| test["state"] == format!("REVIEW_TEST_STATE_{state}")
}

#[tokio::test]
async fn scores_reviewers_on_the_picked_bugs() {
    if !has_node() {
        return eprintln!("skipped: node not found");
    }
    let server = Server::start(true).await;
    server.pick_all().await;
    let started = server.start_test(&["claude-good", "claude-loud", "claude-blind"]).await;
    assert_eq!(started["test"]["state"], "REVIEW_TEST_STATE_RUNNING", "{started}");
    let test = server.test_when(state_is("DONE")).await;
    let score = |at: usize, name: &str| test["scores"][at][name].as_i64().unwrap_or(0);
    let scores = [0, 1, 2].map(|at| (score(at, "caughtBugs"), score(at, "falseAlarms")));
    assert_eq!(scores, [(2, 0), (2, 1), (0, 0)], "{test}");
    assert_eq!((score(0, "bugs"), score(0, "cleanPullRequests")), (2, 1));
    assert!((0..3).all(|at| test["scores"][at]["isClearlyBest"].is_null()), "two bugs say little");

    let review = &test["reviews"][0];
    let bug = &test["cases"]["bugs"][0];
    assert_eq!(review["commitSha"], bug["cause"]["commitSha"]);
    assert_eq!(review["caughtFixShas"], json!([bug["fix"]["commitSha"]]));
    assert_eq!(review["findings"][0]["text"], "worse();");

    // A reviewer saw the old code only, and could only read.
    let log = server.log();
    let saw = |what: Value| log.iter().filter(|entry| entry["seen"] == what).count();
    assert_eq!(saw(json!(["change.diff", "code"])), 9);
    assert_eq!(saw(json!(["change.diff", "findings.json", "fix.diff"])), 4);
    assert_eq!(log.len(), 13);
    for entry in &log {
        let args: Vec<_> = entry["args"].as_array().unwrap().iter().collect();
        for arg in ["Read,Grep,Glob", "--strict-mcp-config", "--permission-mode=dontAsk"] {
            assert!(args.contains(&&json!(arg)), "{arg}: {args:?}");
        }
        assert!(!args.iter().any(|arg| arg.as_str().unwrap().contains("allowedTools")), "{args:?}");
    }
    let left = std::fs::read_dir(server.data.path().join("review-testing")).unwrap().count();
    assert_eq!(left, 0, "the folders are gone");
}

#[tokio::test]
async fn a_stopped_test_keeps_what_is_done_and_goes_on() {
    if !has_node() {
        return eprintln!("skipped: node not found");
    }
    let server = Server::start(true).await;
    server.pick_all().await;
    let app = json!({ "repoId": "app" });
    assert_eq!(server.rpc("GetReviewTest", app.clone()).await, json!({}));
    server.start_test(&["claude-good", "claude-slow"]).await;
    let half = |test: &Value| {
        test["scores"][0]["cleanPullRequests"] == 1 && test["scores"][0]["bugs"] == 2
    };
    server.test_when(half).await;
    let again = server.start_test(&["claude-good"]).await;
    assert_eq!(again["code"], "failed_precondition", "one at a time: {again}");
    let stopped = server.rpc("StopReviewTest", app.clone()).await["test"].take();
    assert_eq!(stopped["state"], "REVIEW_TEST_STATE_STOPPED");
    assert_eq!(stopped["scores"][0]["caughtBugs"], 2);

    let done = server.log().len();
    server.start_test(&["claude-good", "claude-slow"]).await;
    server.rpc("StopReviewTest", app.clone()).await;
    assert_eq!(server.log().len(), done, "what was done is not done again");

    // One that always fails is given up, and is asked again by the next start.
    server.start_test(&["claude-broken"]).await;
    let failed = server.test_when(state_is("STOPPED")).await;
    assert_eq!(failed["scores"][0]["failedReviews"], 3, "{failed}");
    assert!(
        failed["reviews"][0]["error"].as_str().unwrap().contains("error_during_execution"),
        "{failed}"
    );
    let retried = server.start_test(&["claude-broken"]).await;
    assert_eq!(retried["test"]["scores"][0]["failedReviews"], Value::Null, "{retried}");
}

#[tokio::test]
async fn refuses_a_test_it_cannot_run() {
    let server = Server::start(true).await;
    let start = |provider: &'static str| json!({ "repoId": "app", "reviewers": [{ "provider": provider }] });
    let twice =
        json!({ "repoId": "app", "reviewers": [{ "provider": "codex" }, { "provider": "codex" }] });
    let no_bugs = server.rpc("StartReviewTest", start("claude")).await;
    assert!(no_bugs["message"].as_str().unwrap().contains("Pick the past bugs"), "{no_bugs}");
    server.pick_all().await;
    for (body, code) in [
        (json!({ "repoId": "app" }), "invalid_argument"),
        (start("freehand"), "invalid_argument"),
        (twice, "invalid_argument"),
        (start("codex"), "failed_precondition"),
    ] {
        let refused = server.rpc("StartReviewTest", body.clone()).await;
        assert_eq!(refused["code"], code, "{body}: {refused}");
    }
}

#[tokio::test]
async fn rules_learned_from_a_missed_bug_are_tested_on_the_others() {
    if !has_node() {
        return eprintln!("skipped: node not found");
    }
    let server = Server::start(true).await;
    let start = |reviewer: usize| json!({ "repoId": "app", "reviewer": reviewer });
    let untested = server.rpc("StartReviewRuleTest", start(0)).await;
    assert_eq!(untested["code"], "failed_precondition", "{untested}");
    server.pick_all().await;
    server.start_test(&["claude-good", "claude-learns"]).await;
    server.test_when(state_is("DONE")).await;
    for (reviewer, code) in [(0, "failed_precondition"), (2, "invalid_argument")] {
        let refused = server.rpc("StartReviewRuleTest", start(reviewer)).await;
        assert_eq!(refused["code"], code, "{refused}");
    }
    let started = server.rpc("StartReviewRuleTest", start(1)).await;
    assert_eq!(started["ruleTest"]["state"], "REVIEW_TEST_STATE_RUNNING", "{started}");

    let app = json!({ "repoId": "app" });
    let mut latest = Value::Null;
    for _ in 0..600 {
        latest = server.rpc("GetReviewTest", app.clone()).await;
        if state_is("DONE")(&latest["ruleTest"]) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(latest["test"]["state"], "REVIEW_TEST_STATE_DONE", "the other test is as it was");
    let rules = &latest["ruleTest"];
    assert_eq!(numbers(&rules["learnedFrom"]), [(1, 4)], "{rules}");
    assert_eq!(rules["rules"], json!(["Look for bad code."]));
    assert_eq!(
        (&rules["before"]["caughtBugs"], &rules["before"]["bugs"]),
        (&Value::Null, &json!(1))
    );
    assert_eq!(
        (&rules["after"]["caughtBugs"], &rules["after"]["falseAlarms"]),
        (&json!(1), &json!(1))
    );
    assert_eq!((&rules["doneReviews"], &rules["totalReviews"]), (&json!(2), &json!(2)));

    let open = |rules: Value| json!({ "repoId": "app", "rules": rules });
    let none = server.rpc("CreateReviewRulesPullRequest", open(json!([" "]))).await;
    assert_eq!(none["code"], "invalid_argument", "{none}");
    let (url, asked) = github().await;
    // Only this test reads it.
    std::env::set_var("COC_TEST_GITHUB_API", url);
    let data = server.data.path();
    let providers = json!({ "providers": { "github": { "token": "fake-token" } } }).to_string();
    std::fs::write(data.join("providers.json"), providers).unwrap();
    git(data, &["init", "-q", "--bare", "-b", "main", "remote.git"]);
    let remote = data.join("remote.git").to_string_lossy().replace('\\', "/");
    let repo = data.join("app");
    for (key, value) in [
        ("user.name", "T"),
        ("user.email", "t@example.com"),
        (&*format!("url.{remote}.insteadOf"), GITHUB),
    ] {
        git(&repo, &["config", key, value]);
    }
    git(&repo, &["remote", "add", "origin", GITHUB]);
    git(&repo, &["push", "-q", "origin", "main"]);
    let opened = server.rpc("CreateReviewRulesPullRequest", open(json!(["Look for it."]))).await;
    let link = "https://github.com/acme/app/pull/7";
    assert_eq!(opened["ruleTest"]["pullRequestUrl"], link, "{opened}");
    let asked = asked.lock().unwrap().clone();
    assert_eq!((&asked["title"], &asked["base"]), (&json!("Add review rules"), &json!("main")));
    let body = asked["body"].as_str().unwrap();
    assert!(body.contains("pull requests 1.") && body.contains("0 of 1 bugs without"), "{body}");
    assert!(body.contains("in their first wording"), "{body}");
    let pushed = format!("{}:REVIEW.md", asked["head"].as_str().unwrap());
    let mut show = Command::new("git");
    show.current_dir(data.join("remote.git")).args(["show", &pushed]);
    let shown = show.output().unwrap().stdout;
    assert_eq!(String::from_utf8(shown).unwrap(), "# Review rules\n\n- Look for it.\n");

    // The rules belong to the test that they came from.
    server.start_test(&["claude-good"]).await;
    server.test_when(state_is("DONE")).await;
    assert_eq!(server.rpc("GetReviewTest", app).await["ruleTest"], Value::Null);
}
