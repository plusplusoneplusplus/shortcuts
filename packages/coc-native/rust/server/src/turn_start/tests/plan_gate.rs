use super::*;
use crate::turn_start::plan_gate::submit_result;

const URL: &str = "https://github.com/acme/app/pull/7";

/// A server whose repo has one commit.
fn server() -> Server {
    let server = Server::new(r#"{"defaultProvider":"claude"}"#);
    git(&server, &["init", "-q"]);
    commit(&server);
    server
}

fn git(server: &Server, args: &[&str]) -> String {
    let run = std::process::Command::new("git")
        .current_dir(server._directory.path())
        .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
        .args(["-c", "commit.gpgsign=false"])
        .args(args)
        .output()
        .unwrap();
    assert!(run.status.success(), "{args:?}: {}", String::from_utf8_lossy(&run.stderr));
    String::from_utf8(run.stdout).unwrap().trim().to_owned()
}

/// Make a commit and answer its name.
fn commit(server: &Server) -> String {
    git(server, &["commit", "-q", "--allow-empty", "-m", "step"]);
    git(server, &["rev-parse", "HEAD"])
}

/// Start a plan whose repo waits for its pull request.
async fn plan(server: &Server) -> String {
    let payload = json!({
        "prompt": "Implement it", "model": "opus", "context": { "files": ["/plans/demo.md"] },
    });
    let config = json!({ "model": "opus", "prGate": { "autoMerge": true, "chainId": "c" } });
    server.start(payload, config).await
}

async fn end(server: &Server, running: &mut Running, end: Value) -> Value {
    running.turn().await;
    server.ask("turn-ended", json!({ "task": running.task, "end": end })).await;
    running.line().await
}

fn done_with(response: &str) -> Value {
    json!({ "outcome": "done", "response": response, "sessionId": "s" })
}

fn gate(server: &Server) -> Option<Value> {
    let gates = server.turns.0.queues.read(Some(1), |queue| {
        queue.tasks.state().gates().get("repo").map(|gate| to_value(&gate.to_record()))
    });
    gates.into_iter().flatten().next()
}

fn queued(server: &Server) -> Vec<Value> {
    let tasks = server.turns.0.queues.read(Some(1), |queue| {
        let waiting = queue.tasks.items().filter(|task| text(task, "status") == "queued");
        waiting.map(to_value).collect::<Vec<_>>()
    });
    tasks.into_iter().flatten().collect()
}

/// Run a plan that makes one commit, and start the task that submits it.
async fn submitting(server: &Server) -> (String, String) {
    let first = plan(server).await;
    let mut running = server.run(&first);
    running.turn().await;
    commit(server);
    server.ask("turn-ended", json!({ "task": first, "end": done_with("Built") })).await;
    assert_eq!(running.line().await["outcome"], "done");
    let queues = &server.turns.0.queues;
    queues.make(1, "markCompleted", &[Js::str(&*first)]).unwrap();
    let submit = queued(server)[0]["id"].as_str().unwrap().to_owned();
    queues.make(1, "markStarted", &[Js::str(&*submit)]).unwrap();
    (first, submit)
}

#[tokio::test]
async fn the_commits_of_a_plan_are_handed_to_the_task_that_submits_them() {
    let server = server();
    let base = git(&server, &["rev-parse", "HEAD"]);
    let task = plan(&server).await;
    let mut running = server.run(&task);
    running.turn().await;
    assert_eq!(gate(&server).unwrap()["baselineSha"], json!(base));
    let commits = [commit(&server), commit(&server)];
    server.ask("turn-ended", json!({ "task": task, "end": done_with("Built") })).await;
    assert_eq!(running.line().await["outcome"], "done");

    let held = json!({
        "chainId": "c", "implementTaskId": task, "baselineSha": base, "endSha": commits[1],
        "commitShas": commits, "implementProcessId": format!("queue_{task}"),
        "outcome": "commits-recorded", "submissionStatus": "pending",
    });
    assert_eq!(gate(&server), Some(held));
    let [submit] = &queued(&server)[..] else { panic!("one task waits") };
    assert_eq!(submit["displayName"], "Submit implementation PR");
    assert_eq!((&submit["repoId"], &submit["priority"]), (&json!("repo"), &json!("normal")));
    let payload = &submit["payload"];
    assert_eq!(
        (&payload["mode"], &payload["model"], &payload["workspaceId"]),
        (&json!("autopilot"), &json!("opus"), &json!("repo"))
    );
    let prompt = payload["prompt"].as_str().unwrap();
    assert!(prompt.contains("Read the implementation plan at: /plans/demo.md"), "{prompt}");
    assert!(prompt.contains(&format!("- {}\n- {}\n", commits[0], commits[1])), "{prompt}");
    let config = &submit["config"];
    assert_eq!((&config["model"], &config["pauseOnFailure"]), (&json!("opus"), &json!(true)));
    let marker = &config["prGate"];
    assert_eq!((&marker["chainId"], &marker["taskKind"]), (&json!("c"), &json!("pr-submit")));
    assert_eq!((&marker["baselineSha"], &marker["commitShas"]), (&json!(base), &json!(commits)));
}

#[tokio::test]
async fn a_plan_without_commits_opens_its_repo_again() {
    let server = server();
    let task = plan(&server).await;
    let line = end(&server, &mut server.run(&task), done_with("Nothing to do")).await;
    assert_eq!(line["outcome"], "done");
    assert_eq!((gate(&server), queued(&server)), (None, vec![]));
}

#[tokio::test]
async fn a_plan_that_fails_keeps_its_repo_waiting() {
    let server = server();
    let task = plan(&server).await;
    let failed = json!({ "outcome": "failed", "message": "no answer" });
    assert_eq!(end(&server, &mut server.run(&task), failed.clone()).await, failed);
    assert!(gate(&server).unwrap().get("endSha").is_none());
    assert_eq!(queued(&server), [] as [Value; 0]);
}

#[tokio::test]
async fn a_plan_whose_commits_cannot_be_read_never_starts_and_keeps_its_message() {
    let server = Server::new("{}");
    let task = plan(&server).await;
    let line = server.run(&task).line().await;
    let message = "Cannot capture the implement-plan baseline HEAD";
    assert_eq!(line, json!({ "outcome": "failed", "message": message }));
    let chat = server.chat(&task);
    assert_eq!((&chat["status"], &chat["error"]), (&json!("failed"), &json!(message)));
    assert_eq!(chat["conversationTurns"][0]["content"], "Implement it");
}

#[tokio::test]
async fn the_plan_shows_the_pull_request_that_was_submitted() {
    let server = server();
    let (first, submit) = submitting(&server).await;
    let said = json!({ "status": "submitted", "prUrl": URL, "prNumber": 7 });
    let reply = format!("PR_SUBMIT_RESULT\n```json\n{said}\n```");
    let line = end(&server, &mut server.run(&submit), done_with(&reply)).await;
    assert_eq!(line["outcome"], "done");
    let held = gate(&server).unwrap();
    assert_eq!(
        (&held["submissionStatus"], &held["prUrl"], &held["prNumber"]),
        (&json!("submitted"), &json!(URL), &json!(7))
    );
    let shown = json!({ "chainId": "c", "prUrl": URL, "prNumber": 7, "prState": "open" });
    assert_eq!(server.chat(&first)["metadata"]["implementationPr"], shown);
}

#[tokio::test]
async fn a_pull_request_that_was_not_submitted_pauses_the_repo() {
    let server = server();
    let (first, submit) = submitting(&server).await;
    let line = end(&server, &mut server.run(&submit), done_with("I could not")).await;
    assert_eq!(line["outcome"], "done");
    let held = gate(&server).unwrap();
    assert_eq!(held["submissionStatus"], "failed");
    let why = "Response does not contain PR_SUBMIT_RESULT marker";
    assert_eq!(held["reason"], why);
    assert!(server.chat(&first)["metadata"].get("implementationPr").is_none());
    let paused =
        server.turns.0.queues.read(Some(1), |queue| queue.tasks.state().is_repo_paused("repo"));
    assert_eq!(paused, [true]);
}

#[test]
fn a_reply_that_is_no_json_says_so() {
    let end = |reply: &str| done(Some(json!({ "response": reply })));
    let said = submit_result(&end("PR_SUBMIT_RESULT\n```json\n{\"status\": }\n```"));
    assert!(said.error.unwrap().starts_with("Malformed JSON: "));
    assert_eq!(submit_result(&done(None)).status, "failed");
}
