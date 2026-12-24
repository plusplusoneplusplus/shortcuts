//! Ports of `ado-pull-requests-adapter.test.ts`.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use super::tests::*;
use super::{map_ado_auto_merge, map_policy_check, AdoCurrentUserId, AdoPullRequests};
use crate::providers::service::PullRequestsService;
use crate::providers::types::*;

fn list_fixture(prs: Vec<Value>) -> Fixture {
    let f = fixture();
    f.route("git.getPullRequests", vec![ok(json!({ "count": prs.len(), "value": prs }))]);
    f
}

fn with_repo(f: &Fixture, repo: &str) -> AdoPullRequests {
    AdoPullRequests::new(&f.base, "tok".into(), Some("my-project".into()), Some(repo.into()), None)
        .unwrap()
}

fn with_user(f: &Fixture, user: &str) -> AdoPullRequests {
    AdoPullRequests::new(
        &f.base,
        "tok".into(),
        Some("my-project".into()),
        None,
        Some(AdoCurrentUserId::Fixed(user.into())),
    )
    .unwrap()
}

fn one(value: Value) -> Value {
    json!({ "count": 1, "value": [value] })
}

fn empty() -> Value {
    json!({ "count": 0, "value": [] })
}

#[tokio::test]
async fn merge_preview_maps_independently_of_auto_complete() {
    for (merge_status, state) in [
        (2, "conflicting"),
        (1, "unknown"),
        (0, "unknown"),
        (4, "blocked"),
        (5, "blocked"),
        (3, "mergeable"),
    ] {
        let f = fixture();
        let mut pr = pr_json(42);
        pr["mergeStatus"] = json!(merge_status);
        f.route("git.getPullRequestById", vec![ok(pr)]);
        let got = adapter(&f).get_pull_request("repo", &id(42), false).await.unwrap();
        assert_eq!(got.mergeability.unwrap().state, state, "mergeStatus {merge_status}");
    }
}

#[tokio::test]
async fn base_only_movement_waits_for_a_matching_merge_preview() {
    let f = fixture();
    let mut pr = pr_json(42);
    pr["mergeStatus"] = json!(2);
    f.route("git.getPullRequestById", vec![ok(pr)]);
    f.route(
        "git.getRefs",
        vec![
            ok(one(json!({ "name": "refs/heads/feature", "objectId": "headsha" }))),
            ok(one(json!({ "name": "refs/heads/main", "objectId": "new-base" }))),
        ],
    );
    let snapshot = adapter(&f).get_pull_request("repo", &id(42), true).await.unwrap();
    assert_eq!(snapshot.head_sha.as_deref(), Some("headsha"));
    assert_eq!(snapshot.base_sha.as_deref(), Some("new-base"));
    assert_eq!(snapshot.mergeability.unwrap().state, "unknown");
    assert_eq!(f.call("git.getRefs").query("filter").as_deref(), Some("heads/main"));
}

#[tokio::test]
async fn list_maps_pull_request_and_reviewers() {
    let f = list_fixture(vec![pr_json(42)]);
    let list = adapter(&f).list_pull_requests("repo-id", None).await.unwrap();
    assert_eq!(list.len(), 1);
    let pr = &list[0];
    assert_eq!(pr.id, id(42));
    assert_eq!(pr.author.id, "u1");
    assert_eq!(pr.author.email.as_deref(), Some("ann@x.com"));
    assert!(!pr.is_draft);
    assert_eq!(pr.repository_id, "repo-id");
    assert_eq!(pr.reviewers[0].identity.id, "r1");
    assert!(pr.raw.is_some());
}

#[tokio::test]
async fn list_passes_criteria_and_defaults_status() {
    let f = list_fixture(vec![]);
    let adapter = adapter(&f);
    let criteria = SearchCriteria {
        source_branch: Some("feature/fix".into()),
        target_branch: Some("main".into()),
        top: Some(5),
        skip: Some(10),
        ..Default::default()
    };
    adapter.list_pull_requests("repo-id", Some(&criteria)).await.unwrap();
    let call = f.call("git.getPullRequests");
    assert_eq!(
        call.query("searchCriteria.sourceRefName").as_deref(),
        Some("refs/heads/feature/fix")
    );
    assert_eq!(call.query("searchCriteria.targetRefName").as_deref(), Some("refs/heads/main"));
    assert_eq!(call.query("searchCriteria.status").as_deref(), Some("1"));
    assert_eq!(call.query("$top").as_deref(), Some("5"));
    assert_eq!(call.query("$skip").as_deref(), Some("10"));

    adapter.list_pull_requests("repo-id", None).await.unwrap();
    let call = f.call("git.getPullRequests");
    assert_eq!(call.query("searchCriteria.status").as_deref(), Some("1"));
    assert_eq!(call.query("$top"), None);
    assert_eq!(call.query("searchCriteria.creatorId"), None);
}

#[tokio::test]
async fn list_maps_status_names() {
    for (status, expected) in
        [("open", "1"), ("merged", "3"), ("closed", "2"), ("all", "4"), ("unknown-value", "1")]
    {
        let f = list_fixture(vec![]);
        let criteria = SearchCriteria { status: Some(status.into()), ..Default::default() };
        adapter(&f).list_pull_requests("repo-id", Some(&criteria)).await.unwrap();
        let sent = f.call("git.getPullRequests").query("searchCriteria.status");
        assert_eq!(sent.as_deref(), Some(expected), "status {status}");
    }
}

