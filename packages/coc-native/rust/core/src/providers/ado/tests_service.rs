//! Ports of `pull-requests-service.test.ts` (the `getGitApi` cache and
//! logging tests have no Rust counterpart).

use serde_json::{json, Value};

use super::rest::{Connection, Fail};
use super::service::PullRequestsRest;
use super::tests::*;
use crate::providers::CancellationToken;

fn rest(f: &Fixture) -> PullRequestsRest {
    PullRequestsRest::new(Connection::new(&f.base, "tok").unwrap(), Some("project".into()))
}

fn page(n: usize) -> Vec<Value> {
    (0..n).map(|id| json!({ "id": id, "state": 2 })).collect()
}

fn list_reply(items: Vec<Value>) -> Reply {
    ok(json!({ "count": items.len(), "value": items }))
}

#[tokio::test]
async fn ref_tip_reads_the_exact_branch_and_rejects_missing_refs() {
    let f = fixture();
    f.route(
        "git.getRefs",
        vec![list_reply(vec![
            json!({ "name": "refs/heads/feature/child", "objectId": "not-the-branch" }),
            json!({ "name": "refs/heads/feature", "objectId": "tip" }),
        ])],
    );
    let r = rest(&f);
    assert_eq!(r.get_ref_tip("repo", "refs/heads/feature").await.unwrap(), "tip");
    assert_eq!(f.call("git.getRefs").query("filter").as_deref(), Some("heads/feature"));
    let err = r.get_ref_tip("repo", "refs/heads/missing").await.unwrap_err();
    assert!(err.message().contains("unavailable"), "{err:?}");
    f.route("git.getRefs", vec![status(403, "Permission denied")]);
    let err = r.get_ref_tip("repo", "refs/heads/feature").await.unwrap_err();
    assert!(err.text().contains("Permission denied") || err.status() == Some(403), "{err:?}");
}

#[tokio::test]
async fn strict_reads_preserve_the_exact_transport_error() {
    let f = fixture();
    for name in ["git.getPullRequestIterations", "git.getPullRequestStatuses", "git.getStatuses"] {
        f.route(name, vec![status(401, "Denied")]);
    }
    let r = rest(&f);
    let err = r.get_pull_request_iterations("repo", 42, true, None).await.unwrap_err();
    assert!(matches!(err, Fail::Ado(_)) && err.status() == Some(401), "{err:?}");
    let err = r.get_pull_request_iterations("repo", 42, false, None).await.unwrap_err();
    assert!(matches!(err, Fail::Wrapped { .. }), "{err:?}");
    assert!(err.message().starts_with("Failed to get iterations for PR 42"));

    let err = r.get_pull_request_statuses("repo", 42, true, None).await.unwrap_err();
    assert_eq!(err.status(), Some(401));
    assert!(r.get_pull_request_statuses("repo", 42, false, None).await.unwrap().is_empty());

    let err = r.get_commit_statuses("repo", "head", true, None).await.unwrap_err();
    assert_eq!(err.status(), Some(401));
    assert!(r.get_commit_statuses("repo", "head", false, None).await.unwrap().is_empty());
}

#[tokio::test]
async fn cancellation_is_checked_before_and_after_acquiring_the_api() {
    let f = fixture();
    f.route("git.getPullRequestIterations", vec![list_reply(vec![])]);
    f.route("git.getPullRequestStatuses", vec![list_reply(vec![])]);
    f.route("git.getStatuses", vec![list_reply(vec![])]);
    let r = rest(&f);
    let token = CancellationToken::new();
    token.cancel();
    let results = [
        r.get_pull_request_iterations("repo", 42, false, Some(&token)).await,
        r.get_pull_request_statuses("repo", 42, false, Some(&token)).await,
        r.get_commit_statuses("repo", "head", false, Some(&token)).await,
    ];
    for result in results {
        assert!(matches!(result, Err(Fail::Aborted)));
    }
    for name in ["git.getPullRequestIterations", "git.getPullRequestStatuses", "git.getStatuses"] {
        assert!(f.calls(name).is_empty(), "{name}");
    }
}

