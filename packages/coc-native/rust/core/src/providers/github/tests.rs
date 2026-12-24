//! The GitHub adapters against a local fixture server, ported from
//! `packages/coc-git-providers/test/github/`.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::thread;

use serde_json::{json, Value};

use super::*;
use crate::providers::error::ProviderError;
use crate::providers::service::{PullRequestsService, WorkItemsService};
use crate::providers::types::*;
use crate::providers::CancellationToken;

pub(crate) struct Req {
    method: String,
    path: String,
    body: String,
}

impl Req {
    pub(crate) fn route(&self) -> String {
        format!("{} {}", self.method, self.path.split('?').next().unwrap().replace("%2F", "/"))
    }

    pub(crate) fn body_json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or(Value::Null)
    }
}

pub(crate) type Reply = (u16, &'static str, String);
pub(crate) type Log = Arc<Mutex<Vec<Req>>>;

pub(crate) fn ok(body: Value) -> Reply {
    (200, "application/json; charset=utf-8", body.to_string())
}

pub(crate) fn status(code: u16, message: &str) -> Reply {
    (code, "application/json; charset=utf-8", json!({ "message": message }).to_string())
}

/// A one-request-per-connection HTTP/1.1 server answering through `handler`.
pub(crate) fn serve(handler: impl Fn(&Req) -> Reply + Send + Sync + 'static) -> (String, Log) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let log: Log = Arc::new(Mutex::new(Vec::new()));
    let handler = Arc::new(handler);
    let sink = Arc::clone(&log);
    thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(stream) = stream else { break };
            let handler = Arc::clone(&handler);
            let sink = Arc::clone(&sink);
            thread::spawn(move || {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let mut parts = line.split_whitespace();
                let (method, path) =
                    (parts.next().unwrap().to_string(), parts.next().unwrap().to_string());
                let mut length = 0;
                loop {
                    let mut header = String::new();
                    reader.read_line(&mut header).unwrap();
                    let header = header.trim_end();
                    if header.is_empty() {
                        break;
                    }
                    let (name, value) = header.split_once(':').unwrap();
                    if name.eq_ignore_ascii_case("content-length") {
                        length = value.trim().parse().unwrap();
                    }
                }
                let mut body = vec![0; length];
                reader.read_exact(&mut body).unwrap();
                let req = Req { method, path, body: String::from_utf8(body).unwrap() };
                let (code, content_type, body) = handler(&req);
                sink.lock().unwrap().push(req);
                let response = format!(
                    "HTTP/1.1 {code} X\r\nconnection: close\r\ncontent-type: {content_type}\r\ncontent-length: {}\r\n\r\n{body}",
                    body.len()
                );
                let mut stream = stream;
                stream.write_all(response.as_bytes()).unwrap();
            });
        }
    });
    (base, log)
}

fn config(base: &str) -> GitHubConfig {
    GitHubConfig {
        token: "ghp_test".to_string(),
        owner: "o".to_string(),
        repo: "r".to_string(),
        base_url: Some(base.to_string()),
    }
}

fn prs(base: &str) -> GitHubPullRequests {
    GitHubPullRequests::new(config(base)).unwrap()
}

fn paths(log: &Log) -> Vec<String> {
    log.lock().unwrap().iter().map(|r| format!("{} {}", r.method, r.path)).collect()
}

fn count(log: &Log, route: &str) -> usize {
    log.lock().unwrap().iter().filter(|r| r.route() == route).count()
}

fn user(id: i64, login: &str) -> Value {
    json!({ "id": id, "login": login, "avatar_url": format!("https://a/{login}") })
}

fn pr_json() -> Value {
    json!({
        "id": 9001, "number": 7, "title": "Add feature", "body": null, "user": user(1, "alice"),
        "head": { "ref": "feat", "sha": "headsha" }, "base": { "ref": "main", "sha": "basesha" },
        "state": "open", "draft": false, "created_at": "2024-01-02T03:04:05Z",
        "updated_at": "2024-01-03T03:04:05Z", "merged_at": null, "closed_at": null,
        "html_url": "https://github.com/o/r/pull/7", "labels": [{ "id": 1, "name": "bug", "color": "f00" }],
        "node_id": "PR_node",
    })
}

fn comment_json(id: i64, extra: Value) -> Value {
    let mut c = json!({
        "id": id, "user": user(1, "alice"), "body": format!("c{id}"),
        "created_at": "2024-01-01T00:00:00Z", "updated_at": "2024-01-01T00:00:00Z",
        "html_url": format!("https://github.com/o/r/pull/7#discussion_r{id}"),
        "path": "src/a.ts", "line": 3, "side": "RIGHT",
    });
    if let (Some(c), Some(extra)) = (c.as_object_mut(), extra.as_object()) {
        c.extend(extra.clone());
    }
    c
}

// ── pull requests ────────────────────────────────────────────

#[tokio::test]
async fn maps_a_pull_request_and_passes_criteria() {
    let (base, log) = serve(|_| {
        let mut merged = pr_json();
        merged["state"] = json!("closed");
        merged["merged_at"] = json!("2024-02-01T00:00:00Z");
        let mut draft = pr_json();
        draft["draft"] = json!(true);
        ok(json!([pr_json(), merged, draft]))
    });
    let criteria = SearchCriteria {
        status: Some("merged".into()),
        source_branch: Some("feat".into()),
        target_branch: Some("main".into()),
        top: Some(20),
        skip: Some(40),
        ..SearchCriteria::default()
    };
    let list = prs(&base).list_pull_requests("o/r", Some(&criteria)).await.unwrap();
    assert_eq!(
        paths(&log),
        ["GET /repos/o/r/pulls?state=closed&head=o%3Afeat&base=main&per_page=20&page=3"]
    );
    let first = &list[0];
    assert_eq!(first.id, Id::Num(9001));
    assert_eq!(first.description, "");
    assert_eq!(first.author.login.as_deref(), Some("alice"));
    assert_eq!(first.created_at, "2024-01-02T03:04:05.000Z");
    assert_eq!(first.repository_id, "o/r");
    assert_eq!(first.labels, ["bug"]);
    assert_eq!(first.head_sha.as_deref(), Some("headsha"));
    assert_eq!(first.mergeability.as_ref().unwrap().state, "unknown");
    assert_eq!(first.auto_merge.as_ref().unwrap().state, "not-enabled");
    assert_eq!(first.raw.as_ref().unwrap()["node_id"], "PR_node");
    assert_eq!((list[1].status.as_str(), list[1].merged_at.is_some()), ("merged", true));
    assert_eq!(list[2].status, "draft");
}

