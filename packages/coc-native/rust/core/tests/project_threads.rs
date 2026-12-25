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

const HOUR: i64 = 3_600_000;

/// A thread stored `age` ms ago whose server has not answered for a sandbox.
fn waiting(age: i64) -> (Value, impl Fn(&str, Value) -> Value) {
    let link = json!({
        "id": "l1", "projectId": "g", "serverId": "devbox", "sandboxId": "", "workspaceId": "",
        "title": "T", "state": "preparing", "createdAt": "2026-12-23T00:00:00.000Z",
        "updatedAt": "2026-12-23T00:00:00.000Z", "ask": { "body": {} },
    });
    let now = 1_797_984_000_000_i64 + age;
    (link, move |op, args| run(&format!("threads.{op}"), &js(&args), &js(&json!({ "nowMs": now }))))
}

#[test]
fn a_thread_is_asked_for_until_its_server_answers() {
    let (link, at) = waiting(5_000);
    let host = |reachable: bool| json!({ "label": "Devbox", "reachable": reachable });
    let advance = |reachable| at("advance", json!({ "link": link, "host": host(reachable) }));
    assert_eq!(advance(true), json!({ "do": "ask" }));
    assert_eq!(advance(false), json!({ "do": "wait" }));

    let silent = at(
        "asked",
        json!({ "link": link, "answer": "silent", "error": "timed out", "label": "Devbox" }),
    );
    assert_eq!(silent["state"], "preparing");
    assert_eq!(silent["error"], "Devbox has not answered yet, asking again (timed out)");
    assert_eq!(silent["ask"], link["ask"]);

    let sandbox =
        json!({ "id": "s1", "workspaceId": "sandbox-s1", "branch": "b", "status": "preparing" });
    let made = at("asked", json!({ "link": silent, "answer": "created", "sandbox": sandbox }));
    assert_eq!((&made["sandboxId"], &made["workspaceId"]), (&json!("s1"), &json!("sandbox-s1")));
    assert_eq!((&made["recordMs"], &made["state"]), (&json!(5_000), &json!("preparing")));
    assert!(made.get("ask").is_none() && made.get("error").is_none());

    let refused =
        at("asked", json!({ "link": link, "answer": "refused", "error": "Sandbox limit" }));
    assert_eq!((&refused["state"], &refused["error"]), (&json!("failed"), &json!("Sandbox limit")));
}

#[test]
fn a_thread_nobody_answered_for_ends_uncertain_not_failed() {
    let (link, at) = waiting(HOUR);
    let host = |reachable: bool| json!({ "label": "Devbox", "reachable": reachable });
    // Back after a long stop: worth one more ask while the server still knows the id.
    let back = at("advance", json!({ "link": link, "host": host(true) }));
    assert_eq!(back, json!({ "do": "ask" }));
    let silent =
        at("asked", json!({ "link": link, "answer": "silent", "error": "x", "label": "Devbox" }));
    assert_eq!(silent["state"], "uncertain");
    assert!(silent.get("ask").is_none());
    let offline = at("advance", json!({ "link": link, "host": host(false) }));
    assert_eq!(offline["link"]["state"], "uncertain");

    let (link, at) = waiting(24 * HOUR);
    let late = at("advance", json!({ "link": link, "host": host(true) }));
    assert_eq!(late["link"]["state"], "uncertain");
    let forgotten = at("advance", json!({ "link": link }));
    assert_eq!(forgotten["link"]["state"], "uncertain");
}

#[test]
fn a_thread_without_a_sandbox_yet_is_not_listed_as_removed() {
    let (link, at) = waiting(5_000);
    let rows = at(
        "rows",
        json!({ "threads": [{ "link": link, "stored": true, "floor": 0 }], "live": true, "read": 1, "host": { "label": "Devbox" } }),
    );
    assert_eq!(rows[0]["row"]["state"], "preparing");
    assert!(rows[0]["row"].get("sandboxStatus").is_none() && rows[0]["row"].get("ask").is_none());
    assert!(rows[0].get("put").is_none());
}

/// A thread whose chat `c1` answered in sandbox `s1`, and a run of it that ended.
fn told_run(end: &str, reply: &str, link: Value) -> (Value, Value) {
    let mut thread = json!({
        "id": "l1", "projectId": "g", "serverId": "devbox", "sandboxId": "s1", "workspaceId": "sandbox-s1",
        "title": "T", "state": "started", "parentProcessId": "orch", "processId": "c1",
        "report": { "state": "watching" },
    });
    for (key, value) in link.as_object().unwrap() {
        thread[key] = value.clone();
    }
    let chat = json!({ "processId": "c1", "status": "completed", "endTime": end });
    let sandbox = json!({ "id": "s1", "status": "ready", "repos": [], "chats": [chat] });
    (
        thread.clone(),
        json!({ "link": thread, "sandbox": sandbox, "result": { "reply": reply }, "label": "Devbox" }),
    )
}

