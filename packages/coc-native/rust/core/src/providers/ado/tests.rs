//! Ports of the `coc-git-providers` ADO tests, run against a local fixture
//! server that answers by SDK endpoint name.

use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::thread;

use serde_json::{json, Value};

use super::{AdoCurrentUserId, AdoPullRequests, AdoWorkItems};
use crate::ado::ENDPOINTS;
use crate::providers::service::{PullRequestsService, WorkItemsService};
use crate::providers::types::*;

#[derive(Clone)]
pub(crate) struct Reply {
    pub(crate) status: u16,
    pub(crate) body: Vec<u8>,
    pub(crate) content_type: &'static str,
}

pub(crate) fn ok(body: Value) -> Reply {
    Reply { status: 200, body: body.to_string().into_bytes(), content_type: "application/json" }
}

pub(crate) fn status(status: u16, body: &str) -> Reply {
    Reply { status, body: body.as_bytes().to_vec(), content_type: "text/plain" }
}

#[derive(Debug, Clone)]
pub(crate) struct Seen {
    pub(crate) name: String,
    pub(crate) url: String,
    pub(crate) body: Value,
}

impl Seen {
    /// The decoded value of a query key, if present.
    pub(crate) fn query(&self, key: &str) -> Option<String> {
        let query = self.url.split_once('?')?.1;
        query.split('&').find_map(|pair| {
            let (k, v) = pair.split_once('=')?;
            (decode(k) == key).then(|| decode(v))
        })
    }
}

fn decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                out.push(u8::from_str_radix(&text[i + 1..i + 3], 16).unwrap_or(b'?'));
                i += 3;
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub(crate) type Dynamic = Arc<dyn Fn(&Seen) -> Reply + Send + Sync>;

#[derive(Default)]
struct State {
    dynamic: HashMap<String, Dynamic>,
    routes: HashMap<String, VecDeque<Reply>>,
    seen: Vec<Seen>,
}

pub(crate) struct Fixture {
    pub(crate) base: String,
    state: Arc<Mutex<State>>,
}

impl Fixture {
    /// Replies are consumed in order; the last one repeats.
    pub(crate) fn route(&self, name: &str, replies: Vec<Reply>) {
        self.state.lock().unwrap().routes.insert(name.to_string(), replies.into());
    }

    pub(crate) fn dynamic(&self, name: &str, f: impl Fn(&Seen) -> Reply + Send + Sync + 'static) {
        self.state.lock().unwrap().dynamic.insert(name.to_string(), Arc::new(f));
    }

    pub(crate) fn calls(&self, name: &str) -> Vec<Seen> {
        self.state.lock().unwrap().seen.iter().filter(|s| s.name == name).cloned().collect()
    }

    pub(crate) fn call(&self, name: &str) -> Seen {
        self.calls(name).pop().unwrap_or_else(|| {
            let seen: Vec<_> =
                self.state.lock().unwrap().seen.iter().map(|s| s.url.clone()).collect();
            panic!("no call to {name}: {seen:?}")
        })
    }
}

fn locations(area: &str) -> Value {
    let value: Vec<Value> = ENDPOINTS
        .iter()
        .filter(|e| e.area.eq_ignore_ascii_case(area))
        .map(|e| {
            let route: String = e.route.iter().map(|p| format!("/{{{p}}}")).collect();
            json!({
                "id": e.location_id, "area": e.area, "resourceName": e.location_id.to_lowercase(),
                "routeTemplate": format!("_apis/{{area}}/{{resource}}{route}"),
                "maxVersion": "7.2", "releasedVersion": "7.1", "resourceVersion": 1
            })
        })
        .collect();
    json!({ "count": value.len(), "value": value })
}

pub(crate) fn fixture() -> Fixture {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let state = Arc::new(Mutex::new(State::default()));
    let shared = Arc::clone(&state);
    thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(stream) = stream else { continue };
            let state = Arc::clone(&shared);
            thread::spawn(move || handle(stream, state));
        }
    });
    Fixture { base, state }
}

