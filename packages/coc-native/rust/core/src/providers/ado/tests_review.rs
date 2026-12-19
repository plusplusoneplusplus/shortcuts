//! Ports of `ado-review-writes.test.ts`.

use serde_json::{json, Value};

use super::tests::*;
use super::{ado_build_id_from_url, pick_ado_failed_log_record, AdoCurrentUserId, AdoPullRequests};
use crate::providers::error::ProviderError;
use crate::providers::service::PullRequestsService;
use crate::providers::types::*;

fn active_pr() -> Value {
    json!({
        "pullRequestId": 42, "title": "Fix bug", "status": 1, "isDraft": false, "mergeStatus": 3,
        "lastMergeSourceCommit": { "commitId": "head1" }, "lastMergeTargetCommit": { "commitId": "base1" },
    })
}

fn review_fixture() -> Fixture {
    let f = fixture();
    f.dynamic("git.createThread", |seen| {
        let content = seen.body["comments"][0]["content"].clone();
        let mut thread = json!({
            "id": 7, "status": 1,
            "comments": [{ "id": 1, "content": content, "author": { "id": "me", "displayName": "Me" } }],
        });
        if let Some(context) = seen.body.get("threadContext") {
            thread["threadContext"] = context.clone();
        }
        ok(thread)
    });
    f.route(
        "git.createComment",
        vec![ok(json!({ "id": 2, "content": "reply", "author": { "id": "me", "displayName": "Me" }, "publishedDate": "2026-12-15T00:00:00Z" }))],
    );
    f.route("git.updateThread", vec![ok(json!({ "id": 7, "status": 2 }))]);
    f.route("git.createPullRequestReviewer", vec![ok(json!({ "id": "me", "vote": 10 }))]);
    f.route("git.getPullRequestById", vec![ok(active_pr())]);
    f.route(
        "git.updatePullRequest",
        vec![ok(json!({ "status": 3, "lastMergeCommit": { "commitId": "merged1" }, "pullRequestId": 42 }))],
    );
    f
}

fn voter(f: &Fixture) -> AdoPullRequests {
    AdoPullRequests::new(
        &f.base,
        "tok".into(),
        Some("proj".into()),
        Some("repo".into()),
        Some(AdoCurrentUserId::Fixed("me".into())),
    )
    .unwrap()
}

fn comment_at(
    file: &str,
    start: Option<i64>,
    end: i64,
    side: Option<&str>,
    body: &str,
) -> NewReviewComment {
    NewReviewComment {
        position: ReviewCommentPosition {
            file_path: file.into(),
            end_line: end,
            start_line: start,
            side: side.map(str::to_string),
        },
        body: body.into(),
    }
}

fn review(
    event: &str,
    body: Option<&str>,
    comments: Option<Vec<NewReviewComment>>,
) -> SubmitReviewInput {
    SubmitReviewInput { event: event.into(), body: body.map(str::to_string), comments }
}

#[tokio::test]
async fn get_threads_marks_system_threads_as_taking_no_replies() {
    let f = review_fixture();
    f.route(
        "git.getThreads",
        vec![ok(json!({ "count": 2, "value": [
            { "id": 1, "status": 1, "comments": [{ "id": 1, "content": "Please rename", "commentType": 1 }] },
            { "id": 2, "status": 1, "comments": [{ "id": 1, "content": "Me voted 10", "commentType": 3 }] },
        ] }))],
    );
    let threads = voter(&f).get_threads("repo", &id(42)).await.unwrap();
    let view: Vec<_> = threads
        .iter()
        .map(|t| (t.id.as_string(), t.kind.clone(), t.can_reply, t.can_resolve))
        .collect();
    assert_eq!(
        view,
        vec![
            ("1".to_string(), Some("discussion".to_string()), Some(true), Some(true)),
            ("2".to_string(), Some("system".to_string()), Some(false), Some(false)),
        ]
    );
}

