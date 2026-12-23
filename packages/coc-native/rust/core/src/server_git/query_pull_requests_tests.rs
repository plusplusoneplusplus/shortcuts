//! Ports of coc's `query-pull-requests-*.test.ts`: the paging against a stub
//! provider, then the two providers against local servers.

use std::sync::Mutex;

use serde_json::{json as value, Value};

use super::super::pr_query::parse_pr_query_request;
use super::*;
use crate::providers::ado::tests as ado_server;
use crate::providers::github::tests as github_server;

const GUID: &str = "0f0e0d0c-0b0a-0908-0706-050403020100";

type Answer<T> = Box<dyn Fn(i64) -> Read<T> + Send + Sync>;

fn check(name: &str, status: &str) -> PullRequestCheck {
    serde_json::from_value(value!({
        "id": name, "name": name, "status": status, "source": "check", "raw": { "secret": 1 },
    }))
    .unwrap()
}

fn status(status: u16) -> Failure {
    Failure::Provider(probe(Some(status), None, "boom secret"))
}

fn candidate(id: i64) -> Candidate {
    let summary = [
        ("id", Out::Num(id as f64)),
        ("title", Out::str(&format!("PR {id}"))),
        ("lifecycle", Out::str("open")),
    ];
    Candidate {
        id,
        summary: summary.map(|(key, value)| (key.to_owned(), value)).to_vec(),
        ci: None,
        head_sha: Some(format!("sha{id}")),
    }
}

fn with_ci(id: i64, checks: &[&str]) -> Candidate {
    Candidate { ci: Some(summarize_checks(checks.iter().copied())), ..candidate(id) }
}

fn detail(id: i64) -> Detail {
    Detail {
        candidate: candidate(id),
        description: format!("Body {id}"),
        mergeability: Some(Out::obj(vec![("state", Out::str("mergeable"))])),
        dates: vec![("createdAt", Some("2026-01-01T00:00:00Z".into())), ("closedAt", None)],
        reviews: None,
        in_repository: true,
    }
}

/// Answers from its fields, and keeps what it was asked and how many reads
/// ran at once.
struct Stub {
    pages: Vec<Vec<Candidate>>,
    me: Read<String>,
    probe: Read<()>,
    list: Option<Answer<()>>,
    detail: Answer<Detail>,
    reviews: Answer<Out>,
    checks: Answer<Vec<PullRequestCheck>>,
    calls: Mutex<Vec<String>>,
    in_flight: AtomicUsize,
    peak: AtomicUsize,
}

impl Default for Stub {
    fn default() -> Self {
        Stub {
            pages: Vec::new(),
            me: Ok("octocat".into()),
            probe: Ok(()),
            list: None,
            detail: Box::new(|id| Ok(detail(id))),
            reviews: Box::new(|_| Ok(Out::Arr(Vec::new()))),
            checks: Box::new(|_| Ok(vec![check("build", "success"), check("test", "running")])),
            calls: Mutex::default(),
            in_flight: AtomicUsize::new(0),
            peak: AtomicUsize::new(0),
        }
    }
}

impl Stub {
    fn pages(pages: Vec<Vec<Candidate>>) -> Self {
        Stub { pages, ..Stub::default() }
    }

    async fn read(&self, call: String) {
        self.calls.lock().unwrap().push(call);
        let running = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
        self.peak.fetch_max(running, Ordering::SeqCst);
        tokio::task::yield_now().await;
        self.in_flight.fetch_sub(1, Ordering::SeqCst);
    }

    fn count(&self, call: &str) -> usize {
        self.calls.lock().unwrap().iter().filter(|made| made.starts_with(call)).count()
    }
}

impl Source for Stub {
    async fn probe_repository(&self) -> Read<()> {
        self.read("probe".into()).await;
        self.probe.clone()
    }

    async fn current_user(&self) -> Read<String> {
        self.me.clone()
    }

    async fn list(&self, status: &str, author: Option<&str>, after: Option<&str>) -> Read<Page> {
        self.read(format!("list {status} {author:?} {after:?}")).await;
        let index = after.map_or(0, |after| after.parse().unwrap());
        if let Some(list) = &self.list {
            list(index as i64)?;
        }
        let next = (index + 1 < self.pages.len()).then(|| (index + 1).to_string());
        Ok(Page { items: self.pages.get(index).cloned().unwrap_or_default(), next })
    }

