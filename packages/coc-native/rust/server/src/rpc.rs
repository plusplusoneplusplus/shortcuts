//! Calls the front makes to the Node server's Connect RPCs. Requests and
//! responses are the `coc.v1` messages from `coc-api`, sent in the protocol's
//! binary format (`application/proto`), so nothing here describes a message by
//! hand.

use std::net::SocketAddr;
use std::time::Duration;

use bytes::Bytes;
use coc_api::v1::{
    GetServerRequest, GetServerResponse, GetStatusRequest, GetStatusResponse, Server,
};
use coc_api::Message;
use http_body_util::{BodyExt, Full};
use hyper::header::{self, HeaderValue};
use hyper::{Request, StatusCode};
use hyper_util::rt::TokioIo;
use tokio::net::TcpStream;

use crate::credentials::AccountScope;
use crate::proxy::FRONT_HEADER;
use crate::services::{Answer, Code, ConnectError};

/// Path prefix the Node server mounts its Connect services under.
const RPC_PATH_PREFIX: &str = "/rpc";
const CALL_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug)]
pub enum RpcError {
    /// Connecting, sending or reading failed.
    Transport(String),
    /// The server answered with a Connect error (HTTP status and its body).
    Status(StatusCode, String),
    /// The answer was not a valid message of the expected type.
    Decode(String),
}

impl std::fmt::Display for RpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RpcError::Transport(e) => write!(f, "transport: {e}"),
            RpcError::Status(status, body) => write!(f, "{status}: {body}"),
            RpcError::Decode(e) => write!(f, "undecodable response: {e}"),
        }
    }
}

impl std::error::Error for RpcError {}

/// The Node server, and the secret that marks requests as this front's.
#[derive(Clone, Debug)]
pub struct Upstream {
    pub addr: SocketAddr,
    pub secret: HeaderValue,
}

/// One POST to the Node server; answers a successful response's body.
async fn post(
    addr: SocketAddr,
    path: &str,
    content_type: &str,
    (name, value): (&str, HeaderValue),
    body: Vec<u8>,
) -> Result<Bytes, RpcError> {
    let transport = |e: &dyn std::fmt::Display| RpcError::Transport(e.to_string());
    let call = async {
        let stream = TcpStream::connect(addr).await.map_err(|e| transport(&e))?;
        let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
            .await
            .map_err(|e| transport(&e))?;
        tokio::spawn(conn);
        let req = Request::post(path)
            .header(header::HOST, addr.to_string())
            .header(header::CONTENT_TYPE, content_type)
            .header(name, value)
            .body(Full::new(Bytes::from(body)))
            .map_err(|e| transport(&e))?;
        let res = sender.send_request(req).await.map_err(|e| transport(&e))?;
        let status = res.status();
        let body = res.into_body().collect().await.map_err(|e| transport(&e))?.to_bytes();
        if !status.is_success() {
            return Err(RpcError::Status(status, String::from_utf8_lossy(&body).into_owned()));
        }
        Ok(body)
    };
    tokio::time::timeout(CALL_TIMEOUT, call)
        .await
        .map_err(|_| RpcError::Transport(format!("no answer within {}s", CALL_TIMEOUT.as_secs())))?
}

/// One unary Connect call: `request` encoded as `application/proto`, the answer
/// decoded as `Res`.
async fn unary<Req: Message, Res: Message + Default>(
    addr: SocketAddr,
    service: &str,
    method: &str,
    request: &Req,
) -> Result<Res, RpcError> {
    let path = format!("{RPC_PATH_PREFIX}/coc.v1.{service}/{method}");
    let version = ("connect-protocol-version", HeaderValue::from_static("1"));
    let body = post(addr, &path, "application/proto", version, request.encode_to_vec()).await?;
    Res::decode(body).map_err(|e| RpcError::Decode(e.to_string()))
}

/// Tell the Node server that something this process did has happened (coc's
/// `server/front-events.ts` lists the names). Returns once Node has acted on
/// it. A failure is only logged: the work it reports is already done.
pub async fn send_event(node: &Upstream, name: &str, body: &serde_json::Value) {
    let path = format!("{}event/{name}", crate::internal::PATH_PREFIX);
    let secret = (FRONT_HEADER, node.secret.clone());
    let body = body.to_string().into_bytes();
    if let Err(error) = post(node.addr, &path, "application/json", secret, body).await {
        eprintln!("[coc-server] the Node server did not take the event {name}: {error}");
    }
}

/// Ask the Node server something only it knows (coc's `server/front-events.ts`
/// lists the names); the answer's `result`.
async fn query<Res: serde::de::DeserializeOwned>(
    node: &Upstream,
    name: &str,
    body: &serde_json::Value,
) -> Result<Res, RpcError> {
    #[derive(serde::Deserialize)]
    struct Answer<T> {
        result: T,
    }
    let path = format!("{}query/{name}", crate::internal::PATH_PREFIX);
    let secret = (FRONT_HEADER, node.secret.clone());
    let body = body.to_string().into_bytes();
    let answer = post(node.addr, &path, "application/json", secret, body).await?;
    let answer: Answer<Res> =
        serde_json::from_slice(&answer).map_err(|e| RpcError::Decode(e.to_string()))?;
    Ok(answer.result)
}

/// Which connected account the repo in folder `root` uses, and where the GitHub
/// tokens are. Never a token. Ask on every use: repos and projects are Node's.
pub async fn account_scope(node: &Upstream, root: &str) -> Result<AccountScope, RpcError> {
    query(node, "account-context", &serde_json::json!({ "root": root })).await
}

/// `ServerService.GetServer`: the Node server's name, version, identity and
/// API version (the cheap fields only).
pub async fn get_server(addr: SocketAddr) -> Result<Server, RpcError> {
    let response: GetServerResponse =
        unary(addr, "ServerService", "GetServer", &GetServerRequest::default()).await?;
    response.server.ok_or_else(|| RpcError::Decode("GetServerResponse has no server".into()))
}

/// The folder of a repo or sandbox checkout, as the Node server resolves
/// `repo_id` now. Ask on every request and never keep the answer: Node owns
/// the workspaces, and a repo can move or go away at any time.
///
/// `Err` is the answer the asking handler gives: `Decline` when Node refuses
/// the id or answers without a folder, so the proxied request gets Node's own
/// error, or `Unavailable` when Node does not answer.
pub async fn repo_root(addr: SocketAddr, repo_id: &str) -> Result<String, Answer> {
    let request = GetStatusRequest {
        repo_id: repo_id.to_owned(),
        skip_branch: true,
        skip_changes: true,
        ..Default::default()
    };
    match unary::<_, GetStatusResponse>(addr, "GitService", "GetStatus", &request).await {
        Ok(status) if !status.root_path.is_empty() => Ok(status.root_path),
        Ok(_) | Err(RpcError::Status(..) | RpcError::Decode(_)) => Err(Answer::Decline),
        Err(RpcError::Transport(_)) => Err(Answer::Error(ConnectError::new(
            Code::Unavailable,
            "the CoC server is not reachable",
        ))),
    }
}
