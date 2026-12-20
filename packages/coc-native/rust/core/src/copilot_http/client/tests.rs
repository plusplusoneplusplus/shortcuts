//! The client against a local HTTP fixture: every error code it can produce,
//! the shared catalog, cancellation and cleanup. Ported from
//! `coc-agent-sdk/test/copilot-http/client.test.ts` and extended.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::atomic::AtomicU64;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use serde_json::{json, Value};

use super::*;

#[derive(Clone)]
struct Req {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: String,
}

impl Req {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(n, _)| n.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
}

struct Reply {
    status: u16,
    headers: Vec<(&'static str, String)>,
    body: Vec<u8>,
    delay: Duration,
    /// Send the body chunked, with no content-length.
    chunked: bool,
}

fn reply(status: u16, body: Value) -> Reply {
    Reply {
        status,
        headers: vec![],
        body: body.to_string().into_bytes(),
        delay: Duration::ZERO,
        chunked: false,
    }
}

fn ok(body: Value) -> Reply {
    reply(200, body)
}

impl Reply {
    fn header(mut self, name: &'static str, value: &str) -> Self {
        self.headers.push((name, value.to_string()));
        self
    }
    fn delay(mut self, ms: u64) -> Self {
        self.delay = Duration::from_millis(ms);
        self
    }
    fn raw(mut self, body: &[u8]) -> Self {
        self.body = body.to_vec();
        self
    }
}

type Log = Arc<Mutex<Vec<Req>>>;

fn serve(handler: impl Fn(&Req) -> Reply + Send + Sync + 'static) -> (String, Log) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let log: Log = Arc::default();
    let handler = Arc::new(handler);
    let sink = log.clone();
    thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(stream) = stream else { break };
            let handler = handler.clone();
            let sink = sink.clone();
            thread::spawn(move || {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                if reader.read_line(&mut line).is_err() || line.is_empty() {
                    return;
                }
                let mut parts = line.split_whitespace();
                let (method, path) =
                    (parts.next().unwrap().to_string(), parts.next().unwrap().to_string());
                let mut headers = Vec::new();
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
                    headers.push((name.to_string(), value.trim().to_string()));
                }
                let mut body = vec![0; length];
                reader.read_exact(&mut body).unwrap();
                let req = Req { method, path, headers, body: String::from_utf8(body).unwrap() };
                sink.lock().unwrap().push(req.clone());
                let reply = handler(&req);
                thread::sleep(reply.delay);
                let mut head = format!(
                    "HTTP/1.1 {} X\r\nconnection: close\r\ncontent-type: application/json\r\n",
                    reply.status
                );
                for (name, value) in &reply.headers {
                    head.push_str(&format!("{name}: {value}\r\n"));
                }
                let mut stream = stream;
                if reply.chunked {
                    head.push_str("transfer-encoding: chunked\r\n\r\n");
                    let _ = stream.write_all(head.as_bytes());
                    for chunk in reply.body.chunks(64 * 1024) {
                        let frame = format!("{:x}\r\n", chunk.len());
                        if stream.write_all(frame.as_bytes()).is_err()
                            || stream.write_all(chunk).is_err()
                            || stream.write_all(b"\r\n").is_err()
                        {
                            return;
                        }
                    }
                    let _ = stream.write_all(b"0\r\n\r\n");
                } else {
                    head.push_str(&format!("content-length: {}\r\n\r\n", reply.body.len()));
                    let _ = stream.write_all(head.as_bytes());
                    let _ = stream.write_all(&reply.body);
                }
            });
        }
    });
    (base, log)
}

const MODEL: &str = "gpt-5.4-mini";

fn catalog() -> Value {
    json!({ "data": [
        { "id": MODEL, "supported_endpoints": ["/responses"], "policy": { "state": "enabled" } },
        { "id": "gpt-4.1", "supported_endpoints": ["/chat/completions"] },
        { "id": "gpt-6-luna" },
    ] })
}