    async fn detail(&self, id: i64) -> Read<Detail> {
        self.read(format!("detail {id}")).await;
        (self.detail)(id)
    }

    async fn reviews(&self, id: i64) -> Read<Out> {
        self.read(format!("reviews {id}")).await;
        (self.reviews)(id)
    }

    async fn checks(&self, id: i64, head: &str) -> Read<Vec<PullRequestCheck>> {
        self.read(format!("checks {id} {head}")).await;
        (self.checks)(id)
    }
}

/// `args` of a tool call on `o/r`, or on the repository they name.
async fn ask(args: Value, source: &impl Source) -> Result<Value, PrQueryError> {
    let mut full = value!({ "provider": "github", "repository": "o/r" });
    full.as_object_mut().unwrap().extend(args.as_object().unwrap().clone());
    let request = parse_pr_query_request(&Val::parse(&full.to_string()).unwrap())?;
    let request = Val::parse(&request.stringify()).unwrap();
    let answer = run(&request, source).await?.stringify();
    assert!(!answer.contains("secret"), "{answer}");
    Ok(serde_json::from_str(&answer).unwrap())
}

fn ids(answer: &Value) -> Vec<i64> {
    let items = answer["items"].as_array().unwrap();
    items.iter().map(|item| item["id"].as_i64().unwrap()).collect()
}

// ── query mode ──────────────────────────────────────────────────────────────

#[tokio::test]
async fn a_cursor_resumes_inside_a_page() {
    let page = (1..=30).map(|id| with_ci(id, &["success"])).collect();
    let stub = Stub::pages(vec![page]);
    let first = ask(value!({}), &stub).await.unwrap();
    assert_eq!(ids(&first), (1..=20).collect::<Vec<_>>());
    assert_eq!(first["filters"], value!({ "status": "open" }));
    assert_eq!(
        first["items"][0],
        value!({
            "id": 1, "title": "PR 1", "lifecycle": "open",
            "ci": { "state": "passing",
                    "counts": { "success": 1, "failure": 0, "pending": 0, "other": 0 } },
        })
    );
    let second = ask(value!({ "cursor": first["nextCursor"] }), &stub).await.unwrap();
    assert_eq!(ids(&second), (21..=30).collect::<Vec<_>>());
    assert!(second.get("nextCursor").is_none());
    assert_eq!(second["scan"], value!({ "truncated": false, "candidatesScanned": 10 }));
    assert_eq!(stub.count("checks"), 0);
}

#[tokio::test]
async fn a_cursor_continues_on_the_next_page_for_the_same_filters_only() {
    let stub = Stub::pages(vec![
        (1..=3).map(|id| with_ci(id, &[])).collect(),
        (4..=5).map(|id| with_ci(id, &[])).collect(),
    ]);
    let first = ask(value!({ "status": "merged", "limit": 3 }), &stub).await.unwrap();
    assert_eq!(ids(&first), [1, 2, 3]);
    let cursor = &first["nextCursor"];
    let next = value!({ "status": "merged", "limit": 3, "cursor": cursor });
    let second = ask(next, &stub).await.unwrap();
    assert_eq!(ids(&second), [4, 5]);
    assert!(second.get("nextCursor").is_none());
    let other = ask(value!({ "status": "open", "limit": 3, "cursor": cursor }), &stub).await;
    assert_eq!(other.unwrap_err().code, "invalid-cursor");
}

#[tokio::test]
async fn a_ci_filter_fills_the_page_across_provider_pages() {
    let stub = Stub {
        checks: Box::new(|id| match id {
            3 => Err(status(500)),
            1 | 4 => Ok(vec![check("a", "success")]),
            _ => Ok(vec![check("a", "failure")]),
        }),
        ..Stub::pages(vec![(1..=3).map(candidate).collect(), (4..=6).map(candidate).collect()])
    };
    let first = ask(value!({ "ci": "failing", "limit": 2 }), &stub).await.unwrap();
    assert_eq!(ids(&first), [2, 5]);
    assert_eq!(first["ciUnavailableExcluded"], 1);
    assert_eq!(first["filters"], value!({ "status": "open", "ci": "failing" }));
    let next = value!({ "ci": "failing", "limit": 2, "cursor": first["nextCursor"] });
    assert_eq!(ids(&ask(next, &stub).await.unwrap()), [6]);
}