#[tokio::test]
async fn list_defaults_and_clamps() {
    let (base, log) = serve(|_| ok(json!([])));
    let service = prs(&base);
    service.list_pull_requests("o/r", None).await.unwrap();
    let c = SearchCriteria { top: Some(500), ..SearchCriteria::default() };
    service.list_pull_requests("o/r", Some(&c)).await.unwrap();
    assert_eq!(
        paths(&log),
        [
            "GET /repos/o/r/pulls?state=open&per_page=30",
            "GET /repos/o/r/pulls?state=open&per_page=100"
        ]
    );
}

#[tokio::test]
async fn author_search_and_fallback() {
    let (base, log) = serve(|req| {
        if req.path.starts_with("/search/issues") {
            return ok(json!({ "items": [{
                "id": 5, "number": 5, "title": "T", "body": "B", "user": user(1, "alice"), "state": "closed",
                "created_at": "2024-01-01T00:00:00Z", "updated_at": "2024-01-02T00:00:00Z",
                "closed_at": "2024-01-02T00:00:00Z", "html_url": "u", "labels": [],
                "pull_request": { "merged_at": "2024-01-02T00:00:00Z" },
            }] }));
        }
        ok(json!([pr_json()]))
    });
    let c = SearchCriteria {
        author_id: Some("alice".into()),
        status: Some("closed".into()),
        ..Default::default()
    };
    let list = prs(&base).list_pull_requests("o/r", Some(&c)).await.unwrap();
    assert_eq!(
        paths(&log),
        ["GET /search/issues?q=is%3Apr%20is%3Aclosed%20repo%3Ao%2Fr%20author%3Aalice&sort=updated&order=desc&per_page=30"]
    );
    assert_eq!((list[0].status.as_str(), list[0].source_branch.as_str()), ("merged", ""));
    assert!(list[0].raw.is_none());

    let (base, log) = serve(|req| {
        if req.path.starts_with("/search/issues") {
            return status(422, "Validation Failed");
        }
        ok(json!([pr_json()]))
    });
    let service = prs(&base);
    let c = SearchCriteria { author_id: Some("1".into()), ..Default::default() };
    assert_eq!(service.list_pull_requests("o/r", Some(&c)).await.unwrap().len(), 1);
    assert_eq!(paths(&log)[1], "GET /repos/o/r/pulls?state=open&per_page=100");
    let c = SearchCriteria { author_id: Some("2".into()), ..Default::default() };
    assert!(service.list_pull_requests("o/r", Some(&c)).await.unwrap().is_empty());
}

#[tokio::test]
async fn auto_merge_mapping_follows_mergeability() {
    let armed = |extra: Value| {
        let mut pr = pr_json();
        pr["auto_merge"] = json!({ "enabled_by": user(2, "bob"), "merge_method": "squash" });
        pr.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        map_github_auto_merge(&pr)
    };
    let clean = armed(json!({ "mergeable": true, "mergeable_state": "clean" }));
    assert_eq!((clean.state.as_str(), clean.merge_method.as_deref()), ("armed", Some("squash")));
    assert_eq!(clean.enabled_by.unwrap().login.as_deref(), Some("bob"));
    let blocked = |extra: Value| armed(extra).blocked_reason;
    assert_eq!(blocked(json!({ "mergeable": false })).as_deref(), Some("conflicts"));
    assert_eq!(blocked(json!({ "mergeable_state": "dirty" })).as_deref(), Some("conflicts"));
    assert_eq!(blocked(json!({ "mergeable_state": "blocked" })).as_deref(), Some("pending-review"));
    assert_eq!(
        blocked(json!({ "mergeable_state": "unstable" })).as_deref(),
        Some("failing-checks")
    );
    assert_eq!(blocked(json!({ "mergeable_state": "behind" })), None);
    let mut pr = pr_json();
    pr["auto_merge"] = json!({ "merge_method": "octopus" });
    assert_eq!(map_github_auto_merge(&pr).merge_method, None);
    pr["auto_merge"] = Value::Null;
    assert!(!map_github_auto_merge(&pr).enabled);
}