#[test]
fn a_run_its_host_tells_is_held_once_whatever_was_heard_before() {
    let (first, second) = ("2026-12-12T10:01:00.000Z", "2026-12-12T10:02:00.000Z");
    let (_, args) = told_run(first, "One", json!({}));
    let held = thread("runEnded", args);
    let runs = |link: &Value| -> Vec<String> {
        let runs = link["reportPendingRuns"].as_array().cloned().unwrap_or_default();
        runs.iter().map(|run| run["report"]["summary"].as_str().unwrap().to_string()).collect()
    };
    assert_eq!(runs(&held), ["One"]);
    let (_, args) = told_run(second, "Two", held.clone());
    let both = thread("runEnded", args.clone());
    assert_eq!(runs(&both), ["One", "Two"]);
    // Told again while it waits.
    let again = thread("runEnded", told_run(first, "One", both.clone()).1);
    assert_eq!(again, Value::Null);

    // Both handed back, then told again by a host that started again.
    let mut link = both;
    for end in [first, second] {
        let key = format!("run:completed:{end}");
        let offered = thread(
            "offered",
            json!({ "link": link, "key": key, "outcome": { "state": "reported" } }),
        );
        link = offered["put"].clone();
    }
    assert_eq!(runs(&link), [""; 0]);
    for end in [first, second] {
        assert_eq!(thread("runEnded", told_run(end, "x", link.clone()).1), Value::Null);
    }
}

#[test]
fn a_resolved_thread_still_owes_the_runs_from_before() {
    let end = "2026-12-12T10:01:00.000Z";
    let stopped = |at: &str| json!({ "report": { "state": "stopped", "reason": "The thread was resolved." }, "reportResolvedAt": at });
    let held =
        |link: Value| thread("runEnded", told_run(end, "One", link).1)["reportPendingRuns"].clone();
    assert!(held(stopped("2026-12-12T10:05:00.000Z")).is_array());
    assert!(held(stopped("2026-12-12T10:00:00.000Z")).is_null());
    let removed = json!({ "report": { "state": "stopped", "reason": "The sandbox was removed." } });
    assert!(held(removed).is_array());
    // Nobody waits for this thread's results.
    assert!(held(json!({ "report": Value::Null })).is_null());
}

#[test]
fn a_thread_can_start_from_a_branch_of_one_of_the_projects_repos() {
    let start = |url: &str| {
        let args = json!({
            "request": { "mainRepo": { "url": url, "baseRef": "topic" } },
            "content": "Do it",
            "group": {
                "members": ["a"],
                "sandboxSetup": {
                    "a": { "command": "npm ci" }, "repo:github.com/acme/lib": { "command": "make" },
                },
                "remoteRepos": [
                    { "url": "https://github.com/acme/lib" },
                    { "url": "https://github.com/acme/docs", "readOnly": true },
                ],
            },
            "workspaces": [{ "id": "a", "remoteUrl": "git@github.com:acme/app.git" }],
        });
        thread("startRepos", args)
    };
    let app = start("https://github.com/acme/app");
    let own = json!({
        "url": "git@github.com:acme/app.git", "baseRef": "topic", "setupCommand": "npm ci",
    });
    assert_eq!(app["checkout"], json!([own]), "with the project's own setup");
    let lib = start("https://github.com/acme/lib.git");
    let lib = &lib["checkout"][0];
    let own = json!({
        "url": "https://github.com/acme/lib", "baseRef": "topic", "setupCommand": "make",
    });
    assert_eq!(lib, &own, "with its setup, though it has no checkout here");
    for other in ["https://github.com/acme/docs", "https://github.com/acme/none"] {
        assert_eq!(start(other)["refusal"]["status"], 400, "{other}");
    }
}

fn turn(role: &str, at: &str, content: &str) -> Value {
    json!({ "role": role, "content": content, "timestamp": at, "timeline": [] })
}

/// The reply of the run `chat` lists as ended, from `turns` as the chat stores them now.
fn ended_run(process: Value, end: &str, status: &str, turns: Value) -> Value {
    let chat = json!({ "processId": "c1", "status": status, "endTime": end });
    thread("endedRun", json!({ "process": process, "chat": chat, "turns": turns }))
}