fn handle(stream: std::net::TcpStream, state: Arc<Mutex<State>>) {
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    let mut parts = line.split_whitespace();
    let method = parts.next().unwrap_or_default().to_string();
    let url = parts.next().unwrap_or_default().to_string();
    let mut length = 0usize;
    let mut accept = String::new();
    loop {
        let mut header = String::new();
        reader.read_line(&mut header).unwrap();
        let header = header.trim_end();
        if header.is_empty() {
            break;
        }
        if let Some((name, value)) = header.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                length = value.trim().parse().unwrap();
            }
            if name.eq_ignore_ascii_case("accept") {
                accept = value.trim().to_string();
            }
        }
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).unwrap();
    let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let path = url.split('?').next().unwrap_or_default().to_string();

    let reply = if method == "OPTIONS" {
        ok(locations(path.trim_start_matches("/_apis/")))
    } else {
        let segments: Vec<&str> = path.split('/').collect();
        let at = segments.iter().position(|s| s.len() == 36 && s.contains('-')).unwrap_or(0);
        let resource = segments.get(at).copied().unwrap_or_default();
        let trailing = segments.len() - at - 1;
        // Endpoints sharing a location id differ by Accept type or route arity.
        let mut candidates: Vec<_> = ENDPOINTS
            .iter()
            .filter(|e| {
                e.verb == method
                    && e.location_id.eq_ignore_ascii_case(resource)
                    && accept.starts_with(e.accept)
            })
            .collect();
        candidates.sort_by_key(|e| e.route.len().abs_diff(trailing));
        let name = candidates.first().map(|e| e.name.to_string()).unwrap_or_default();
        let mut state = state.lock().unwrap();
        let seen = Seen { name: name.clone(), url, body };
        state.seen.push(seen.clone());
        let dynamic = state.dynamic.get(&name).cloned();
        match dynamic {
            Some(f) => {
                drop(state);
                f(&seen)
            }
            None => match state.routes.get_mut(&name) {
                Some(queue) if queue.len() > 1 => queue.pop_front().unwrap(),
                Some(queue) if !queue.is_empty() => queue[0].clone(),
                _ => status(404, "no route"),
            },
        }
    };
    let head = format!(
        "HTTP/1.1 {} X\r\nconnection: close\r\ncontent-type: {}\r\ncontent-length: {}\r\n\r\n",
        reply.status,
        reply.content_type,
        reply.body.len()
    );
    let mut stream = stream;
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(&reply.body);
}

pub(crate) fn pr_json(id: i64) -> Value {
    json!({
        "pullRequestId": id,
        "title": "Title",
        "description": "Body",
        "status": "active",
        "isDraft": false,
        "creationDate": "2024-01-02T03:04:05.000Z",
        "createdBy": { "id": "u1", "displayName": "Ann", "uniqueName": "ann@x.com" },
        "sourceRefName": "refs/heads/feature",
        "targetRefName": "refs/heads/main",
        "repository": { "id": "repo", "name": "repo", "project": { "id": "p1", "name": "proj" },
                        "webUrl": "https://dev.azure.com/org/proj/_git/repo" },
        "lastMergeSourceCommit": { "commitId": "headsha" },
        "lastMergeTargetCommit": { "commitId": "basesha" },
        "reviewers": [{ "id": "r1", "displayName": "Rev", "vote": 10, "isRequired": true }],
        "labels": [{ "name": "bug" }]
    })
}

pub(crate) fn adapter(f: &Fixture) -> AdoPullRequests {
    AdoPullRequests::new(&f.base, "tok".into(), Some("proj".into()), None, None).unwrap()
}

pub(crate) fn id(n: i64) -> Id {
    Id::Num(n)
}

#[tokio::test]
async fn get_pull_request_maps_fields() {
    let f = fixture();
    f.route("git.getPullRequestById", vec![ok(pr_json(7))]);
    let pr = adapter(&f).get_pull_request("repo", &id(7), false).await.unwrap();
    assert_eq!(pr.number, 7);
    assert_eq!(pr.title, "Title");
    assert_eq!(pr.status, "open");
    assert_eq!(pr.source_branch, "feature");
    assert_eq!(pr.target_branch, "main");
    assert_eq!(pr.head_sha.as_deref(), Some("headsha"));
    assert_eq!(pr.base_sha.as_deref(), Some("basesha"));
    assert_eq!(pr.labels, vec!["bug".to_string()]);
    assert_eq!(pr.reviewers.len(), 1);
    assert_eq!(pr.reviewers[0].vote, "approved");
    assert!(pr.reviewers[0].is_required);
    assert_eq!(pr.created_at, "2024-01-02T03:04:05.000Z");
}

