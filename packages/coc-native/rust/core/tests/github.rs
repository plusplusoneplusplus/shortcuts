//! The GitHub REST client: Octokit's request shapes (`prepare`), its response
//! and error rules (`finish`), and the transport against a local fixture
//! server replaying recorded GitHub JSON. Parity with real Octokit over the
//! same calls lives in `packages/coc-git-providers/test/github/`.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::thread;

use coc_native_core::github::{
    error_message, graphql_error_message, prepare, prepare_graphql, ErrorKind, GitHubClient,
    GitHubClientOptions, GraphqlError, Json, RequestDefaults, ResponseData,
};

fn fixture(name: &str) -> String {
    let path = format!("{}/tests/fixtures/github/{name}", env!("CARGO_MANIFEST_DIR"));
    std::fs::read_to_string(path).expect("fixture exists").trim_end().to_string()
}

fn json(text: &str) -> Json {
    Json::parse(text).expect("valid JSON")
}

fn defaults(token: Option<&str>) -> RequestDefaults {
    RequestDefaults {
        base_url: "https://api.github.com".to_string(),
        user_agent: "test-agent".to_string(),
        token: token.map(str::to_string),
    }
}

// ── request shapes ───────────────────────────────────────────

#[test]
fn list_puts_parameters_in_the_query_in_caller_order() {
    let request = prepare(
        "pulls.list",
        &json(r#"{"owner":"octo-org","repo":"hello","state":"open","head":"octo-org:feature/a b","base":"main","per_page":20,"page":3}"#),
        &defaults(Some("ghp_abc")),
    )
    .unwrap();
    assert_eq!(request.method, "GET");
    assert_eq!(
        request.url,
        "https://api.github.com/repos/octo-org/hello/pulls?state=open&head=octo-org%3Afeature%2Fa%20b&base=main&per_page=20&page=3"
    );
    assert_eq!(request.body, None);
    assert_eq!(
        request.headers,
        vec![
            ("accept".to_string(), "application/vnd.github.v3+json".to_string()),
            ("user-agent".to_string(), "test-agent".to_string()),
            ("authorization".to_string(), "token ghp_abc".to_string()),
        ]
    );
}

#[test]
fn jwt_tokens_use_the_bearer_scheme() {
    let request = prepare(
        "pulls.get",
        &json(r#"{"owner":"o","repo":"r","pull_number":1}"#),
        &defaults(Some("a.b.c")),
    )
    .unwrap();
    assert_eq!(request.header("authorization"), Some("bearer a.b.c"));
    let anonymous =
        prepare("pulls.get", &json(r#"{"owner":"o","repo":"r","pull_number":1}"#), &defaults(None))
            .unwrap();
    assert_eq!(anonymous.header("authorization"), None);
}

#[test]
fn search_keeps_plus_separators_in_q() {
    let request = prepare(
        "search.issuesAndPullRequests",
        &json(r#"{"q":"is:pr is:open repo:o/r author:al+ice","sort":"updated","order":"desc","per_page":25}"#),
        &defaults(None),
    )
    .unwrap();
    assert_eq!(
        request.url,
        "https://api.github.com/search/issues?q=is%3Apr%20is%3Aopen%20repo%3Ao%2Fr%20author%3Aal+ice&sort=updated&order=desc&per_page=25"
    );
}

#[test]
fn path_variables_use_rfc6570_unreserved_encoding() {
    let request = prepare(
        "repos.getContent",
        &json(r#"{"owner":"o","repo":"r","path":"src/a (1)!.ts","ref":"sha1"}"#),
        &defaults(None),
    )
    .unwrap();
    assert_eq!(
        request.url,
        "https://api.github.com/repos/o/r/contents/src%2Fa%20%281%29%21.ts?ref=sha1"
    );
    let blob = prepare(
        "git.getBlob",
        &json(r#"{"owner":"o","repo":"r","file_sha":"blob1"}"#),
        &defaults(None),
    )
    .unwrap();
    assert_eq!(blob.url, "https://api.github.com/repos/o/r/git/blobs/blob1");
}

#[test]
fn post_sends_remaining_parameters_as_json_in_caller_order() {
    let request = prepare(
        "pulls.create",
        &json(r#"{"owner":"o","repo":"r","title":"T","body":"line\n\"q\"","head":"feat","base":"main","draft":true}"#),
        &defaults(None),
    )
    .unwrap();
    assert_eq!(request.method, "POST");
    assert_eq!(request.url, "https://api.github.com/repos/o/r/pulls");
    assert_eq!(
        request.body.as_deref(),
        Some(r#"{"title":"T","body":"line\n\"q\"","head":"feat","base":"main","draft":true}"#)
    );
    assert_eq!(request.header("content-type"), Some("application/json; charset=utf-8"));
}

#[test]
fn patch_without_parameters_sends_an_empty_text_body() {
    let request = prepare(
        "pulls.update",
        &json(r#"{"owner":"o","repo":"r","pull_number":7}"#),
        &defaults(None),
    )
    .unwrap();
    assert_eq!(request.method, "PATCH");
    assert_eq!(request.body.as_deref(), Some(""));
    assert_eq!(request.header("content-type"), Some("text/plain;charset=UTF-8"));
}

#[test]
fn raw_routes_take_header_overrides_and_graphql_bodies() {
    let diff = prepare(
        "GET /repos/{owner}/{repo}/pulls/{pull_number}",
        &json(r#"{"owner":"o","repo":"r","pull_number":42,"headers":{"Accept":"application/vnd.github.diff"}}"#),
        &defaults(None),
    )
    .unwrap();
    assert_eq!(diff.url, "https://api.github.com/repos/o/r/pulls/42");
    assert_eq!(diff.header("accept"), Some("application/vnd.github.diff"));

    let graphql = prepare(
        "POST /graphql",
        &json(r#"{"query":"mutation($id:ID!){x}","variables":{"id":"PR_1","m":"SQUASH"}}"#),
        &defaults(None),
    )
    .unwrap();
    assert_eq!(graphql.url, "https://api.github.com/graphql");
    assert_eq!(
        graphql.body.as_deref(),
        Some(r#"{"query":"mutation($id:ID!){x}","variables":{"id":"PR_1","m":"SQUASH"}}"#)
    );
}

#[test]
fn arrays_and_nulls_follow_javascript_string_conversion() {
    let request = prepare(
        "GET /repos/{owner}/{repo}/issues",
        &json(r#"{"owner":"o","repo":"r","labels":["a","b c",null],"since":null}"#),
        &defaults(None),
    )
    .unwrap();
    assert_eq!(
        request.url,
        "https://api.github.com/repos/o/r/issues?labels=a%2Cb%20c%2C&since=null"
    );
}

#[test]
fn unknown_routes_and_non_object_parameters_are_rejected() {
    assert!(prepare("pulls.nope", &Json::Null, &defaults(None)).is_err());
    assert!(prepare("pulls.list", &json("[1]"), &defaults(None)).is_err());
}

#[test]
fn redaction_hides_the_token_and_query_secrets() {
    let mut request = prepare(
        "pulls.get",
        &json(r#"{"owner":"o","repo":"r","pull_number":1}"#),
        &defaults(Some("ghp_secret")),
    )
    .unwrap();
    request.url.push_str("?access_token=abc_1&client_secret=xyz&xaccess_token=keep");
    let redacted = request.redacted();
    assert_eq!(redacted.header("authorization"), Some("token [REDACTED]"));
    assert!(
        redacted
            .url
            .ends_with("?access_token=[REDACTED]&client_secret=[REDACTED]&xaccess_token=keep"),
        "{}",
        redacted.url
    );
}

// ── error messages ───────────────────────────────────────────

#[test]
fn error_messages_match_octokit() {
    let message = |text: &str| error_message(&ResponseData::Json(text.to_string()));
    assert_eq!(
        message(&fixture("not-found.json")),
        "Not Found - https://docs.github.com/rest/pulls/pulls#get-a-pull-request"
    );
    assert_eq!(
        message(&fixture("validation-failed.json")),
        r#"Validation Failed: {"resource":"PullRequest","code":"custom","message":"A pull request already exists for octo-org:feature/fix."} - https://docs.github.com/rest/pulls/pulls#create-a-pull-request"#
    );
    assert_eq!(message(r#"{"message":"Boom"}"#), "Boom");
    assert_eq!(message(r#"{"error":"x"}"#), r#"Unknown error: {"error":"x"}"#);
    assert_eq!(message(r#""plain""#), "plain");
    assert_eq!(error_message(&ResponseData::Text("oops".into())), "oops");
    assert_eq!(error_message(&ResponseData::Binary(vec![1])), "Unknown error");
}

#[test]
fn github_git_rate_limit_errors_are_sanitized() {
    let message = coc_native_core::github::response::git_rate_limit_message(
        "https://github.com/o/r",
        "The requested URL returned error: 429",
    );
    assert_eq!(
        message.as_deref(),
        Some("GitHub's request limit for this account is used up. Try again later.")
    );
    assert!(coc_native_core::github::response::git_rate_limit_message(
        "https://example.com/o/r",
        "The requested URL returned error: 429",
    ).is_none());
}

// ── transport against a fixture server ───────────────────────

struct Scripted {
    status: u16,
    headers: Vec<(&'static str, String)>,
    body: String,
}

fn reply(status: u16, content_type: &str, body: String) -> Scripted {
    Scripted { status, headers: vec![("content-type", content_type.to_string())], body }
}

#[derive(Debug)]
struct Recorded {
    request_line: String,
    headers: Vec<(String, String)>,
    body: String,
}

/// A one-request-per-connection HTTP/1.1 server replaying `script` in order.
fn serve(script: Vec<Scripted>) -> (String, Arc<Mutex<Vec<Recorded>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let recorded = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&recorded);
    thread::spawn(move || {
        for scripted in script {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut request_line = String::new();
            reader.read_line(&mut request_line).unwrap();
            let mut headers = Vec::new();
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let line = line.trim_end();
                if line.is_empty() {
                    break;
                }
                let (name, value) = line.split_once(':').unwrap();
                headers.push((name.to_ascii_lowercase(), value.trim().to_string()));
            }
            let length = headers
                .iter()
                .find(|(n, _)| n == "content-length")
                .map(|(_, v)| v.parse::<usize>().unwrap())
                .unwrap_or(0);
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            sink.lock().unwrap().push(Recorded {
                request_line: request_line.trim_end().to_string(),
                headers,
                body: String::from_utf8(body).unwrap(),
            });
            let mut response = format!(
                "HTTP/1.1 {} X\r\nconnection: close\r\ncontent-length: {}\r\n",
                scripted.status,
                scripted.body.len()
            );
            for (name, value) in &scripted.headers {
                response.push_str(&format!("{name}: {value}\r\n"));
            }
            response.push_str("\r\n");
            response.push_str(&scripted.body);
            let mut stream = stream;
            stream.write_all(response.as_bytes()).unwrap();
        }
    });
    (base, recorded)
}

fn client(base: &str) -> GitHubClient {
    GitHubClient::new(GitHubClientOptions {
        token: Some("ghp_fixture".to_string()),
        base_url: Some(base.to_string()),
        user_agent: Some("fixture-agent".to_string()),
        timeout: Some(std::time::Duration::from_secs(10)),
    })
    .unwrap()
}

#[tokio::test]
async fn get_returns_recorded_json_and_sends_octokit_headers() {
    let (base, recorded) =
        serve(vec![reply(200, "application/json; charset=utf-8", fixture("pull.json"))]);
    let response = client(&base)
        .request("pulls.get", &json(r#"{"owner":"octo-org","repo":"hello","pull_number":42}"#))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(response.status, 200);
    assert_eq!(response.url, format!("{base}/repos/octo-org/hello/pulls/42"));
    assert_eq!(response.data, ResponseData::Json(fixture("pull.json")));
    assert_eq!(response.header("content-type"), Some("application/json; charset=utf-8"));

    let recorded = recorded.lock().unwrap();
    assert_eq!(recorded[0].request_line, "GET /repos/octo-org/hello/pulls/42 HTTP/1.1");
    let header =
        |name: &str| recorded[0].headers.iter().find(|(n, _)| n == name).map(|(_, v)| v.clone());
    assert_eq!(header("authorization").as_deref(), Some("token ghp_fixture"));
    assert_eq!(header("accept").as_deref(), Some("application/vnd.github.v3+json"));
    assert_eq!(header("user-agent").as_deref(), Some("fixture-agent"));
}

#[tokio::test]
async fn post_sends_the_json_body() {
    let (base, recorded) = serve(vec![reply(201, "application/json", fixture("pull.json"))]);
    let response = client(&base)
        .request(
            "pulls.create",
            &json(r#"{"owner":"o","repo":"r","title":"T","head":"feat","base":"main"}"#),
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(response.status, 201);
    let recorded = recorded.lock().unwrap();
    assert_eq!(recorded[0].request_line, "POST /repos/o/r/pulls HTTP/1.1");
    assert_eq!(recorded[0].body, r#"{"title":"T","head":"feat","base":"main"}"#);
    assert!(recorded[0]
        .headers
        .contains(&("content-type".to_string(), "application/json; charset=utf-8".to_string())));
}

#[tokio::test]
async fn bodies_decode_by_content_type() {
    let (base, _) = serve(vec![
        reply(
            200,
            "application/vnd.github.diff; charset=utf-8",
            "diff --git a/x b/x\n".to_string(),
        ),
        reply(200, "application/octet-stream", "\u{1}\u{2}".to_string()),
        reply(200, "application/json", "{not json".to_string()),
        Scripted { status: 204, headers: vec![], body: String::new() },
    ]);
    let client = client(&base);
    let send = |route: &'static str| {
        let client = &client;
        async move {
            client
                .request(route, &json(r#"{"owner":"o","repo":"r","pull_number":1}"#))
                .await
                .unwrap()
                .unwrap()
        }
    };
    assert_eq!(
        send("pulls.get").await.data,
        ResponseData::Text("diff --git a/x b/x\n".to_string())
    );
    assert_eq!(send("pulls.get").await.data, ResponseData::Binary(vec![1, 2]));
    assert_eq!(send("pulls.get").await.data, ResponseData::Text("{not json".to_string()));
    let empty = send("pulls.get").await;
    assert_eq!((empty.status, empty.data), (204, ResponseData::Empty));
}

#[tokio::test]
async fn errors_map_status_message_kind_and_rate_limit() {
    let rate_limit_headers = vec![
        ("content-type", "application/json; charset=utf-8".to_string()),
        ("x-ratelimit-limit", "5000".to_string()),
        ("x-ratelimit-remaining", "0".to_string()),
        ("x-ratelimit-reset", "1700000000".to_string()),
        ("x-ratelimit-used", "5000".to_string()),
        ("x-ratelimit-resource", "core".to_string()),
    ];
    let replies = vec![
        reply(401, "application/json; charset=utf-8", fixture("unauthorized.json")),
        reply(403, "application/json; charset=utf-8", r#"{"message":"Resource not accessible by integration","documentation_url":"https://docs.github.com/rest"}"#.to_string()),
        reply(404, "application/json; charset=utf-8", fixture("not-found.json")),
        Scripted { status: 403, headers: rate_limit_headers, body: fixture("rate-limited.json") },
        Scripted {
            status: 403,
            headers: vec![("content-type", "application/json".to_string()), ("retry-after", "60".to_string())],
            body: r#"{"message":"You have exceeded a secondary rate limit."}"#.to_string(),
        },
        reply(429, "text/plain", "slow down".to_string()),
        reply(422, "application/json", fixture("validation-failed.json")),
        reply(304, "application/json", String::new()),
        reply(502, "text/html", "<html>bad gateway</html>".to_string()),
    ];
    let mut errors = Vec::new();
    for reply in replies {
        let (base, _) = serve(vec![reply]);
        let result = client(&base)
            .request("pulls.get", &json(r#"{"owner":"o","repo":"r","pull_number":42}"#))
            .await
            .unwrap();
        errors.push(result.unwrap_err());
    }
    let summary: Vec<(u16, ErrorKind)> = errors.iter().map(|e| (e.status, e.kind)).collect();
    assert_eq!(
        summary,
        vec![
            (401, ErrorKind::Unauthorized),
            (403, ErrorKind::Forbidden),
            (404, ErrorKind::NotFound),
            (403, ErrorKind::RateLimited),
            (403, ErrorKind::RateLimited),
            (429, ErrorKind::RateLimited),
            (422, ErrorKind::Http),
            (304, ErrorKind::NotModified),
            (502, ErrorKind::Http),
        ]
    );
    assert_eq!(errors[0].message, "Bad credentials - https://docs.github.com/rest");
    assert_eq!(
        errors[2].message,
        "Not Found - https://docs.github.com/rest/pulls/pulls#get-a-pull-request"
    );
    assert_eq!(errors[5].message, "slow down");
    assert_eq!(errors[7].message, "Not modified");
    assert_eq!(errors[8].message, "<html>bad gateway</html>");
    let limit = errors[3].rate_limit.as_ref().unwrap();
    assert_eq!(
        (limit.limit, limit.remaining, limit.reset, limit.resource.as_deref()),
        (Some(5000), Some(0), Some(1_700_000_000), Some("core"))
    );
    assert_eq!(errors[4].rate_limit.as_ref().unwrap().retry_after_seconds, Some(60));
    assert_eq!(errors[0].request.header("authorization"), Some("token [REDACTED]"));
    assert!(errors[0].response.is_some());
}

#[tokio::test]
async fn limited_account_does_not_send_requests_until_reset() {
    for secondary in [false, true] {
        let reset =
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs()
                + 8;
        let headers = if secondary {
            vec![("retry-after", "8".to_string())]
        } else {
            vec![
                ("x-ratelimit-remaining", "0".to_string()),
                ("x-ratelimit-reset", reset.to_string()),
            ]
        };
        let (base, recorded) = serve(vec![
            Scripted {
                status: if secondary { 429 } else { 403 },
                headers,
                body: "user ID 12345".to_string(),
            },
            reply(200, "application/json", "{}".to_string()),
            reply(200, "application/json", "{}".to_string()),
        ]);
        coc_native_core::github::client::register_rate_limit_account(&base, "ghp_fixture", "alice")
            .unwrap();
        coc_native_core::github::client::register_rate_limit_account(&base, "ghp_rotated", "Alice")
            .unwrap();
        coc_native_core::github::client::register_rate_limit_account(&base, "ghp_other", "bob")
            .unwrap();
        let first = client(&base);
        let other = GitHubClient::new(GitHubClientOptions {
            token: Some("ghp_other".to_string()),
            base_url: Some(base.clone()),
            ..GitHubClientOptions::default()
        })
        .unwrap();
        let params = json(r#"{"owner":"o","repo":"r","pull_number":42}"#);
        assert_eq!(
            first.request("pulls.get", &params).await.unwrap().unwrap_err().kind,
            ErrorKind::RateLimited
        );
        let child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "shared_limit_child", "--nocapture"])
            .env("COC_TEST_GITHUB_LIMIT_CHILD", &base)
            .status()
            .unwrap();
        assert!(child.success(), "a second process did not observe the limit");
        let module = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../dist/src/github-rate-limit.js");
        let node = r#"
            const limits = require(process.env.COC_TEST_LIMIT_MODULE);
            (async () => {
                await limits.registerGitHubRateLimitAccount('github.com', 'alice', 'ghp_node');
                if (!await limits.activeGitHubRateLimit(process.env.COC_TEST_GITHUB_API, 'ghp_node')) {
                    throw new Error('Node did not see the Rust account limit');
                }
            })().catch(error => { console.error(error); process.exitCode = 1; });
        "#;
        let node = std::process::Command::new("node")
            .args(["-e", node])
            .env("COC_TEST_LIMIT_MODULE", module)
            .env("COC_TEST_GITHUB_API", &base)
            .status()
            .unwrap();
        assert!(node.success(), "Node did not observe the Rust limit");
        let blocked = first.request("pulls.get", &params).await.unwrap().unwrap_err();
        assert_eq!(blocked.kind, ErrorKind::RateLimited);
        assert!(!blocked.message.contains("12345"));
        assert_eq!(recorded.lock().unwrap().len(), 1);
        assert!(other.request("pulls.get", &params).await.unwrap().is_ok());
        tokio::time::sleep(std::time::Duration::from_secs(9)).await;
        assert!(first.request("pulls.get", &params).await.unwrap().is_ok());
        assert_eq!(recorded.lock().unwrap().len(), 3);
    }
}

#[tokio::test]
async fn shared_limit_child() {
    let Ok(base) = std::env::var("COC_TEST_GITHUB_LIMIT_CHILD") else { return };
    let params = json(r#"{"owner":"o","repo":"r","pull_number":42}"#);
    let rotated = GitHubClient::new(GitHubClientOptions {
        token: Some("ghp_rotated".to_string()),
        base_url: Some(base),
        ..GitHubClientOptions::default()
    })
    .unwrap();
    let error = rotated.request("pulls.get", &params).await.unwrap().unwrap_err();
    assert_eq!(error.kind, ErrorKind::RateLimited);
}

#[tokio::test]
async fn node_limit_pauses_rust_for_the_same_account() {
    let (base, recorded) = serve(vec![reply(200, "application/json", "{}".to_string())]);
    let module = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../dist/src/github-rate-limit.js");
    let script = r#"
        const limits = require(process.env.COC_TEST_LIMIT_MODULE);
        (async () => {
            await limits.registerGitHubRateLimitAccount('github.com', 'Alice', 'ghp_node');
            await limits.recordGitHubRateLimit(process.env.COC_TEST_GITHUB_API, 'ghp_node', Date.now() + 4000);
        })().catch(error => { console.error(error); process.exitCode = 1; });
    "#;
    let status = std::process::Command::new("node")
        .args(["-e", script])
        .env("COC_TEST_LIMIT_MODULE", module)
        .env("COC_TEST_GITHUB_API", &base)
        .status()
        .unwrap();
    assert!(status.success());
    coc_native_core::github::client::register_rate_limit_account(&base, "ghp_fixture", "alice")
        .unwrap();
    let params = json(r#"{"owner":"o","repo":"r","pull_number":42}"#);
    let github = client(&base);
    assert_eq!(
        github.request("pulls.get", &params).await.unwrap().unwrap_err().kind,
        ErrorKind::RateLimited
    );
    assert!(recorded.lock().unwrap().is_empty());
    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
    assert!(github.request("pulls.get", &params).await.unwrap().is_ok());
}

#[tokio::test]
async fn connection_failures_are_status_500_network_errors() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    drop(listener);
    let error = client(&base)
        .request("pulls.get", &json(r#"{"owner":"o","repo":"r","pull_number":1}"#))
        .await
        .unwrap()
        .unwrap_err();
    assert_eq!((error.status, error.kind), (500, ErrorKind::Network));
    assert!(error.response.is_none());
    assert!(!error.message.is_empty());
}

// ── GraphQL ──────────────────────────────────────────────────

#[test]
fn graphql_moves_non_option_keys_into_variables_in_caller_order() {
    let request = prepare_graphql(
        "query Q($q: String!) { viewer { login } }",
        &json(
            r#"{"q":"is:pr","first":5,"operationName":"Q","after":null,"headers":{"X-Extra":"1"}}"#,
        ),
        &defaults(Some("ghp_abc")),
    )
    .unwrap();
    assert_eq!(request.prepared.method, "POST");
    assert_eq!(request.prepared.url, "https://api.github.com/graphql");
    assert_eq!(
        request.prepared.body.as_deref(),
        Some(
            r#"{"query":"query Q($q: String!) { viewer { login } }","variables":{"q":"is:pr","first":5,"after":null},"operationName":"Q"}"#
        )
    );
    assert_eq!(
        request.prepared.headers,
        vec![
            ("accept".to_string(), "application/vnd.github.v3+json".to_string()),
            ("user-agent".to_string(), "test-agent".to_string()),
            ("x-extra".to_string(), "1".to_string()),
            ("authorization".to_string(), "token ghp_abc".to_string()),
            ("content-type".to_string(), "application/json; charset=utf-8".to_string()),
        ]
    );
    // The options `GraphqlResponseError.request` carries keep `headers`.
    assert_eq!(
        request.options.get("headers").map(Json::stringify).as_deref(),
        Some(r#"{"X-Extra":"1"}"#)
    );
}

#[test]
fn graphql_without_variables_sends_only_the_query() {
    let request = prepare_graphql("{ viewer { login } }", &Json::Null, &defaults(None)).unwrap();
    assert_eq!(request.prepared.body.as_deref(), Some(r#"{"query":"{ viewer { login } }"}"#));
    let empty = prepare_graphql("{ x }", &json("{}"), &defaults(None)).unwrap();
    assert_eq!(empty.prepared.body.as_deref(), Some(r#"{"query":"{ x }"}"#));
}

#[test]
fn graphql_on_enterprise_posts_to_api_graphql() {
    let mut ghes = defaults(None);
    ghes.base_url = "https://ghe.example/api/v3".to_string();
    let request = prepare_graphql("{ x }", &Json::Null, &ghes).unwrap();
    assert_eq!(request.prepared.url, "https://ghe.example/api/graphql");
    let override_base =
        prepare_graphql("{ x }", &json(r#"{"baseUrl":"https://h/api/v3/"}"#), &defaults(None))
            .unwrap();
    assert_eq!(override_base.prepared.url, "https://h/api/graphql");
}

#[test]
fn graphql_rejects_reserved_variable_names() {
    for key in ["query", "method", "url"] {
        let error = prepare_graphql("{ x }", &json(&format!(r#"{{"{key}":1}}"#)), &defaults(None))
            .unwrap_err();
        assert_eq!(error, format!("[@octokit/graphql] \"{key}\" cannot be used as variable name"));
    }
    assert!(prepare_graphql("{ x }", &json("[1]"), &defaults(None)).is_err());
}

#[test]
fn graphql_error_messages_match_octokit() {
    assert_eq!(
        graphql_error_message(&json(r#"[{"message":"a"},{"type":"X"}]"#)),
        "Request failed due to following response errors:\n - a\n - undefined"
    );
    assert_eq!(
        graphql_error_message(&json("[]")),
        "Request failed due to following response errors:\n"
    );
}

#[tokio::test]
async fn graphql_returns_data_errors_and_http_failures() {
    let (base, recorded) = serve(vec![
        reply(200, "application/json; charset=utf-8", r#"{"data":{"viewer":{"login":"octocat"}}}"#.to_string()),
        reply(401, "application/json; charset=utf-8", r#"{"message":"Bad credentials","documentation_url":"https://docs.github.com/graphql"}"#.to_string()),
        reply(200, "text/plain", "ok".to_string()),
        Scripted {
            status: 200,
            headers: vec![("content-type", "application/json".to_string()), ("x-github-request-id", "abc".to_string())],
            body: r#"{"data":{"search":null},"errors":[{"type":"RATE_LIMITED","message":"API rate limit exceeded"}]}"#.to_string(),
        },
    ]);
    let client = client(&base);
    let options = json(r#"{"q":"is:pr","first":1}"#);
    let success = client.graphql("{ viewer { login } }", &options).await.unwrap().unwrap();
    assert_eq!(
        success.data.map(|d| d.stringify()).as_deref(),
        Some(r#"{"viewer":{"login":"octocat"}}"#)
    );
    assert_eq!(success.response.status, 200);

    let Err(GraphqlError::Request(http)) = client.graphql("{ x }", &Json::Null).await.unwrap()
    else {
        panic!("expected an HTTP error");
    };
    assert_eq!((http.status, http.kind), (401, ErrorKind::Unauthorized));
    assert_eq!(http.message, "Bad credentials - https://docs.github.com/graphql");

    let text = client.graphql("{ x }", &Json::Null).await.unwrap().unwrap();
    assert_eq!(text.data, None);

    let Err(GraphqlError::Response(error)) = client.graphql("{ x }", &options).await.unwrap()
    else {
        panic!("expected a GraphQL response error");
    };
    assert_eq!(
        error.message,
        "Request failed due to following response errors:\n - API rate limit exceeded"
    );
    assert_eq!(
        error.request.stringify(),
        r#"{"query":"{ x }","variables":{"q":"is:pr","first":1}}"#
    );
    assert_eq!(
        error.errors().map(Json::stringify).as_deref(),
        Some(r#"[{"type":"RATE_LIMITED","message":"API rate limit exceeded"}]"#)
    );
    assert_eq!(error.data().map(Json::stringify).as_deref(), Some(r#"{"search":null}"#));
    assert!(error.headers.contains(&("x-github-request-id".to_string(), "abc".to_string())));

    let recorded = recorded.lock().unwrap();
    assert_eq!(recorded[0].request_line, "POST /graphql HTTP/1.1");
    assert_eq!(
        recorded[0].body,
        r#"{"query":"{ viewer { login } }","variables":{"q":"is:pr","first":1}}"#
    );
}