#[test]
fn a_runs_reply_is_read_by_when_it_ended_not_by_the_chats_newest_run() {
    let end = "2026-12-25T14:22:00.100Z";
    let done = json!({ "status": "completed", "endTime": end });
    let first = [
        turn("user", "2026-12-25T14:20:00.000Z", "Do it"),
        turn("assistant", "2026-12-25T14:22:00.090Z", "One"),
    ];
    let one = json!({ "reply": "One" });

    // The chat still stands at the run.
    assert_eq!(ended_run(done.clone(), end, "completed", json!(first)), one);

    // A message queued while the run still ran (stored with when it was sent)
    // has started the next run.
    let running = json!({ "status": "running" });
    let mut queued = first.to_vec();
    queued.push(turn("user", "2026-12-25T14:21:30.000Z", "And this"));
    queued.push(json!({ "role": "assistant", "content": "Half", "timestamp": "2026-12-25T14:22:01.000Z", "streaming": true }));
    assert_eq!(ended_run(running.clone(), end, "completed", json!(queued)), one);

    // A message sent right after it ended; the next run failed meanwhile, and
    // its error is not this run's.
    let failed =
        json!({ "status": "failed", "endTime": "2026-12-25T14:22:30.000Z", "error": "Next broke" });
    let mut after = first.to_vec();
    after.push(turn("user", "2026-12-25T14:22:05.000Z", "Next"));
    after.push(turn("assistant", "2026-12-25T14:22:29.000Z", "Error: Next broke"));
    assert_eq!(ended_run(failed, end, "completed", json!(after)), one);
    assert_eq!(ended_run(running.clone(), end, "completed", json!(after[..3])), one);

    // Two quick runs, each with its own reply.
    let second_end = "2026-12-25T14:22:10.100Z";
    let mut two = first.to_vec();
    two.push(turn("user", "2026-12-25T14:22:01.000Z", "Again"));
    two.push(turn("assistant", "2026-12-25T14:22:10.050Z", "Two"));
    let both = json!({ "status": "completed", "endTime": second_end });
    assert_eq!(ended_run(both.clone(), end, "completed", json!(two)), one);
    assert_eq!(ended_run(both, second_end, "completed", json!(two)), json!({ "reply": "Two" }));
    // Only the newest turns: back to the run's reply.
    assert_eq!(ended_run(running.clone(), end, "completed", json!(two[1..])), one);

    // Steering stays in its run.
    let mut steered = vec![first[0].clone()];
    steered.push(json!({ "role": "user", "content": "Also", "timestamp": "2026-12-25T14:21:00.000Z", "steered": true }));
    steered.push(first[1].clone());
    assert_eq!(ended_run(done.clone(), end, "completed", json!(steered)), one);
}

#[test]
fn a_run_without_a_reply_of_its_own_is_not_given_an_earlier_one() {
    let end = "2026-12-25T18:10:00.100Z";
    // The run stored its message but no reply: the reply before is another run's.
    let earlier = [
        turn("user", "2026-12-25T18:00:00.000Z", "First"),
        turn("assistant", "2026-12-25T18:01:00.000Z", "Earlier answer"),
        turn("user", "2026-12-25T18:09:00.000Z", "Second"),
    ];
    let cancelled = json!({ "status": "cancelled", "endTime": end });
    assert_eq!(ended_run(cancelled, end, "cancelled", json!(earlier)), Value::Null);
    // And the next run started since.
    let mut moved = earlier.to_vec();
    moved.push(turn("user", "2026-12-25T18:10:01.000Z", "Third"));
    let running = json!({ "status": "running" });
    assert_eq!(ended_run(running.clone(), end, "completed", json!(moved)), Value::Null);
    assert_eq!(ended_run(running.clone(), end, "failed", json!(moved)), Value::Null);
    // Nothing stored by then.
    assert_eq!(ended_run(running, end, "completed", json!(earlier[2..])), Value::Null);
    // A failed run still tells its error while the chat stands at it.
    let failed = json!({ "status": "failed", "endTime": end, "error": "No such model" });
    assert_eq!(
        ended_run(failed, end, "failed", json!(earlier)),
        json!({ "reply": "", "error": "No such model" })
    );
    // A failed run's own reply carries its error once the next run started.
    let mut stopped = earlier.to_vec();
    stopped.push(json!({ "role": "assistant", "content": "Part", "timestamp": "2026-12-25T18:10:00.050Z", "timeline": [], "interrupted": true, "interruptionReason": "Lost the session" }));
    stopped.push(turn("user", "2026-12-25T18:10:01.000Z", "Third"));
    assert_eq!(
        ended_run(json!({ "status": "running" }), end, "failed", json!(stopped)),
        json!({ "reply": "", "error": "Lost the session" })
    );
}

