//! Calls to another CoC server's own API over the event channel (`rpc.call`),
//! as coc's `peers/peer-rpc.ts` makes them for Node. The other server is
//! addressed by its identity, so no other one at the same address can answer,
//! and it decides which methods it takes. There is no other way to it: a server
//! that does not take the call fails it.

use std::collections::HashMap;
use std::time::Duration;

use base64::prelude::{Engine, BASE64_STANDARD};
use coc_api::{Message, Name};
use coc_native_core::ralph::json::Js;
use coc_native_core::remote_servers;
use serde::Deserialize;
use serde_json::json;

use crate::json;
use crate::peer_links::PeerLinks;

const RPC: &str = "rpc.call";
/// In the refusal of a server that does not take the method.
const REFUSED: &str = "cannot be called from another server";

/// Why a call failed.
#[derive(Debug, PartialEq, Eq)]
pub struct CallError {
    pub message: String,
    /// The HTTP status of a refusal by the other server.
    pub status: Option<u16>,
    /// The Connect code of that refusal (`not_found`), when it gave one.
    pub code: Option<String>,
    /// The HTTP status the server sent beside its Connect code
    /// (`coc-http-status`, coc-api's `HTTP_STATUS_HEADER`), for sends.
    pub http: Option<u16>,
}

impl From<String> for CallError {
    fn from(message: String) -> Self {
        Self { message, status: None, code: None, http: None }
    }
}

#[derive(Deserialize)]
struct Answered {
    status: u16,
    #[serde(default)]
    header: HashMap<String, serde_json::Value>,
    #[serde(default)]
    trailer: HashMap<String, serde_json::Value>,
    #[serde(default)]
    body: String,
}

/// One server to call.
pub struct PeerClient {
    links: PeerLinks,
    identity: String,
    label: String,
    timeout: Duration,
}

impl PeerClient {
    /// `server` is a registered server with its connection
    /// (`RemoteServers::list`); refused until it has identified itself.
    pub fn new(links: &PeerLinks, server: &Js, timeout: Duration) -> Result<Self, CallError> {
        let label = Some(server.prop("label")).filter(Js::truthy);
        let label = label.unwrap_or_else(|| server.prop("id")).js_string();
        let identity = server.prop("serverIdentity");
        let op = Js::obj(vec![("op", Js::str("remoteId")), ("value", identity.clone())]);
        if remote_servers::run(&op) != Ok(Js::Bool(true)) {
            return Err(CallError::from(format!(
                "Remote server \"{label}\" is offline (it has not identified itself to this server yet)"
            )));
        }
        Ok(Self { links: links.clone(), identity: identity.js_string(), label, timeout })
    }

    fn older(&self) -> CallError {
        let label = &self.label;
        CallError::from(format!(
            "{label} runs an older CoC that cannot take calls from this server. Update CoC on {label}."
        ))
    }

    /// Calls `method` (`coc.v1.ProjectService/ListRepos`) with a JSON body and
    /// answers the JSON it got.
    async fn text(&self, method: &str, body: &str) -> Result<String, CallError> {
        let header = HashMap::from([
            ("content-type", "application/json".to_owned()),
            ("connect-protocol-version", "1".to_owned()),
            ("connect-timeout-ms", self.timeout.as_millis().to_string()),
        ]);
        let body = BASE64_STANDARD.encode(body);
        let call = json!({ "path": format!("/{method}"), "header": header, "body": body });
        let sent = self.links.request(&self.identity, RPC, &call.to_string(), self.timeout).await;
        let answer = sent.map_err(|error| match error.contains(REFUSED) {
            true => self.older(),
            false => CallError::from(error),
        })?;
        // A server without `rpc.call` drops the request.
        let answer = answer.filter(|answer| answer != "null").ok_or_else(|| self.older())?;
        let unreadable = |error: String| {
            CallError::from(format!("{} gave an answer that can't be read: {error}", self.label))
        };
        let Answered { status, header, trailer, body } =
            serde_json::from_str(&answer).map_err(|error| unreadable(error.to_string()))?;
        let body = BASE64_STANDARD.decode(body).map_err(|error| unreadable(error.to_string()))?;
        let body = String::from_utf8(body).map_err(|error| unreadable(error.to_string()))?;
        if (200..300).contains(&status) {
            return Ok(body);
        }
        let error = Js::parse(&body).unwrap_or(Js::Undef);
        let message = match error.prop("message") {
            Js::Str(message) if !message.is_empty() => message,
            _ => format!("HTTP {status}"),
        };
        let code = match error.prop("code") {
            Js::Str(code) if !code.is_empty() => Some(code),
            _ => None,
        };
        let http = header.iter().chain(&trailer).find_map(|(name, value)| {
            let value = value.as_str().filter(|_| name.eq_ignore_ascii_case("coc-http-status"));
            value.and_then(|value| value.trim().parse().ok())
        });
        Err(CallError { message, status: Some(status), code, http })
    }

    /// One call whose answer is read as JSON, so that it also keeps what only
    /// a newer server sends.
    pub async fn json(&self, method: &str, body: &serde_json::Value) -> Result<Js, CallError> {
        let answer = self.text(method, &body.to_string()).await?;
        Ok(Js::parse(&answer).unwrap_or(Js::Undef))
    }

    pub async fn call<A: Message + Name + Default>(
        &self,
        method: &str,
        request: &impl Name,
    ) -> Result<A, CallError> {
        let answer = self.text(method, &json::encode(request)).await?;
        json::decode(answer.as_bytes()).ok_or_else(|| {
            CallError::from(format!("{} gave an answer that can't be read", self.label))
        })
    }
}
