//! The MCP JSON-RPC handler behind CoC's tool bridge.
//!
//! One message in, one response out (or none for a notification). Tool
//! listing and calls go to a [`ToolHost`]: the per-turn tool runtime, which
//! lives in JavaScript.

use serde_json::{json, Value};

use super::{HostRequest, ToolHost};

const BRIDGE_NAME: &str = "coc-llm-tools";
const BRIDGE_VERSION: &str = "0.1.0";
const DEFAULT_PROTOCOL_VERSION: &str = "2025-06-18";

pub const METHOD_NOT_FOUND: i64 = -32601;
pub const INTERNAL_ERROR: i64 = -32603;
pub const INVALID_REQUEST: i64 = -32600;

fn ok(id: &Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

pub(crate) fn fail(id: &Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

/// True when a message has no id (a notification or a client response),
/// so it gets no reply.
pub fn is_notification(message: &Value) -> bool {
    matches!(message.get("id"), None | Some(Value::Null))
}

/// Coerce a host's call result into a valid MCP `CallToolResult`.
pub fn normalize_call_result(result: Value) -> Value {
    if let Some(content) = result.get("content").filter(|c| c.is_array()) {
        let is_error = result.get("isError") == Some(&Value::Bool(true));
        return json!({ "content": content, "isError": is_error });
    }
    let text = match &result {
        Value::String(s) => s.clone(),
        Value::Null => "\"\"".to_owned(),
        other => other.to_string(),
    };
    json!({ "content": [{ "type": "text", "text": text }], "isError": false })
}

/// Answer one JSON-RPC message, or `None` for a notification.
pub async fn handle_message(host: &ToolHost, message: &Value) -> Option<Value> {
    if is_notification(message) {
        return None;
    }
    let id = message.get("id").cloned().unwrap_or(Value::Null);
    let method = message.get("method").and_then(Value::as_str);
    let params = message.get("params");
    let result = match method {
        Some("initialize") => {
            let requested = params
                .and_then(|p| p.get("protocolVersion"))
                .and_then(Value::as_str)
                .unwrap_or(DEFAULT_PROTOCOL_VERSION);
            Ok(json!({
                "protocolVersion": requested,
                "capabilities": { "tools": {} },
                "serverInfo": { "name": BRIDGE_NAME, "version": BRIDGE_VERSION },
            }))
        }
        Some("ping") => Ok(json!({})),
        Some("tools/list") => host(HostRequest::List).await.map(|reply| {
            let tools = reply.get("tools").filter(|t| t.is_array()).cloned();
            json!({ "tools": tools.unwrap_or_else(|| json!([])) })
        }),
        Some("tools/call") => {
            let name = params.and_then(|p| p.get("name")).and_then(Value::as_str).unwrap_or("");
            if name.is_empty() {
                return Some(fail(&id, INTERNAL_ERROR, "tools/call missing tool name"));
            }
            let arguments = params
                .and_then(|p| p.get("arguments"))
                .filter(|a| a.is_object() || a.is_array())
                .cloned()
                .unwrap_or_else(|| json!({}));
            match host(HostRequest::Call { name: name.to_owned(), arguments }).await {
                Ok(reply) => Ok(normalize_call_result(reply)),
                // A host failure is the model's to see, not a protocol error,
                // so the turn can go on.
                Err(message) => Ok(json!({
                    "content": [{ "type": "text", "text": format!("coc-llm-tools bridge error: {message}") }],
                    "isError": true,
                })),
            }
        }
        other => {
            return Some(fail(
                &id,
                METHOD_NOT_FOUND,
                &format!("Method not found: {}", other.unwrap_or("(none)")),
            ))
        }
    };
    Some(match result {
        Ok(value) => ok(&id, value),
        Err(message) => fail(&id, INTERNAL_ERROR, &message),
    })
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use super::*;

    fn host_with(reply: Result<Value, String>, seen: Arc<Mutex<Vec<HostRequest>>>) -> ToolHost {
        Arc::new(move |request| {
            seen.lock().unwrap().push(request);
            let reply = reply.clone();
            Box::pin(async move { reply })
        })
    }

    fn run(host: &ToolHost, message: Value) -> Option<Value> {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(handle_message(host, &message))
    }

    #[test]
    fn initialize_echoes_the_requested_protocol_version() {
        let host = host_with(Ok(json!({})), Arc::default());
        let reply = run(&host, json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}})).unwrap();
        assert_eq!(reply["result"]["protocolVersion"], "2024-11-05");
        assert_eq!(reply["result"]["serverInfo"]["name"], "coc-llm-tools");
        assert_eq!(reply["result"]["capabilities"], json!({"tools":{}}));
        let reply = run(&host, json!({"id":"a","method":"initialize"})).unwrap();
        assert_eq!(reply["result"]["protocolVersion"], DEFAULT_PROTOCOL_VERSION);
        assert_eq!(reply["id"], "a");
    }

    #[test]
    fn notifications_get_no_reply() {
        let host = host_with(Ok(json!({})), Arc::default());
        assert!(run(&host, json!({"method":"notifications/initialized"})).is_none());
        assert!(run(&host, json!({"id":null,"method":"ping"})).is_none());
    }

    #[test]
    fn ping_and_unknown_methods() {
        let host = host_with(Ok(json!({})), Arc::default());
        assert_eq!(run(&host, json!({"id":2,"method":"ping"})).unwrap()["result"], json!({}));
        let reply = run(&host, json!({"id":3,"method":"resources/list"})).unwrap();
        assert_eq!(reply["error"]["code"], METHOD_NOT_FOUND);
        assert_eq!(reply["error"]["message"], "Method not found: resources/list");
        let reply = run(&host, json!({"id":4})).unwrap();
        assert_eq!(reply["error"]["message"], "Method not found: (none)");
    }

    #[test]
    fn tools_list_goes_to_the_host() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let host = host_with(Ok(json!({"tools":[{"name":"ask_user"}]})), seen.clone());
        let reply = run(&host, json!({"id":5,"method":"tools/list"})).unwrap();
        assert_eq!(reply["result"], json!({"tools":[{"name":"ask_user"}]}));
        assert_eq!(*seen.lock().unwrap(), vec![HostRequest::List]);
        let host = host_with(Ok(json!({"tools":"nope"})), Arc::default());
        assert_eq!(
            run(&host, json!({"id":6,"method":"tools/list"})).unwrap()["result"],
            json!({"tools":[]})
        );
        let host = host_with(Err("gone".into()), Arc::default());
        let reply = run(&host, json!({"id":7,"method":"tools/list"})).unwrap();
        assert_eq!(reply["error"], json!({"code":INTERNAL_ERROR,"message":"gone"}));
    }

    #[test]
    fn tools_call_goes_to_the_host_with_its_arguments() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let host = host_with(
            Ok(json!({"content":[{"type":"text","text":"hi"}],"isError":true})),
            seen.clone(),
        );
        let reply = run(
            &host,
            json!({"id":8,"method":"tools/call","params":{"name":"ask_user","arguments":{"q":1}}}),
        )
        .unwrap();
        assert_eq!(
            reply["result"],
            json!({"content":[{"type":"text","text":"hi"}],"isError":true})
        );
        assert_eq!(
            *seen.lock().unwrap(),
            vec![HostRequest::Call { name: "ask_user".into(), arguments: json!({"q":1}) }]
        );
        // Missing or non-object arguments become {}.
        let seen = Arc::new(Mutex::new(Vec::new()));
        let host = host_with(Ok(json!("plain")), seen.clone());
        let reply =
            run(&host, json!({"id":9,"method":"tools/call","params":{"name":"t","arguments":"x"}}))
                .unwrap();
        assert_eq!(
            reply["result"],
            json!({"content":[{"type":"text","text":"plain"}],"isError":false})
        );
        assert_eq!(
            *seen.lock().unwrap(),
            vec![HostRequest::Call { name: "t".into(), arguments: json!({}) }]
        );
    }

    #[test]
    fn tools_call_errors() {
        let host = host_with(Ok(json!({})), Arc::default());
        let reply = run(&host, json!({"id":10,"method":"tools/call","params":{}})).unwrap();
        assert_eq!(
            reply["error"],
            json!({"code":INTERNAL_ERROR,"message":"tools/call missing tool name"})
        );
        let host = host_with(Err("socket closed".into()), Arc::default());
        let reply =
            run(&host, json!({"id":11,"method":"tools/call","params":{"name":"t"}})).unwrap();
        assert_eq!(
            reply["result"],
            json!({"content":[{"type":"text","text":"coc-llm-tools bridge error: socket closed"}],"isError":true})
        );
    }

    #[test]
    fn normalizes_call_results() {
        assert_eq!(
            normalize_call_result(json!({"content":[],"isError":"yes"})),
            json!({"content":[],"isError":false})
        );
        assert_eq!(
            normalize_call_result(json!({"a":1})),
            json!({"content":[{"type":"text","text":"{\"a\":1}"}],"isError":false})
        );
        assert_eq!(
            normalize_call_result(Value::Null),
            json!({"content":[{"type":"text","text":"\"\""}],"isError":false})
        );
    }
}