fn answer(text: &str) -> Value {
    json!({ "model": "gpt-5.4-mini-2026-03-17", "status": "completed",
        "output": [{ "type": "message", "role": "assistant", "status": "completed", "content": [{ "type": "output_text", "text": text }] }],
        "usage": { "input_tokens": 10, "output_tokens": 5, "total_tokens": 15, "input_tokens_details": { "cached_tokens": 2, "cache_write_tokens": 0 } } })
}

fn chat_answer() -> Value {
    json!({ "model": "gpt-4.1-2025-04-14", "choices": [{ "finish_reason": "stop", "message": { "role": "assistant", "content": "chat answer" } }] })
}

/// The default fixture: the catalog, and an answer per protocol.
fn standard(req: &Req) -> Reply {
    match req.path.as_str() {
        "/models" => ok(catalog()),
        "/responses" => ok(answer("answer")),
        _ => ok(chat_answer()),
    }
}

fn client(base: &str) -> Client {
    Client::new(Some(base.to_string()), true, None).unwrap()
}

fn credential(token: &str) -> Credential {
    Credential {
        token: token.into(),
        host: "github.com".into(),
        login: "test".into(),
        source: "resolver".into(),
    }
}

fn input(model: &str, api: &str) -> String {
    json!({ "model": model, "api": api, "messages": [{ "role": "user", "content": "hello" }] })
        .to_string()
}

fn keys() -> Vec<String> {
    ["model", "api", "messages"].map(String::from).to_vec()
}

fn prepare(client: &Client, model: &str, api: &str) -> Prepared {
    client.prepare(&input(model, api), &keys()).unwrap()
}

async fn run(client: &Client, model: &str, api: &str) -> Result<Completion, DirectError> {
    let prepared = prepare(client, model, api);
    client
        .complete(&prepared, &credential("gho_fake_test"), &CancellationToken::new())
        .await
        .map(Option::unwrap)
}