#[tokio::test]
async fn list_filters_by_current_user_and_scope() {
    let creator = |f: &Fixture| f.call("git.getPullRequests").query("searchCriteria.creatorId");

    let f = list_fixture(vec![]);
    with_user(&f, "me-guid").list_pull_requests("r", None).await.unwrap();
    assert_eq!(creator(&f).as_deref(), Some("me-guid"));

    let f = list_fixture(vec![]);
    let criteria = SearchCriteria { author_id: Some("other".into()), ..Default::default() };
    with_user(&f, "me-guid").list_pull_requests("r", Some(&criteria)).await.unwrap();
    assert_eq!(creator(&f).as_deref(), Some("other"));

    let f = list_fixture(vec![]);
    let criteria = SearchCriteria {
        status: Some("all".into()),
        target_branch: Some("main".into()),
        ..Default::default()
    };
    with_user(&f, "me-guid").list_pull_requests("r", Some(&criteria)).await.unwrap();
    let call = f.call("git.getPullRequests");
    assert_eq!(call.query("searchCriteria.targetRefName").as_deref(), Some("refs/heads/main"));
    assert_eq!(call.query("searchCriteria.status").as_deref(), Some("4"));
    assert_eq!(creator(&f).as_deref(), Some("me-guid"));

    let f = list_fixture(vec![]);
    let criteria = SearchCriteria { scope: Some("all".into()), ..Default::default() };
    with_user(&f, "me-guid").list_pull_requests("r", Some(&criteria)).await.unwrap();
    assert_eq!(creator(&f), None);

    let f = list_fixture(vec![]);
    let criteria = SearchCriteria { scope: Some("mine".into()), ..Default::default() };
    with_user(&f, "me-guid").list_pull_requests("r", Some(&criteria)).await.unwrap();
    assert_eq!(creator(&f).as_deref(), Some("me-guid"));

    let f = list_fixture(vec![]);
    let criteria = SearchCriteria {
        scope: Some("all".into()),
        author_id: Some("specific".into()),
        ..Default::default()
    };
    with_user(&f, "me-guid").list_pull_requests("r", Some(&criteria)).await.unwrap();
    assert_eq!(creator(&f).as_deref(), Some("specific"));
}

fn counting_user(results: Vec<Option<&'static str>>) -> (AdoCurrentUserId, Arc<AtomicUsize>) {
    let count = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&count);
    let queue = Arc::new(Mutex::new(results));
    let lazy = AdoCurrentUserId::lazy(move || {
        let counter = Arc::clone(&counter);
        let queue = Arc::clone(&queue);
        async move {
            counter.fetch_add(1, Ordering::SeqCst);
            let mut queue = queue.lock().unwrap();
            let next = if queue.len() > 1 { queue.remove(0) } else { queue[0] };
            next.map(str::to_string)
        }
    });
    (lazy, count)
}

#[tokio::test]
async fn lazy_user_is_resolved_only_when_needed_and_once() {
    let f = list_fixture(vec![pr_json(42)]);
    f.route("git.getPullRequestById", vec![ok(pr_json(42))]);
    let (lazy, count) = counting_user(vec![Some("me-id")]);
    let a = AdoPullRequests::new(&f.base, "t".into(), Some("my-project".into()), None, Some(lazy))
        .unwrap();
    a.get_pull_request("repo-id", &id(42), false).await.unwrap();
    let _ = a.get_checks("repo-id", &id(42), None, None).await;
    assert_eq!(count.load(Ordering::SeqCst), 0);
    a.list_pull_requests("repo-id", None).await.unwrap();
    let criteria = SearchCriteria { scope: Some("mine".into()), ..Default::default() };
    a.list_pull_requests("repo-id", Some(&criteria)).await.unwrap();
    assert_eq!(count.load(Ordering::SeqCst), 1);
    assert_eq!(
        f.call("git.getPullRequests").query("searchCriteria.creatorId").as_deref(),
        Some("me-id")
    );
}

#[tokio::test]
async fn lazy_user_retries_a_lookup_that_found_nobody() {
    let f = list_fixture(vec![pr_json(42)]);
    let (lazy, count) = counting_user(vec![None, Some("me-id")]);
    let a = AdoPullRequests::new(&f.base, "t".into(), Some("my-project".into()), None, Some(lazy))
        .unwrap();
    a.list_pull_requests("repo-id", None).await.unwrap();
    a.list_pull_requests("repo-id", None).await.unwrap();
    assert_eq!(count.load(Ordering::SeqCst), 2);
    assert_eq!(
        f.call("git.getPullRequests").query("searchCriteria.creatorId").as_deref(),
        Some("me-id")
    );
}

#[tokio::test]
async fn create_pull_request_payloads() {
    let f = fixture();
    f.route("git.createPullRequest", vec![ok(pr_json(9))]);
    let a = adapter(&f);
    let input = CreatePullRequestInput {
        title: "New PR".into(),
        description: Some("desc".into()),
        source_branch: "feature".into(),
        target_branch: "main".into(),
        is_draft: None,
        reviewer_ids: Some(vec!["user-3".into()]),
        labels: None,
    };
    a.create_pull_request("repo-id", &input).await.unwrap();
    assert_eq!(
        f.call("git.createPullRequest").body,
        json!({
            "title": "New PR", "description": "desc",
            "sourceRefName": "refs/heads/feature", "targetRefName": "refs/heads/main",
            "reviewers": [{ "id": "user-3" }]
        })
    );
    let draft = CreatePullRequestInput {
        title: "T".into(),
        description: None,
        source_branch: "a".into(),
        target_branch: "b".into(),
        is_draft: Some(true),
        reviewer_ids: None,
        labels: None,
    };
    a.create_pull_request("repo-id", &draft).await.unwrap();
    assert_eq!(f.call("git.createPullRequest").body["isDraft"], true);
}

#[tokio::test]
async fn update_passes_title_and_description() {
    let f = fixture();
    f.route("git.updatePullRequest", vec![ok(pr_json(42))]);
    let update = UpdatePullRequestInput {
        title: Some("Updated".into()),
        description: Some("New desc".into()),
        ..Default::default()
    };
    adapter(&f).update_pull_request("repo-id", &id(42), &update).await.unwrap();
    assert_eq!(
        f.call("git.updatePullRequest").body,
        json!({ "title": "Updated", "description": "New desc" })
    );
}

#[tokio::test]
async fn update_changes_the_target_branch_or_says_it_was_kept() {
    let f = fixture();
    let mut moved = pr_json(42);
    moved["targetRefName"] = json!("refs/heads/feat/below");
    let mut kept = pr_json(42);
    kept["targetRefName"] = json!("refs/heads/main");
    f.route("git.updatePullRequest", vec![ok(moved), ok(kept)]);
    let a = adapter(&f);
    let update =
        UpdatePullRequestInput { target_branch: Some("feat/below".into()), ..Default::default() };
    let pr = a.update_pull_request("repo-id", &id(42), &update).await.unwrap();
    assert_eq!(pr.target_branch, "feat/below");
    assert_eq!(
        f.call("git.updatePullRequest").body,
        json!({ "targetRefName": "refs/heads/feat/below" })
    );
    let error = a.update_pull_request("repo-id", &id(42), &update).await.unwrap_err();
    assert_eq!(
        error.message(),
        "Azure DevOps kept PR #42 pointed at main instead of feat/below. Check that pull request \
         retargeting is turned on for the organization"
    );
}