#[tokio::test]
async fn submit_review_posts_line_comments_the_body_and_the_approve_vote() {
    let f = review_fixture();
    let input = review(
        "approve",
        Some("Looks good"),
        Some(vec![
            comment_at("src/a.ts", None, 5, None, "nit"),
            comment_at("/src/b.ts", Some(2), 4, Some("left"), "old side"),
        ]),
    );
    let result = voter(&f).submit_review("repo", &id(42), &input).await.unwrap();
    assert_eq!(result.id, "");
    let threads = f.calls("git.createThread");
    assert_eq!(threads.len(), 3);
    let first = &threads[0].body;
    assert_eq!(first["comments"][0]["content"], "nit");
    assert_eq!(first["comments"][0]["commentType"], 1);
    assert_eq!(first["threadContext"]["filePath"], "/src/a.ts");
    assert_eq!(first["threadContext"]["rightFileStart"], json!({ "line": 5, "offset": 1 }));
    assert_eq!(first["threadContext"]["rightFileEnd"], json!({ "line": 5, "offset": 1 }));
    let second = &threads[1].body["threadContext"];
    assert_eq!(second["filePath"], "/src/b.ts");
    assert_eq!(second["leftFileStart"], json!({ "line": 2, "offset": 1 }));
    assert_eq!(second["leftFileEnd"], json!({ "line": 4, "offset": 1 }));
    assert!(threads[2].body.get("threadContext").is_none_or(Value::is_null));
    let vote = f.call("git.createPullRequestReviewer");
    assert_eq!(vote.body["vote"], 10);
    assert!(vote.url.contains("/proj/repo/42/me"), "{}", vote.url);
}

#[tokio::test]
async fn request_changes_votes_waiting_for_author_and_comment_does_not_vote() {
    let f = review_fixture();
    let a = voter(&f);
    a.submit_review("repo", &id(42), &review("request-changes", Some("fix it"), None))
        .await
        .unwrap();
    assert_eq!(f.call("git.createPullRequestReviewer").body["vote"], -5);
    let before = f.calls("git.createPullRequestReviewer").len();
    a.submit_review("repo", &id(42), &review("comment", Some("fyi"), None)).await.unwrap();
    assert_eq!(f.calls("git.createPullRequestReviewer").len(), before);
}

#[tokio::test]
async fn request_changes_without_a_body_only_casts_the_vote() {
    let f = review_fixture();
    voter(&f)
        .submit_review("repo", &id(42), &review("request-changes", Some(""), None))
        .await
        .unwrap();
    assert_eq!(f.call("git.createPullRequestReviewer").body["vote"], -5);
    assert!(f.calls("git.createThread").is_empty());
}

#[tokio::test]
async fn submit_review_fails_before_posting_when_the_voter_is_unknown() {
    let f = review_fixture();
    let a = AdoPullRequests::new(
        &f.base,
        "tok".into(),
        Some("proj".into()),
        Some("repo".into()),
        Some(AdoCurrentUserId::lazy(|| async { None })),
    )
    .unwrap();
    let input = review("approve", None, Some(vec![comment_at("a", None, 1, None, "x")]));
    let err = a.submit_review("repo", &id(42), &input).await.unwrap_err();
    assert!(err.to_string().contains("signed-in"), "{err}");
    assert!(f.calls("git.createThread").is_empty());
}

#[tokio::test]
async fn create_review_thread_maps_the_created_thread() {
    let f = review_fixture();
    let input = CreateReviewThreadInput {
        body: "hi".into(),
        position: Some(ReviewCommentPosition {
            file_path: "x.ts".into(),
            end_line: 3,
            start_line: None,
            side: None,
        }),
    };
    let thread = voter(&f).create_review_thread("repo", &id(42), &input).await.unwrap();
    assert_eq!(thread.id.as_string(), "7");
    let context = thread.thread_context.unwrap();
    assert_eq!(context.file_path.as_deref(), Some("/x.ts"));
    assert_eq!((context.start_line, context.end_line), (Some(3), Some(3)));
    assert_eq!(context.side.as_deref(), Some("right"));
    assert_eq!(thread.comments[0].body, "hi");
}