#[tokio::test]
async fn pull_request_reads_are_shared_within_the_cache_window() {
    let f = fixture();
    f.route("git.getPullRequestById", vec![ok(pr_json(7))]);
    f.route("git.getRefs", vec![ok(json!({ "count": 1, "value": [{ "name": "refs/heads/feature", "objectId": "headsha" }, { "name": "refs/heads/main", "objectId": "basesha" }] }))]);
    let adapter = adapter(&f);
    adapter.get_pull_request("repo", &id(7), false).await.unwrap();
    adapter.get_pull_request("repo", &id(7), false).await.unwrap();
    assert_eq!(f.calls("git.getPullRequestById").len(), 1);
    assert!(f.calls("git.getRefs").is_empty());
    adapter.get_pull_request("repo", &id(7), true).await.unwrap();
    assert_eq!(f.calls("git.getPullRequestById").len(), 1);
    assert_eq!(f.calls("git.getRefs").len(), 2);
}

#[tokio::test]
async fn get_pull_request_failure_reports_status() {
    let f = fixture();
    let err = adapter(&f).get_pull_request("repo", &id(7), false).await.unwrap_err();
    assert!(!err.message().is_empty());
}

#[tokio::test]
async fn list_pull_requests_resolves_lazy_creator_once() {
    let f = fixture();
    f.route("git.getPullRequests", vec![ok(json!({ "count": 1, "value": [pr_json(1)] }))]);
    let calls = Arc::new(Mutex::new(0));
    let counter = Arc::clone(&calls);
    let adapter = AdoPullRequests::new(
        &f.base,
        "tok".into(),
        Some("proj".into()),
        None,
        Some(AdoCurrentUserId::lazy(move || {
            let counter = Arc::clone(&counter);
            async move {
                *counter.lock().unwrap() += 1;
                Some("me-id".to_string())
            }
        })),
    )
    .unwrap();
    let criteria = SearchCriteria::default();
    let list = adapter.list_pull_requests("repo", Some(&criteria)).await.unwrap();
    assert_eq!(list.len(), 1);
    adapter.list_pull_requests("repo", Some(&criteria)).await.unwrap();
    assert_eq!(*calls.lock().unwrap(), 1);
    let url = f.call("git.getPullRequests").url;
    assert!(url.contains("creatorId") && url.contains("me-id"), "{url}");
}

#[tokio::test]
async fn create_and_update_send_payloads() {
    let f = fixture();
    f.route("git.createPullRequest", vec![ok(pr_json(9))]);
    f.route("git.updatePullRequest", vec![ok(pr_json(9))]);
    let adapter = adapter(&f);
    let input = CreatePullRequestInput {
        title: "T".into(),
        description: Some("D".into()),
        source_branch: "feature".into(),
        target_branch: "main".into(),
        is_draft: None,
        reviewer_ids: None,
        labels: None,
    };
    adapter.create_pull_request("repo", &input).await.unwrap();
    let body = f.call("git.createPullRequest").body;
    assert_eq!(body["title"], "T");
    assert_eq!(body["sourceRefName"], "refs/heads/feature");
    assert_eq!(body["targetRefName"], "refs/heads/main");

    let update = UpdatePullRequestInput { title: Some("N".into()), ..Default::default() };
    adapter.update_pull_request("repo", &id(9), &update).await.unwrap();
    assert_eq!(f.call("git.updatePullRequest").body["title"], "N");
}

#[tokio::test]
async fn get_threads_maps_comments() {
    let f = fixture();
    f.route(
        "git.getThreads",
        vec![ok(json!({ "count": 1, "value": [
            { "id": 1, "status": "active", "publishedDate": "2024-01-02T00:00:00.000Z",
              "threadContext": { "filePath": "/a.ts", "rightFileStart": { "line": 3, "offset": 1 },
                                 "rightFileEnd": { "line": 3, "offset": 5 } },
              "comments": [{ "id": 1, "content": "hi", "commentType": "text",
                             "publishedDate": "2024-01-02T00:00:00.000Z",
                             "author": { "id": "u1", "displayName": "Ann" } }] }
        ] }))],
    );
    let threads = adapter(&f).get_threads("repo", &id(7)).await.unwrap();
    let first = &threads[0];
    assert_eq!(first.comments[0].body, "hi");
    assert_eq!(first.thread_context.as_ref().unwrap().line, Some(3));
}

