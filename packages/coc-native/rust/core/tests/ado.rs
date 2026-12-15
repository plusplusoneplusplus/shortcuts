//! The Azure DevOps REST client: `VsoClient`'s version negotiation, route and
//! query building, typed-rest-client's response rules, and the transport
//! against a local fixture server. Parity with the real
//! `azure-devops-node-api` over the same calls lives in
//! `packages/coc-git-providers/test/ado/native-rest-client.test.ts`.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::thread;

use coc_native_core::ado::{
    negotiate_api_version, path_join, pretty_json, process_rest, query_string,
    replace_route_values, request_url, resolve_url, AdoClient, AdoClientOptions, AdoResponse,
    ErrorKind, Json,
};

fn json(text: &str) -> Json {
    Json::parse(text).expect("valid JSON")
}

fn location(max: &str, released: &str, resource: u32) -> Json {
    json(&format!(
        r#"{{"maxVersion":"{max}","releasedVersion":"{released}","resourceVersion":{resource}}}"#
    ))
}

// ── VsoClient ────────────────────────────────────────────────

#[test]
fn api_versions_negotiate_like_vso_client() {
    // Requested version within what the server supports: kept.
    assert_eq!(
        negotiate_api_version(&location("7.2", "7.1", 2), "7.2-preview.2").as_deref(),
        Some("7.2-preview.2")
    );
    // A released version at or below the server's release: kept.
    assert_eq!(negotiate_api_version(&location("7.2", "7.2", 1), "7.1").as_deref(), Some("7.1"));
    // Resource version above the server's: the server's latest preview.
    assert_eq!(
        negotiate_api_version(&location("7.2", "7.1", 1), "7.2-preview.2").as_deref(),
        Some("7.2-preview.1")
    );
    // Older server: requested version string with `-preview`.
    assert_eq!(
        negotiate_api_version(&location("7.0", "6.0", 3), "7.2-preview.2").as_deref(),
        Some("7.0-preview.3")
    );
    assert_eq!(
        negotiate_api_version(&location("8.0", "6.0", 1), "7.2-preview.2").as_deref(),
        Some("7.2-preview")
    );
    // Released equals max and the request is newer: the released version.
    assert_eq!(
        negotiate_api_version(&location("6.0", "6.0", 1), "7.2-preview.2").as_deref(),
        Some("6.0")
    );
}

