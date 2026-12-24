//! `rpc.call` received while `coc-server` keeps the event channel
//! (`COC_STORE_OWNER_PEER_CHANNEL=server`): one Connect call from another CoC
//! server, carried by the channel. The rules are coc's `peers/peer-rpc.ts`,
//! which serves the call while Node keeps the channel: only a server that
//! dialed this one may call it, and only the methods in [`METHODS`], some
//! only with the bodies [`body_allowed`] lets through.
//!
//! A method this front answers itself runs its handler here; any other goes
//! to Node's router with the `peer-rpc` query, already checked.

use std::time::Duration;

use base64::Engine;
use bytes::Bytes;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::rpc::{self, RpcError, Upstream};
use coc_api::v1::GetServerResponse;

use crate::services::{self, Answer, Codec, Registry};

/// The event type of a call.
pub const EVENT: &str = "rpc.call";

/// How a server refuses a call that is not in [`METHODS`]. A caller shows an
/// answer with these words as "update CoC on that server", so they stay.
pub const REFUSED: &str = "cannot be called from another server";

/// Longest a call may run here (Node's `PEER_RPC_TIMEOUT_MS * 4`).
const CALL_TIMEOUT: Duration = Duration::from_secs(120);

/// The calls one server may make on another over the channel.
pub const METHODS: [&str; 20] = [
    "/coc.v1.AutomationService/CreateAutomation",
    "/coc.v1.ChatService/CreateChat",
    "/coc.v1.ChatService/GetChat",
    "/coc.v1.ChatService/ListChats",
    "/coc.v1.ChatService/ListMessages",
    "/coc.v1.ChatService/SearchChats",
    "/coc.v1.ChatService/SendMessage",
    "/coc.v1.ChatService/StopChat",
    "/coc.v1.ExtensionService/GetExtension",
    "/coc.v1.ExtensionService/ListExtensions",
    "/coc.v1.FileService/GetFile",
    "/coc.v1.FileService/ListFiles",
    "/coc.v1.ProjectService/GetProject",
    "/coc.v1.ProjectService/ListRepos",
    "/coc.v1.SandboxService/GetSandbox",
    "/coc.v1.SandboxService/GetSandboxCapacity",
    "/coc.v1.SandboxService/ListSandboxes",
    "/coc.v1.SandboxService/DeleteSandbox",
    "/coc.v1.SandboxService/UpdateSandbox",
    "/coc.v1.ServerService/GetServer",
];

/// One call as the other server sent it.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Call {
    pub path: String,
    #[serde(default)]
    pub header: Map<String, Value>,
    /// The request body, base64.
    pub body: String,
}

/// The request headers carried along (the rest are the transport's own).
const HEADERS: [&str; 3] = ["content-type", "connect-protocol-version", "connect-timeout-ms"];

fn header<'a>(call: &'a Call, name: &str) -> Option<&'a str> {
    call.header.iter().find(|(key, _)| key.eq_ignore_ascii_case(name))?.1.as_str()
}

fn decode(body: &str) -> Option<Vec<u8>> {
    base64::engine::general_purpose::STANDARD.decode(body).ok()
}

/// Whether a FileService call reads the artifacts root only.
fn artifacts_only(body: &Map<String, Value>) -> bool {
    body.get("root").and_then(|root| root.get("kind")) == Some(&json!("ROOT_KIND_ARTIFACTS"))
}

/// Calls allowed only with some bodies: Ralph (`ralph`) through
/// CreateAutomation but no other automation, a chat's artifacts through
/// FileService but no other files, and putting a sandbox away but no other
/// change. The body must be JSON so it can be checked.
fn body_allowed(call: &Call) -> bool {
    let rule: fn(&Map<String, Value>) -> bool = match call.path.as_str() {
        "/coc.v1.AutomationService/CreateAutomation" => {
            |body| body.len() == 1 && body.get("ralph").is_some_and(Value::is_object)
        }
        "/coc.v1.FileService/GetFile" | "/coc.v1.FileService/ListFiles" => artifacts_only,
        "/coc.v1.SandboxService/UpdateSandbox" => |body| {
            body.get("updateMask") == Some(&json!("state"))
                && body.get("sandbox").and_then(|sandbox| sandbox.get("state"))
                    == Some(&json!("SANDBOX_STATE_PARKED"))
        },
        _ => return true,
    };
    if !header(call, "content-type").is_some_and(|value| value.contains("json")) {
        return false;
    }
    let body = decode(&call.body).and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    matches!(body, Some(Value::Object(body)) if rule(&body))
}