#[tokio::test]
async fn reply_to_thread_posts_a_child_of_the_first_comment() {
    let f = review_fixture();
    let comment = voter(&f).reply_to_thread("repo", &id(42), "7", "reply").await.unwrap();
    let sent = f.call("git.createComment");
    assert_eq!(sent.body, json!({ "content": "reply", "parentCommentId": 1, "commentType": 1 }));
    assert!(sent.url.contains("/proj/repo/42/7"), "{}", sent.url);
    assert_eq!(comment.id.as_string(), "2");
    assert_eq!(comment.body, "reply");
    assert!(comment.created_at.starts_with("2026-12-15T00:00:00"), "{}", comment.created_at);
}

#[tokio::test]
async fn set_thread_resolved_sets_fixed_or_active() {
    let f = review_fixture();
    let a = voter(&f);
    a.set_thread_resolved("repo", &id(42), "7", true).await.unwrap();
    assert_eq!(f.call("git.updateThread").body, json!({ "status": 2 }));
    a.set_thread_resolved("repo", &id(42), "7", false).await.unwrap();
    assert_eq!(f.call("git.updateThread").body, json!({ "status": 1 }));
}

#[tokio::test]
async fn set_thread_status_sends_every_state_and_get_threads_reads_them_back() {
    let f = review_fixture();
    let a = voter(&f);
    let states = ["active", "resolved", "wont-fix", "closed", "by-design", "pending"];
    for s in states {
        a.set_thread_status("repo", &id(42), "7", s).await.unwrap();
    }
    let sent: Vec<_> =
        f.calls("git.updateThread").iter().map(|c| c.body["status"].clone()).collect();
    assert_eq!(sent, (1..=6).map(|n| json!(n)).collect::<Vec<_>>());
    let value: Vec<Value> =
        (1..=6).map(|n| json!({ "id": n, "status": n, "comments": [] })).collect();
    f.route("git.getThreads", vec![ok(json!({ "count": 6, "value": value }))]);
    let read: Vec<_> =
        a.get_threads("repo", &id(42)).await.unwrap().into_iter().map(|t| t.status).collect();
    assert_eq!(read, states.map(String::from).to_vec());
}

#[tokio::test]
async fn casts_the_extra_ado_votes() {
    let f = review_fixture();
    let a = voter(&f);
    for event in ["approve-with-suggestions", "reject", "reset-vote"] {
        a.submit_review("repo", &id(42), &review(event, None, None)).await.unwrap();
    }
    let votes: Vec<_> =
        f.calls("git.createPullRequestReviewer").iter().map(|c| c.body["vote"].clone()).collect();
    assert_eq!(votes, vec![json!(5), json!(-10), json!(0)]);
}

#[tokio::test]
async fn set_reviewer_required_keeps_the_vote_and_flips_the_flag() {
    let f = review_fixture();
    f.route(
        "git.getPullRequestReviewers",
        vec![ok(json!({ "count": 1, "value": [{ "id": "u1", "displayName": "Ann", "vote": 5, "isRequired": false }] }))],
    );
    f.route(
        "git.createPullRequestReviewer",
        vec![ok(json!({ "id": "u1", "displayName": "Ann", "vote": 5, "isRequired": true }))],
    );
    let a = voter(&f);
    let reviewer = a.set_reviewer_required("repo", &id(42), "u1", true).await.unwrap();
    let sent = f.call("git.createPullRequestReviewer");
    assert_eq!(sent.body, json!({ "vote": 5, "isRequired": true }));
    assert_eq!((reviewer.identity.display_name.as_str(), reviewer.is_required), ("Ann", true));
    let err = a.set_reviewer_required("repo", &id(42), "nobody", true).await.unwrap_err();
    assert!(matches!(err, ProviderError::Http { status: 404, .. }), "{err:?}");
}

fn check(details_url: Option<&str>, raw: Option<Value>) -> PullRequestCheck {
    PullRequestCheck {
        id: "check-1".into(),
        name: "CI".into(),
        group: None,
        status: "failure".into(),
        source: "check".into(),
        description: None,
        details_url: details_url.map(str::to_string),
        raw,
        ..serde_json::from_value(
            json!({ "id": "x", "name": "x", "status": "x", "source": "check" }),
        )
        .unwrap()
    }
}

fn timeline(records: Value) -> Reply {
    ok(json!({ "records": records }))
}

