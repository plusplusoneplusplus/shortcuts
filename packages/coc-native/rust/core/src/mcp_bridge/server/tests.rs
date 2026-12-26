use std::sync::atomic::{AtomicUsize, Ordering};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::Notify;

use super::*;

struct Reply {
    status: u16,
    head: String,
    body: String,
}

async fn send(endpoint: &str, method: &str, path: &str, token: Option<&str>, body: &str) -> Reply {
    send_watching(endpoint, method, path, token, body, |_| {}).await
}

/// [`send`], showing `on_bytes` everything received so far as it grows.
async fn send_watching(
    endpoint: &str,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: &str,
    mut on_bytes: impl FnMut(&[u8]),
) -> Reply {
    let addr = endpoint.trim_start_matches("http://");
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let auth = token.map(|t| format!("Authorization: Bearer {t}\r\n")).unwrap_or_default();
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\n{auth}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut raw = Vec::new();
    while stream.read_buf(&mut raw).await.unwrap() > 0 {
        on_bytes(&raw);
    }
    let text = String::from_utf8(raw).unwrap();
    let (head, body) = text.split_once("\r\n\r\n").unwrap();
    let status = head.split(' ').nth(1).unwrap().parse().unwrap();
    let body = if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
        dechunk(body)
    } else {
        body.to_owned()
    };
    Reply { status, head: head.to_owned(), body }
}

fn dechunk(mut body: &str) -> String {
    let mut out = String::new();
    while let Some((size, rest)) = body.split_once("\r\n") {
        let size = usize::from_str_radix(size.trim(), 16).unwrap();
        if size == 0 {
            break;
        }
        out.push_str(&rest[..size]);
        body = &rest[size + 2..];
    }
    out
}

fn echo_host() -> ToolHost {
    Arc::new(|request| {
        Box::pin(async move {
            Ok(match request {
                HostRequest::List => {
                    json!({ "tools": [{ "name": "echo", "description": "", "inputSchema": { "type": "object" } }] })
                }
                HostRequest::Call { name, arguments } => json!({
                    "content": [{ "type": "text", "text": format!("{name}:{arguments}") }],
                    "isError": false,
                }),
            })
        })
    })
}