#[tokio::test]
async fn unread_ci_is_the_pull_requests_own_unless_it_is_a_rate_limit_or_sign_in() {
    let failing = |error: u16| Stub {
        checks: Box::new(move |_| Err(status(error))),
        ..Stub::pages(vec![vec![candidate(1)]])
    };
    let answer = ask(value!({}), &failing(500)).await.unwrap();
    let reason = "CI status could not be read (HTTP 500).";
    assert_eq!(answer["items"][0]["ci"], value!({ "state": "unavailable", "reason": reason }));
    for (error, code) in [(429, "provider-unavailable"), (401, "auth-failed")] {
        assert_eq!(ask(value!({}), &failing(error)).await.unwrap_err().code, code);
    }
    let headless = Candidate { head_sha: None, ..candidate(1) };
    let answer = ask(value!({}), &Stub::pages(vec![vec![headless]])).await.unwrap();
    assert_eq!(answer["items"][0]["ci"]["reason"], "CI status could not be read.");
}

#[tokio::test]
async fn the_scan_stops_at_its_budget_with_a_cursor() {
    let mut pages: Vec<Vec<Candidate>> = (0..7)
        .map(|page| (1..=100).map(|id| with_ci(page * 100 + id, &["success"])).collect())
        .collect();
    pages[6][0] = with_ci(601, &["failure"]);
    let stub = Stub::pages(pages);
    let first = ask(value!({ "ci": "failing" }), &stub).await.unwrap();
    assert_eq!(first["items"], value!([]));
    assert_eq!(first["scan"], value!({ "truncated": true, "candidatesScanned": 500 }));
    assert_eq!(stub.count("list"), 5);
    let next = value!({ "ci": "failing", "cursor": first["nextCursor"] });
    let resumed = ask(next, &stub).await.unwrap();
    assert_eq!(ids(&resumed), [601]);
    assert_eq!(resumed["scan"]["truncated"], false);
}

#[tokio::test]
async fn at_most_four_requests_run_at_once() {
    let stub = Stub::pages(vec![(1..=12).map(candidate).collect()]);
    let answer = ask(value!({ "ci": "pending" }), &stub).await.unwrap();
    assert_eq!(ids(&answer).len(), 12);
    assert_eq!(stub.peak.load(Ordering::SeqCst), 4);

    let stub = Stub::default();
    let answer = ask(value!({ "ids": (1..=12).collect::<Vec<_>>() }), &stub).await.unwrap();
    assert_eq!(answer["results"].as_array().unwrap().len(), 12);
    assert_eq!(stub.peak.load(Ordering::SeqCst), 4);
}

#[tokio::test]
async fn a_failed_later_page_fails_the_call() {
    let stub = Stub {
        list: Some(Box::new(|page| if page == 0 { Ok(()) } else { Err(status(502)) })),
        ..Stub::pages(vec![vec![with_ci(1, &["success"])], vec![]])
    };
    let error = ask(value!({ "ci": "failing" }), &stub).await.unwrap_err();
    assert_eq!(error.message, "GitHub request failed (HTTP 502).");
}