#[tokio::test]
async fn get_commits_and_file_bytes() {
    let f = fixture();
    f.route(
        "git.getPullRequestCommits",
        vec![ok(json!({ "count": 1, "value": [{
            "commitId": "abcdef1234567", "comment": "Subject\n\nbody",
            "author": { "name": "Ann", "email": "a@x.com", "date": "2024-01-02T00:00:00.000Z" } }] }))],
    );
    f.route(
        "git.getItemContent",
        vec![Reply {
            status: 200,
            body: vec![1, 2, 3, 255],
            content_type: "application/octet-stream",
        }],
    );
    let adapter = adapter(&f);
    let commits = adapter.get_commits("repo", &id(7)).await.unwrap();
    assert_eq!(commits[0].id, "abcdef1234567");
    assert_eq!(commits[0].subject, "Subject");
    let bytes = adapter.get_file_bytes("repo", "/a.bin", "abc").await.unwrap();
    assert_eq!(bytes, vec![1, 2, 3, 255]);
}

#[tokio::test]
async fn diff_wraps_failures() {
    let f = fixture();
    let err = adapter(&f).get_diff("repo", &id(7)).await.unwrap_err();
    assert!(
        err.message().starts_with("Could not load the changes of PR #7: "),
        "{}",
        err.message()
    );
}

#[tokio::test]
async fn checks_map_pull_request_statuses() {
    let f = fixture();
    f.route("git.getPullRequestById", vec![ok(pr_json(7))]);
    f.route(
        "git.getPullRequestStatuses",
        vec![ok(json!({ "count": 2, "value": [
            { "id": 1, "state": "succeeded", "description": "ok",
              "context": { "name": "build", "genre": "ci" } },
            { "id": 2, "state": "failed", "context": { "name": "lint" } }
        ] }))],
    );
    f.route("git.getPullRequestIterations", vec![ok(json!({ "count": 0, "value": [] }))]);
    f.route("git.getStatuses", vec![ok(json!({ "count": 0, "value": [] }))]);
    let checks = adapter(&f).get_checks("repo", &id(7), None, None).await.unwrap();
    let build = checks.iter().find(|c| c.name.contains("build")).expect("build check");
    assert_eq!(build.status, "success");
    let lint = checks.iter().find(|c| c.name.contains("lint")).expect("lint check");
    assert_eq!(lint.status, "failure");
}

#[tokio::test]
async fn set_reviewer_required_sends_flag() {
    let f = fixture();
    f.route("git.getPullRequestById", vec![ok(pr_json(7))]);
    let reply = ok(json!({ "id": "r1", "displayName": "Rev", "vote": 0, "isRequired": true }));
    f.route(
        "git.getPullRequestReviewers",
        vec![ok(json!({ "count": 1, "value": [{ "id": "r1", "displayName": "Rev", "vote": 0 }] }))],
    );
    f.route("git.createPullRequestReviewer", vec![reply.clone()]);
    f.route("git.updatePullRequestReviewer", vec![reply]);
    let reviewer = adapter(&f).set_reviewer_required("repo", &id(7), "r1", true).await.unwrap();
    assert!(reviewer.is_required);
    let calls = f.calls("git.createPullRequestReviewer").len()
        + f.calls("git.updatePullRequestReviewer").len();
    assert!(calls >= 1);
}

#[tokio::test]
async fn set_thread_status_posts_status_number() {
    let f = fixture();
    f.route("git.updateThread", vec![ok(json!({ "id": 1 }))]);
    let adapter = adapter(&f);
    for name in ["active", "resolved", "wontFix", "closed", "pending"] {
        adapter.set_thread_status("repo", &id(7), "1", name).await.unwrap();
    }
    let sent = f.calls("git.updateThread");
    assert_eq!(sent.len(), 5);
    assert_eq!(sent[0].body["status"], 1);
    assert_eq!(sent[1].body["status"], 2);
}

