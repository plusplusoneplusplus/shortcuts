//! Calls the front makes to the Node server's Connect RPCs. Requests and
//! responses are the `coc.v1` messages from `coc-api`, sent in the protocol's
//! binary format (`application/proto`), so nothing here describes a message by
//! hand.

use std::net::SocketAddr;
use std::time::Duration;

use bytes::Bytes;
use coc_api::v1::{
    GetServerRequest, GetServerResponse, GetStatusRequest, GetStatusResponse, ListReposRequest,
    ListReposResponse, Repo, Server,
};
use coc_api::Message;
use http_body_util::{BodyExt, Full};
use hyper::header::{self, HeaderValue};
use hyper::{Request, StatusCode};
use hyper_util::rt::TokioIo;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::net::TcpStream;

use crate::credentials::{AccountScope, TokenStoreScope};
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

/// One call to the Node server's side of the internal channel (coc's
/// `server/front-events.ts` lists the names); answers its result.
async fn internal_call(node: &Upstream, route: &str, body: &Value) -> Result<Value, RpcError> {
    let path = format!("{}{route}", crate::internal::PATH_PREFIX);
    let secret = (FRONT_HEADER, node.secret.clone());
    let body = body.to_string().into_bytes();
    let answer = post(node.addr, &path, "application/json", secret, body).await?;
    let mut answer: Value =
        serde_json::from_slice(&answer).map_err(|e| RpcError::Decode(e.to_string()))?;
    match answer.get_mut("result") {
        Some(result) => Ok(result.take()),
        None => Err(RpcError::Decode("the answer has no result".into())),
    }
}

/// Tell the Node server that something this process did has happened. Returns
/// once Node has acted on it. A failure is only logged: the work it reports
/// is already done.
pub async fn send_event(node: &Upstream, name: &str, body: &Value) {
    if let Err(error) = internal_call(node, &format!("event/{name}"), body).await {
        eprintln!("[coc-server] the Node server did not take the event {name}: {error}");
    }
}

/// Ask the Node server for something only it knows. Ask on every request and
/// never keep the answer.
pub async fn query(node: &Upstream, name: &str, body: &Value) -> Result<Value, RpcError> {
    internal_call(node, &format!("query/{name}"), body).await
}

/// [`query`] with a typed answer.
async fn ask<T: DeserializeOwned>(
    node: &Upstream,
    name: &str,
    body: &Value,
) -> Result<T, RpcError> {
    let answer = query(node, name, body).await?;
    serde_json::from_value(answer).map_err(|e| RpcError::Decode(e.to_string()))
}

/// Which connected account the repo in folder `root` uses, and where the GitHub
/// tokens are. Never a token. Ask on every use: repos and projects are Node's.
pub async fn account_scope(node: &Upstream, root: &str) -> Result<AccountScope, RpcError> {
    ask(node, "account-context", &json!({ "root": root })).await
}

/// Where the GitHub tokens are.
pub async fn token_store(node: &Upstream) -> Result<TokenStoreScope, RpcError> {
    ask(node, "github-token-store", &json!({})).await
}

/// `owner/name` of every repo on this server whose GitHub remote is on `host`.
pub async fn server_repos(node: &Upstream, host: &str) -> Result<Vec<String>, RpcError> {
    ask(node, "github-repos", &json!({ "host": host })).await
}

/// A registered repo as pull request calls need it.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestScope {
    #[serde(flatten)]
    pub accounts: AccountScope,
    pub local_path: String,
    /// The repo's origin, shared by every clone of it: what caches are keyed by.
    pub storage_origin_id: String,
}

/// The repo `repo_id` for a pull request call; `None` when none is registered.
/// Asked on every call, like [`account_scope`].
pub async fn pull_request_scope(
    node: &Upstream,
    repo_id: &str,
) -> Result<Option<PullRequestScope>, RpcError> {
    let body = serde_json::json!({ "repoId": repo_id });
    let answer = query(node, "pull-request-scope", &body).await?;
    serde_json::from_value(answer).map_err(|e| RpcError::Decode(e.to_string()))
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
/// error; `Unavailable` when Node does not answer; `Internal` when the lookup
/// fails, which is never handed to Node.
pub async fn repo_root(addr: SocketAddr, repo_id: &str) -> Result<String, Answer> {
    Ok(repo_status(addr, repo_id).await?.root_path)
}

/// What Node knows of a repo without its branch and changes: its folder, the
/// auto-pull schedule and the stopped operation. As [`repo_root`] otherwise.
pub async fn repo_status(addr: SocketAddr, repo_id: &str) -> Result<GetStatusResponse, Answer> {
    let request = GetStatusRequest {
        repo_id: repo_id.to_owned(),
        skip_branch: true,
        skip_changes: true,
        ..Default::default()
    };
    match unary::<_, GetStatusResponse>(addr, "GitService", "GetStatus", &request).await {
        Ok(status) if !status.root_path.is_empty() => Ok(status),
        Ok(_) => Err(Answer::Decline),
        Err(RpcError::Status(status, _)) if status.is_client_error() => Err(Answer::Decline),
        Err(RpcError::Transport(_)) => Err(Answer::Error(ConnectError::new(
            Code::Unavailable,
            "the CoC server is not reachable",
        ))),
        Err(error) => {
            eprintln!("[coc-server] asking Node for the repo's folder failed: {error}");
            let message = "the CoC server could not say where the repo is";
            Err(Answer::Error(ConnectError::new(Code::Internal, message)))
        }
    }
}

/// The folder of registered repo `id`, or `None` for an id the Node server's
/// workspace list does not have: `ProjectService.ListRepos` for that one id,
/// which reads nothing but the list. A sandbox checkout's id is not in it, and
/// Node's file reads refuse those. Asked on every call and never kept: a repo
/// can move or go away at any time, and the list is Node's.
pub async fn registered_repo_root(addr: SocketAddr, id: &str) -> Result<Option<String>, RpcError> {
    let repo = registered_repo(addr, id, false).await?;
    Ok(repo.map(|repo| repo.root_path).filter(|root| !root.is_empty()))
}

/// Workspace `id` as `ProjectService.ListRepos` names it, or `None` when the
/// Node server's workspace list does not have it (as [`registered_repo_root`]).
/// With `all`, the row also says whether it is `virtual` and in WSL.
pub async fn registered_repo(
    addr: SocketAddr,
    id: &str,
    all: bool,
) -> Result<Option<Repo>, RpcError> {
    let request = ListReposRequest { ids: vec![id.to_owned()], all, ..Default::default() };
    let response: ListReposResponse = unary(addr, "ProjectService", "ListRepos", &request).await?;
    Ok(response.repos.into_iter().find(|repo| repo.id == id))
}