#[tokio::test]
async fn check_log_reads_the_last_failed_task_and_strips_timestamps() {
    let f = review_fixture();
    f.route(
        "build.getBuildTimeline",
        vec![timeline(json!([
            { "name": "Checkout", "type": "Task", "result": "succeeded", "log": { "id": 3 }, "finishTime": "2026-12-15T00:00:01Z" },
            { "name": "Build", "type": "Task", "result": "failed", "log": { "id": 5 }, "finishTime": "2026-12-15T00:00:05Z" },
            { "name": "Job", "type": "Job", "result": "failed", "log": { "id": 9 }, "finishTime": "2026-12-15T00:00:09Z" },
        ]))],
    );
    f.route(
        "build.getBuildLogLines",
        vec![ok(json!({ "count": 3, "value": [
            "2026-12-15T02:01:33.1234567Z line 1",
            "2026-12-15T02:01:34.0000000Z line 2",
            "line 3",
        ] }))],
    );
    let url = "https://dev.azure.com/o/p/_build/results?buildId=77&view=logs";
    let log = voter(&f).get_check_log("repo", &id(42), &check(Some(url), None), 2).await.unwrap();
    assert!(f.call("build.getBuildTimeline").url.contains("/proj/77"));
    assert!(
        f.call("build.getBuildLogLines").url.contains("/proj/77/5"),
        "{}",
        f.call("build.getBuildLogLines").url
    );
    assert_eq!(log.lines, vec!["line 2", "line 3"]);
    assert_eq!(log.total_lines, 3);
    assert_eq!(log.step.as_deref(), Some("Build"));
    assert_eq!(log.url.as_deref(), Some(url));
}

#[tokio::test]
async fn check_log_falls_back_to_the_raw_status_target_url() {
    let f = review_fixture();
    f.route(
        "build.getBuildTimeline",
        vec![timeline(
            json!([{ "name": "Only", "type": "Task", "result": "succeeded", "log": { "id": 1 } }]),
        )],
    );
    f.route("build.getBuildLogLines", vec![ok(json!({ "count": 1, "value": ["a"] }))]);
    let raw = json!({ "targetUrl": "https://x/_build/results?buildId=5" });
    let log = voter(&f).get_check_log("repo", &id(42), &check(None, Some(raw)), 10).await.unwrap();
    assert_eq!(log.step.as_deref(), Some("Only"));
    assert_eq!(log.lines, vec!["a"]);
}

#[tokio::test]
async fn check_log_rejects_checks_without_a_build() {
    let f = review_fixture();
    let err = voter(&f)
        .get_check_log("repo", &id(42), &check(Some("https://example.com/status"), None), 10)
        .await
        .unwrap_err();
    assert!(matches!(err, ProviderError::Precondition { .. }), "{err:?}");
}

#[tokio::test]
async fn check_log_rejects_builds_without_logs() {
    let f = review_fixture();
    f.route("build.getBuildTimeline", vec![timeline(json!([{ "name": "Queued", "type": "Job" }]))]);
    let err = voter(&f)
        .get_check_log("repo", &id(42), &check(Some("https://x?buildId=1"), None), 10)
        .await
        .unwrap_err();
    assert!(matches!(err, ProviderError::Precondition { .. }), "{err:?}");
}

#[test]
fn check_log_helpers() {
    assert_eq!(
        ado_build_id_from_url(Some("https://dev.azure.com/o/p/_build/results?buildId=12")),
        Some(12)
    );
    assert_eq!(ado_build_id_from_url(Some("https://x/_apis/build/builds/34")), Some(34));
    assert_eq!(ado_build_id_from_url(None), None);
    let records = vec![json!({ "name": "a", "log": { "id": 1 }, "result": 2, "type": "Task" })];
    assert_eq!(pick_ado_failed_log_record(&records).and_then(|r| r["name"].as_str()), Some("a"));
}