#[tokio::test]
async fn merge_failure_surfaces_an_error() {
    let f = fixture();
    f.route("git.getPullRequestById", vec![ok(pr_json(7))]);
    f.route("git.updatePullRequest", vec![status(409, "conflict")]);
    let result =
        adapter(&f).merge_pull_request("repo", &id(7), &MergePullRequestInput::default()).await;
    assert!(result.is_err());
}

pub(crate) fn work_item(id: i64) -> Value {
    json!({
        "id": id, "rev": 1, "url": format!("https://dev.azure.com/org/_apis/wit/workItems/{id}"),
        "fields": {
            "System.Title": "Item", "System.WorkItemType": "Bug", "System.State": "Active",
            "System.TeamProject": "proj", "System.Description": "<p>d</p>",
            "System.CreatedDate": "2024-01-02T00:00:00Z", "System.ChangedDate": "2024-01-03T00:00:00Z",
            "System.CreatedBy": { "id": "u1", "displayName": "Ann" }, "System.Tags": "a; b",
            "Microsoft.VSTS.Common.Priority": 2
        }
    })
}

#[tokio::test]
async fn work_items_get_and_create() {
    let f = fixture();
    f.route("wit.getWorkItem", vec![ok(work_item(5))]);
    f.route("wit.createWorkItem", vec![ok(work_item(6))]);
    let service = AdoWorkItems::new(&f.base, "tok".into()).unwrap();
    let item = service.get_work_item(&id(5), Some("proj")).await.unwrap();
    assert_eq!(item.title, "Item");
    assert_eq!(item.kind, "Bug");
    assert!(item.labels.is_empty());
    assert_eq!(item.priority, Some(2));

    let input = CreateWorkItemInput { title: "N".into(), ..Default::default() };
    let created = service.create_work_item("proj", "Bug", &input).await.unwrap();
    assert_eq!(created.id, id(6));
    let body = f.call("wit.createWorkItem").body;
    assert!(body.to_string().contains("/fields/System.Title"), "{body}");
}

#[tokio::test]
async fn work_items_get_many_rejects_over_200() {
    let f = fixture();
    f.route("wit.getWorkItems", vec![ok(json!({ "count": 1, "value": [work_item(1)] }))]);
    let service = AdoWorkItems::new(&f.base, "tok".into()).unwrap();
    let ids: Vec<Id> = (1..=250).map(id).collect();
    let err = service.get_work_items(&ids, Some("proj")).await.unwrap_err();
    assert!(err.message().starts_with("Cannot fetch more than 200 work items at once (got 250)"));
    assert_eq!(service.get_work_items(&ids[..2], Some("proj")).await.unwrap().len(), 1);
}

#[tokio::test]
async fn work_items_failures_are_reported() {
    let f = fixture();
    let service = AdoWorkItems::new(&f.base, "tok".into()).unwrap();
    let err = service.get_work_item(&id(5), Some("proj")).await.unwrap_err();
    assert!(!err.message().is_empty());
}

#[tokio::test]
async fn pull_requests_for_commit_query_both_ways_once_newest_first() {
    let f = fixture();
    let mut older = pr_json(1);
    older["creationDate"] = json!("2023-01-01T00:00:00.000Z");
    f.route(
        "git.getPullRequestQuery",
        vec![ok(json!({ "results": [
            { "abc": [older.clone(), pr_json(2)] },
            { "abc": [pr_json(2)] },
        ] }))],
    );
    let list = adapter(&f).list_pull_requests_for_commit("repo", "abc").await.unwrap();
    assert_eq!(list.iter().map(|p| p.number).collect::<Vec<_>>(), vec![2, 1]);
    let call = f.call("git.getPullRequestQuery");
    assert_eq!(call.body["queries"][0], json!({ "type": "commit", "items": ["abc"] }));
    assert_eq!(call.body["queries"][1]["type"], "lastMergeCommit");
    assert!(adapter(&f).capabilities().list_pull_requests_for_commit);

    f.route("git.getPullRequestQuery", vec![status(500, "boom")]);
    let err = adapter(&f).list_pull_requests_for_commit("repo", "abc").await.unwrap_err();
    assert!(err.message().contains("Failed to find pull requests for commit abc"), "{err:?}");
}