#[tokio::test]
async fn file_bytes_use_a_rooted_path_and_the_repo_override() {
    let f = fixture();
    f.route(
        "git.getItemContent",
        vec![Reply { status: 200, body: b"x".to_vec(), content_type: "application/octet-stream" }],
    );
    let a = with_repo(&f, "r");
    assert_eq!(a.get_file_bytes("ws", "src/a.ts", "sha1").await.unwrap(), b"x");
    let call = f.call("git.getItemContent");
    assert_eq!(call.query("path").as_deref(), Some("/src/a.ts"));
    assert_eq!(call.query("versionDescriptor.version").as_deref(), Some("sha1"));
    assert!(call.url.contains("/r"), "{}", call.url);
}

#[tokio::test]
async fn set_auto_merge_strategies_and_clear() {
    for (method, strategy) in [("merge", 1), ("squash", 2), ("rebase", 3)] {
        let f = fixture();
        f.route("git.updatePullRequest", vec![ok(pr_json(7))]);
        let a = AdoPullRequests::new(
            &f.base,
            "t".into(),
            Some("p".into()),
            None,
            Some(AdoCurrentUserId::Fixed("me-id".into())),
        )
        .unwrap();
        a.set_auto_merge("repo", &id(7), true, Some(method)).await.unwrap();
        let body = f.call("git.updatePullRequest").body;
        assert_eq!(body["autoCompleteSetBy"], json!({ "id": "me-id" }));
        assert_eq!(body["completionOptions"]["mergeStrategy"], strategy);
    }
    let f = fixture();
    f.route("git.updatePullRequest", vec![ok(pr_json(7))]);
    AdoPullRequests::new(&f.base, "t".into(), Some("p".into()), None, None)
        .unwrap()
        .set_auto_merge("repo", &id(7), false, None)
        .await
        .unwrap();
    assert_eq!(f.call("git.updatePullRequest").body, json!({ "autoCompleteSetBy": null }));
}

#[tokio::test]
async fn thread_mapping_and_create_thread() {
    let f = fixture();
    let thread = json!({
        "id": 1, "status": "active", "publishedDate": "2024-01-02T00:00:00.000Z",
        "threadContext": { "filePath": "/src/foo.ts",
            "rightFileStart": { "line": 8, "offset": 1 }, "rightFileEnd": { "line": 9, "offset": 4 } },
        "comments": [{ "id": 10, "content": "LGTM", "commentType": "text",
            "publishedDate": "2024-01-02T00:00:00.000Z", "lastUpdatedDate": "2024-01-03T00:00:00.000Z",
            "author": { "id": "user-1", "displayName": "Alice", "uniqueName": "alice@example.com" },
            "_links": { "self": { "href": "https://comment.url" } } }]
    });
    f.route("git.getThreads", vec![ok(one(thread.clone()))]);
    f.route("git.createThread", vec![ok(thread)]);
    let a = adapter(&f);
    let threads = a.get_threads("repo-id", &id(42)).await.unwrap();
    assert_eq!(threads.len(), 1);
    let t = &threads[0];
    assert_eq!(t.id, id(1));
    assert_eq!(t.status, "active");
    let c = &t.comments[0];
    assert_eq!(c.id, id(10));
    assert_eq!(c.body, "LGTM");
    assert_eq!(c.author.email.as_deref(), Some("alice@example.com"));
    assert_eq!(c.url.as_deref(), Some("https://comment.url"));
    assert_eq!(
        t.thread_context,
        Some(ThreadContext {
            file_path: Some("/src/foo.ts".into()),
            line: Some(9),
            start_line: Some(8),
            end_line: Some(9),
            side: Some("right".into()),
        })
    );
    let created = a.create_thread("repo-id", &id(42), "Hello").await.unwrap();
    assert_eq!(created.id, id(1));
    assert_eq!(
        f.call("git.createThread").body,
        json!({ "comments": [{ "content": "Hello", "commentType": 1 }] })
    );
}

#[tokio::test]
async fn reviewers_share_the_pull_request_read() {
    let f = fixture();
    f.route("git.getPullRequestById", vec![ok(pr_json(42))]);
    let a = adapter(&f);
    let n = id(42);
    let (pr, reviewers) = tokio::join!(
        a.get_pull_request("repo-id", &n, false),
        a.get_reviewers("repo-id", &n, None)
    );
    pr.unwrap();
    let reviewers = reviewers.unwrap();
    assert_eq!(reviewers[0].identity.id, "r1");
    assert_eq!(reviewers[0].vote, "approved");
    assert_eq!(f.calls("git.getPullRequestById").len(), 1);
    assert!(f.calls("git.getPullRequestReviewers").is_empty());
}

#[tokio::test]
async fn reviewers_fall_back_to_the_reviewers_endpoint() {
    let f = fixture();
    let mut pr = pr_json(42);
    pr.as_object_mut().unwrap().remove("reviewers");
    f.route("git.getPullRequestById", vec![ok(pr)]);
    f.route(
        "git.getPullRequestReviewers",
        vec![ok(one(
            json!({ "id": "user-2", "displayName": "Bob", "vote": 10, "isRequired": true }),
        ))],
    );
    let reviewers = adapter(&f).get_reviewers("repo-id", &id(42), None).await.unwrap();
    assert_eq!(reviewers.len(), 1);
    assert_eq!(f.calls("git.getPullRequestReviewers").len(), 1);
}

#[tokio::test]
async fn reviewers_are_re_read_after_a_write() {
    let f = fixture();
    f.route("git.getPullRequestById", vec![ok(pr_json(42))]);
    f.route("git.updatePullRequest", vec![ok(pr_json(42))]);
    let a = adapter(&f);
    a.get_pull_request("repo-id", &id(42), false).await.unwrap();
    let update = UpdatePullRequestInput { title: Some("T".into()), ..Default::default() };
    a.update_pull_request("repo-id", &id(42), &update).await.unwrap();
    a.get_reviewers("repo-id", &id(42), None).await.unwrap();
    assert_eq!(f.calls("git.getPullRequestById").len(), 2);
}

#[tokio::test]
async fn add_reviewers_maps_ids() {
    let f = fixture();
    f.route(
        "git.createPullRequestReviewers",
        vec![ok(json!({ "count": 2, "value": [
            { "id": "user-3", "displayName": "C", "vote": 0 }, { "id": "user-4", "displayName": "D", "vote": 0 } ] }))],
    );
    let got = adapter(&f)
        .add_reviewers("repo-id", &id(42), &["user-3".into(), "user-4".into()])
        .await
        .unwrap();
    assert_eq!(got.len(), 2);
    assert_eq!(
        f.call("git.createPullRequestReviewers").body,
        json!([{ "id": "user-3" }, { "id": "user-4" }])
    );
}