#[tokio::test]
async fn strict_commit_statuses_read_every_page_with_latest_only() {
    let f = fixture();
    let full = page(1000);
    f.route(
        "git.getStatuses",
        vec![
            list_reply(full.clone()),
            list_reply(full.clone()),
            list_reply(vec![json!({ "id": 2000, "state": 3 })]),
        ],
    );
    let statuses = rest(&f).get_commit_statuses("repo-1", "sha-1", true, None).await.unwrap();
    assert_eq!(statuses.len(), 2001);
    let calls = f.calls("git.getStatuses");
    let view: Vec<_> =
        calls.iter().map(|c| (c.query("top"), c.query("skip"), c.query("latestOnly"))).collect();
    let expect =
        |skip: &str| (Some("1000".to_string()), Some(skip.to_string()), Some("true".to_string()));
    assert_eq!(view, vec![expect("0"), expect("1000"), expect("2000")]);
    assert!(calls[0].url.contains("sha-1") && calls[0].url.contains("repo-1"), "{}", calls[0].url);
}

#[tokio::test]
async fn strict_commit_statuses_confirm_completion_after_an_exactly_full_page() {
    let f = fixture();
    f.route("git.getStatuses", vec![list_reply(page(1000)), list_reply(vec![])]);
    let statuses = rest(&f).get_commit_statuses("repo", "head", true, None).await.unwrap();
    assert_eq!(statuses.len(), 1000);
    assert_eq!(f.calls("git.getStatuses").len(), 2);
}

#[tokio::test]
async fn strict_commit_statuses_reject_missing_later_pages_and_preserve_later_errors() {
    let f = fixture();
    f.route("git.getStatuses", vec![list_reply(page(1000)), ok(Value::Null)]);
    let err = rest(&f).get_commit_statuses("repo", "head", true, None).await.unwrap_err();
    assert!(err.message().contains("Commit statuses are unavailable"), "{err:?}");

    let f = fixture();
    f.route("git.getStatuses", vec![list_reply(page(1000)), status(401, "Denied")]);
    let err = rest(&f).get_commit_statuses("repo", "head", true, None).await.unwrap_err();
    assert_eq!(err.status(), Some(401));
}

#[tokio::test]
async fn strict_commit_statuses_preserve_cancellation_and_stop_paging() {
    let f = fixture();
    let token = CancellationToken::new();
    let inner = token.clone();
    let full = page(1000);
    f.dynamic("git.getStatuses", move |_| {
        inner.cancel();
        list_reply(full.clone())
    });
    let err = rest(&f).get_commit_statuses("repo", "head", true, Some(&token)).await.unwrap_err();
    assert!(matches!(err, Fail::Aborted), "{err:?}");
    assert_eq!(f.calls("git.getStatuses").len(), 1);
}

#[tokio::test]
async fn commit_statuses_best_effort_reads_one_unpaged_request() {
    let f = fixture();
    f.route("git.getStatuses", vec![list_reply(vec![json!({ "id": 1 })])]);
    let statuses = rest(&f).get_commit_statuses("repo", "head", false, None).await.unwrap();
    assert_eq!(statuses.len(), 1);
    let call = f.call("git.getStatuses");
    assert_eq!(call.query("top"), None);
    assert_eq!(call.query("latestOnly").as_deref(), Some("true"));
}

#[tokio::test]
async fn file_content_reads_text_at_the_commit_version() {
    let f = fixture();
    f.route(
        "git.getItemText",
        vec![Reply { status: 200, body: b"hello world".to_vec(), content_type: "text/plain" }],
    );
    let text = rest(&f).get_file_content("repo-1", "/src/foo.ts", "abc123", false).await.unwrap();
    assert_eq!(text, "hello world");
    let call = f.call("git.getItemText");
    assert_eq!(call.query("versionDescriptor.version").as_deref(), Some("abc123"));
    assert_eq!(call.query("versionDescriptor.versionType").as_deref(), Some("2"));
    assert_eq!(call.query("path").as_deref(), Some("/src/foo.ts"));
}