/// Turns of a thread that replied "One" at `one`, then got the message of
/// the run that ended at 10:03:00.000.
fn before_run(one: &str) -> Vec<Value> {
    vec![
        turn("user", "2026-12-25T10:00:00.000Z", "Do it"),
        turn("assistant", one, "One"),
        turn("user", "2026-12-25T10:02:00.000Z", "Second"),
    ]
}

const ENDED: &str = "2026-12-25T10:03:00.000Z";

fn late(at: &str, content: &str, interrupted: Option<&str>) -> Value {
    let mut reply = turn("assistant", at, content);
    if let Some(reason) = interrupted {
        reply["interrupted"] = json!(true);
        reply["interruptionReason"] = json!(reason);
    }
    reply
}

fn with(mut turns: Vec<Value>, more: &[Value]) -> Value {
    turns.extend_from_slice(more);
    json!(turns)
}

#[test]
fn a_stopped_runs_late_reply_is_its_own_never_the_one_before() {
    let running = json!({ "status": "running" });
    let third = turn("user", "2026-12-25T10:03:00.300Z", "Third");
    let streaming = json!({ "role": "assistant", "content": "", "timestamp": "2026-12-25T10:03:03.000Z", "streaming": true });
    let one = "2026-12-25T10:01:00.000Z";
    for at in ["2026-12-25T10:03:00.002Z", "2026-12-25T10:03:02.500Z"] {
        let stopped = late(at, "Half done", Some("Stopped by the user"));
        let own = json!({ "reply": "" });
        // Stored before the next message, with or without the next run's reply.
        let turns = with(before_run(one), &[stopped.clone(), third.clone()]);
        assert_eq!(ended_run(running.clone(), ENDED, "cancelled", turns), own);
        let turns = with(before_run(one), &[stopped.clone(), third.clone(), streaming.clone()]);
        assert_eq!(ended_run(running.clone(), ENDED, "cancelled", turns), own);
        // Stored after it.
        let turns = with(before_run(one), &[third.clone(), stopped.clone()]);
        assert_eq!(ended_run(running.clone(), ENDED, "cancelled", turns), own);
        // While the chat still stands at the stopped run.
        let stands = json!({ "status": "cancelled", "endTime": ENDED });
        assert_eq!(ended_run(stands, ENDED, "cancelled", with(before_run(one), &[stopped])), own);
    }
}

#[test]
fn a_failed_runs_late_reply_carries_its_error() {
    let running = json!({ "status": "running" });
    let next = turn("user", "2026-12-25T10:03:01.000Z", "Next");
    let one = "2026-12-25T10:01:00.000Z";
    let failed = late("2026-12-25T10:03:00.001Z", "Error: Out of disk space", None);
    assert_eq!(
        ended_run(running.clone(), ENDED, "failed", with(before_run(one), &[failed, next.clone()])),
        json!({ "reply": "Error: Out of disk space" })
    );
    let partial = late("2026-12-25T10:03:00.001Z", "Partial", Some("Lost the session"));
    assert_eq!(
        ended_run(running, ENDED, "failed", with(before_run(one), &[partial, next])),
        json!({ "reply": "", "error": "Lost the session" })
    );
}

#[test]
fn a_completed_runs_late_reply_is_its_own_or_nothing() {
    let running = json!({ "status": "running" });
    let next = turn("user", "2026-12-25T10:03:01.000Z", "Next");
    let two = late("2026-12-25T10:03:00.050Z", "Two", None);
    // "One" came long before this run ended: the late reply is this run's.
    let long_before = "2026-12-25T10:01:00.000Z";
    let turns = with(before_run(long_before), &[two.clone(), next.clone()]);
    assert_eq!(ended_run(running.clone(), ENDED, "completed", turns), json!({ "reply": "Two" }));
    // "One" came just before the end too: either could be this run's.
    let just_before = "2026-12-25T10:02:58.000Z";
    let turns = with(before_run(just_before), &[two.clone(), next.clone()]);
    assert_eq!(ended_run(running.clone(), ENDED, "completed", turns), Value::Null);
    // This run replied in time, and the next two runs started: a quick reply
    // of the next run can't be told from a late one of this run.
    let mine = [
        turn("user", "2026-12-25T10:02:00.000Z", "Second"),
        turn("assistant", "2026-12-25T10:02:59.999Z", "Mine"),
        turn("user", "2026-12-25T10:03:00.500Z", "Third"),
    ];
    let quick = turn("assistant", "2026-12-25T10:03:05.000Z", "Quick");
    let turns = with(mine.to_vec(), &[quick, next.clone()]);
    assert_eq!(ended_run(running.clone(), ENDED, "completed", turns), Value::Null);
    let slow = turn("assistant", "2026-12-25T10:05:00.000Z", "Slow");
    let turns = with(mine.to_vec(), &[slow, next]);
    assert_eq!(ended_run(running, ENDED, "completed", turns), json!({ "reply": "Mine" }));
}