// ── getDiff ──────────────────────────────────────────────────

fn diff_fixture(entries: Value) -> Fixture {
    let f = fixture();
    f.route(
        "git.getPullRequestIterations",
        vec![ok(one(json!({ "id": 1, "sourceRefCommit": { "commitId": "head-sha-abc" },
            "commonRefCommit": { "commitId": "base-sha-xyz" } })))],
    );
    f.route("git.getPullRequestIterationChanges", vec![ok(json!({ "changeEntries": entries }))]);
    f
}

fn content_by_commit(f: &Fixture, base: &'static str, head: &'static str) -> Arc<AtomicUsize> {
    let count = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&count);
    f.dynamic("git.getItemText", move |seen| {
        counter.fetch_add(1, Ordering::SeqCst);
        let version = seen.query("versionDescriptor.version").unwrap_or_default();
        let body = if version == "base-sha-xyz" { base } else { head };
        Reply { status: 200, body: body.as_bytes().to_vec(), content_type: "text/plain" }
    });
    count
}

#[tokio::test]
async fn diff_for_an_edited_file() {
    let f = diff_fixture(json!([{ "item": { "path": "/src/foo.ts" }, "changeType": "edit" }]));
    content_by_commit(&f, "old content\n", "new content\n");
    let diff = adapter(&f).get_diff("repo-id", &id(42)).await.unwrap();
    assert!(diff.contains("---") && diff.contains("+++") && diff.contains("@@"), "{diff}");
    assert!(diff.contains("-old content") && diff.contains("+new content"));
}

#[tokio::test]
async fn diff_fails_without_iterations() {
    let f = fixture();
    f.route("git.getPullRequestIterations", vec![ok(empty())]);
    let err = adapter(&f).get_diff("repo-id", &id(42)).await.unwrap_err();
    assert!(
        err.message().contains("PR #42") && err.message().contains("no iterations"),
        "{}",
        err.message()
    );
    assert!(f.calls("git.getPullRequestIterationChanges").is_empty());
    assert!(f.calls("git.getItemText").is_empty());
}

#[tokio::test]
async fn diff_fails_when_iteration_lacks_commits() {
    let f = fixture();
    f.route(
        "git.getPullRequestIterations",
        vec![ok(one(json!({ "id": 1, "sourceRefCommit": { "commitId": "h" } })))],
    );
    let err = adapter(&f).get_diff("repo-id", &id(42)).await.unwrap_err();
    assert!(err.message().contains("no base commit"), "{}", err.message());
}

#[tokio::test]
async fn diff_pages_through_every_change() {
    let entry = |i: usize| json!({ "item": { "path": format!("/f{i}.ts") }, "changeType": "add" });
    let f = diff_fixture(json!([]));
    f.route(
        "git.getPullRequestIterationChanges",
        vec![
            ok(json!({ "changeEntries": (0..100).map(entry).collect::<Vec<_>>(), "nextSkip": 100 })),
            ok(json!({ "changeEntries": (100..150).map(entry).collect::<Vec<_>>(), "nextSkip": 0 })),
        ],
    );
    let reads = content_by_commit(&f, "", "x\n");
    let diff = adapter(&f).get_diff("repo-id", &id(42)).await.unwrap();
    let pages = f.calls("git.getPullRequestIterationChanges");
    let seen: Vec<_> = pages.iter().map(|p| (p.query("$top"), p.query("$skip"))).collect();
    assert_eq!(
        seen,
        vec![(Some("1000".into()), Some("0".into())), (Some("1000".into()), Some("100".into()))]
    );
    assert_eq!(reads.load(Ordering::SeqCst), 150);
    assert!(diff.contains("b/f149.ts"));
}

#[tokio::test]
async fn diff_lists_a_rename_once() {
    let f = diff_fixture(json!([
        { "item": { "path": "/src/new.ts" }, "originalPath": "/src/old.ts", "changeType": "rename, edit" },
        { "item": { "path": "/src/old.ts" }, "changeType": "delete, sourceRename" }
    ]));
    content_by_commit(&f, "a\n", "b\n");
    let diff = adapter(&f).get_diff("repo-id", &id(42)).await.unwrap();
    assert_eq!(diff.matches("diff --git ").count(), 1, "{diff}");
    assert!(diff.contains("a/src/old.ts") && diff.contains("b/src/new.ts"));
}

#[tokio::test]
async fn diff_retries_dropped_reads_but_not_404s() {
    let f = diff_fixture(json!([{ "item": { "path": "/a.ts" }, "changeType": "add" }]));
    let ok_reply = Reply { status: 200, body: b"content\n".to_vec(), content_type: "text/plain" };
    f.route("git.getItemText", vec![status(500, "socket hang up"), ok_reply]);
    let a = adapter(&f);
    assert!(a.get_diff("repo-id", &id(42)).await.unwrap().contains("b/a.ts"));
    assert_eq!(f.calls("git.getItemText").len(), 2);

    let f = diff_fixture(json!([{ "item": { "path": "/a.ts" }, "changeType": "add" }]));
    f.route("git.getItemText", vec![status(500, "socket hang up")]);
    let err = adapter(&f).get_diff("repo-id", &id(42)).await.unwrap_err();
    assert!(
        err.message().contains("PR #42: ") && err.message().contains("socket hang up"),
        "{}",
        err.message()
    );
    assert_eq!(f.calls("git.getItemText").len(), 3);

    let f = diff_fixture(json!([{ "item": { "path": "/a.ts" }, "changeType": "add" }]));
    f.route("git.getItemText", vec![status(404, "HTTP 404")]);
    let err = adapter(&f).get_diff("repo-id", &id(42)).await.unwrap_err();
    assert!(err.message().contains("HTTP 404"), "{}", err.message());
    assert_eq!(f.calls("git.getItemText").len(), 1);
}

#[tokio::test]
async fn diff_is_empty_without_change_entries() {
    let f = diff_fixture(json!([]));
    let diff = adapter(&f).get_diff("repo-id", &id(42)).await.unwrap();
    assert_eq!(diff, "");
    assert!(f.calls("git.getItemText").is_empty());
}

