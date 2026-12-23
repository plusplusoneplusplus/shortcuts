//! `coc.v1.ServerService` methods answered by this front: `GetServer`.
//!
//! Everything it says is still the Node server's live state (config, chats,
//! features, voice, the methods on its router), so each request asks Node's
//! `server-info` query (`createServerInfoQuery` in coc's
//! `server/rpc/server-service.ts`); only reading the request and writing the
//! answer happen here. When Node has no answer the request is declined, and
//! Node words the error. Every other method stays proxied: restart, wipe,
//! remote servers, devices, terminals and voice act on state in Node.

use bytes::Bytes;
use coc_api::v1::{GetServerRequest, Server};
use coc_native_core::storage_snapshot::json::JsJson;
use serde::Deserialize;

use super::fields::{struct_bytes, Fields};
use super::{Answer, Codec, Registry};
use crate::json;
use crate::rpc::{query, Upstream};

pub const SERVICE: &str = "ServerService";
pub const GET_SERVER: &str = "coc.v1.ServerService/GetServer";

const INFO_QUERY: &str = "server-info";

/// The query's answer.
#[derive(Deserialize)]
struct Info {
    /// `Server` as Connect JSON, without `features`.
    server: serde_json::Value,
    /// `Server.features` as JSON text: `serde_json::Value` would sort its keys.
    features: String,
}

pub fn register(registry: &mut Registry, node: &Upstream) {
    let node = node.clone();
    registry.register_encoded(GET_SERVER, move |codec, request| {
        let node = node.clone();
        async move { get_server(&node, codec, request).await.ok_or(Answer::Decline) }
    });
}

/// The answer, or `None` when Node gives nothing to answer with.
async fn get_server(node: &Upstream, codec: Codec, request: GetServerRequest) -> Option<Answer> {
    let paths = request.read_mask.unwrap_or_default().paths;
    let wants = |path: &str| paths.iter().any(|wanted| wanted == path);
    let body = serde_json::json!({ "dataStats": wants("data_stats"), "voice": wants("voice") });
    let info: Info = serde_json::from_value(query(node, INFO_QUERY, &body).await.ok()?).ok()?;
    let server: Server = json::decode(info.server.to_string().as_bytes())?;
    let features = JsJson::parse(&info.features).ok()?;
    Some(Answer::Uncached(encode(codec, server, &features)))
}

/// `GetServerResponse` with `features` in its own key order.
fn encode(codec: Codec, server: Server, features: &JsJson) -> Bytes {
    // The fields numbered after `features` (13), which are written after it.
    let after = Server {
        config_revision: server.config_revision,
        bind_address: server.bind_address.clone(),
        data_stats: server.data_stats.clone(),
        delegation: server.delegation.clone(),
        voice: server.voice.clone(),
        time_zone: server.time_zone.clone(),
        running_background_commands: server.running_background_commands,
        ..Default::default()
    };
    let before = Server {
        config_revision: 0,
        bind_address: String::new(),
        data_stats: None,
        delegation: None,
        voice: None,
        time_zone: String::new(),
        running_background_commands: 0,
        ..server
    };
    let server = Fields::new(codec)
        .part(&before)
        .field(13, "features", || struct_bytes(features), || features.stringify())
        .part(&after)
        .end();
    let text = || String::from_utf8_lossy(&server).into_owned();
    Fields::new(codec).field(1, "server", || server.to_vec(), text).end()
}
