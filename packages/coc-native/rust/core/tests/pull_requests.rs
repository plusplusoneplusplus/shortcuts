use coc_native_core::shared_git::pull_requests::{
    collect_plan, detect, parse_url, synthetic_remote,
};
use coc_native_core::shared_git::pull_requests::{
    compare_created_desc, sort_created_desc, PullRequestSortFacts,
};
use serde_json::json;

#[test]
fn created_order_keeps_stable_ties_and_invalid_dates_last() {
    let prs = [
        PullRequestSortFacts { created_at_ms: f64::NAN, number: 99.0 },
        PullRequestSortFacts { created_at_ms: 10.0, number: 2.0 },
        PullRequestSortFacts { created_at_ms: 20.0, number: 1.0 },
        PullRequestSortFacts { created_at_ms: 20.0, number: 3.0 },
        PullRequestSortFacts { created_at_ms: 20.0, number: 3.0 },
        PullRequestSortFacts { created_at_ms: f64::INFINITY, number: f64::NAN },
    ];
    assert_eq!(sort_created_desc(&prs), [3, 4, 2, 1, 0, 5]);
    assert_eq!(compare_created_desc(&prs[0], &prs[5]), -99.0);
}

#[test]
fn web_identity_accepts_subpages_but_rejects_invalid_numbers_and_segments() {
    let identity = parse_url("https://github.com/Owner/repo/pull/0042/files?x=1").unwrap();
    assert_eq!(identity.url, "https://github.com/Owner/repo/pull/42");
    assert_eq!(identity.number, 42.0);
    assert_eq!(identity.repo_path, "Owner/repo");
    for input in [
        "http://github.com/o/r/pull/1",
        "https://github.com/o/r/pull/0",
        "https://github.com/o/r/pull/9007199254740992",
        "https://github.com/o%2Fother/r/pull/1",
        "https://user:secret@github.com/o/r/pull/1",
    ] {
        assert!(parse_url(input).is_none(), "{input}");
    }
}

#[test]
fn detection_requires_creation_evidence_and_matching_repo() {
    let created = json!({"success": true, "url": "https://github.com/o/r/pull/42", "id": 42});
    let calls = vec![
        json!({"id": "read", "name": "bash", "args": {"command": "gh pr view 42"}, "result": created["url"]}),
        json!({"id": "created", "name": "mcp__github__create_pull_request", "result": {
            "content": [{"type": "text", "text": created.to_string()}]
        }}),
    ];
    let prs = detect(&calls, Some("git@github.com:o/r.git"));
    assert_eq!(prs.len(), 1);
    assert_eq!(prs[0].tool_call_id, "created");
    assert_eq!(synthetic_remote(&prs[0]).as_deref(), Some("https://github.com/o/r"));
    assert!(detect(&calls, Some("https://github.com/other/repo")).is_empty());
}

#[test]
fn merge_plan_keeps_start_args_and_completed_result_and_separates_turns() {
    let turns = vec![
        vec![
            json!({"id": "t", "name": "bash", "args": {"command": "gh pr create"}}),
            json!({"id": "t", "status": "completed", "result": "created"}),
            json!({"id": "t", "status": "running"}),
        ],
        vec![json!({"id": "t", "name": "bash"})],
    ];
    let plan = collect_plan(&turns);
    assert_eq!(plan.len(), 2);
    assert_eq!(plan[0].sources, vec![0, 1, 2]);
    assert_eq!(plan[0].args, 0);
    assert_eq!(plan[0].result, 1);
    assert_eq!(plan[0].status, 1);
    assert_eq!(plan[1].sources, vec![3]);
}