#[tokio::test]
async fn diff_added_and_deleted_files_read_one_side() {
    let f = diff_fixture(json!([{ "item": { "path": "/src/new-file.ts" }, "changeType": "add" }]));
    let reads = content_by_commit(&f, "", "brand new content\n");
    let diff = adapter(&f).get_diff("repo-id", &id(42)).await.unwrap();
    assert_eq!(reads.load(Ordering::SeqCst), 1);
    assert!(diff.contains("/dev/null"));

    let f =
        diff_fixture(json!([{ "item": { "path": "/src/old-file.ts" }, "changeType": "delete" }]));
    let reads = content_by_commit(&f, "deleted content\n", "");
    let diff = adapter(&f).get_diff("repo-id", &id(42)).await.unwrap();
    assert_eq!(reads.load(Ordering::SeqCst), 1);
    assert!(diff.contains("/dev/null"));
}

#[tokio::test]
async fn diff_renamed_file_uses_original_path() {
    let f = diff_fixture(json!([{
        "item": { "path": "/src/renamed.ts", "originalPath": "/src/original.ts" }, "changeType": "rename"
    }]));
    content_by_commit(&f, "content\n", "content\n");
    let diff = adapter(&f).get_diff("repo-id", &id(42)).await.unwrap();
    assert!(diff.contains("a/src/original.ts") && diff.contains("b/src/renamed.ts"), "{diff}");
}

#[tokio::test]
async fn diff_reports_service_errors() {
    let f = fixture();
    f.route("git.getPullRequestIterations", vec![status(500, "network timeout")]);
    let err = adapter(&f).get_diff("repo-id", &id(42)).await.unwrap_err();
    assert!(err.message().contains("network timeout"), "{}", err.message());
}

#[tokio::test]
async fn diff_uses_the_repo_override_for_every_call() {
    let f = diff_fixture(json!([{ "item": { "path": "/src/foo.ts" }, "changeType": "edit" }]));
    content_by_commit(&f, "a\n", "b\n");
    with_repo(&f, "my-repo").get_diff("ws-48cyxk", &id(99)).await.unwrap();
    for name in
        ["git.getPullRequestIterations", "git.getPullRequestIterationChanges", "git.getItemText"]
    {
        let url = f.call(name).url;
        assert!(url.contains("my-repo") && !url.contains("ws-48cyxk"), "{name}: {url}");
    }

    let f = diff_fixture(json!([{ "item": { "path": "/src/foo.ts" }, "changeType": "edit" }]));
    content_by_commit(&f, "a\n", "b\n");
    adapter(&f).get_diff("fallback-repo", &id(99)).await.unwrap();
    assert!(f.call("git.getItemText").url.contains("fallback-repo"));
}

// ── getCommits ───────────────────────────────────────────────

fn commit_json() -> Value {
    json!({
        "commitId": "abc1234deadbeef0000000000000000000000000",
        "comment": "feat: stream JSONL parser\n\nMore details.",
        "author": { "name": "Alice", "email": "alice@example.com", "date": "2024-01-04T12:34:56Z" },
        "committer": { "name": "Alice", "email": "alice@example.com", "date": "2024-01-04T12:34:56Z" },
        "remoteUrl": "https://dev.azure.com/org/proj/_git/repo/commit/abc1234"
    })
}

#[tokio::test]
async fn commits_map_to_canonical_shape() {
    let f = fixture();
    f.route("git.getPullRequestCommits", vec![ok(one(commit_json()))]);
    let a = adapter(&f);
    let commits = a.get_commits("repo-id", &id(42)).await.unwrap();
    let c = &commits[0];
    assert_eq!(c.short_id, "abc1234");
    assert_eq!(c.subject, "feat: stream JSONL parser");
    assert_eq!(c.message, "feat: stream JSONL parser\n\nMore details.");
    assert_eq!(c.author.display_name, "Alice");
    assert_eq!(c.author.email.as_deref(), Some("alice@example.com"));
    assert_eq!(c.committer.as_ref().unwrap().display_name, "Alice");
    assert_eq!(c.authored_at, "2024-01-04T12:34:56.000Z");
    assert_eq!(c.committed_at.as_deref(), Some("2024-01-04T12:34:56.000Z"));
    assert_eq!(c.url.as_deref(), Some("https://dev.azure.com/org/proj/_git/repo/commit/abc1234"));

    f.route("git.getPullRequestCommits", vec![ok(empty())]);
    assert!(a.get_commits("repo-id", &id(42)).await.unwrap().is_empty());
}

#[tokio::test]
async fn commits_use_the_repo_override() {
    let f = fixture();
    f.route("git.getPullRequestCommits", vec![ok(empty())]);
    with_repo(&f, "my-repo").get_commits("ws-48cyxk", &id(99)).await.unwrap();
    let url = f.call("git.getPullRequestCommits").url;
    assert!(url.contains("my-repo") && !url.contains("ws-48cyxk"), "{url}");
}

// ── getChecks ────────────────────────────────────────────────

fn pr_status() -> Value {
    json!({ "id": 7001, "state": 2, "description": "Build succeeded",
        "targetUrl": "https://example.com/builds/7001",
        "creationDate": "2024-02-01T10:00:00Z", "updatedDate": "2024-02-01T10:03:00Z",
        "context": { "genre": "ci", "name": "build" } })
}

fn commit_status() -> Value {
    json!({ "id": 8001, "state": 3, "description": "Lint failed",
        "targetUrl": "https://example.com/lint/8001",
        "creationDate": "2024-02-01T11:00:00Z", "updatedDate": "2024-02-01T11:00:30Z",
        "context": { "genre": "ci", "name": "lint" } })
}

fn checks_fixture(statuses: Vec<Value>, commit_statuses: Vec<Value>) -> Fixture {
    let f = fixture();
    let mut pr = pr_json(42);
    pr.as_object_mut().unwrap().remove("lastMergeSourceCommit");
    f.route("git.getPullRequestById", vec![ok(pr)]);
    f.route(
        "git.getPullRequestStatuses",
        vec![ok(json!({ "count": statuses.len(), "value": statuses }))],
    );
    f.route(
        "git.getPullRequestIterations",
        vec![ok(one(json!({ "id": 1, "sourceRefCommit": { "commitId": "head-sha-checks" },
            "commonRefCommit": { "commitId": "base-sha-checks" } })))],
    );
    f.route(
        "git.getStatuses",
        vec![ok(json!({ "count": commit_statuses.len(), "value": commit_statuses }))],
    );
    f
}