/// The call in `payload` from server `from`, if it may run here.
pub fn check(from: &str, dialed_in: bool, payload: &str) -> Result<Call, String> {
    let call: Call = serde_json::from_str(payload).map_err(|_| "malformed rpc call".to_owned())?;
    if !dialed_in {
        return Err(format!(
            "server {from} is connected to by this server and may not call it back"
        ));
    }
    if !METHODS.contains(&call.path.as_str()) || !body_allowed(&call) {
        return Err(format!("{} {REFUSED}", call.path));
    }
    Ok(call)
}

/// The answer as `peer-rpc.ts`'s `PeerRpcAnswer` JSON.
fn answered(status: u16, headers: Vec<(String, String)>, body: &[u8]) -> String {
    let header: Map<String, Value> =
        headers.into_iter().map(|(name, value)| (name, Value::String(value))).collect();
    json!({
        "status": status,
        "header": header,
        "trailer": {},
        "body": base64::engine::general_purpose::STANDARD.encode(body),
    })
    .to_string()
}

/// `answer` of `method` as another server may see it: a server's own paths
/// (data folder, settings file, database, voice binary) stay here. Node's
/// `getServer` leaves them out for such a caller too.
fn for_peer(method: &str, codec: Codec, answer: Bytes) -> Bytes {
    if method != "coc.v1.ServerService/GetServer" {
        return answer;
    }
    let Ok(mut response) = services::decode::<GetServerResponse>(codec, answer.clone()) else {
        return answer;
    };
    if let Some(server) = response.server.as_mut() {
        server.data_dir.clear();
        server.config_file_path.clear();
        server.voice = None;
        if let Some(stats) = server.data_stats.as_mut() {
            stats.db_path.clear();
        }
    }
    services::encode(codec, &response)
}