fn json_body(reply: &Reply) -> Value {
    serde_json::from_str(&reply.body).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn list_and_call_reach_the_registered_host() {
    let bridge = McpBridge::default();
    let reg = bridge.register(echo_host()).unwrap();
    assert_eq!(reg.mcp_url, format!("{}/mcp", reg.endpoint));
    assert_eq!(reg.token.len(), 48);

    let list = send(&reg.endpoint, "POST", "/list", Some(&reg.token), "").await;
    assert_eq!(list.status, 200);
    assert_eq!(json_body(&list)["tools"][0]["name"], "echo");

    let call = send(
        &reg.endpoint,
        "POST",
        "/call",
        Some(&reg.token),
        r#"{"name":"echo","arguments":{"a":1}}"#,
    )
    .await;
    assert_eq!(call.status, 200);
    assert_eq!(json_body(&call)["content"][0]["text"], r#"echo:{"a":1}"#);

    let call = send(&reg.endpoint, "POST", "/call", Some(&reg.token), r#"{"name":"echo"}"#).await;
    assert_eq!(json_body(&call)["content"][0]["text"], "echo:{}");

    let missing =
        send(&reg.endpoint, "POST", "/call", Some(&reg.token), r#"{"arguments":{}}"#).await;
    assert_eq!(missing.status, 400);
    assert_eq!(json_body(&missing), json!({ "error": "Missing tool name" }));
    bridge.close_all();
}

#[tokio::test(flavor = "multi_thread")]
async fn rejects_bad_tokens_methods_paths_and_bodies() {
    let bridge = McpBridge::default();
    let reg = bridge.register(echo_host()).unwrap();

    let none = send(&reg.endpoint, "POST", "/list", None, "").await;
    assert_eq!(none.status, 401);
    assert_eq!(json_body(&none), json!({ "error": "Unknown or missing bridge token" }));
    let wrong = send(&reg.endpoint, "POST", "/list", Some("nope"), "").await;
    assert_eq!(wrong.status, 401);

    let get = send(&reg.endpoint, "GET", "/mcp", Some(&reg.token), "").await;
    assert_eq!(get.status, 405);
    assert!(get.head.to_ascii_lowercase().contains("allow: post"));

    let path = send(&reg.endpoint, "POST", "/other?x=1", Some(&reg.token), "").await;
    assert_eq!(path.status, 404);
    assert_eq!(json_body(&path), json!({ "error": "Unknown path: /other" }));

    let bad = send(&reg.endpoint, "POST", "/call", Some(&reg.token), "{not json").await;
    assert_eq!(bad.status, 500);
    assert!(json_body(&bad)["error"].is_string());

    let batch = send(&reg.endpoint, "POST", "/mcp", Some(&reg.token), "[]").await;
    assert_eq!(batch.status, 400);
    assert_eq!(json_body(&batch)["error"]["code"], -32600);
    bridge.close_all();
}

#[tokio::test(flavor = "multi_thread")]
async fn tokens_isolate_runtimes_and_accept_any_bearer_case() {
    let bridge = McpBridge::default();
    let a = bridge.register(echo_host()).unwrap();
    let b = bridge
        .register(Arc::new(|_| Box::pin(async { Ok(json!({ "tools": [{ "name": "other" }] })) })))
        .unwrap();
    assert_eq!(a.endpoint, b.endpoint);
    assert_ne!(a.token, b.token);
    let list = send(&b.endpoint, "POST", "/list", Some(&b.token), "").await;
    assert_eq!(json_body(&list)["tools"][0]["name"], "other");

    assert_eq!(bearer_token("bearer   abc "), "abc");
    assert_eq!(bearer_token("abc"), "abc");
    assert_eq!(bearer_token("Bearer"), "Bearer");
    bridge.close_all();
}

#[tokio::test(flavor = "multi_thread")]
async fn mcp_answers_json_and_acknowledges_notifications() {
    let bridge = McpBridge::default();
    let reg = bridge.register(echo_host()).unwrap();
    let init = send(&reg.endpoint, "POST", "/mcp", Some(&reg.token), r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}"#).await;
    assert_eq!(init.status, 200);
    assert!(init.head.to_ascii_lowercase().contains("content-type: application/json"));
    assert_eq!(json_body(&init)["result"]["protocolVersion"], "2025-03-26");

    let list = send(
        &reg.endpoint,
        "POST",
        "/mcp",
        Some(&reg.token),
        r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#,
    )
    .await;
    assert_eq!(json_body(&list)["result"]["tools"][0]["name"], "echo");

    let note = send(
        &reg.endpoint,
        "POST",
        "/mcp",
        Some(&reg.token),
        r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
    )
    .await;
    assert_eq!(note.status, 202);
    assert_eq!(note.body, "");
    let response = send(
        &reg.endpoint,
        "POST",
        "/mcp",
        Some(&reg.token),
        r#"{"jsonrpc":"2.0","id":9,"result":{}}"#,
    )
    .await;
    assert_eq!(response.status, 202);
    bridge.close_all();
}

#[tokio::test(flavor = "multi_thread")]
async fn mcp_tool_calls_stream_keep_alives_until_a_blocking_tool_answers() {
    let bridge = McpBridge::new(Duration::from_millis(20));
    let answer = Arc::new(Notify::new());
    let gate = answer.clone();
    let reg = bridge
        .register(Arc::new(move |_| {
            let gate = gate.clone();
            Box::pin(async move {
                gate.notified().await;
                Ok(json!({ "content": [{ "type": "text", "text": "yes" }], "isError": false }))
            })
        }))
        .unwrap();
    // The tool answers only after two keep-alives arrived, however slow the machine is.
    let reply = send_watching(
        &reg.endpoint,
        "POST",
        "/mcp",
        Some(&reg.token),
        r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"ask_user"}}"#,
        |raw| {
            if String::from_utf8_lossy(raw).matches(": keep-alive\n\n").count() >= 2 {
                answer.notify_one();
            }
        },
    )
    .await;
    assert_eq!(reply.status, 200);
    assert!(reply.head.to_ascii_lowercase().contains("content-type: text/event-stream"));
    assert!(reply.body.matches(": keep-alive\n\n").count() >= 2, "{}", reply.body);
    let data = reply.body.lines().find(|l| l.starts_with("data: ")).unwrap();
    let message: Value = serde_json::from_str(&data["data: ".len()..]).unwrap();
    assert_eq!(message["id"], 3);
    assert_eq!(message["result"]["content"][0]["text"], "yes");
    assert!(reply.body.contains("event: message\n"));
    bridge.close_all();
}

#[tokio::test(flavor = "multi_thread")]
async fn starts_with_the_first_registration_and_stops_after_the_last() {
    let bridge = McpBridge::default();
    assert_eq!(bridge.endpoint(), None);
    let a = bridge.register(echo_host()).unwrap();
    let b = bridge.register(echo_host()).unwrap();
    assert_eq!(bridge.active_count(), 2);
    assert!(bridge.unregister(&a.token));
    assert!(!bridge.unregister(&a.token));
    assert_eq!(bridge.endpoint().as_deref(), Some(a.endpoint.as_str()));
    assert!(bridge.unregister(&b.token));
    assert_eq!(bridge.endpoint(), None);
    assert_eq!(bridge.active_count(), 0);
    // The listener is gone.
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(TcpStream::connect(a.endpoint.trim_start_matches("http://")).await.is_err());
    // A new registration starts a new server.
    let c = bridge.register(echo_host()).unwrap();
    let list = send(&c.endpoint, "POST", "/list", Some(&c.token), "").await;
    assert_eq!(list.status, 200);
    bridge.close_all();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_running_call_still_answers_after_the_last_registration_is_gone() {
    let bridge = McpBridge::default();
    let (asked, answer) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let (running, gate) = (asked.clone(), answer.clone());
    let reg = bridge
        .register(Arc::new(move |_| {
            let (running, gate) = (running.clone(), gate.clone());
            Box::pin(async move {
                running.notify_one();
                gate.notified().await;
                Ok(json!({ "content": [] }))
            })
        }))
        .unwrap();
    let (endpoint, token) = (reg.endpoint.clone(), reg.token.clone());
    let call = tokio::spawn(async move {
        send(&endpoint, "POST", "/call", Some(&token), r#"{"name":"ask_user"}"#).await
    });
    asked.notified().await;
    assert!(bridge.unregister(&reg.token));
    while TcpStream::connect(reg.endpoint.trim_start_matches("http://")).await.is_ok() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    answer.notify_one();
    let reply = call.await.unwrap();
    assert_eq!(reply.status, 200);
    assert_eq!(json_body(&reply), json!({ "content": [] }));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_host_failure_is_a_500_on_the_stdio_routes() {
    let calls = Arc::new(AtomicUsize::new(0));
    let seen = calls.clone();
    let bridge = McpBridge::default();
    let reg = bridge
        .register(Arc::new(move |_| {
            seen.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Err("runtime disposed".to_owned()) })
        }))
        .unwrap();
    let list = send(&reg.endpoint, "POST", "/list", Some(&reg.token), "").await;
    assert_eq!(list.status, 500);
    assert_eq!(json_body(&list), json!({ "error": "runtime disposed" }));
    let call = send(&reg.endpoint, "POST", "/call", Some(&reg.token), r#"{"name":"t"}"#).await;
    assert_eq!(call.status, 500);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    bridge.close_all();
}