#[tokio::test]
async fn get_create_update_pull_request() {
    let (base, log) = serve(|_| {
        let mut pr = pr_json();
        pr["mergeable"] = json!(false);
        ok(pr)
    });
    let service = prs(&base);
    let got = service.get_pull_request("o/r", &Id::Str("7".into()), false).await.unwrap();
    assert_eq!(got.mergeability.unwrap().state, "conflicting");
    service
        .create_pull_request(
            "o/r",
            &CreatePullRequestInput {
                title: "T".into(),
                description: None,
                source_branch: "feat".into(),
                target_branch: "main".into(),
                is_draft: Some(true),
                reviewer_ids: None,
                labels: None,
            },
        )
        .await
        .unwrap();
    service
        .update_pull_request(
            "o/r",
            &Id::Num(7),
            &UpdatePullRequestInput { title: Some("New".into()), ..Default::default() },
        )
        .await
        .unwrap();
    let retarget =
        UpdatePullRequestInput { target_branch: Some("feat/below".into()), ..Default::default() };
    service.update_pull_request("o/r", &Id::Num(7), &retarget).await.unwrap();
    let log = log.lock().unwrap();
    assert_eq!(log[0].route(), "GET /repos/o/r/pulls/7");
    assert_eq!(log[1].body, r#"{"title":"T","head":"feat","base":"main","draft":true}"#);
    assert_eq!(
        (log[2].route().as_str(), log[2].body.as_str()),
        ("PATCH /repos/o/r/pulls/7", r#"{"title":"New"}"#)
    );
    assert_eq!(
        (log[3].route().as_str(), log[3].body.as_str()),
        ("PATCH /repos/o/r/pulls/7", r#"{"base":"feat/below"}"#)
    );
}

#[tokio::test]
async fn reads_file_bytes_through_content_and_blob_api() {
    let (base, log) = serve(|req| match req.route().as_str() {
        "GET /repos/o/r/contents/src/a.txt" => ok(
            json!({ "type": "file", "encoding": "base64", "content": "aGVs\nbG8=\n", "size": 5, "sha": "s" }),
        ),
        "GET /repos/o/r/contents/big.bin" => ok(
            json!({ "type": "file", "encoding": "none", "content": "", "size": 2000000, "sha": "blobsha" }),
        ),
        "GET /repos/o/r/git/blobs/blobsha" => {
            ok(json!({ "content": "AAEC", "encoding": "base64" }))
        }
        "GET /repos/o/r/contents/dir" => ok(json!([{ "type": "file" }])),
        _ => status(404, "Not Found"),
    });
    let service = prs(&base);
    assert_eq!(service.get_file_bytes("o/r", "/src/a.txt", "abc").await.unwrap(), b"hello");
    assert_eq!(service.get_file_bytes("o/r", "big.bin", "abc").await.unwrap(), vec![0, 1, 2]);
    let err = service.get_file_bytes("o/r", "dir", "abc").await.unwrap_err();
    assert_eq!(err.message(), "dir is not a file at abc");
    assert_eq!(paths(&log)[0], "GET /repos/o/r/contents/src%2Fa.txt?ref=abc");
}

#[tokio::test]
async fn reviewers_read_every_page_and_honour_cancellation() {
    let (base, log) = serve(|req| {
        let page = if req.path.contains("&page=1") {
            (0..100)
                .map(|i| json!({ "id": i, "user": user(i, "u"), "state": "APPROVED" }))
                .collect()
        } else {
            vec![json!({ "id": 100, "user": user(100, "z"), "state": "CHANGES_REQUESTED" })]
        };
        ok(Value::Array(page))
    });
    let service = prs(&base);
    let reviewers = service.get_reviewers("o/r", &Id::Num(7), None).await.unwrap();
    assert_eq!(reviewers.len(), 101);
    assert_eq!(
        (reviewers[0].vote.as_str(), reviewers[100].vote.as_str()),
        ("approved", "rejected")
    );
    assert!(!reviewers[0].is_required);
    let token = CancellationToken::new();
    token.cancel();
    let before = log.lock().unwrap().len();
    let err = service.get_reviewers("o/r", &Id::Num(7), Some(&token)).await.unwrap_err();
    assert_eq!(err, ProviderError::Aborted);
    assert_eq!(log.lock().unwrap().len(), before);
}

#[tokio::test]
async fn add_reviewers_requests_then_reads() {
    let (base, log) = serve(|req| match req.method.as_str() {
        "POST" => ok(json!({})),
        _ => ok(json!([{ "id": 1, "user": user(2, "bob"), "state": "COMMENTED" }])),
    });
    let out = prs(&base).add_reviewers("o/r", &Id::Num(7), &["bob".into()]).await.unwrap();
    assert_eq!(out[0].vote, "no-vote");
    let log = log.lock().unwrap();
    assert_eq!(log[0].route(), "POST /repos/o/r/pulls/7/requested_reviewers");
    assert_eq!(log[0].body, r#"{"reviewers":["bob"]}"#);
}

#[tokio::test]
async fn diff_and_commits() {
    let (base, log) = serve(|req| {
        if req.path.ends_with("/commits?per_page=100") {
            return ok(json!([
                { "sha": "abcdef0123", "html_url": "u", "commit": { "message": "Subject\n\nbody",
                  "author": { "name": "Al", "email": "al@x", "date": "2024-01-01T00:00:00Z" },
                  "committer": { "name": "Cm", "date": "bad" } }, "author": user(1, "alice"), "committer": null },
            ]));
        }
        (200, "application/vnd.github.diff; charset=utf-8", "diff --git a b\n".to_string())
    });
    let service = prs(&base);
    assert_eq!(service.get_diff("o/r", &Id::Num(7)).await.unwrap(), "diff --git a b\n");
    let commits = service.get_commits("o/r", &Id::Num(7)).await.unwrap();
    let c = &commits[0];
    assert_eq!((c.short_id.as_str(), c.subject.as_str()), ("abcdef0", "Subject"));
    assert_eq!(c.author.display_name, "alice");
    assert_eq!(c.author.login, None);
    let committer = c.committer.as_ref().unwrap();
    assert_eq!((committer.id.as_str(), committer.display_name.as_str()), ("", "Cm"));
    assert_eq!(c.committed_at.as_deref(), Some("1970-01-01T00:00:00.000Z"));
    assert_eq!(c.authored_at, "2024-01-01T00:00:00.000Z");
    assert!(log.lock().unwrap()[0].body.is_empty());
}

#[tokio::test]
async fn pull_requests_for_commit_newest_first() {
    let (base, log) = serve(|req| match req.route().as_str() {
        "GET /repos/o/r/commits/abc/pulls" => {
            let mut older = pr_json();
            older["number"] = json!(3);
            older["created_at"] = json!("2023-01-01T00:00:00Z");
            ok(json!([older, pr_json()]))
        }
        _ => status(404, "Not Found"),
    });
    let service = prs(&base);
    assert!(service.capabilities().list_pull_requests_for_commit);
    let list = service.list_pull_requests_for_commit("o/r", "abc").await.unwrap();
    assert_eq!(list.iter().map(|p| p.number).collect::<Vec<_>>(), vec![7, 3]);
    assert!(log.lock().unwrap()[0].path.contains("per_page=100"));

    let (base, _) = serve(|_| status(422, "No commit found for SHA: nope"));
    assert!(prs(&base).list_pull_requests_for_commit("o/r", "nope").await.is_err());
}

fn checks_server(runs: Option<Value>, statuses: Option<Value>) -> (String, Log) {
    serve(move |req| match req.route().as_str() {
        "GET /repos/o/r/pulls/7" => ok(pr_json()),
        "GET /repos/o/r/commits/headsha/check-runs" => {
            runs.clone().map_or_else(|| status(403, "nope"), ok)
        }
        "GET /repos/o/r/commits/headsha/status" => {
            statuses.clone().map_or_else(|| status(500, "boom"), ok)
        }
        _ => status(404, "Not Found"),
    })
}

#[tokio::test]
async fn checks_map_runs_and_statuses() {
    let runs = json!({ "check_runs": [
        { "id": 11, "name": "build", "status": "completed", "conclusion": "timed_out",
          "started_at": "2024-01-01T00:00:00Z", "completed_at": "2024-01-01T00:01:00Z",
          "html_url": "https://h", "details_url": "https://d", "output": { "summary": "S", "title": "T" },
          "app": { "slug": "actions", "name": "GitHub Actions" } },
        { "id": 12, "name": "queued", "status": "queued", "conclusion": null },
        { "id": 13, "name": "act", "status": "completed", "conclusion": "action_required" },
    ] });
    let statuses = json!({ "statuses": [
        { "id": 21, "state": "error", "context": "ci/x", "description": null, "target_url": "t",
          "created_at": "2024-01-01T00:00:10Z", "updated_at": "2024-01-01T00:00:05Z" },
    ] });
    let (base, log) = checks_server(Some(runs), Some(statuses));
    let checks = prs(&base).get_checks("o/r", &Id::Num(7), None, None).await.unwrap();
    assert_eq!(count(&log, "GET /repos/o/r/pulls/7"), 1);
    let summary: Vec<_> = checks.iter().map(|c| (c.id.as_str(), c.status.as_str())).collect();
    assert_eq!(
        summary,
        [
            ("check-11", "failure"),
            ("check-12", "pending"),
            ("check-13", "warning"),
            ("status-21", "failure")
        ]
    );
    assert_eq!(checks[0].group.as_deref(), Some("GitHub Actions"));
    assert_eq!(checks[0].description.as_deref(), Some("S"));
    assert_eq!(checks[0].details_url.as_deref(), Some("https://h"));
    assert_eq!(checks[0].duration_ms, Some(60_000));
    assert_eq!(checks[3].duration_ms, Some(0));
    assert_eq!(checks[3].source, "status");
}

#[tokio::test]
async fn checks_are_best_effort_unless_pinned() {
    let statuses = json!({ "statuses": [{ "id": 1, "state": "success", "context": "c" }] });
    let (base, log) = checks_server(None, Some(statuses.clone()));
    let service = prs(&base);
    let checks = service.get_checks("o/r", &Id::Num(7), None, None).await.unwrap();
    assert_eq!(checks.len(), 1);
    let err = service.get_checks("o/r", &Id::Num(7), Some("headsha"), None).await.unwrap_err();
    assert_eq!(err.status(), Some(403));
    // A pinned head needs no pull request read.
    assert_eq!(count(&log, "GET /repos/o/r/pulls/7"), 1);

    let (base, _) = checks_server(Some(json!({ "check_runs": [] })), None);
    assert!(prs(&base).get_checks("o/r", &Id::Num(7), None, None).await.unwrap().is_empty());

    let token = CancellationToken::new();
    token.cancel();
    let (base, _) = checks_server(None, None);
    let err =
        prs(&base).get_checks("o/r", &Id::Num(7), Some("headsha"), Some(&token)).await.unwrap_err();
    assert_eq!(err, ProviderError::Aborted);
}

#[tokio::test]
async fn no_head_sha_means_no_checks() {
    let (base, log) = serve(|_| ok(json!({ "head": { "sha": "" } })));
    assert!(prs(&base).get_checks("o/r", &Id::Num(7), None, None).await.unwrap().is_empty());
    assert_eq!(log.lock().unwrap().len(), 1);
}

// ── auto-merge ───────────────────────────────────────────────

fn graphql_server(reply: Value) -> (String, Log) {
    serve(move |req| match req.route().as_str() {
        "GET /repos/o/r/pulls/7" => ok(pr_json()),
        "POST /graphql" => ok(reply.clone()),
        _ => status(404, "Not Found"),
    })
}

#[tokio::test]
async fn enables_auto_merge_through_graphql() {
    let (base, log) =
        graphql_server(json!({ "data": { "enablePullRequestAutoMerge": { "pullRequest": {
        "id": "x", "autoMergeRequest": { "enabledAt": "t", "mergeMethod": "REBASE" } } } } }));
    let service = prs(&base);
    service.set_auto_merge("o/r", &Id::Num(7), true, Some("rebase")).await.unwrap();
    service.set_auto_merge("o/r", &Id::Num(7), true, None).await.unwrap();
    let log = log.lock().unwrap();
    let vars = log[1].body_json()["variables"].clone();
    assert_eq!(vars, json!({ "id": "PR_node", "m": "REBASE" }));
    assert!(log[1].body_json()["query"].as_str().unwrap().contains("enablePullRequestAutoMerge"));
    assert_eq!(log[3].body_json()["variables"]["m"], "SQUASH");
}

#[tokio::test]
async fn disables_auto_merge() {
    let (base, log) = graphql_server(
        json!({ "data": { "disablePullRequestAutoMerge": { "pullRequest": { "id": "x" } } } }),
    );
    prs(&base).set_auto_merge("o/r", &Id::Num(7), false, None).await.unwrap();
    let body = log.lock().unwrap()[1].body_json();
    assert!(body["query"].as_str().unwrap().contains("disablePullRequestAutoMerge"));
    assert_eq!(body["variables"], json!({ "id": "PR_node" }));
}

#[tokio::test]
async fn auto_merge_refusals_are_classified() {
    let (base, _) = graphql_server(json!({ "data": null, "errors": [
        { "type": "UNPROCESSABLE", "message": "Pull request is in clean status" }] }));
    let err = prs(&base).set_auto_merge("o/r", &Id::Num(7), true, None).await.unwrap_err();
    assert_eq!(
        err,
        ProviderError::auto_merge_refused("Pull request is in clean status", "clean", true)
    );

    let (base, _) = graphql_server(
        json!({ "data": { "enablePullRequestAutoMerge": { "pullRequest": { "id": "x", "autoMergeRequest": null } } } }),
    );
    let err = prs(&base).set_auto_merge("o/r", &Id::Num(7), true, None).await.unwrap_err();
    assert_eq!(
        err,
        ProviderError::auto_merge_refused(
            "GitHub accepted the auto-merge request, but the pull request shows no auto-merge.",
            "not-enabled",
            true
        )
    );

    let (base, _) =
        serve(|req| if req.method == "POST" { status(502, "Bad Gateway") } else { ok(pr_json()) });
    let err = prs(&base).set_auto_merge("o/r", &Id::Num(7), true, None).await.unwrap_err();
    assert_eq!(err.status(), Some(502));
}

#[test]
fn classifies_refusal_messages() {
    let reason = |m: &str| match classify_auto_merge_refusal(m) {
        ProviderError::AutoMergeRefused { reason, transient, .. } => (reason, transient),
        other => panic!("{other:?}"),
    };
    let r = |s: &str, t: bool| (s.to_string(), t);
    assert_eq!(reason("Pull request Pull request is in clean status"), r("clean", true));
    assert_eq!(reason("Pull request is in unknown status"), r("not-ready", true));
    assert_eq!(reason("mergeability is being computed"), r("not-ready", true));
    assert_eq!(
        reason("Pull request Auto merge is not allowed for this repository"),
        r("not-allowed", false)
    );
    assert_eq!(reason("Pull request is in draft state"), r("draft", false));
    assert_eq!(reason("Merge method squash merging is not allowed"), r("merge-method", false));
    assert_eq!(reason("Resource not accessible: must have write access"), r("permission", false));
    assert_eq!(reason("???"), r("other", false));
    assert_eq!(classify_auto_merge_refusal("  ").message(), "GitHub refused to enable auto-merge");
}

// ── review writes ────────────────────────────────────────────

#[tokio::test]
async fn submits_a_review_with_line_comments() {
    let (base, log) = serve(|_| ok(json!({ "id": 55, "html_url": "https://r/55" })));
    let service = prs(&base);
    let review = service
        .submit_review(
            "o/r",
            &Id::Num(7),
            &SubmitReviewInput {
                event: "request-changes".into(),
                body: Some("Please fix".into()),
                comments: Some(vec![
                    NewReviewComment {
                        position: ReviewCommentPosition {
                            file_path: "/src/a.ts".into(),
                            end_line: 4,
                            start_line: None,
                            side: None,
                        },
                        body: "one".into(),
                    },
                    NewReviewComment {
                        position: ReviewCommentPosition {
                            file_path: "src/b.ts".into(),
                            end_line: 5,
                            start_line: Some(2),
                            side: Some("left".into()),
                        },
                        body: "range".into(),
                    },
                ]),
            },
        )
        .await
        .unwrap();
    assert_eq!(review, SubmittedReview { id: "55".into(), url: Some("https://r/55".into()) });
    service
        .submit_review(
            "o/r",
            &Id::Num(7),
            &SubmitReviewInput { event: "approve".into(), body: None, comments: None },
        )
        .await
        .unwrap();
    let log = log.lock().unwrap();
    assert_eq!(log[0].route(), "POST /repos/o/r/pulls/7/reviews");
    assert_eq!(
        log[0].body,
        r#"{"event":"REQUEST_CHANGES","body":"Please fix","comments":[{"path":"src/a.ts","line":4,"side":"RIGHT","body":"one"},{"path":"src/b.ts","line":5,"side":"LEFT","start_line":2,"start_side":"LEFT","body":"range"}]}"#
    );
    assert_eq!(log[1].body, r#"{"event":"APPROVE"}"#);
}

#[tokio::test]
async fn refuses_reviews_github_cannot_take() {
    let (base, log) = serve(|_| ok(json!({})));
    let service = prs(&base);
    let submit = |event: &str, body: Option<&str>| SubmitReviewInput {
        event: event.into(),
        body: body.map(str::to_string),
        comments: None,
    };
    let err = service
        .submit_review("o/r", &Id::Num(7), &submit("request-changes", Some("  ")))
        .await
        .unwrap_err();
    assert_eq!(err, ProviderError::precondition("GitHub needs a review body to request changes"));
    let err = service.submit_review("o/r", &Id::Num(7), &submit("reject", None)).await.unwrap_err();
    assert_eq!(
        err,
        ProviderError::precondition(
            "GitHub has no \"reject\" review; use approve, request changes or comment"
        )
    );
    assert!(log.lock().unwrap().is_empty());
}

#[tokio::test]
async fn creates_line_and_general_threads() {
    let (base, log) = serve(|req| match req.route().as_str() {
        "GET /repos/o/r/pulls/7" => ok(pr_json()),
        "POST /repos/o/r/pulls/7/comments" => ok(comment_json(31, json!({}))),
        "POST /repos/o/r/issues/7/comments" => ok(comment_json(32, json!({}))),
        _ => status(404, "Not Found"),
    });
    let service = prs(&base);
    let line = service
        .create_review_thread(
            "o/r",
            &Id::Num(7),
            &CreateReviewThreadInput {
                body: "hi".into(),
                position: Some(ReviewCommentPosition {
                    file_path: "/a.ts".into(),
                    end_line: 3,
                    start_line: None,
                    side: None,
                }),
            },
        )
        .await
        .unwrap();
    assert_eq!(line.id, Id::Num(31));
    assert_eq!(line.kind.as_deref(), Some("discussion"));
    assert_eq!(line.thread_context.unwrap().side.as_deref(), Some("right"));
    let general = service
        .create_review_thread(
            "o/r",
            &Id::Num(7),
            &CreateReviewThreadInput { body: "x".into(), position: None },
        )
        .await
        .unwrap();
    assert_eq!((general.id, general.can_reply), (Id::Str("comment-32".into()), Some(false)));
    let log = log.lock().unwrap();
    assert_eq!(
        log[1].body,
        r#"{"commit_id":"headsha","body":"hi","path":"a.ts","line":3,"side":"RIGHT"}"#
    );
}

#[tokio::test]
async fn replies_to_the_thread_root() {
    let (base, log) = serve(|_| ok(comment_json(41, json!({}))));
    let service = prs(&base);
    let reply = service.reply_to_thread("o/r", &Id::Num(7), "30", "thanks").await.unwrap();
    assert_eq!(reply.id, Id::Num(41));
    assert_eq!(paths(&log), ["POST /repos/o/r/pulls/7/comments/30/replies"]);
    let err = service.reply_to_thread("o/r", &Id::Num(7), "review-9", "x").await.unwrap_err();
    assert!(matches!(err, ProviderError::Precondition { .. }));
    assert_eq!(
        err.message(),
        "GitHub can't reply to this comment: only line comment threads have replies and a resolved state"
    );
}

fn threads_server() -> (String, Log) {
    serve(|req| match req.route().as_str() {
        "GET /repos/o/r/pulls/7/comments" => ok(json!([
            comment_json(10, json!({ "created_at": "2024-01-01T00:00:10Z" })),
            comment_json(11, json!({ "in_reply_to_id": 10, "created_at": "2024-01-01T00:00:20Z" })),
            comment_json(
                12,
                json!({ "created_at": "2024-01-01T00:00:05Z", "line": null, "original_line": 8, "side": "LEFT" })
            ),
        ])),
        "GET /repos/o/r/pulls/7/reviews" => ok(json!([
            { "id": 90, "user": user(2, "bob"), "state": "APPROVED", "body": "LGTM", "submitted_at": "2024-01-01T00:00:01Z", "html_url": "rv" },
            { "id": 91, "user": user(2, "bob"), "state": "COMMENTED", "body": "  " },
            { "id": 92, "user": user(2, "bob"), "state": "PENDING", "body": "draft" },
        ])),
        "GET /repos/o/r/issues/7/comments" => ok(json!([
            { "id": 70, "user": user(3, "cy"), "body": "hello", "created_at": "2024-01-01T00:00:30Z", "updated_at": "2024-01-01T00:00:30Z", "html_url": "ic" },
        ])),
        "POST /graphql" => {
            let vars = req.body_json()["variables"].clone();
            if vars["after"].is_null() {
                ok(json!({ "data": { "repository": { "pullRequest": { "reviewThreads": {
                    "pageInfo": { "hasNextPage": true, "endCursor": "c1" },
                    "nodes": [{ "id": "T10", "isResolved": true, "comments": { "nodes": [{ "databaseId": 10 }] } }] } } } } }))
            } else {
                ok(json!({ "data": { "repository": { "pullRequest": { "reviewThreads": {
                    "pageInfo": { "hasNextPage": false, "endCursor": null },
                    "nodes": [{ "id": "T12", "isResolved": false, "comments": { "nodes": [{ "databaseId": 12 }] } }] } } } } }))
            }
        }
        _ => status(404, "Not Found"),
    })
}

#[tokio::test]
async fn threads_group_replies_and_list_the_conversation_oldest_first() {
    let (base, log) = threads_server();
    let threads = prs(&base).get_threads("o/r", &Id::Num(7)).await.unwrap();
    let summary: Vec<_> = threads
        .iter()
        .map(|t| {
            (t.id.as_string(), t.status.as_str(), t.kind.as_deref().unwrap(), t.comments.len())
        })
        .collect();
    assert_eq!(
        summary,
        [
            ("review-90".to_string(), "active", "review-summary", 1),
            ("12".to_string(), "active", "discussion", 1),
            ("10".to_string(), "resolved", "discussion", 2),
            ("comment-70".to_string(), "active", "comment", 1),
        ]
    );
    let ctx = threads[1].thread_context.as_ref().unwrap();
    assert_eq!((ctx.line, ctx.end_line, ctx.side.as_deref()), (Some(8), Some(8), Some("left")));
    assert_eq!(threads[0].can_resolve, Some(false));
    assert_eq!(threads[3].comments[0].id, Id::Str("comment-70".into()));
    let paths = paths(&log);
    assert_eq!(paths[0], "GET /repos/o/r/pulls/7/comments?per_page=100&page=1");
    assert!(paths[1].starts_with("GET /repos/o/r/pulls/7/reviews"));
}

#[tokio::test]
async fn threads_survive_failing_secondary_reads() {
    let (base, _) = serve(|req| match req.route().as_str() {
        "GET /repos/o/r/pulls/7/comments" => ok(json!([comment_json(10, json!({}))])),
        _ => status(500, "boom"),
    });
    let threads = prs(&base).get_threads("o/r", &Id::Num(7)).await.unwrap();
    assert_eq!((threads.len(), threads[0].status.as_str()), (1, "active"));
}

#[tokio::test]
async fn resolves_and_reopens_by_root_comment_id() {
    let (base, log) = threads_server();
    let service = prs(&base);
    service.set_thread_resolved("o/r", &Id::Num(7), "12", true).await.unwrap();
    service.set_thread_resolved("o/r", &Id::Num(7), "10", true).await.unwrap();
    service.set_thread_resolved("o/r", &Id::Num(7), "10", false).await.unwrap();
    let err = service.set_thread_resolved("o/r", &Id::Num(7), "99", true).await.unwrap_err();
    assert_eq!(err.status(), Some(404));
    assert_eq!(err.message(), "Review thread 99 not found");
    let mutations: Vec<Value> = log
        .lock()
        .unwrap()
        .iter()
        .map(|r| r.body_json())
        .filter(|b| b["query"].as_str().is_some_and(|q| q.starts_with("mutation")))
        .collect();
    assert_eq!(mutations.len(), 2);
    assert!(mutations[0]["query"].as_str().unwrap().contains("resolveReviewThread(input"));
    assert_eq!(mutations[0]["variables"]["id"], "T12");
    assert!(mutations[1]["query"].as_str().unwrap().contains("unresolveReviewThread"));
}

// ── logs, merge, viewer ──────────────────────────────────────

fn check(id: &str) -> PullRequestCheck {
    PullRequestCheck {
        id: id.into(),
        name: "Linux tests".into(),
        group: None,
        status: "failure".into(),
        source: "check".into(),
        description: None,
        details_url: Some("https://x/job".into()),
        started_at: None,
        completed_at: None,
        duration_ms: None,
        raw: None,
    }
}

#[tokio::test]
async fn reads_the_tail_of_an_actions_log() {
    let (base, log) = serve(|req| {
        if req.path.contains("/jobs/12/") {
            (
                200,
                "text/plain",
                "2026-12-15T02:01:33.1234567Z one\r\n2026-12-15T02:01:34Z two\r\nthree\r\n"
                    .to_string(),
            )
        } else {
            status(404, "Not Found")
        }
    });
    let service = prs(&base);
    let out = service.get_check_log("o/r", &Id::Num(7), &check("check-12"), 2).await.unwrap();
    assert_eq!(out.lines, ["two", "three"]);
    assert_eq!(out.total_lines, 3);
    assert_eq!(
        (out.step.as_deref(), out.url.as_deref()),
        (Some("Linux tests"), Some("https://x/job"))
    );
    assert_eq!(paths(&log), ["GET /repos/o/r/actions/jobs/12/logs"]);
    let err = service.get_check_log("o/r", &Id::Num(7), &check("status-3"), 2).await.unwrap_err();
    assert_eq!(err.message(), "Linux tests is a commit status, which has no log on GitHub");
    let err = service.get_check_log("o/r", &Id::Num(7), &check("check-13"), 2).await.unwrap_err();
    assert_eq!(
        err,
        ProviderError::precondition(
            "Linux tests is not a GitHub Actions job, or its log has expired"
        )
    );
}

#[test]
fn tail_log_lines_handles_empty_and_crlf() {
    assert_eq!(tail_log_lines("", 5), (vec![], 0));
    assert_eq!(tail_log_lines("a\r\nb\r\n", 1), (vec!["b".to_string()], 2));
    assert_eq!(tail_log_lines("a\nb", 0), (vec![], 2));
}

#[tokio::test]
async fn merges_and_deletes_the_source_branch() {
    let (base, log) = serve(|req| match req.route().as_str() {
        "PUT /repos/o/r/pulls/7/merge" => ok(json!({ "merged": true, "sha": "mergesha" })),
        "GET /repos/o/r/pulls/7" => {
            ok(json!({ "head": { "ref": "feat/x", "repo": { "full_name": "O/R" } } }))
        }
        _ => (204, "application/json", String::new()),
    });
    let out = prs(&base)
        .merge_pull_request(
            "o/r",
            &Id::Num(7),
            &MergePullRequestInput {
                merge_method: Some("squash".into()),
                expected_head_sha: Some("abc".into()),
                delete_source_branch: Some(true),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        out,
        MergePullRequestResult { merged: true, merge_commit_sha: Some("mergesha".into()) }
    );
    let log = log.lock().unwrap();
    assert_eq!(log[0].body, r#"{"merge_method":"squash","sha":"abc"}"#);
    assert_eq!(log[2].route(), "DELETE /repos/o/r/git/refs/heads/feat/x");
}

#[tokio::test]
async fn merge_refusals_are_preconditions() {
    for code in [405, 409, 422] {
        let (base, _) = serve(move |_| status(code, "Pull Request is not mergeable"));
        let err = prs(&base)
            .merge_pull_request("o/r", &Id::Num(7), &MergePullRequestInput::default())
            .await
            .unwrap_err();
        assert_eq!(err, ProviderError::precondition("Pull Request is not mergeable"));
    }
    let (base, _) = serve(|_| status(500, "boom"));
    let err = prs(&base)
        .merge_pull_request("o/r", &Id::Num(7), &MergePullRequestInput::default())
        .await
        .unwrap_err();
    assert_eq!(err.status(), Some(500));
    let (base, _) =
        serve(|_| ok(json!({ "merged": false, "message": "Head branch was modified" })));
    let err = prs(&base)
        .merge_pull_request("o/r", &Id::Num(7), &MergePullRequestInput::default())
        .await
        .unwrap_err();
    assert_eq!(err, ProviderError::precondition("Head branch was modified"));
}

#[tokio::test]
async fn reads_the_viewer_once_and_retries_failures() {
    let calls = Arc::new(Mutex::new(0));
    let seen = Arc::clone(&calls);
    let (base, log) = serve(move |_| {
        let mut n = seen.lock().unwrap();
        *n += 1;
        if *n == 1 {
            status(500, "boom")
        } else {
            ok(json!({ "id": 42, "login": "yiheng" }))
        }
    });
    let service = prs(&base);
    assert!(service.get_viewer().await.is_err());
    let viewer = service.get_viewer().await.unwrap();
    assert_eq!(viewer, Some(Viewer { id: Some("42".into()), login: Some("yiheng".into()) }));
    service.get_viewer().await.unwrap();
    assert_eq!(log.lock().unwrap().len(), 2);
}

#[test]
fn capabilities_and_api_base() {
    let service = GitHubPullRequests::new(config("http://127.0.0.1:1")).unwrap();
    let caps = service.capabilities();
    assert!(caps.get_diff && caps.merge_pull_request && caps.get_viewer && caps.set_auto_merge);
    assert!(!caps.set_thread_status && !caps.set_reviewer_required);
    assert_eq!(github_api_base("github.com"), "https://api.github.com");
    assert_eq!(github_api_base("ghe.corp.com"), "https://ghe.corp.com/api/v3");
}

// ── issues ───────────────────────────────────────────────────

fn issue_json(id: i64, state: &str) -> Value {
    json!({
        "id": id, "number": 3, "title": "Bug", "body": null, "user": user(1, "alice"),
        "assignees": [{ "id": 2, "login": "bob", "name": "Bob" }], "state": state,
        "created_at": "2024-01-01T00:00:00Z", "updated_at": "2024-01-02T00:00:00Z",
        "closed_at": if state == "closed" { json!("2024-01-03T00:00:00Z") } else { Value::Null },
        "html_url": "https://github.com/o/r/issues/3", "labels": [{ "id": 1, "name": "bug", "color": "f00" }],
    })
}

fn issues(base: &str) -> GitHubIssues {
    GitHubIssues::new(config(base)).unwrap()
}

#[tokio::test]
async fn maps_issues_to_work_items() {
    let (base, log) = serve(|req| {
        let n: i64 = req.path.rsplit('/').next().unwrap().parse().unwrap_or(3);
        ok(issue_json(n * 100, if n == 4 { "closed" } else { "open" }))
    });
    let service = issues(&base);
    let item = service.get_work_item(&Id::Str("3".into()), None).await.unwrap();
    assert_eq!(item.id, Id::Num(300));
    assert_eq!(
        (item.kind.as_str(), item.state.as_str(), item.description.as_str()),
        ("Issue", "open", "")
    );
    assert_eq!(item.author.login, None);
    assert_eq!(item.assignees[0].display_name, "Bob");
    assert_eq!(item.labels, ["bug"]);
    assert_eq!(item.repository_id.as_deref(), Some("o/r"));
    assert_eq!(item.closed_at, None);
    let items = service.get_work_items(&[Id::Num(4), Id::Num(3)], None).await.unwrap();
    assert_eq!(items[0].closed_at.as_deref(), Some("2024-01-03T00:00:00.000Z"));
    assert_eq!(items[1].id, Id::Num(300));
    assert_eq!(count(&log, "GET /repos/o/r/issues/4"), 1);
}

#[tokio::test]
async fn creates_updates_and_searches_issues() {
    let (base, log) = serve(|req| {
        if req.path.starts_with("/search/issues") {
            ok(json!({ "items": [issue_json(1, "open")] }))
        } else {
            ok(issue_json(1, "open"))
        }
    });
    let service = issues(&base);
    service
        .create_work_item(
            "p",
            "Issue",
            &CreateWorkItemInput {
                title: "T".into(),
                description: Some("D".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    service
        .update_work_item(
            &Id::Num(3),
            &UpdateWorkItemInput { state: Some("closed".into()), ..Default::default() },
            None,
        )
        .await
        .unwrap();
    service
        .update_work_item(
            &Id::Num(3),
            &UpdateWorkItemInput { state: Some("weird".into()), ..Default::default() },
            None,
        )
        .await
        .unwrap();
    assert_eq!(service.search_work_items("crash", None, None).await.unwrap().len(), 1);
    service.search_work_items("crash", None, Some(5)).await.unwrap();
    let log = log.lock().unwrap();
    assert_eq!(log[0].body, r#"{"title":"T","body":"D","assignees":[],"labels":[]}"#);
    assert_eq!(log[1].body, r#"{"state":"closed","assignees":[],"labels":[]}"#);
    assert_eq!(log[2].body, r#"{"assignees":[],"labels":[]}"#);
    assert_eq!(log[3].path, "/search/issues?q=crash%20repo%3Ao%2Fr%20is%3Aissue&per_page=30");
    assert!(log[4].path.ends_with("per_page=5"));
}

#[tokio::test]
async fn reads_and_adds_issue_comments() {
    let (base, log) = serve(|req| {
        if req.method == "POST" {
            ok(comment_json(2, json!({})))
        } else {
            ok(json!([comment_json(1, json!({}))]))
        }
    });
    let service = issues(&base);
    let comments = service.get_comments(&Id::Num(3), None).await.unwrap();
    assert_eq!((comments[0].id.clone(), comments[0].body.as_str()), (Id::Num(1), "c1"));
    assert_eq!(comments[0].author.login, None);
    let added = service.add_comment(&Id::Num(3), "hello", None).await.unwrap();
    assert_eq!(added.id, Id::Num(2));
    let log = log.lock().unwrap();
    assert_eq!(log[0].route(), "GET /repos/o/r/issues/3/comments");
    assert_eq!(log[1].body, r#"{"body":"hello"}"#);
}

#[tokio::test]
async fn get_reviewers_errors_on_a_non_array_page() {
    let (base, _log) = serve(|req| {
        if req.path.contains("&page=2") {
            ok(json!({ "message": "oops" }))
        } else {
            ok(Value::Array(
                (0..100)
                    .map(|i| json!({ "id": i, "user": user(i, "u"), "state": "APPROVED" }))
                    .collect(),
            ))
        }
    });
    let err = prs(&base).get_reviewers("o/r", &Id::Num(7), None).await.unwrap_err();
    assert!(err.message().contains("not an array"), "{err:?}");
}