#[tokio::test]
async fn merge_completes_with_the_head_commit_and_options() {
    let f = review_fixture();
    let input = MergePullRequestInput {
        merge_method: Some("squash".into()),
        delete_source_branch: Some(true),
        commit_title: Some("Title".into()),
        commit_message: Some("Body".into()),
        expected_head_sha: Some("head1".into()),
    };
    let result = voter(&f).merge_pull_request("repo", &id(42), &input).await.unwrap();
    assert_eq!(
        f.call("git.updatePullRequest").body,
        json!({
            "status": 3,
            "lastMergeSourceCommit": { "commitId": "head1" },
            "completionOptions": { "mergeStrategy": 2, "deleteSourceBranch": true, "mergeCommitMessage": "Title\n\nBody" },
        })
    );
    assert_eq!(
        result,
        MergePullRequestResult { merged: true, merge_commit_sha: Some("merged1".into()) }
    );
}

#[tokio::test]
async fn merge_reports_not_merged_when_ado_finishes_later() {
    let f = review_fixture();
    f.route("git.updatePullRequest", vec![ok(json!({ "status": 1 }))]);
    let result = voter(&f)
        .merge_pull_request("repo", &id(42), &MergePullRequestInput::default())
        .await
        .unwrap();
    assert_eq!(result, MergePullRequestResult { merged: false, merge_commit_sha: None });
}

#[tokio::test]
async fn merge_refuses_unmergeable_pull_requests() {
    for (patch, message) in [
        (json!({ "status": 3 }), "not active"),
        (json!({ "isDraft": true }), "draft"),
        (json!({ "mergeStatus": 2 }), "conflicts"),
        (json!({ "mergeStatus": 4 }), "policy"),
    ] {
        let f = review_fixture();
        let mut pr = active_pr();
        pr.as_object_mut().unwrap().extend(patch.as_object().unwrap().clone());
        f.route("git.getPullRequestById", vec![ok(pr)]);
        let err = voter(&f)
            .merge_pull_request("repo", &id(42), &MergePullRequestInput::default())
            .await
            .unwrap_err();
        assert!(err.to_string().contains(message), "{message}: {err}");
        assert!(f.calls("git.updatePullRequest").is_empty());
    }
}

#[tokio::test]
async fn merge_refuses_when_the_head_moved() {
    let f = review_fixture();
    let input =
        MergePullRequestInput { expected_head_sha: Some("other".into()), ..Default::default() };
    let err = voter(&f).merge_pull_request("repo", &id(42), &input).await.unwrap_err();
    assert!(matches!(err, ProviderError::Precondition { .. }), "{err:?}");
}

#[tokio::test]
async fn merge_maps_provider_400_and_409_to_a_precondition_with_its_message() {
    for code in [400, 409] {
        let f = review_fixture();
        f.route(
            "git.updatePullRequest",
            vec![status(code, r#"{"message":"TF401181: policies not met"}"#)],
        );
        let err = voter(&f)
            .merge_pull_request("repo", &id(42), &MergePullRequestInput::default())
            .await
            .unwrap_err();
        assert!(matches!(err, ProviderError::Precondition { .. }), "{err:?}");
        assert!(err.to_string().contains("TF401181: policies not met"), "{err}");
    }
}

#[tokio::test]
async fn merge_passes_other_provider_errors_through() {
    let f = review_fixture();
    f.route("git.updatePullRequest", vec![status(500, "boom")]);
    let err = voter(&f)
        .merge_pull_request("repo", &id(42), &MergePullRequestInput::default())
        .await
        .unwrap_err();
    assert!(!matches!(err, ProviderError::Precondition { .. }), "{err:?}");
}

#[tokio::test]
async fn merge_without_a_head_commit_omits_the_field() {
    let f = review_fixture();
    let mut pr = active_pr();
    pr.as_object_mut().unwrap().remove("lastMergeSourceCommit");
    f.route("git.getPullRequestById", vec![ok(pr)]);
    voter(&f).merge_pull_request("repo", &id(42), &MergePullRequestInput::default()).await.unwrap();
    let body = f.call("git.updatePullRequest").body;
    assert!(body.get("lastMergeSourceCommit").is_none(), "{body}");
}

#[tokio::test]
async fn an_unknown_thread_status_is_not_sent_as_null() {
    let f = review_fixture();
    voter(&f).set_thread_status("repo", &id(42), "7", "bogus").await.unwrap();
    assert_eq!(f.call("git.updateThread").body, json!({}));
}