#[test]
fn route_templates_drop_empty_segments_and_strip_wildcards() {
    let values = vec![
        ("repositoryId".to_string(), json(r#""my repo""#)),
        ("pullRequestId".to_string(), json("42")),
        ("project".to_string(), json("null")),
        ("filter".to_string(), json(r#""heads/a""#)),
        ("area".to_string(), json(r#""git""#)),
        ("resource".to_string(), json(r#""refs""#)),
    ];
    assert_eq!(
        replace_route_values(
            "{project}/_apis/{area}/repositories/{repositoryId}/{resource}/{*filter}",
            &values
        ),
        "_apis/git/repositories/my%20repo/refs/heads%2Fa"
    );
    assert_eq!(
        replace_route_values(
            "{project}/_apis/{area}/workitems/${type}",
            &[
                ("project".to_string(), json(r#""p""#)),
                ("area".to_string(), json(r#""wit""#)),
                ("type".to_string(), json(r#""User Story""#)),
            ]
        ),
        "p/_apis/wit/workitems/$User%20Story"
    );
    assert_eq!(replace_route_values("a/{{x}}/{id}", &[("id".to_string(), json("0"))]), "a/{x}");
}

#[test]
fn query_strings_flatten_objects_and_encode_keys() {
    let query = json(
        r#"{"searchCriteria":{"status":1,"reviewerId":"a b","includeLinks":false},"maxCommentLength":null,"$skip":0,"$top":10,"ids":[1,2,3],"fields":"","empty":{}}"#,
    );
    assert_eq!(
        query_string(&query),
        "?searchCriteria.status=1&searchCriteria.reviewerId=a%20b&searchCriteria.includeLinks=false&%24skip=0&%24top=10&ids=1%2C2%2C3&empty=%5Bobject%20Object%5D"
    );
    assert_eq!(query_string(&json(r#"{"a":null}"#)), "");
    assert_eq!(
        query_string(&json(r#"{"versionDescriptor":{"version":"abc","versionType":2}}"#)),
        "?versionDescriptor.version=abc&versionDescriptor.versionType=2"
    );
}

#[test]
fn urls_resolve_against_the_base_path() {
    assert_eq!(path_join("/org", "_apis/git"), "/org/_apis/git");
    assert_eq!(path_join("/org/", "a/../b/./c/"), "/org/b/c/");
    assert_eq!(path_join("/", "_apis/Location"), "/_apis/Location");
    assert_eq!(
        resolve_url("https://Dev.Azure.com/org", "p/_apis/git?x='y'"),
        "https://dev.azure.com/org/p/_apis/git?x=%27y%27"
    );
    assert_eq!(
        resolve_url("http://127.0.0.1:8080", "_apis/git"),
        "http://127.0.0.1:8080/_apis/git"
    );
    let location = json(
        r#"{"area":"git","resourceName":"pullRequests","routeTemplate":"{project}/_apis/{area}/{resource}/{pullRequestId}"}"#,
    );
    assert_eq!(
        request_url(
            "https://dev.azure.com/org/",
            &location,
            &[
                ("project".to_string(), json(r#""My Project""#)),
                ("pullRequestId".to_string(), json("7"))
            ],
            None,
        ),
        "https://dev.azure.com/org/My%20Project/_apis/git/pullRequests/7"
    );
}

#[test]
fn bodies_are_pretty_printed_like_json_stringify_with_two_spaces() {
    assert_eq!(
        pretty_json(&json(r#"[{"op":"add","path":"/fields/System.Title","value":"T"},{"a":[],"b":{},"c":1.5}]"#)),
        "[\n  {\n    \"op\": \"add\",\n    \"path\": \"/fields/System.Title\",\n    \"value\": \"T\"\n  },\n  {\n    \"a\": [],\n    \"b\": {},\n    \"c\": 1.5\n  }\n]"
    );
}

// ── typed-rest-client ────────────────────────────────────────

#[test]
fn responses_follow_typed_rest_client() {
    let headers = vec![("content-type".to_string(), "application/json".to_string())];
    // 404 is a null result, not an error.
    assert_eq!(
        process_rest(404, headers.clone(), br#"{"message":"gone"}"#),
        Ok(AdoResponse::Rest { status: 404, result: None, rate_limit: None })
    );
    // A 203 sign-in page is not JSON: a null result.
    assert_eq!(
        process_rest(203, Vec::new(), b"<html>Sign in</html>"),
        Ok(AdoResponse::Rest { status: 203, result: None, rate_limit: None })
    );
    let unauthorized = process_rest(
        401,
        headers.clone(),
        br#"{"message":"TF400813: The user is not authorized to access this resource.","typeKey":"UnauthorizedRequestException"}"#,
    )
    .unwrap_err();
    assert_eq!(
        unauthorized.message,
        "TF400813: The user is not authorized to access this resource."
    );
    assert_eq!(unauthorized.kind, ErrorKind::Unauthorized);
    assert_eq!(unauthorized.status, Some(401));
    assert!(unauthorized.result.is_some());
    assert_eq!(unauthorized.response_headers, Some(headers.clone()));

    let html = process_rest(403, headers.clone(), b"<html>denied</html>").unwrap_err();
    assert_eq!(html.message, "<html>denied</html>");
    assert_eq!(html.kind, ErrorKind::Forbidden);
    assert_eq!(html.result, None);
    assert_eq!(html.response_headers, Some(Vec::new()));

    let empty = process_rest(500, Vec::new(), b"").unwrap_err();
    assert_eq!(empty.message, "Failed request: (500)");

    let throttled = process_rest(
        429,
        vec![
            ("retry-after".to_string(), "30".to_string()),
            ("x-ratelimit-delay".to_string(), "1.5".to_string()),
            ("x-ratelimit-resource".to_string(), "ATCP".to_string()),
        ],
        b"",
    )
    .unwrap_err();
    assert_eq!(throttled.kind, ErrorKind::RateLimited);
    let limit = throttled.rate_limit.unwrap();
    assert_eq!(limit.retry_after, Some(30.0));
    assert_eq!(limit.delay, Some(1.5));
    assert_eq!(limit.resource.as_deref(), Some("ATCP"));
}

// ── transport ────────────────────────────────────────────────

struct Scripted {
    status: u16,
    headers: Vec<(&'static str, String)>,
    body: String,
}

fn reply(status: u16, body: &str) -> Scripted {
    Scripted {
        status,
        headers: vec![("content-type", "application/json; charset=utf-8".to_string())],
        body: body.to_string(),
    }
}

#[derive(Debug)]
struct Recorded {
    request_line: String,
    headers: Vec<(String, String)>,
    body: String,
}

impl Recorded {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
    }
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

fn client(base: &str) -> AdoClient {
    AdoClient::new(AdoClientOptions {
        base_url: base.to_string(),
        token: Some("ado-token".to_string()),
        user_agent: Some("fixture-agent".to_string()),
        timeout: Some(std::time::Duration::from_secs(10)),
    })
    .unwrap()
}

const GIT_LOCATIONS: &str = r#"{"count":2,"value":[
  {"id":"9946FD70-0D40-406E-B686-B4744CBBCC37","area":"git","resourceName":"pullRequests","routeTemplate":"{project}/_apis/{area}/repositories/{repositoryId}/{resource}/{pullRequestId}","maxVersion":"7.2","releasedVersion":"7.1","resourceVersion":2},
  {"id":"fb93c0db-47ed-4a31-8c20-47552878fb44","area":"git","resourceName":"items","routeTemplate":"{project}/_apis/{area}/repositories/{repositoryId}/{resource}/{*path}","maxVersion":"7.2","releasedVersion":"7.1","resourceVersion":1}
]}"#;

#[tokio::test]
async fn reads_locations_once_and_sends_sdk_requests() {
    let (base, recorded) = serve(vec![
        reply(200, GIT_LOCATIONS),
        reply(200, r#"{"count":1,"value":[{"pullRequestId":1,"status":"active"}]}"#),
        reply(201, r#"{"pullRequestId":2}"#),
        Scripted {
            status: 404,
            headers: vec![("content-type", "text/plain".to_string())],
            body: "file not found".to_string(),
        },
    ]);
    let client = client(&base);
    let list = client
        .request(
            "git.getPullRequests",
            &json(r#"{"repositoryId":"repo","project":"proj","searchCriteria":{"status":1,"creatorId":"me"},"$top":5}"#),
            None,
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        list,
        AdoResponse::Rest {
            status: 200,
            result: Some(json(r#"{"count":1,"value":[{"pullRequestId":1,"status":"active"}]}"#)),
            rate_limit: None,
        }
    );
    let created = client
        .request(
            "git.createPullRequest",
            &json(r#"{"repositoryId":"repo","project":"proj"}"#),
            Some(&json(r#"{"title":"T","sourceRefName":"refs/heads/a"}"#)),
        )
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(created, AdoResponse::Rest { status: 201, .. }));
    let item = client
        .request(
            "git.getItemText",
            &json(r#"{"repositoryId":"repo","project":"proj","path":"/a.ts","includeContentMetadata":false,"versionDescriptor":{"version":"abc","versionType":2}}"#),
            None,
        )
        .await
        .unwrap()
        .unwrap();
    match item {
        AdoResponse::Raw { status, body, .. } => {
            assert_eq!(status, 404);
            assert_eq!(body, b"file not found");
        }
        other => panic!("expected a raw response, got {other:?}"),
    }

    let recorded = recorded.lock().unwrap();
    assert_eq!(recorded.len(), 4, "locations are read once per area");
    assert_eq!(recorded[0].request_line, "OPTIONS /_apis/git HTTP/1.1");
    assert_eq!(recorded[0].header("accept"), Some("application/json"));
    assert_eq!(
        recorded[1].request_line,
        "GET /proj/_apis/git/repositories/repo/pullRequests?searchCriteria.status=1&searchCriteria.creatorId=me&%24top=5 HTTP/1.1"
    );
    assert_eq!(recorded[1].header("accept"), Some("application/json;api-version=7.2-preview.2"));
    assert_eq!(recorded[1].header("authorization"), Some("Bearer ado-token"));
    assert_eq!(recorded[1].header("x-tfs-fedauthredirect"), Some("Suppress"));
    assert_eq!(recorded[1].header("user-agent"), Some("fixture-agent"));
    assert_eq!(
        recorded[2].request_line,
        "POST /proj/_apis/git/repositories/repo/pullRequests HTTP/1.1"
    );
    assert_eq!(recorded[2].header("content-type"), Some("application/json; charset=utf-8"));
    assert_eq!(
        recorded[2].body,
        "{\n  \"title\": \"T\",\n  \"sourceRefName\": \"refs/heads/a\"\n}"
    );
    assert_eq!(
        recorded[3].request_line,
        "GET /proj/_apis/git/repositories/repo/items?path=%2Fa.ts&includeContentMetadata=false&versionDescriptor.version=abc&versionDescriptor.versionType=2 HTTP/1.1"
    );
    assert_eq!(recorded[3].header("accept"), Some("text/plain;api-version=7.2-preview.1"));
}

#[tokio::test]
async fn unknown_locations_and_failed_lookups_are_errors_and_not_cached() {
    let (base, recorded) = serve(vec![
        reply(401, r#"{"message":"TF400813: not authorized"}"#),
        reply(200, r#"{"count":0,"value":[]}"#),
    ]);
    let client = client(&base);
    let params = json(r#"{"repositoryId":"r","pullRequestId":1}"#);
    let error =
        client.request("git.getPullRequestCommits", &params, None).await.unwrap().unwrap_err();
    assert_eq!(error.message, "TF400813: not authorized");
    assert_eq!(error.kind, ErrorKind::Unauthorized);
    let error =
        client.request("git.getPullRequestCommits", &params, None).await.unwrap().unwrap_err();
    assert_eq!(error.kind, ErrorKind::Location);
    assert_eq!(
        error.message,
        "Failed to find api location for area: git id: 52823034-34a8-4576-922c-8d8b77e9e4c4"
    );
    assert_eq!(recorded.lock().unwrap().len(), 2);
    assert!(client.request("git.nope", &params, None).await.is_err());
    assert!(client.request("git.getRefs", &json("[1]"), None).await.is_err());
}

const LOCATION_LOCATIONS: &str = r#"{"count":1,"value":[{"id":"e81700f7-3be2-46de-8624-2eb35882fcaa","area":"Location","resourceName":"ResourceAreas","routeTemplate":"_apis/{resource}/{areaId}","maxVersion":"7.2","releasedVersion":"7.1","resourceVersion":1}]}"#;

#[tokio::test]
async fn resource_areas_pick_the_area_url_once() {
    let (base, recorded) = serve(vec![
        reply(200, LOCATION_LOCATIONS),
        reply(
            200,
            r#"{"count":2,"value":[{"id":"4E080C62-FA21-4FBC-8FEF-2A10A2B38049","name":"git","locationUrl":"https://dev.azure.com/org/"},{"id":"other","locationUrl":"x"}]}"#,
        ),
    ]);
    let client = client(&format!("{base}/org"));
    assert_eq!(
        client.resource_area_url("4e080c62-fa21-4fbc-8fef-2a10a2b38049").await.unwrap(),
        "https://dev.azure.com/org/"
    );
    let missing =
        client.resource_area_url("5264459e-e5e0-4bd8-b118-0985e68a4ec5").await.unwrap_err();
    assert_eq!(
        missing.message,
        format!("Could not find information for resource area 5264459e-e5e0-4bd8-b118-0985e68a4ec5 ' + 'from server: {base}/org")
    );
    assert_eq!(client.resource_area_url("").await.unwrap(), format!("{base}/org"));
    let recorded = recorded.lock().unwrap();
    assert_eq!(recorded[0].request_line, "OPTIONS /org/_apis/Location HTTP/1.1");
    assert_eq!(recorded[1].request_line, "GET /org/_apis/ResourceAreas HTTP/1.1");
    assert_eq!(recorded[1].header("accept"), Some("application/json;api-version=7.2-preview.1"));
}

#[tokio::test]
async fn on_premises_servers_keep_the_server_url() {
    let (base, _) =
        serve(vec![reply(200, LOCATION_LOCATIONS), reply(200, r#"{"count":0,"value":null}"#)]);
    let client = client(&base);
    assert_eq!(
        client.resource_area_url("4e080c62-fa21-4fbc-8fef-2a10a2b38049").await.unwrap(),
        base
    );
}

#[tokio::test]
async fn redirects_keep_verb_body_and_authorization() {
    let (base, recorded) = serve(vec![
        Scripted {
            status: 307,
            headers: vec![("location", "/moved/_apis/git".to_string())],
            body: String::new(),
        },
        reply(200, GIT_LOCATIONS),
    ]);
    let client = client(&base);
    // The location lookup itself is redirected; then the pull request call
    // is a location the fixture never describes.
    let error = client
        .request("git.getPullRequestById", &json(r#"{"pullRequestId":1}"#), None)
        .await
        .unwrap()
        .unwrap_err();
    assert_eq!(error.kind, ErrorKind::Location);
    let recorded = recorded.lock().unwrap();
    assert_eq!(recorded[1].request_line, "OPTIONS /moved/_apis/git HTTP/1.1");
    assert_eq!(recorded[1].header("authorization"), Some("Bearer ado-token"));
}

#[tokio::test]
async fn connection_failures_are_network_errors() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    drop(listener);
    let error = client(&base)
        .request("git.getPullRequestById", &json(r#"{"pullRequestId":1}"#), None)
        .await
        .unwrap()
        .unwrap_err();
    assert_eq!(error.kind, ErrorKind::Network);
    assert_eq!(error.status, None);
}

#[test]
fn review_and_build_log_endpoints_match_the_sdk() {
    use coc_native_core::ado::{endpoint, ResponseKind};
    let vote = endpoint("git.createPullRequestReviewer").unwrap();
    assert_eq!((vote.verb, vote.area, vote.has_body), ("PUT", "git", true));
    assert_eq!(vote.route, &["project", "repositoryId", "pullRequestId", "reviewerId"]);
    let reply = endpoint("git.createComment").unwrap();
    assert_eq!((reply.verb, reply.location_id), ("POST", "965a3ec7-5ed8-455a-bdcb-835a5ea7fe7b"));
    let resolve = endpoint("git.updateThread").unwrap();
    assert_eq!((resolve.verb, resolve.route.last()), ("PATCH", Some(&"threadId")));
    let timeline = endpoint("build.getBuildTimeline").unwrap();
    assert_eq!(
        (timeline.area, timeline.api_version, timeline.has_body),
        ("build", "7.2-preview.3", false)
    );
    let lines = endpoint("build.getBuildLogLines").unwrap();
    assert_eq!(lines.query, &["startLine", "endLine"]);
    assert_eq!(lines.response, ResponseKind::Rest);
    let policies = endpoint("policy.getPolicyEvaluations").unwrap();
    assert_eq!(
        (policies.verb, policies.area, policies.location_id, policies.has_body),
        ("GET", "policy", "c23ddff5-229c-4d04-a80b-0fdce9f360c8", false)
    );
    assert_eq!(policies.route, &["project"]);
    assert_eq!(policies.query, &["artifactId", "includeNotApplicable", "$top", "$skip"]);
}