#[tokio::test]
async fn me_is_the_signed_in_account() {
    let stub = Stub { me: Ok("mona".into()), ..Stub::pages(vec![vec![]]) };
    let answer = ask(value!({ "author": "Me" }), &stub).await.unwrap();
    let filters = value!({ "status": "open", "author": "me", "resolvedAuthor": "mona" });
    assert_eq!(answer["filters"], filters);
    assert_eq!(stub.count(r#"list open Some("mona")"#), 1);

    let stub = Stub { me: Err(head_unknown()), ..Stub::default() };
    let error = ask(value!({ "author": "me" }), &stub).await.unwrap_err();
    assert_eq!(error.code, "auth-failed");
    assert_eq!(stub.count("list"), 0);
}

// ── get mode ────────────────────────────────────────────────────────────────

#[tokio::test]
async fn an_id_answers_every_detail() {
    let answer = ask(value!({ "ids": 42 }), &Stub::default()).await.unwrap();
    assert_eq!(
        answer,
        value!({
            "success": true, "mode": "get", "provider": "github", "repository": "o/r",
            "results": [{ "id": 42, "ok": true, "pullRequest": {
                "id": 42, "title": "PR 42", "lifecycle": "open",
                "ci": { "state": "pending",
                        "counts": { "success": 1, "failure": 0, "pending": 1, "other": 0 } },
                "description": "Body 42", "descriptionTruncated": false,
                "mergeability": { "state": "mergeable" }, "reviews": [],
                "checks": [{ "name": "build", "status": "success" },
                           { "name": "test", "status": "running" }],
                "createdAt": "2026-01-01T00:00:00.000Z",
            } }],
        })
    );
}

#[tokio::test]
async fn ids_keep_their_order_and_are_read_once() {
    let stub = Stub {
        detail: Box::new(|id| match id {
            999 => Err(status(404)),
            7 => Err(status(502)),
            5 => Ok(Detail { in_repository: false, ..detail(5) }),
            _ => Ok(detail(id)),
        }),
        ..Stub::default()
    };
    let answer = ask(value!({ "ids": [42, 999, 7, 5, 42] }), &stub).await.unwrap();
    let results = answer["results"].as_array().unwrap();
    let error = |at: usize| results[at]["error"]["message"].as_str().unwrap();
    assert_eq!(error(1), "GitHub pull request 999 was not found in this repository.");
    assert_eq!(error(2), "GitHub pull request 7 could not be read (HTTP 502).");
    assert_eq!(error(3), "GitHub pull request 5 belongs to a different repository.");
    assert_eq!(results[4], results[0]);
    assert_eq!(stub.count("detail"), 4);
    assert_eq!(stub.count("checks 5"), 0);
}

#[tokio::test]
async fn refused_credentials_end_the_call_wherever_they_show() {
    for error in [401, 403] {
        let detail: Answer<Detail> =
            Box::new(move |id| if id == 2 { Err(status(error)) } else { Ok(detail(id)) });
        let stub = Stub { detail, ..Stub::default() };
        let failed = ask(value!({ "ids": [1, 2] }), &stub).await.unwrap_err();
        assert_eq!(failed.code, "auth-failed");
    }
    let stub = Stub { checks: Box::new(|_| Err(status(401))), ..Stub::default() };
    assert_eq!(ask(value!({ "ids": 1 }), &stub).await.unwrap_err().code, "auth-failed");
    let stub = Stub { probe: Err(status(404)), ..Stub::default() };
    let failed = ask(value!({ "ids": 1 }), &stub).await.unwrap_err();
    assert_eq!(failed.code, "repository-not-found");
    assert_eq!(stub.count("detail"), 0);
}

#[tokio::test]
async fn unread_parts_are_null_and_named() {
    let stub = Stub {
        reviews: Box::new(|_| Err(status(500))),
        checks: Box::new(|_| Err(head_unknown())),
        ..Stub::default()
    };
    let answer = ask(value!({ "ids": 1 }), &stub).await.unwrap();
    let pull = &answer["results"][0]["pullRequest"];
    assert!(pull["reviews"].is_null() && pull["checks"].is_null());
    assert_eq!(pull["unavailable"], value!(["reviews", "checks"]));
    let reason = "reviews could not be read (HTTP 500); checks could not be read.";
    assert_eq!(pull["reason"], reason);
    assert_eq!(pull["ci"]["state"], "unavailable");

    let headless: Answer<Detail> = Box::new(|id| {
        let candidate = Candidate { head_sha: None, ..candidate(id) };
        Ok(Detail { candidate, mergeability: None, ..detail(id) })
    });
    let stub = Stub { detail: headless, ..Stub::default() };
    let answer = ask(value!({ "ids": 1 }), &stub).await.unwrap();
    let pull = &answer["results"][0]["pullRequest"];
    assert_eq!(pull["reason"], "checks could not be read (head commit unknown).");
    assert_eq!(pull["mergeability"], value!({ "state": "unknown" }));
    assert_eq!(stub.count("checks"), 0);
}

#[tokio::test]
async fn long_text_and_check_lists_are_cut() {
    let stub = Stub {
        detail: Box::new(|id| Ok(Detail { description: "x".repeat(20_005), ..detail(id) })),
        checks: Box::new(|_| {
            let long =
                PullRequestCheck { description: Some("d".repeat(600)), ..check("c", "failure") };
            Ok(vec![long; 103])
        }),
        ..Stub::default()
    };
    let answer = ask(value!({ "ids": 1 }), &stub).await.unwrap();
    let pull = &answer["results"][0]["pullRequest"];
    assert_eq!(pull["description"].as_str().unwrap().len(), 20_000);
    assert_eq!(pull["descriptionTruncated"], true);
    assert_eq!(pull["checks"].as_array().unwrap().len(), 100);
    assert_eq!(pull["checksTruncated"], true);
    assert_eq!(pull["checks"][0]["description"].as_str().unwrap().len(), 500);
    assert_eq!(pull["ci"]["counts"]["failure"], 103);
}

// ── GitHub ──────────────────────────────────────────────────────────────────

fn github(base: String) -> GitHubSource {
    let config = GitHubConfig {
        token: "ghp_test".into(),
        owner: "o".into(),
        repo: "r".into(),
        base_url: Some(base),
    };
    GitHubSource::new(config).unwrap()
}

fn node(number: i64, state: &str, contexts: Value, more: bool) -> Value {
    value!({
        "number": number, "title": format!("T{number}"), "url": format!("u/{number}"),
        "isDraft": false, "state": state, "merged": state == "MERGED",
        "headRefName": "feature", "baseRefName": "main",
        "author": { "login": "octocat", "id": "U_1", "name": "Octo Cat" },
        "commits": { "nodes": [{ "commit": { "oid": format!("sha{number}"), "statusCheckRollup": {
            "state": "FAILURE",
            "contexts": { "pageInfo": { "hasNextPage": more }, "nodes": contexts },
        } } }] },
    })
}

fn searched(nodes: Value) -> Value {
    value!({ "data": { "search": {
        "pageInfo": { "hasNextPage": true, "endCursor": "C2" }, "nodes": nodes,
    } } })
}

#[tokio::test]
async fn github_lists_with_the_search_api() {
    let (base, log) = github_server::serve(|req| {
        let done =
            value!([{ "__typename": "CheckRun", "status": "COMPLETED", "conclusion": "SUCCESS" }]);
        github_server::ok(match req.route().as_str() {
            "POST /graphql" => searched(value!([
                node(1, "OPEN", done.clone(), false),
                node(2, "MERGED", done, true),
                {},
            ])),
            "GET /repos/o/r/commits/sha2/check-runs" => value!({ "total_count": 1, "check_runs": [{
                "id": 1, "name": "build", "status": "completed", "conclusion": "failure",
            }] }),
            "GET /repos/o/r/commits/sha2/status" => value!({ "state": "success", "statuses": [] }),
            "GET /repos/o/r" => value!({}),
            other => panic!("unexpected {other}"),
        })
    });
    let answer = ask(value!({ "status": "closed", "limit": 2 }), &github(base)).await.unwrap();
    let states: Vec<_> =
        answer["items"].as_array().unwrap().iter().map(|pull| &pull["ci"]["state"]).collect();
    // The second one's rollup was cut, so its checks were read from its head.
    assert_eq!(states, ["passing", "failing"]);
    assert_eq!(
        answer["items"][0]["author"],
        value!({ "id": "U_1", "login": "octocat", "displayName": "Octo Cat" })
    );
    assert_eq!(answer["items"][1]["lifecycle"], "merged");
    assert!(answer["nextCursor"].is_string());
    let log = log.lock().unwrap();
    let search = log.iter().find(|req| req.route() == "POST /graphql").unwrap().body_json();
    let q = "is:pr repo:o/r is:closed is:unmerged sort:updated-desc";
    assert_eq!(search["variables"], value!({ "q": q, "first": 100, "after": null }));
}

#[tokio::test]
async fn github_search_failures_are_worded() {
    let graphql = |kind: &str| {
        github_server::ok(value!({ "errors": [{ "type": kind, "message": "bad author secret" }] }))
    };
    for (reply, code) in [
        (graphql("UNPROCESSABLE"), "unsupported-filter"),
        (graphql("RATE_LIMITED"), "provider-unavailable"),
        (graphql("FORBIDDEN"), "auth-failed"),
        (github_server::status(422, "secret"), "unsupported-filter"),
        (github_server::status(401, "secret"), "auth-failed"),
        (github_server::status(502, "secret"), "provider-unavailable"),
    ] {
        let (base, _) = github_server::serve(move |req| {
            if req.route() == "POST /graphql" {
                reply.clone()
            } else {
                github_server::ok(value!({}))
            }
        });
        let error = ask(value!({}), &github(base)).await.unwrap_err();
        assert_eq!(error.code, code);
        assert!(!error.message.contains("secret"));
    }
}

#[tokio::test]
async fn github_reads_a_pull_request_with_its_latest_votes() {
    let user = |login: &str| value!({ "id": 1, "login": login });
    let review = move |login: &str, state: &str| value!({ "user": user(login), "state": state });
    let (base, _) = github_server::serve(move |req| match req.route().as_str() {
        "GET /repos/o/r" => github_server::ok(value!({})),
        "GET /repos/o/r/pulls/3" => github_server::ok(value!({
            "id": 9001, "number": 3, "title": "T3", "body": "Body", "user": { "id": 1, "login": "octocat" },
            "head": { "ref": "feature", "sha": "abc" }, "base": { "ref": "main", "sha": "def" },
            "state": "open", "draft": true, "html_url": "https://github.com/o/r/pull/3", "labels": [],
            "created_at": "2026-02-01T00:00:00Z", "updated_at": "2026-02-02T00:00:00Z",
        })),
        "GET /repos/o/r/pulls/3/reviews" => {
            github_server::ok(value!([review("mona", "APPROVED"), review("mona", "COMMENTED"),]))
        }
        "GET /repos/o/r/pulls/3/requested_reviewers" => {
            github_server::ok(value!({ "users": [], "teams": [] }))
        }
        "GET /repos/o/r/commits/abc/check-runs" => {
            github_server::ok(value!({ "total_count": 0, "check_runs": [] }))
        }
        "GET /repos/o/r/commits/abc/status" => github_server::ok(value!({
            "statuses": [{ "id": 1, "context": "ci", "state": "failure" }],
        })),
        _ => github_server::status(404, "Not Found secret"),
    });
    let answer = ask(value!({ "ids": [3, 1] }), &github(base)).await.unwrap();
    let pull = &answer["results"][0]["pullRequest"];
    assert_eq!((&pull["isDraft"], &pull["lifecycle"]), (&value!(true), &value!("open")));
    assert_eq!(pull["reviews"].as_array().unwrap().len(), 1);
    assert_eq!(pull["reviews"][0]["vote"], "approved");
    assert_eq!(pull["ci"]["state"], "failing");
    assert_eq!(pull["updatedAt"], "2026-02-02T00:00:00.000Z");
    assert_eq!(answer["results"][1]["error"]["code"], "not-found");
}

// ── Azure DevOps ────────────────────────────────────────────────────────────

fn ado(server: &ado_server::Fixture) -> AdoSource {
    server.route(
        "git.getRepository",
        vec![ado_server::ok(value!({ "id": "repo-guid", "project": { "id": "proj-guid" } }))],
    );
    let at = AdoRepo { org_url: server.base.clone(), ..AdoRepo::new("My Org", "Proj", "Repo") };
    AdoSource::new(at, "tok".into(), AdoIdentityResolver::new()).unwrap()
}

fn on_ado(mut args: Value) -> Value {
    args["provider"] = value!("ado");
    args["repository"] = value!("My Org/Proj/Repo");
    args
}

fn ado_pull(id: i64, extra: Value) -> Value {
    let mut pull = value!({
        "pullRequestId": id, "title": format!("T{id}"), "description": "Body", "status": 3,
        "sourceRefName": "refs/heads/feature/x", "targetRefName": "refs/heads/main",
        "createdBy": { "id": GUID, "uniqueName": "jane", "displayName": "Jane" },
        "creationDate": "2026-03-01T00:00:00Z", "closedDate": "2026-03-02T00:00:00.1234567Z",
        "mergeStatus": 2,
        "repository": { "id": "repo-guid", "name": "repo",
                        "project": { "id": "proj-guid", "name": "proj" } },
        "reviewers": [{ "id": "r1", "displayName": "Rev", "vote": 10, "isRequired": true },
                      { "id": "r2", "vote": -5 }],
    });
    pull.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    pull
}

#[test]
fn ado_names_are_escaped_in_the_organization_url() {
    assert_eq!(AdoRepo::new("My Org", "P", "R").org_url, "https://dev.azure.com/My%20Org");
}

#[tokio::test]
async fn ado_pages_by_skipping() {
    let server = ado_server::fixture();
    let full: Vec<_> = (1..=100).map(|id| ado_pull(id, value!({ "status": 2 }))).collect();
    let last = value!({ "value": [ado_pull(101, value!({ "status": 2 }))] });
    server.route(
        "git.getPullRequests",
        vec![ado_server::ok(value!({ "value": full })), ado_server::ok(last)],
    );
    let source = ado(&server);
    let args = value!({ "status": "closed", "author": GUID, "limit": 100 });
    let first = ask(on_ado(args.clone()), &source).await.unwrap();
    assert_eq!(first["items"].as_array().unwrap().len(), 100);
    assert_eq!(first["items"][0]["sourceBranch"], "feature/x");
    let url = format!("{}/Proj/_git/Repo/pullrequest/1", server.base);
    assert_eq!(first["items"][0]["url"], url);
    // Without a head commit there is no CI to read.
    assert_eq!(first["items"][0]["ci"]["state"], "unavailable");

    let mut next = args;
    next["cursor"] = first["nextCursor"].clone();
    let second = ask(on_ado(next), &source).await.unwrap();
    assert_eq!(ids(&second), [101]);
    assert!(second.get("nextCursor").is_none());
    let seen = server.calls("git.getPullRequests");
    let query = |at: usize, key: &str| seen[at].query(key).unwrap_or_default();
    assert_eq!((query(0, "$skip"), query(1, "$skip")), ("0".into(), "100".into()));
    assert_eq!(query(1, "searchCriteria.status"), "2");
    assert_eq!(query(1, "searchCriteria.creatorId"), GUID);
}

#[tokio::test]
async fn ado_reads_a_pull_request_of_the_named_repository_only() {
    let server = ado_server::fixture();
    server.dynamic("git.getPullRequestById", |seen| {
        let path = seen.url.split('?').next().unwrap_or_default();
        let elsewhere =
            value!({ "id": "x", "name": "Repo", "project": { "id": "p2", "name": "Other" } });
        let renamed =
            value!({ "id": "REPO-GUID", "name": "renamed", "project": { "id": "proj-guid" } });
        match path.rsplit('/').next() {
            Some("42") => ado_server::ok(ado_pull(42, value!({}))),
            Some("5") => ado_server::ok(ado_pull(5, value!({ "repository": elsewhere }))),
            Some("6") => ado_server::ok(ado_pull(6, value!({ "repository": renamed }))),
            Some("7") => ado_server::ok(ado_pull(7, value!({ "repository": null }))),
            _ => ado_server::status(404, "secret"),
        }
    });
    let args = on_ado(value!({ "ids": [42, 5, 6, 7, 8] }));
    let answer = ask(args, &ado(&server)).await.unwrap();
    let results = answer["results"].as_array().unwrap();
    let pull = &results[0]["pullRequest"];
    assert_eq!(pull["lifecycle"], "merged");
    assert_eq!(pull["mergeability"], value!({ "state": "conflicting" }));
    assert_eq!(pull["mergedAt"], "2026-03-02T00:00:00.123Z");
    assert!(pull.get("closedAt").is_none());
    assert_eq!(
        pull["reviews"],
        value!([
            { "reviewer": { "id": "r1", "displayName": "Rev" }, "vote": "approved", "isRequired": true },
            { "reviewer": { "id": "r2" }, "vote": "waiting-for-author", "isRequired": false },
        ])
    );
    let codes: Vec<_> = results.iter().map(|result| result["error"]["code"].as_str()).collect();
    let wrong = Some("wrong-repository");
    assert_eq!(codes, [None, wrong, None, wrong, Some("not-found")]);
}

#[tokio::test]
async fn an_unknown_ado_repository_is_named_as_such() {
    let server = ado_server::fixture();
    let source = ado(&server);
    server.route("git.getRepository", vec![ado_server::status(404, "secret")]);
    let error = ask(on_ado(value!({})), &source).await.unwrap_err();
    assert_eq!(error.code, "repository-not-found");
}