#[test]
fn a_late_reply_not_stored_yet_is_read_again() {
    let one = "2026-12-25T10:01:00.000Z";
    let running = json!({ "status": "running" });
    let next = turn("user", "2026-12-25T10:03:01.000Z", "Next");
    for (status, reply, own) in [
        (
            "cancelled",
            late("2026-12-25T10:03:02.500Z", "Half", Some("Stopped")),
            json!({ "reply": "" }),
        ),
        ("completed", late("2026-12-25T10:03:00.050Z", "Two", None), json!({ "reply": "Two" })),
    ] {
        // The next run started first: nothing yet, then its own reply.
        let unread = with(before_run(one), std::slice::from_ref(&next));
        assert_eq!(ended_run(running.clone(), ENDED, status, unread), Value::Null);
        let read = with(before_run(one), &[next.clone(), reply.clone()]);
        assert_eq!(ended_run(running.clone(), ENDED, status, read), own);
        // The chat still stands at the run: nothing yet, then its own reply.
        let stands = json!({ "status": status, "endTime": ENDED });
        assert_eq!(ended_run(stands.clone(), ENDED, status, json!(before_run(one))), Value::Null);
        let read = with(before_run(one), &[reply]);
        assert_eq!(ended_run(stands, ENDED, status, read), own);
    }
}

#[test]
fn a_reply_read_while_the_next_run_starts_is_read_again() {
    let one = "2026-12-25T10:01:00.000Z";
    let chat = json!({ "processId": "c1", "status": "cancelled", "endTime": ENDED });
    let args = json!({
        "process": { "status": "cancelled", "endTime": ENDED },
        "after": { "status": "running" },
        "chat": chat,
        "turns": with(before_run(one), &[turn("user", "2026-12-25T10:03:01.000Z", "Next")]),
    });
    assert_eq!(thread("endedRun", args), Value::Null);
}

const UNREAD: &str =
    "The thread finished, but its reply couldn't be read. Open the thread to see it.";

#[test]
fn a_run_told_without_its_text_is_read_before_it_is_offered() {
    let (first, second) = ("2026-12-25T20:47:00.000Z", "2026-12-25T20:48:00.000Z");
    let (_, mut args) = told_run(first, "", json!({}));
    args.as_object_mut().unwrap().remove("result");
    let held = thread("runEnded", args);
    let runs = |link: &Value| link["reportPendingRuns"].as_array().cloned().unwrap_or_default();
    assert_eq!(runs(&held)[0]["unread"]["sandbox"]["id"], "s1");
    assert_eq!(thread("firstUnread", json!({ "link": held }))["sandbox"]["id"], "s1");
    // A later run told with its text waits behind it.
    let held = thread("runEnded", told_run(second, "Two", held).1);
    assert_eq!(runs(&held).len(), 2);

    let read =
        thread("unreadRead", json!({ "link": held, "result": { "reply": "One" } }))["put"].clone();
    let after = runs(&read);
    assert_eq!(after.len(), 2);
    assert_eq!(after[0]["report"]["summary"], "One");
    assert_eq!(after[0]["report"]["key"], format!("run:completed:{first}"));
    assert!(after[0].get("unread").is_none() && after[0]["report"].get("reason").is_none());
    assert_eq!(after[1]["report"]["summary"], "Two");
    assert_eq!(thread("firstUnread", json!({ "link": read })), Value::Null);
}

#[test]
fn a_reply_that_cant_be_read_is_said_plainly() {
    let (_, mut args) = told_run("2026-12-25T14:22:00.000Z", "", json!({}));
    args.as_object_mut().unwrap().remove("result");
    let mut link = thread("runEnded", args);
    for _ in 0..2 {
        link = thread("unreadRead", json!({ "link": link }))["put"].clone();
        assert!(thread("firstUnread", json!({ "link": link })).is_object());
    }
    link = thread("unreadRead", json!({ "link": link }))["put"].clone();
    assert_eq!(thread("firstUnread", json!({ "link": link })), Value::Null);
    let report = thread("nextReport", json!({ "link": link }));
    assert_eq!(report["summary"], "");
    assert_eq!(report["reason"], UNREAD);
    assert!(!report.to_string().contains("Could not verify"));
}