#[tokio::test]
async fn file_content_is_empty_on_failure_unless_strict() {
    let f = fixture();
    f.route("git.getItemText", vec![status(404, "TF401174: File not found")]);
    let r = rest(&f);
    assert_eq!(r.get_file_content("repo-1", "/new.ts", "abc", false).await.unwrap(), "");
    let err = r.get_file_content("repo-1", "/new.ts", "abc", true).await.unwrap_err();
    assert!(err.message().contains("TF401174") || err.status() == Some(404), "{err:?}");
    f.route(
        "git.getItemText",
        vec![Reply { status: 200, body: vec![], content_type: "text/plain" }],
    );
    assert_eq!(r.get_file_content("repo-1", "/empty", "sha", true).await.unwrap(), "");
}

#[tokio::test]
async fn file_bytes_keep_binary_content_and_fail_on_errors() {
    let f = fixture();
    f.route(
        "git.getItemContent",
        vec![Reply { status: 200, body: vec![0, 1, 2], content_type: "application/octet-stream" }],
    );
    let r = rest(&f);
    assert_eq!(r.get_file_bytes("repo-1", "/bin", "sha").await.unwrap(), vec![0, 1, 2]);
    let call = f.call("git.getItemContent");
    assert_eq!(call.query("versionDescriptor.version").as_deref(), Some("sha"));
    f.route("git.getItemContent", vec![status(404, "gone")]);
    assert!(r.get_file_bytes("repo-1", "/bin", "sha").await.is_err());
}

#[tokio::test]
async fn pull_request_reads_and_writes() {
    let f = fixture();
    let r = rest(&f);
    f.route(
        "git.getPullRequests",
        vec![list_reply(vec![json!({ "pullRequestId": 1 }), json!({ "pullRequestId": 2 })])],
    );
    let prs =
        r.list_pull_requests("repo-id", json!({ "status": 1 }), Some(10), Some(5)).await.unwrap();
    assert_eq!(prs.len(), 2);
    let call = f.call("git.getPullRequests");
    assert_eq!(
        (call.query("$top").as_deref(), call.query("$skip").as_deref()),
        (Some("10"), Some("5"))
    );
    assert_eq!(call.query("searchCriteria.status").as_deref(), Some("1"));

    f.route("git.getPullRequests", vec![ok(Value::Null)]);
    assert!(r.list_pull_requests("repo-id", json!({}), None, None).await.unwrap().is_empty());
    f.route("git.getPullRequests", vec![status(500, "boom")]);
    let err = r.list_pull_requests("repo-id", json!({}), None, None).await.unwrap_err();
    assert!(err.message().contains("Failed to list pull requests for repo repo-id"), "{err:?}");

    f.route("git.getPullRequestById", vec![ok(json!({ "pullRequestId": 42, "title": "Test PR" }))]);
    assert_eq!(r.get_pull_request_by_id(42).await.unwrap()["title"], "Test PR");
    f.route("git.getPullRequestById", vec![ok(Value::Null)]);
    let err = r.get_pull_request_by_id(99).await.unwrap_err();
    assert!(matches!(err, Fail::NotFound(_)));
    assert_eq!(err.message(), "ADO pull request #99 not found");

    f.route("git.createPullRequest", vec![ok(json!({ "pullRequestId": 3 }))]);
    let payload = json!({ "title": "New PR", "sourceRefName": "refs/heads/feature", "reviewers": [{ "id": "user-1" }] });
    r.create_pull_request("repo-id", payload.clone()).await.unwrap();
    assert_eq!(f.call("git.createPullRequest").body, payload);

    f.route("git.updatePullRequest", vec![ok(json!({ "pullRequestId": 1 }))]);
    r.update_pull_request("repo-id", 1, json!({ "title": "Updated" })).await.unwrap();
    assert_eq!(f.call("git.updatePullRequest").body, json!({ "title": "Updated" }));
}