#[tokio::test]
async fn stale_and_unqualified_statuses_are_excluded_from_current_head_checks() {
    let f = checks_fixture(
        vec![
            json!({ "id": 1, "state": 2, "iterationId": 1, "context": { "name": "stale" } }),
            json!({ "id": 2, "state": 2, "context": { "name": "unqualified" } }),
            json!({ "id": 3, "state": 1, "iterationId": 2, "context": { "name": "current" } }),
        ],
        vec![],
    );
    f.route(
        "git.getPullRequestIterations",
        vec![ok(one(json!({ "id": 2, "sourceRefCommit": { "commitId": "new-head" } })))],
    );
    let a = adapter(&f);
    let checks = a.get_checks("repo", &id(42), Some("new-head"), None).await.unwrap();
    assert_eq!(checks.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), vec!["current"]);
    let commit_call = f.call("git.getStatuses");
    assert!(commit_call.url.contains("new-head"));
    let err = a.get_checks("repo", &id(42), Some("old-head"), None).await.unwrap_err();
    assert!(err.message().contains("head changed"), "{}", err.message());

    f.route("git.getStatuses", vec![status(403, "Permission denied")]);
    let err = a.get_checks("repo", &id(42), Some("new-head"), None).await.unwrap_err();
    assert!(err.message().contains("Permission denied"), "{}", err.message());
}

#[tokio::test]
async fn checks_map_both_status_sources() {
    let f = checks_fixture(vec![pr_status()], vec![commit_status()]);
    let checks = adapter(&f).get_checks("repo-id", &id(42), None, None).await.unwrap();
    assert_eq!(checks.len(), 2);
    let pr = checks.iter().find(|c| c.source == "check").unwrap();
    assert_eq!(pr.id, "pr-status-7001");
    assert_eq!(pr.name, "ci/build");
    assert_eq!(pr.group.as_deref(), Some("ci"));
    assert_eq!(pr.status, "success");
    assert_eq!(pr.description.as_deref(), Some("Build succeeded"));
    assert_eq!(pr.details_url.as_deref(), Some("https://example.com/builds/7001"));
    assert_eq!(pr.duration_ms, Some(180_000));
    let commit = checks.iter().find(|c| c.source == "status").unwrap();
    assert_eq!(commit.id, "commit-status-8001");
    assert_eq!(commit.name, "ci/lint");
    assert_eq!(commit.status, "failure");
    assert!(f.call("git.getStatuses").url.contains("head-sha-checks"));
}

#[tokio::test]
async fn checks_take_the_head_from_the_pr_read() {
    let f = fixture();
    let mut pr = pr_json(42);
    pr["lastMergeSourceCommit"] = json!({ "commitId": "pr-head" });
    f.route("git.getPullRequestById", vec![ok(pr)]);
    f.route("git.getPullRequestStatuses", vec![ok(one(pr_status()))]);
    f.route("git.getStatuses", vec![ok(one(commit_status()))]);
    let a = adapter(&f);
    a.get_pull_request("repo-id", &id(42), false).await.unwrap();
    let checks = a.get_checks("repo-id", &id(42), None, None).await.unwrap();
    assert_eq!(checks.len(), 2);
    assert!(f.calls("git.getPullRequestIterations").is_empty());
    assert!(f.call("git.getStatuses").url.contains("pr-head"));
    assert_eq!(f.calls("git.getPullRequestById").len(), 1);
}

#[tokio::test]
async fn checks_map_every_state() {
    for (state, expected) in [
        (0, "pending"),
        (1, "running"),
        (2, "success"),
        (3, "failure"),
        (4, "failure"),
        (5, "skipped"),
        (6, "warning"),
        (99, "unknown"),
    ] {
        let mut status = pr_status();
        status["state"] = json!(state);
        let f = checks_fixture(vec![status], vec![]);
        let checks = adapter(&f).get_checks("repo-id", &id(42), None, None).await.unwrap();
        assert_eq!(checks[0].status, expected, "state {state}");
    }
}

#[tokio::test]
async fn checks_dedupe_keeping_the_latest_update() {
    let mut older = pr_status();
    older["id"] = json!(1);
    older["updatedDate"] = json!("2024-02-01T09:00:00Z");
    older["description"] = json!("older");
    let mut newer = pr_status();
    newer["id"] = json!(2);
    newer["updatedDate"] = json!("2024-02-01T10:00:00Z");
    newer["description"] = json!("newer");
    let f = checks_fixture(vec![older, newer], vec![]);
    let checks = adapter(&f).get_checks("repo-id", &id(42), None, None).await.unwrap();
    assert_eq!(checks.len(), 1);
    assert_eq!(checks[0].description.as_deref(), Some("newer"));
}

#[tokio::test]
async fn checks_survive_an_iteration_failure() {
    let f = checks_fixture(vec![pr_status()], vec![]);
    f.route("git.getPullRequestIterations", vec![status(500, "boom")]);
    let checks = adapter(&f).get_checks("repo-id", &id(42), None, None).await.unwrap();
    assert_eq!(checks.len(), 1);
    assert_eq!(checks[0].source, "check");
}

#[tokio::test]
async fn checks_skip_commit_statuses_without_iterations() {
    let f = checks_fixture(vec![], vec![]);
    f.route("git.getPullRequestIterations", vec![ok(empty())]);
    let checks = adapter(&f).get_checks("repo-id", &id(42), None, None).await.unwrap();
    assert!(checks.is_empty());
    assert!(f.calls("git.getStatuses").is_empty());
}

#[tokio::test]
async fn checks_use_the_repo_override() {
    let f = checks_fixture(vec![pr_status()], vec![]);
    with_repo(&f, "my-repo").get_checks("ws-48cyxk", &id(99), None, None).await.unwrap();
    for name in ["git.getPullRequestStatuses", "git.getStatuses"] {
        let url = f.call(name).url;
        assert!(url.contains("my-repo") && !url.contains("ws-48cyxk"), "{name}: {url}");
    }
}

#[tokio::test]
async fn checks_name_falls_back_without_context() {
    let mut status = pr_status();
    status.as_object_mut().unwrap().remove("context");
    let f = checks_fixture(vec![status], vec![]);
    let checks = adapter(&f).get_checks("repo-id", &id(42), None, None).await.unwrap();
    assert_eq!(checks[0].name, "status-7001");
}

// ── URL / vote / status mapping ──────────────────────────────

async fn mapped_url(patch: impl FnOnce(&mut Value)) -> String {
    let mut pr = pr_json(42);
    pr.as_object_mut().unwrap().remove("repository");
    patch(&mut pr);
    let f = list_fixture(vec![pr]);
    adapter(&f).list_pull_requests("repo-id", None).await.unwrap().remove(0).url
}

