//! Replays `fixtures/sandboxes/project-threads.json` against the
//! `threads.*` operations of `sandboxes`, and covers the ones it leaves out.
//!
//! The cases are the operations coc asked for while its earlier TypeScript
//! thread code and this one went through the same random threads, sandboxes
//! and report outcomes side by side, with the same rows, links, reports and
//! log lines after every step. Where the rules in `thread_reports` have since
//! fixed what the TypeScript did, the case holds the corrected answer.

use coc_native_core::llm_tools::{Host, HostFuture, ToolError};
use coc_native_core::ralph::json::Js;
use coc_native_core::sandboxes::run_ready;
use regex::{Captures, Regex};
use serde_json::{json, Value};

/// The thread rules read everything from their arguments.
struct NoHost;

impl Host for NoHost {
    fn call<'a>(&'a self, op: &'a str, _: Vec<Js>) -> HostFuture<'a> {
        Box::pin(std::future::ready(Err(ToolError::new(format!("called {op}")))))
    }
}

fn js(value: &Value) -> Js {
    Js::parse(&value.to_string()).unwrap()
}

fn run(op: &str, args: &Js, ctx: &Js) -> Value {
    let result = run_ready(op, args, ctx, &NoHost).expect("answers at once");
    let text = result.expect("no error").stringify();
    text.map_or(Value::Null, |text| serde_json::from_str(&text).unwrap())
}

fn thread(op: &str, args: Value) -> Value {
    run(&format!("threads.{op}"), &js(&args), &js(&json!({ "nowMs": 1_797_000_000_000_i64 })))
}

#[test]
fn operations_match_the_typescript() {
    let text = include_str!("fixtures/sandboxes/project-threads.json");
    let runs = Regex::new(r"<([a-zA-Z])\*(\d+)>").unwrap();
    let text = runs.replace_all(text, |run: &Captures| run[1].repeat(run[2].parse().unwrap()));
    let Some(Js::Arr(cases)) = Js::parse(&text) else { panic!("the fixture is a list") };
    assert!(cases.len() > 400);
    let mut wrong = Vec::new();
    for (index, case) in cases.iter().enumerate() {
        let (op, args) = (case.prop("op").js_string(), case.prop("args"));
        let got = run(&op, &args, &case.prop("ctx"));
        let expected: Value =
            serde_json::from_str(&case.prop("result").stringify().unwrap()).unwrap();
        if got != expected {
            let args = args.stringify().unwrap();
            wrong.push(format!("case {index}: {op} {args:.300}\n  got {got}\n  was {expected}"));
        }
    }
    let first = wrong.iter().take(5).cloned().collect::<Vec<_>>().join("\n");
    assert!(wrong.is_empty(), "{} differ:\n{first}", wrong.len());
}

#[test]
fn work_goes_to_the_folder_with_the_same_repo() {
    let repo = |name: &str, url: &str| json!({ "name": name, "url": url });
    let folders = thread(
        "applyFolders",
        json!({
            "members": ["gone", "a", "b", "c", "d"],
            "workspaces": [
                { "id": "a", "name": "App", "rootPath": "/r/app", "remoteUrl": "git@git.example.test:acme/app.git" },
                { "id": "b", "name": "App again", "rootPath": "/r/app2", "remoteUrl": "https://git.example.test/acme/app" },
                { "id": "c", "name": "No folder", "remoteUrl": "https://git.example.test/acme/docs.git" },
                { "id": "d", "name": "Plain folder", "rootPath": "/r/plain" },
                { "id": "other", "name": "Not a member", "rootPath": "/r/x", "remoteUrl": "https://git.example.test/acme/x.git" },
            ],
            "repos": [
                repo("app", "https://git.example.test/acme/app.git"),
                repo("docs", "https://git.example.test/acme/docs.git"),
                repo("x", "https://git.example.test/acme/x.git"),
                repo("bad", "not a url"),
            ],
        }),
    );
    assert_eq!(folders, json!([["app", { "name": "App", "path": "/r/app" }]]));
}

#[test]
fn a_repo_added_later_gets_the_projects_copy_list() {
    let source = |url: &str, copy: Value, root: Value| {
        thread(
            "copySource",
            json!({
                "url": url,
                "group": { "members": ["a"], "sandboxSetup": { "a": { "copy": copy } } },
                "workspaces": [
                    { "id": "x", "rootPath": "/r/x", "remoteUrl": "https://git.example.test/acme/app.git" },
                    { "id": "a", "rootPath": root, "remoteUrl": "https://git.example.test/acme/app.git" },
                ],
            }),
        )
    };
    let app = "git@git.example.test:acme/app.git";
    let copied = json!({ "from": "/r/app", "patterns": [".env*"] });
    assert_eq!(source(app, json!([".env*"]), json!("/r/app")), copied);
    assert_eq!(source(app, Value::Null, json!("/r/app")), Value::Null);
    assert_eq!(source(app, json!([".env*"]), Value::Null), Value::Null);
    let other = "https://git.example.test/acme/other.git";
    assert_eq!(source(other, json!([".env*"]), json!("/r/app")), Value::Null);
}

#[test]
fn a_result_counts_only_for_the_listed_run() {
    let end = "2026-12-12T10:00:00.000Z";
    let finished = |process: Value, chat: Value, reply: Value| {
        thread("finishedRun", json!({ "process": process, "chat": chat, "reply": reply }))
    };
    let done = json!({ "status": "completed", "endTime": end });
    let reply = json!({ "reply": "Done" });
    assert_eq!(finished(done.clone(), done.clone(), json!("Done")), reply);
    // The same moment written another way, and a run listed without a time.
    let offset = json!({ "status": "completed", "endTime": "2026-12-12T11:00:00+01:00" });
    assert_eq!(finished(done.clone(), offset, json!("Done")), reply);
    assert_eq!(finished(done.clone(), json!({ "status": "completed" }), json!("Done")), reply);
    // Older hosts list only the last activity.
    let active = json!({ "status": "completed", "activityAt": end });
    let event = json!({ "status": "completed", "lastEventAt": end });
    assert_eq!(finished(event, active, json!("Done")), reply);
    // Another run, by status or by time.
    let running = json!({ "status": "running" });
    assert_eq!(finished(running, done.clone(), json!("Done")), Value::Null);
    let later = json!({ "status": "completed", "endTime": "2026-12-12T10:00:01.000Z" });
    assert_eq!(finished(later, done.clone(), json!("Done")), Value::Null);
    assert_eq!(
        finished(json!({ "status": "completed" }), done.clone(), json!("Done")),
        Value::Null
    );
    // A run that failed before any reply still tells why.
    let failed = json!({ "status": "failed", "endTime": end, "error": "No such model" });
    assert_eq!(
        finished(failed.clone(), failed, Value::Null),
        json!({ "reply": "", "error": "No such model" })
    );
    assert_eq!(finished(done.clone(), done, Value::Null), Value::Null);
}

#[test]
fn an_unknown_operation_is_an_error() {
    let result = run_ready("threads.nope", &Js::Undef, &Js::Undef, &NoHost).unwrap();
    assert_eq!(result.unwrap_err().message, "unknown sandbox operation threads.nope");
}