/// Runs a checked call: with this front's handler when it has one, otherwise
/// with Node's router. Answers `PeerRpcAnswer` JSON.
pub async fn run(
    from: &str,
    call: Call,
    local: Option<&Registry>,
    node: &Upstream,
) -> Result<String, String> {
    let method = call.path.trim_start_matches('/');
    let codec = header(&call, "content-type").and_then(Codec::of);
    if let (Some(handler), Some(codec)) = (local.and_then(|local| local.handler(method)), codec) {
        let body = Bytes::from(decode(&call.body).ok_or("malformed rpc call")?);
        let answer = tokio::time::timeout(CALL_TIMEOUT, handler(codec, body))
            .await
            .map_err(|_| format!("{} took longer than {CALL_TIMEOUT:?}", call.path))?;
        match answer {
            Answer::Message(bytes) => {
                let headers = vec![("content-type".to_owned(), codec.content_type().to_owned())];
                return Ok(answered(200, headers, &for_peer(method, codec, bytes)));
            }
            Answer::Error(error) => {
                let mut headers = vec![("content-type".to_owned(), "application/json".to_owned())];
                headers.extend(error.headers().map(|(name, value)| (name.to_owned(), value)));
                return Ok(answered(
                    error.code.status().as_u16(),
                    headers,
                    error.json().as_bytes(),
                ));
            }
            Answer::Decline => {}
        }
    }
    let mut header = Map::new();
    for (name, value) in &call.header {
        if HEADERS.contains(&name.to_ascii_lowercase().as_str()) {
            header.insert(name.to_ascii_lowercase(), value.clone());
        }
    }
    let body =
        json!({ "from": from, "call": { "path": call.path, "header": header, "body": call.body } });
    match rpc::query_within(node, "peer-rpc", &body, CALL_TIMEOUT).await {
        Ok(answer) => serde_json::to_string(&answer).map_err(|error| error.to_string()),
        Err(RpcError::Status(_, body)) => {
            let body: Value = serde_json::from_str(&body).unwrap_or_default();
            Err(body["error"]["message"]
                .as_str()
                .unwrap_or("the Node server failed the call")
                .to_owned())
        }
        Err(error) => Err(format!("the Node server did not run {}: {error}", call.path)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(path: &str, content_type: &str, body: &str) -> String {
        let body = base64::engine::general_purpose::STANDARD.encode(body);
        json!({ "path": path, "header": { "Content-Type": content_type }, "body": body })
            .to_string()
    }

    #[test]
    fn another_server_does_not_learn_this_servers_paths() {
        use coc_api::v1::{Server, ServerDataStats};
        let server = Server {
            name: "box".into(),
            data_dir: "/data".into(),
            config_file_path: "/data/config.yaml".into(),
            data_stats: Some(ServerDataStats { db_path: "/data/db".into(), ..Default::default() }),
            voice: Some(Default::default()),
            ..Default::default()
        };
        let answer = GetServerResponse { server: Some(server) };
        for codec in [Codec::Json, Codec::Proto] {
            let bytes = services::encode(codec, &answer);
            let method = "coc.v1.ServerService/GetServer";
            let seen: GetServerResponse =
                services::decode(codec, for_peer(method, codec, bytes.clone())).unwrap();
            let seen = seen.server.unwrap();
            assert_eq!(seen.name, "box");
            assert!(seen.data_dir.is_empty() && seen.config_file_path.is_empty());
            assert!(seen.voice.is_none());
            assert!(seen.data_stats.unwrap().db_path.is_empty());
            let other = "coc.v1.ChatService/GetChat";
            assert_eq!(for_peer(other, codec, bytes.clone()), bytes);
        }
    }

    #[test]
    fn only_a_server_that_dialed_in_may_call() {
        let payload = call("/coc.v1.ChatService/GetChat", "application/json", "{}");
        assert!(check("there", true, &payload).is_ok());
        assert_eq!(
            check("there", false, &payload).unwrap_err(),
            "server there is connected to by this server and may not call it back"
        );
        assert_eq!(check("there", true, "{").unwrap_err(), "malformed rpc call");
    }

    #[test]
    fn other_methods_are_refused_in_the_words_callers_know() {
        let payload = call("/coc.v1.ChatService/DeleteChat", "application/json", "{}");
        assert_eq!(
            check("there", true, &payload).unwrap_err(),
            "/coc.v1.ChatService/DeleteChat cannot be called from another server"
        );
    }

    #[test]
    fn some_calls_are_allowed_only_with_some_bodies() {
        let ok = |path: &str, content_type: &str, body: &str| {
            check("there", true, &call(path, content_type, body)).is_ok()
        };
        let automation = "/coc.v1.AutomationService/CreateAutomation";
        assert!(ok(automation, "application/json", r#"{"ralph":{"goal":"x"}}"#));
        assert!(!ok(automation, "application/json", r#"{"ralph":{},"schedule":{}}"#));
        assert!(!ok(automation, "application/json", r#"{"ralph":null}"#));
        assert!(!ok(automation, "application/proto", r#"{"ralph":{}}"#));
        let file = "/coc.v1.FileService/GetFile";
        assert!(ok(file, "application/json", r#"{"root":{"kind":"ROOT_KIND_ARTIFACTS"}}"#));
        assert!(!ok(file, "application/json", r#"{"root":{"kind":"ROOT_KIND_REPO"}}"#));
        assert!(!ok(file, "application/json", "[]"));
        let update = "/coc.v1.SandboxService/UpdateSandbox";
        let parked = r#"{"updateMask":"state","sandbox":{"state":"SANDBOX_STATE_PARKED"}}"#;
        assert!(ok(update, "application/json", parked));
        let renamed = r#"{"updateMask":"state,name","sandbox":{"state":"SANDBOX_STATE_PARKED"}}"#;
        assert!(!ok(update, "application/json", renamed));
        let running = r#"{"updateMask":"state","sandbox":{"state":"SANDBOX_STATE_RUNNING"}}"#;
        assert!(!ok(update, "application/json", running));
        assert!(ok("/coc.v1.SandboxService/GetSandboxCapacity", "application/proto", "\u{0}"));
    }
}