const API_URL: &str =
    "https://dev.azure.com/org/proj/_apis/git/repositories/repo-guid/pullRequests/42";

#[tokio::test]
async fn web_url_mapping() {
    let url = mapped_url(|pr| {
        pr["url"] = json!(API_URL);
        pr["_links"] =
            json!({ "web": { "href": "https://dev.azure.com/org/proj/_git/repo/pullrequest/42" } });
    })
    .await;
    assert_eq!(url, "https://dev.azure.com/org/proj/_git/repo/pullrequest/42");

    let url = mapped_url(|pr| {
        pr["url"] = json!(API_URL);
        pr["repository"] =
            json!({ "webUrl": "https://dev.azure.com/org/proj/_git/my-repo", "name": "my-repo" });
    })
    .await;
    assert_eq!(url, "https://dev.azure.com/org/proj/_git/my-repo/pullrequest/42");

    let url = mapped_url(|pr| {
        pr["url"] = json!(API_URL);
        pr["repository"] = json!({ "name": "my-repo" });
    })
    .await;
    assert_eq!(url, "https://dev.azure.com/org/proj/_git/my-repo/pullrequest/42");
    assert!(!url.contains("/_apis/"));

    let url = mapped_url(|pr| {
        pr["url"] = json!(API_URL);
        pr.as_object_mut().unwrap().remove("pullRequestId");
    })
    .await;
    assert_eq!(url, API_URL);

    let url = mapped_url(|_| {}).await;
    assert_eq!(url, "");
}

#[tokio::test]
async fn vote_mapping() {
    for (vote, expected) in [
        (Some(10), "approved"),
        (Some(5), "approved-with-suggestions"),
        (Some(-10), "rejected"),
        (Some(-5), "waiting-for-author"),
        (Some(0), "no-vote"),
        (None, "no-vote"),
    ] {
        let mut pr = pr_json(42);
        pr["reviewers"] = match vote {
            Some(v) => json!([{ "id": "r1", "displayName": "Bob", "vote": v }]),
            None => json!([{ "id": "r1", "displayName": "Bob" }]),
        };
        let f = list_fixture(vec![pr]);
        let list = adapter(&f).list_pull_requests("repo-id", None).await.unwrap();
        assert_eq!(list[0].reviewers[0].vote, expected, "vote {vote:?}");
    }
}

#[tokio::test]
async fn status_mapping() {
    for (status, draft, expected) in [
        ("active", false, "open"),
        ("completed", false, "merged"),
        ("abandoned", false, "closed"),
        ("active", true, "draft"),
    ] {
        let mut pr = pr_json(42);
        pr["status"] = json!(status);
        pr["isDraft"] = json!(draft);
        let f = list_fixture(vec![pr]);
        let list = adapter(&f).list_pull_requests("repo-id", None).await.unwrap();
        assert_eq!(list[0].status, expected);
    }
}

#[tokio::test]
async fn repo_override_applies_to_every_call_but_not_to_the_mapped_repository_id() {
    let f = fixture();
    f.route("git.getPullRequests", vec![ok(one(pr_json(1)))]);
    f.route("git.createPullRequest", vec![ok(pr_json(1))]);
    f.route("git.updatePullRequest", vec![ok(pr_json(1))]);
    f.route("git.getThreads", vec![ok(empty())]);
    f.route("git.createThread", vec![ok(json!({ "id": 1, "comments": [], "status": "active" }))]);
    f.route("git.getPullRequestById", vec![ok(pr_json(1))]);
    f.route("git.createPullRequestReviewers", vec![ok(empty())]);
    let a = with_repo(&f, "my-repo");
    let list = a.list_pull_requests("ws-48cyxk", None).await.unwrap();
    assert_eq!(list[0].repository_id, "ws-48cyxk");
    let input = CreatePullRequestInput {
        title: "T".into(),
        description: Some(String::new()),
        source_branch: "a".into(),
        target_branch: "b".into(),
        is_draft: None,
        reviewer_ids: None,
        labels: None,
    };
    a.create_pull_request("ws-48cyxk", &input).await.unwrap();
    let update = UpdatePullRequestInput { title: Some("U".into()), ..Default::default() };
    a.update_pull_request("ws-48cyxk", &id(1), &update).await.unwrap();
    a.get_threads("ws-48cyxk", &id(1)).await.unwrap();
    a.create_thread("ws-48cyxk", &id(1), "hi").await.unwrap();
    a.add_reviewers("ws-48cyxk", &id(1), &["u1".into()]).await.unwrap();
    for name in [
        "git.getPullRequests",
        "git.createPullRequest",
        "git.updatePullRequest",
        "git.getThreads",
        "git.createThread",
        "git.createPullRequestReviewers",
    ] {
        let url = f.call(name).url;
        assert!(url.contains("my-repo") && !url.contains("ws-48cyxk"), "{name}: {url}");
    }

    let f = list_fixture(vec![]);
    adapter(&f).list_pull_requests("fallback-repo", None).await.unwrap();
    assert!(f.call("git.getPullRequests").url.contains("fallback-repo"));
}

// ── auto-complete mapping ────────────────────────────────────

fn set_by() -> Value {
    json!({ "id": "user-9", "displayName": "Dana", "uniqueName": "dana@example.com" })
}

fn auto(extra: Value) -> PullRequestAutoMerge {
    let mut pr = pr_json(42);
    for (k, v) in extra.as_object().unwrap() {
        pr[k] = v.clone();
    }
    map_ado_auto_merge(&pr)
}