fn paths(log: &Log) -> Vec<String> {
    log.lock().unwrap().iter().map(|r| r.path.clone()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn responses_completion_with_the_cli_profile() {
    let (base, log) = serve(standard);
    let c = client(&base);
    let done = run(&c, MODEL, "responses").await.unwrap();
    assert_eq!(done.text, "answer");
    assert_eq!(done.reported_model, "gpt-5.4-mini-2026-03-17");
    assert!(!done.cache_hit);
    assert_eq!(done.catalog_endpoint_metadata, "advertised");
    assert_eq!(done.usage.token_usage.as_ref().unwrap()["cacheReadTokens"], 2);
    assert_eq!(paths(&log), ["/models", "/responses"]);
    let reqs = log.lock().unwrap().clone();
    assert_eq!(reqs[0].method, "GET");
    assert_eq!(reqs[1].method, "POST");
    for req in &reqs {
        assert_eq!(req.header("authorization"), Some("Bearer gho_fake_test"));
        assert_eq!(req.header("copilot-integration-id"), Some("copilot-developer-cli"));
        assert_eq!(req.header("user-agent"), Some("copilot/1.0.78"));
        assert_eq!(req.header("x-initiator"), Some("user"));
        assert_eq!(req.header("x-github-api-version"), Some("2026-07-01"));
        assert_eq!(req.header("x-interaction-id").map(str::len), Some(36));
    }
    assert_ne!(reqs[0].header("x-interaction-id"), reqs[1].header("x-interaction-id"));
    let body: Value = serde_json::from_str(&reqs[1].body).unwrap();
    assert_eq!(
        body,
        json!({ "model": MODEL, "stream": false, "store": false, "input": [{ "role": "user", "content": "hello" }] })
    );
    // Unknown endpoint metadata is reported, the explicit binding still decides.
    let (base, _) = serve(|req| match req.path.as_str() {
        "/models" => ok(catalog()),
        _ => ok(json!({ "model": "gpt-6-luna", "status": "completed",
            "output": [{ "type": "message", "role": "assistant", "status": "completed", "content": [{ "type": "output_text", "text": "luna" }] }] })),
    });
    let done = run(&client(&base), "gpt-6-luna", "responses").await.unwrap();
    assert_eq!(done.catalog_endpoint_metadata, "unknown");
    assert_eq!(done.usage.unavailable_reason, Some("Upstream omitted token usage."));
}

#[tokio::test(flavor = "multi_thread")]
async fn chat_completions_completion() {
    let (base, log) = serve(standard);
    let done = run(&client(&base), "gpt-4.1", "chat-completions").await.unwrap();
    assert_eq!(done.text, "chat answer");
    assert_eq!(paths(&log), ["/models", "/chat/completions"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn shares_and_caches_the_catalog_per_identity() {
    let (base, log) = serve(|req| match req.path.as_str() {
        "/models" => ok(catalog()).delay(150),
        _ => standard(req),
    });
    let c = Arc::new(client(&base));
    let (a, b) = tokio::join!(run(&c, MODEL, "responses"), run(&c, MODEL, "responses"));
    assert!(!a.unwrap().cache_hit && !b.unwrap().cache_hit);
    assert_eq!(paths(&log).iter().filter(|p| *p == "/models").count(), 1);
    assert!(run(&c, MODEL, "responses").await.unwrap().cache_hit);
    assert_eq!(paths(&log).iter().filter(|p| *p == "/models").count(), 1);
    // Another token is another identity: the catalog is fetched again.
    let p = prepare(&c, MODEL, "responses");
    let done =
        c.complete(&p, &credential("gho_other"), &CancellationToken::new()).await.unwrap().unwrap();
    assert!(!done.cache_hit);
    assert_eq!(paths(&log).iter().filter(|p| *p == "/models").count(), 2);
    // Each model has its own entry.
    run(&c, "gpt-4.1", "chat-completions").await.unwrap();
    assert_eq!(paths(&log).iter().filter(|p| *p == "/models").count(), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn expires_the_catalog_and_never_uses_stale_data_after_a_failed_refresh() {
    let fail = Arc::new(AtomicBool::new(false));
    let flag = fail.clone();
    let (base, log) = serve(move |req| match req.path.as_str() {
        "/models" if flag.load(Ordering::SeqCst) => reply(500, json!({})),
        _ => standard(req),
    });
    let now = Arc::new(AtomicU64::new(0));
    let clock = now.clone();
    let c = client(&base).with_clock(move || clock.load(Ordering::SeqCst));
    run(&c, MODEL, "responses").await.unwrap();
    now.store(299_999, Ordering::SeqCst);
    assert!(run(&c, MODEL, "responses").await.unwrap().cache_hit);
    now.store(300_000, Ordering::SeqCst);
    fail.store(true, Ordering::SeqCst);
    let e = run(&c, MODEL, "responses").await.unwrap_err();
    assert_eq!((e.code, e.inference_dispatched), (Code::UpstreamFailed, false));
    fail.store(false, Ordering::SeqCst);
    assert!(!run(&c, MODEL, "responses").await.unwrap().cache_hit);
    assert_eq!(paths(&log).iter().filter(|p| *p == "/models").count(), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn auth_failure_clears_every_catalog() {
    let deny = Arc::new(AtomicBool::new(true));
    let flag = deny.clone();
    let (base, log) = serve(move |req| match req.path.as_str() {
        "/responses" if flag.load(Ordering::SeqCst) => {
            reply(401, json!({ "error": { "code": "unauthorized" } }))
                .header("x-github-request-id", "AB:12")
        }
        _ => standard(req),
    });
    let c = client(&base);
    run(&c, "gpt-4.1", "chat-completions").await.unwrap();
    let e = run(&c, MODEL, "responses").await.unwrap_err();
    assert_eq!(
        e,
        DirectError {
            code: Code::AuthFailed,
            message: "Copilot HTTP request failed (401).".into(),
            inference_dispatched: true,
            request_id: Some("AB:12".into())
        }
    );
    deny.store(false, Ordering::SeqCst);
    assert!(!run(&c, "gpt-4.1", "chat-completions").await.unwrap().cache_hit);
    assert_eq!(paths(&log).iter().filter(|p| *p == "/models").count(), 3);
}

async fn inference_error(reply_for: impl Fn() -> Reply + Send + Sync + 'static) -> DirectError {
    let (base, _) = serve(move |req| match req.path.as_str() {
        "/models" => ok(catalog()),
        _ => reply_for(),
    });
    run(&client(&base), MODEL, "responses").await.unwrap_err()
}

#[tokio::test(flavor = "multi_thread")]
async fn maps_every_status_category_even_with_malformed_error_json() {
    type MakeReply = Box<dyn Fn() -> Reply + Send + Sync>;
    let cases: Vec<(MakeReply, Code, &str)> = vec![
        (
            Box::new(|| reply(403, json!({}))),
            Code::PolicyDenied,
            "Copilot HTTP request failed (403).",
        ),
        (
            Box::new(|| reply(400, json!({ "error": { "code": "model_policy_denied" } }))),
            Code::PolicyDenied,
            "Copilot HTTP request failed (400).",
        ),
        (
            Box::new(|| reply(400, json!({ "error": { "code": "model_not_found" } }))),
            Code::UnsupportedModel,
            "Copilot HTTP request failed (400).",
        ),
        (
            Box::new(|| reply(400, json!({ "error": { "code": "unsupported_api_for_model" } }))),
            Code::UnsupportedModel,
            "Copilot HTTP request failed (400).",
        ),
        (
            Box::new(|| reply(429, json!({})).header("retry-after", "30")),
            Code::RateLimited,
            "Copilot HTTP request failed (429). Retry after 30 seconds.",
        ),
        (
            Box::new(|| {
                reply(429, json!({})).header("retry-after", "Wed, 21 Oct 2026 07:28:00 GMT")
            }),
            Code::RateLimited,
            "Copilot HTTP request failed (429).",
        ),
        (
            Box::new(|| reply(402, json!({ "error": { "code": "quota_exceeded" } }))),
            Code::RateLimited,
            "Copilot HTTP request failed (402).",
        ),
        (
            Box::new(|| reply(500, json!({})).raw(b"<html>oops")),
            Code::UpstreamFailed,
            "Copilot HTTP request failed (500).",
        ),
        (
            Box::new(|| reply(401, json!({})).raw(b"")),
            Code::AuthFailed,
            "Copilot HTTP request failed (401).",
        ),
        (
            Box::new(|| reply(502, json!({ "error": "bad gateway" }))),
            Code::UpstreamFailed,
            "Copilot HTTP request failed (502).",
        ),
    ];
    for (make, code, message) in cases {
        let e = inference_error(make).await;
        assert_eq!((e.code, e.message.as_str(), e.inference_dispatched), (code, message, true));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn response_failures_keep_a_safe_request_id() {
    let e =
        inference_error(|| ok(json!({})).raw(b"{not json").header("x-request-id", "req-1")).await;
    assert_eq!(
        (e.code, e.message.as_str(), e.request_id.as_deref()),
        (Code::InvalidResponse, "Copilot returned invalid JSON.", Some("req-1"))
    );
    // The GitHub id wins over `x-request-id`.
    let e = inference_error(|| {
        ok(json!({ "model": "gpt-4o" }))
            .header("x-github-request-id", "GH:1")
            .header("x-request-id", "req-1")
    })
    .await;
    assert_eq!((e.code, e.request_id.as_deref()), (Code::ModelMismatch, Some("GH:1")));
    // A token-shaped or malformed id is dropped.
    for id in ["gho_abcdef", "has space", "a/b"] {
        let e =
            inference_error(move || reply(500, json!({})).header("x-github-request-id", id)).await;
        assert_eq!(e.request_id, None, "{id}");
    }
    let e = inference_error(|| reply(204, json!({})).raw(b"").header("x-request-id", "r204")).await;
    assert_eq!(
        (e.code, e.message.as_str(), e.request_id.as_deref()),
        (Code::InvalidResponse, "Copilot returned no response body.", Some("r204"))
    );
    let e = inference_error(|| ok(answer("  "))).await;
    assert_eq!(
        (e.code, e.message.as_str()),
        (Code::InvalidResponse, "Copilot returned empty completion text.")
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn redirects_are_refused() {
    let e = inference_error(|| {
        reply(302, json!({})).header("location", "https://example.com/").header("x-request-id", "r")
    })
    .await;
    assert_eq!(
        e,
        DirectError {
            code: Code::UpstreamFailed,
            message: "Copilot HTTP request failed.".into(),
            inference_dispatched: true,
            request_id: None
        }
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn oversized_chunked_bodies_are_refused_without_content_length() {
    let e = inference_error(|| {
        let mut r = ok(json!({}));
        r.body = vec![b' '; MAX_DIRECT_RESPONSE_BYTES + 1];
        r.chunked = true;
        r
    })
    .await;
    assert_eq!(
        (e.code, e.message.as_str()),
        (Code::InvalidResponse, "Copilot response exceeds the buffer limit.")
    );
    // Exactly at the limit is fine (and then fails only as JSON).
    let e = inference_error(|| {
        let mut r = ok(json!({}));
        r.body = vec![b' '; MAX_DIRECT_RESPONSE_BYTES];
        r.chunked = true;
        r
    })
    .await;
    assert_eq!(e.message, "Copilot returned invalid JSON.");
}

use super::super::transport::MAX_DIRECT_RESPONSE_BYTES;

#[tokio::test(flavor = "multi_thread")]
async fn catalog_contradictions_fail_before_any_post() {
    let cases = [
        (
            json!({ "data": "x" }),
            Code::InvalidResponse,
            "Copilot returned an invalid model catalog.",
        ),
        (
            json!({ "data": [null] }),
            Code::InvalidResponse,
            "Copilot returned an invalid model catalog.",
        ),
        (
            json!({ "data": [{ "id": 5 }] }),
            Code::InvalidResponse,
            "Copilot returned an invalid model catalog.",
        ),
        (
            json!({ "data": [] }),
            Code::UnsupportedModel,
            "Selected model is absent from the Copilot catalog.",
        ),
        (
            json!({ "data": [{ "id": MODEL, "policy": { "state": "disabled" } }] }),
            Code::PolicyDenied,
            "Selected model is disabled by Copilot policy.",
        ),
        (
            json!({ "data": [{ "id": MODEL, "supported_endpoints": "/responses" }] }),
            Code::InvalidResponse,
            "Copilot returned invalid endpoint metadata.",
        ),
        (
            json!({ "data": [{ "id": MODEL, "supported_endpoints": null }] }),
            Code::InvalidResponse,
            "Copilot returned invalid endpoint metadata.",
        ),
        (
            json!({ "data": [{ "id": MODEL, "supported_endpoints": ["/chat/completions"] }] }),
            Code::UnsupportedModel,
            "Copilot catalog contradicts the explicit protocol binding.",
        ),
    ];
    for (data, code, message) in cases {
        let body = data.clone();
        let (base, log) = serve(move |req| match req.path.as_str() {
            "/models" => ok(body.clone()),
            _ => ok(answer("x")),
        });
        let e = run(&client(&base), MODEL, "responses").await.unwrap_err();
        assert_eq!(
            (e.code, e.message.as_str(), e.inference_dispatched),
            (code, message, false),
            "{data}"
        );
        assert_eq!(paths(&log), ["/models"]);
    }
    // Failed catalogs are not cached.
    let (base, log) = serve(|req| match req.path.as_str() {
        "/models" => reply(503, json!({})),
        _ => ok(answer("x")),
    });
    let c = client(&base);
    for _ in 0..2 {
        assert_eq!(run(&c, MODEL, "responses").await.unwrap_err().code, Code::UpstreamFailed);
    }
    assert_eq!(paths(&log), ["/models", "/models"]);
}

#[test]
fn catalog_option_checks() {
    let b = binding_for(Some(&json!(MODEL)), &default_bindings()).unwrap();
    let schema = Options { json_schema: true, reasoning_effort: false };
    let effort = Options { json_schema: false, reasoning_effort: true };
    let data = |supports: Value| json!({ "data": [{ "id": MODEL, "capabilities": { "supports": supports } }] });
    assert_eq!(
        validate_catalog(&data(json!({ "structured_outputs": false })), MODEL, &b, Some(&schema))
            .unwrap_err()
            .message,
        "Selected model does not advertise schema support."
    );
    assert!(validate_catalog(&data(json!({})), MODEL, &b, Some(&schema)).is_ok());
    assert_eq!(
        validate_catalog(&data(json!({})), MODEL, &b, Some(&effort)).unwrap_err().message,
        "Selected model does not advertise reasoning support."
    );
    assert!(validate_catalog(
        &data(json!({ "reasoning_effort": ["low"] })),
        MODEL,
        &b,
        Some(&effort)
    )
    .is_ok());
    // The shared fetch checks without options; options are the caller's.
    assert!(
        validate_catalog(&data(json!({ "structured_outputs": false })), MODEL, &b, None).is_ok()
    );
    let policy = |state: Value| json!({ "data": [{ "id": MODEL, "policy": { "state": state } }] });
    assert!(validate_catalog(&policy(json!("enabled")), MODEL, &b, None).is_ok());
    assert!(validate_catalog(&policy(json!("")), MODEL, &b, None).is_ok());
    assert_eq!(
        validate_catalog(&policy(json!("unconfigured")), MODEL, &b, None).unwrap_err().code,
        Code::PolicyDenied
    );
    assert!(validate_catalog(&json!(null), MODEL, &b, None).is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn one_waiter_cancelling_does_not_abort_its_peer() {
    let (base, log) = serve(|req| match req.path.as_str() {
        "/models" => ok(catalog()).delay(300),
        _ => standard(req),
    });
    let c = Arc::new(client(&base));
    let cancel = CancellationToken::new();
    let p1 = prepare(&c, MODEL, "responses");
    let p2 = prepare(&c, MODEL, "responses");
    let first = {
        let (c, cancel) = (c.clone(), cancel.clone());
        tokio::spawn(async move { c.complete(&p1, &credential("gho_t"), &cancel).await })
    };
    let second = {
        let c = c.clone();
        tokio::spawn(async move {
            c.complete(&p2, &credential("gho_t"), &CancellationToken::new()).await
        })
    };
    tokio::time::sleep(Duration::from_millis(50)).await;
    cancel.cancel();
    assert_eq!(first.await.unwrap(), Ok(None));
    assert_eq!(second.await.unwrap().unwrap().unwrap().text, "answer");
    assert_eq!(paths(&log), ["/models", "/responses"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn cancelling_during_inference_stops_it_and_reports_dispatch() {
    let (base, _) = serve(|req| match req.path.as_str() {
        "/models" => ok(catalog()),
        _ => ok(answer("late")).delay(2_000),
    });
    let c = Arc::new(client(&base));
    let p = Arc::new(prepare(&c, MODEL, "responses"));
    let cancel = CancellationToken::new();
    let task = {
        let (c, p, cancel) = (c.clone(), p.clone(), cancel.clone());
        tokio::spawn(async move { c.complete(&p, &credential("gho_t"), &cancel).await })
    };
    tokio::time::sleep(Duration::from_millis(200)).await;
    let started = std::time::Instant::now();
    cancel.cancel();
    assert_eq!(task.await.unwrap(), Ok(None));
    assert!(started.elapsed() < Duration::from_millis(500));
    assert!(p.dispatched.load(Ordering::SeqCst));
    // Already cancelled: no request at all.
    let (base, log) = serve(standard);
    let c = client(&base);
    let p = prepare(&c, MODEL, "responses");
    let cancel = CancellationToken::new();
    cancel.cancel();
    assert_eq!(c.complete(&p, &credential("gho_t"), &cancel).await, Ok(None));
    tokio::time::sleep(Duration::from_millis(100)).await;
    // The catalog fetch is shared work and may start; inference never does.
    assert!(!paths(&log).contains(&"/responses".to_string()));
    assert!(!p.dispatched.load(Ordering::SeqCst));
}

#[tokio::test(flavor = "multi_thread")]
async fn cleanup_stops_catalog_work_and_the_client_keeps_working() {
    let slow = Arc::new(AtomicBool::new(true));
    let flag = slow.clone();
    let (base, _) = serve(move |req| match req.path.as_str() {
        "/models" if flag.load(Ordering::SeqCst) => ok(catalog()).delay(2_000),
        _ => standard(req),
    });
    let c = Arc::new(client(&base));
    let task = {
        let c = c.clone();
        tokio::spawn(async move { run(&c, MODEL, "responses").await })
    };
    tokio::time::sleep(Duration::from_millis(100)).await;
    c.cleanup();
    let e = task.await.unwrap().unwrap_err();
    assert_eq!((e.code, e.message.as_str()), (Code::Cancelled, "Copilot HTTP work was stopped."));
    slow.store(false, Ordering::SeqCst);
    assert!(!run(&c, MODEL, "responses").await.unwrap().cache_hit);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_catalog_has_its_own_deadline() {
    let (base, _) = serve(|req| match req.path.as_str() {
        "/models" => ok(catalog()).delay(1_000),
        _ => standard(req),
    });
    let c = client(&base).with_catalog_deadline(Duration::from_millis(100));
    let e = run(&c, MODEL, "responses").await.unwrap_err();
    assert_eq!((e.code, e.message.as_str()), (Code::Timeout, "Copilot catalog deadline expired."));
}

#[tokio::test(flavor = "multi_thread")]
async fn connection_failures_are_generic() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    drop(listener);
    let e = run(&client(&base), MODEL, "responses").await.unwrap_err();
    assert_eq!(e, DirectError::upstream());
}

#[tokio::test(flavor = "multi_thread")]
async fn credential_host_and_local_checks_need_no_network() {
    let (base, log) = serve(standard);
    let c = client(&base);
    // A trusted (embedder-approved) endpoint takes any credential host.
    let p = prepare(&c, MODEL, "responses");
    let mut ghe = credential("gho_t");
    ghe.host = "ghe.example.com".into();
    assert!(c.complete(&p, &ghe, &CancellationToken::new()).await.unwrap().is_some());

    let public = Client::new(None, false, None).unwrap();
    assert_eq!(
        public.check_credential_host("ghe.example.com").unwrap_err().code,
        Code::UnsupportedHost
    );
    assert!(public.check_credential_host("github.com").is_ok());
    let p = public.prepare(&input(MODEL, "responses"), &keys()).unwrap();
    let e = public.complete(&p, &ghe, &CancellationToken::new()).await.unwrap_err();
    assert_eq!((e.code, e.inference_dispatched), (Code::UnsupportedHost, false));

    let untrusted = Client::new(Some(base.clone()), false, None).unwrap();
    assert_eq!(
        untrusted.prepare(&input(MODEL, "responses"), &keys()).unwrap_err().message,
        "Unsupported Copilot HTTP endpoint."
    );
    let bad = Client::new(Some("::".into()), true, None).unwrap();
    assert_eq!(
        bad.prepare(&input(MODEL, "responses"), &keys()).unwrap_err().message,
        "Invalid Copilot HTTP endpoint."
    );
    assert_eq!(
        c.prepare(&input("gpt-9", "responses"), &keys()).unwrap_err().code,
        Code::UnsupportedModel
    );
    assert_eq!(
        c.prepare(&input(MODEL, "chat-completions"), &keys()).unwrap_err().message,
        "Wire API contradicts the selected model binding."
    );
    assert_eq!(
        c.prepare(&input(MODEL, "agent"), &keys()).unwrap_err().message,
        "Wire API contradicts the selected model binding."
    );
    // The model is checked before the options.
    let mut extra = keys();
    extra.push("tools".into());
    assert_eq!(
        c.prepare(&input("bad model", "responses"), &extra).unwrap_err().code,
        Code::UnsupportedModel
    );
    assert_eq!(c.prepare(&input(MODEL, "responses"), &extra).unwrap_err().code, Code::NotEligible);
    assert_eq!(c.prepare("[]", &keys()).unwrap_err().code, Code::NotEligible);
    // A configured binding replaces the defaults.
    let only: Map<String, Value> = serde_json::from_value(json!({ "m1": { "api": "responses", "outputLimitField": "max_output_tokens", "reportedModels": ["m1"] } })).unwrap();
    let custom = Client::new(Some(base.clone()), true, Some(only)).unwrap();
    assert!(custom.prepare(&input("m1", "responses"), &keys()).is_ok());
    assert!(custom.prepare(&input(MODEL, "responses"), &keys()).is_err());
    assert_eq!(paths(&log), ["/models", "/responses"]);
}