#[tokio::test]
async fn iterations_changes_and_commits_wrap_failures() {
    let f = fixture();
    let r = rest(&f);
    f.route(
        "git.getPullRequestIterations",
        vec![list_reply(vec![json!({ "id": 1 }), json!({ "id": 2 })])],
    );
    assert_eq!(r.get_pull_request_iterations("repo-1", 42, false, None).await.unwrap().len(), 2);
    assert_eq!(
        f.call("git.getPullRequestIterations").query("includeCommits").as_deref(),
        Some("false")
    );
    f.route("git.getPullRequestIterations", vec![ok(Value::Null)]);
    assert!(r.get_pull_request_iterations("repo-1", 42, false, None).await.unwrap().is_empty());

    f.route(
        "git.getPullRequestIterationChanges",
        vec![ok(json!({ "changeEntries": [{ "changeTrackingId": 1 }] }))],
    );
    let changes = r.get_pull_request_iteration_changes("repo-1", 42, 3, None, None).await.unwrap();
    assert_eq!(changes["changeEntries"][0]["changeTrackingId"], 1);
    f.route("git.getPullRequestIterationChanges", vec![ok(Value::Null)]);
    assert_eq!(
        r.get_pull_request_iteration_changes("repo-1", 42, 3, None, None).await.unwrap(),
        json!({ "changeEntries": [] })
    );
    f.route("git.getPullRequestIterationChanges", vec![status(500, "timeout")]);
    let err = r.get_pull_request_iteration_changes("repo-1", 42, 3, None, None).await.unwrap_err();
    assert!(
        err.message().starts_with("Failed to get iteration changes for PR 42, iteration 3"),
        "{err:?}"
    );

    f.route("git.getPullRequestCommits", vec![list_reply(vec![json!({ "commitId": "a" })])]);
    assert_eq!(r.get_pull_request_commits("repo-id", 42).await.unwrap().len(), 1);
    f.route("git.getPullRequestCommits", vec![ok(Value::Null)]);
    assert!(r.get_pull_request_commits("repo-id", 42).await.unwrap().is_empty());
    f.route("git.getPullRequestCommits", vec![status(500, "timeout")]);
    let err = r.get_pull_request_commits("repo-id", 42).await.unwrap_err();
    assert!(err.message().starts_with("Failed to get commits for PR 42"), "{err:?}");
}

#[tokio::test]
async fn threads_and_reviewers_delegate() {
    let f = fixture();
    let r = rest(&f);
    f.route("git.createThread", vec![ok(json!({ "id": 20, "comments": [] }))]);
    let thread = json!({ "comments": [{ "content": "LGTM" }] });
    assert_eq!(r.create_thread("repo-id", 1, thread.clone()).await.unwrap()["id"], 20);
    assert_eq!(f.call("git.createThread").body, thread);
    f.route("git.getThreads", vec![list_reply(vec![json!({ "id": 1 })])]);
    assert_eq!(r.get_threads("repo-id", 1).await.unwrap().len(), 1);
    f.route("git.createPullRequestReviewers", vec![list_reply(vec![json!({ "id": "u" })])]);
    assert_eq!(r.add_reviewers("repo-id", 1, vec![json!({ "id": "u" })]).await.unwrap().len(), 1);
    f.route("git.getPullRequestReviewers", vec![list_reply(vec![json!({ "id": "u" })])]);
    assert_eq!(r.get_reviewers("repo-id", 1).await.unwrap().len(), 1);
}

#[tokio::test]
async fn git_client_failures_are_wrapped() {
    let bad = Connection::new("http://127.0.0.1:1", "tok").unwrap();
    let err = PullRequestsRest::new(bad, None)
        .list_pull_requests("repo-id", json!({}), None, None)
        .await
        .unwrap_err();
    assert!(matches!(err, Fail::Wrapped { .. }), "{err:?}");
    assert!(err.message().contains("Failed to get Git API client"), "{err:?}");
}

#[test]
fn wrapped_errors_keep_the_status_of_their_cause() {
    let err = Fail::wrap("Failed to update", Fail::Http { status: 404, message: "gone".into() });
    match err.into_provider() {
        crate::providers::error::ProviderError::Http { status, message, error_kind } => {
            assert_eq!(
                (status, message.as_str(), error_kind.as_str()),
                (404, "Failed to update", "not-found")
            );
        }
        other => panic!("expected Http, got {other:?}"),
    }
    let plain = Fail::wrap("Failed", Fail::plain("boom")).into_provider();
    assert!(matches!(plain, crate::providers::error::ProviderError::Other { .. }), "{plain:?}");
}