#[test]
fn auto_merge_mapping() {
    let off = auto(json!({}));
    assert_eq!((off.enabled, off.state.as_str()), (false, "not-enabled"));

    let armed = auto(
        json!({ "autoCompleteSetBy": set_by(), "completionOptions": { "mergeStrategy": 2 }, "mergeStatus": 3 }),
    );
    assert!(armed.enabled);
    assert_eq!(armed.state, "armed");
    assert_eq!(armed.merge_method.as_deref(), Some("squash"));
    let by = armed.enabled_by.unwrap();
    assert_eq!(
        (by.id.as_str(), by.display_name.as_str(), by.email.as_deref()),
        ("user-9", "Dana", Some("dana@example.com"))
    );
    assert!(by.avatar_url.is_none());
    assert!(armed.blocked_reason.is_none());

    let unknown =
        auto(json!({ "autoCompleteSetBy": set_by(), "completionOptions": { "mergeStrategy": 1 } }));
    assert_eq!((unknown.state.as_str(), unknown.merge_method.as_deref()), ("armed", Some("merge")));

    let legacy = auto(
        json!({ "autoCompleteSetBy": set_by(), "completionOptions": { "squashMerge": true }, "mergeStatus": 3 }),
    );
    assert_eq!(legacy.merge_method.as_deref(), Some("squash"));

    let queued = auto(json!({ "autoCompleteSetBy": set_by(), "mergeStatus": 1 }));
    assert_eq!((queued.enabled, queued.state.as_str()), (true, "queued"));

    for (status, reason) in [(2, "conflicts"), (4, "pending-review"), (5, "blocked")] {
        let blocked = auto(json!({ "autoCompleteSetBy": set_by(), "mergeStatus": status }));
        assert_eq!(blocked.state, "blocked");
        assert_eq!(blocked.blocked_reason.as_deref(), Some(reason));
    }
}

#[tokio::test]
async fn auto_merge_surfaces_through_get_pull_request() {
    let f = fixture();
    let mut pr = pr_json(42);
    pr["autoCompleteSetBy"] = set_by();
    pr["completionOptions"] = json!({ "mergeStrategy": 3 });
    pr["mergeStatus"] = json!(1);
    f.route("git.getPullRequestById", vec![ok(pr)]);
    let got = adapter(&f).get_pull_request("repo-id", &id(42), false).await.unwrap();
    let auto = got.auto_merge.unwrap();
    assert_eq!(
        (auto.enabled, auto.state.as_str(), auto.merge_method.as_deref()),
        (true, "queued", Some("rebase"))
    );
}

// ── build validation policies ────────────────────────────────

fn build_policy(over: Value) -> Value {
    let mut policy = json!({
        "evaluationId": "eval-1", "status": "rejected",
        "startedDate": "2024-02-01T10:00:00Z", "completedDate": "2024-02-01T10:05:00Z",
        "configuration": { "id": 3, "isEnabled": true, "isBlocking": true,
            "type": { "id": "0609b952-1397-4640-95ec-e00a01b2c241", "displayName": "Build" },
            "settings": { "displayName": "PR build", "buildDefinitionId": 12 } },
        "context": { "buildId": 555 }
    });
    for (k, v) in over.as_object().unwrap() {
        policy[k] = v.clone();
    }
    policy
}

#[tokio::test]
async fn build_validation_policies_become_checks() {
    let f = fixture();
    let mut pr = pr_json(42);
    pr["repository"]["project"] = json!({ "id": "proj-guid" });
    f.route("git.getPullRequestById", vec![ok(pr)]);
    f.route("git.getPullRequestStatuses", vec![ok(empty())]);
    f.route("git.getStatuses", vec![ok(empty())]);
    f.route(
        "policy.getPolicyEvaluations",
        vec![ok(json!([
            build_policy(json!({})),
            build_policy(json!({ "evaluationId": "eval-2", "status": "notApplicable" })),
            { "evaluationId": "eval-3", "status": "approved", "configuration": { "id": 4, "isEnabled": true,
                "type": { "id": "fa4e907d-c16b-4a4c-9dfa-4906e5d171dd", "displayName": "Minimum number of reviewers" },
                "settings": {} } }
        ]))],
    );
    let checks = adapter(&f).get_checks("repo-id", &id(42), None, None).await.unwrap();
    assert!(f.call("policy.getPolicyEvaluations").url.contains("proj-guid"));
    assert_eq!(checks.len(), 1);
    let c = &checks[0];
    assert_eq!(c.id, "policy-eval-1");
    assert_eq!(c.name, "PR build");
    assert_eq!(c.group.as_deref(), Some("Build validation"));
    assert_eq!(c.status, "failure");
    assert_eq!(c.source, "check");
    assert_eq!(
        c.details_url.as_deref(),
        Some("https://dev.azure.com/org/proj/_build/results?buildId=555")
    );
    assert_eq!(c.duration_ms, Some(300_000));
}

#[test]
fn policy_check_mapping() {
    let status =
        |v: Value| map_policy_check(&build_policy(json!({ "status": v })), None).map(|c| c.status);
    assert_eq!(status(json!(1)).as_deref(), Some("running"));
    assert_eq!(status(json!(0)).as_deref(), Some("pending"));
    assert_eq!(status(json!(2)).as_deref(), Some("success"));
    assert_eq!(status(json!(4)), None);

    let expired = map_policy_check(
        &build_policy(
            json!({ "status": "approved", "context": { "buildId": 1, "isExpired": true } }),
        ),
        None,
    )
    .unwrap();
    assert_eq!(expired.status, "warning");
    assert!(expired.description.unwrap().contains("Expired"));

    let mut optional = build_policy(json!({}));
    optional["configuration"]["isBlocking"] = json!(false);
    assert_eq!(map_policy_check(&optional, None).unwrap().description.as_deref(), Some("Optional"));
    let mut disabled = build_policy(json!({}));
    disabled["configuration"]["isEnabled"] = json!(false);
    assert!(map_policy_check(&disabled, None).is_none());
}

#[tokio::test]
async fn policies_are_skipped_when_pinned_or_when_the_read_fails() {
    let f = fixture();
    let mut pr = pr_json(42);
    pr["repository"]["project"] = json!({ "id": "proj-guid" });
    f.route("git.getPullRequestById", vec![ok(pr)]);
    f.route("git.getPullRequestStatuses", vec![ok(empty())]);
    f.route("git.getStatuses", vec![ok(empty())]);
    f.route("policy.getPolicyEvaluations", vec![status(403, "403")]);
    let checks = adapter(&f).get_checks("repo-id", &id(42), None, None).await.unwrap();
    assert!(checks.is_empty());

    let f = fixture();
    f.route("git.getPullRequestById", vec![ok(pr_json(42))]);
    f.route("git.getPullRequestStatuses", vec![ok(empty())]);
    f.route("git.getStatuses", vec![ok(empty())]);
    f.route(
        "git.getPullRequestIterations",
        vec![ok(one(json!({ "id": 1, "sourceRefCommit": { "commitId": "h" } })))],
    );
    f.route("policy.getPolicyEvaluations", vec![ok(json!([build_policy(json!({}))]))]);
    adapter(&f).get_checks("repo-id", &id(42), Some("h"), None).await.unwrap();
    assert!(f.calls("policy.getPolicyEvaluations").is_empty());
}
