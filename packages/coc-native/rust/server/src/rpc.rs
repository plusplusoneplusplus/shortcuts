//! Calls the front makes to the Node server's Connect RPCs. Requests and
//! responses are the `coc.v1` messages from `coc-api`, sent in the protocol's
//! binary format (`application/proto`), so nothing here describes a message by
//! hand. [`server_stream`] runs one of its streams for a client.
//!
//! The internal channel's generic calls live here too: [`send_event`],
//! [`query`], [`query_as`] and [`stream`]. A query's typed wrapper (its body, its answer's
//! type) lives in the file that uses it, not here, so a service that adds a
//! query touches only its own files; helpers several files share stay here.

use std::net::SocketAddr;
use std::sync::LazyLock;
use std::time::Duration;

use bytes::{Bytes, BytesMut};
use coc_api::v1::{
    Chat, GetChatRequest, GetChatResponse, GetServerRequest, GetServerResponse, GetStatusRequest,
    GetStatusResponse, ListReposRequest, ListReposResponse, Repo, Server,
};
use coc_api::{Message, Name};
use coc_native_core::ralph::json::Js;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::client::conn::http1::SendRequest;
use hyper::header::{self, HeaderValue};
use hyper::{Request, Response, StatusCode};
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::client::legacy::Client;
use hyper_util::rt::{TokioExecutor, TokioIo};
use serde::de::DeserializeOwned;
use serde_json::Value;
use tokio::net::TcpStream;
use tokio::sync::mpsc;

use crate::json;
use crate::proxy::FRONT_HEADER;
use crate::services::{
    failed, node_query_failed, Answer, Code, Codec, ConnectError, RELAYED_PHONE_HEADER,
};
use crate::streams::{self, Envelopes, Item, Items, END_STREAM};

/// Path prefix the Node server mounts its Connect services under.
const RPC_PATH_PREFIX: &str = "/rpc";
const CALL_TIMEOUT: Duration = Duration::from_secs(10);
/// For a query whose answer Node may take longer to provide.
pub(crate) const SLOW_QUERY_TIMEOUT: Duration = Duration::from_secs(120);

/// Sends the calls that read one whole answer. It keeps their connections for the
/// next calls: one for each call uses up Windows' ports, which stay taken for
/// minutes. Node closes a connection it has not heard from for five seconds.
static CALLS: LazyLock<Client<HttpConnector, Full<Bytes>>> = LazyLock::new(|| {
    let mut connector = HttpConnector::new();
    connector.set_nodelay(true);
    connector.set_connect_timeout(Some(CALL_TIMEOUT));
    Client::builder(TokioExecutor::new()).pool_idle_timeout(Duration::from_secs(2)).build(connector)
});

#[derive(Debug)]
pub enum RpcError {
    /// Connecting, sending or reading failed.
    Transport(String),
    /// The call did not finish within its time limit.
    Timeout(Duration),
    /// The server answered with a Connect error (HTTP status and its body).
    Status(StatusCode, String),
    /// The answer was not a valid message of the expected type.
    Decode(String),
}

impl std::fmt::Display for RpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RpcError::Transport(e) => write!(f, "transport: {e}"),
            RpcError::Timeout(limit) => write!(f, "no answer within {limit:?}"),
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

fn transport(error: impl std::fmt::Display) -> RpcError {
    RpcError::Transport(error.to_string())
}

fn no_answer(limit: Duration) -> RpcError {
    RpcError::Timeout(limit)
}

/// The connection of an answer whose body is still being read.
type Connection = SendRequest<Full<Bytes>>;

/// One POST to the Node server on a connection of its own; answers once the
/// headers are there. The connection closes when the answer is dropped.
async fn open(
    addr: SocketAddr,
    path: &str,
    content_type: &str,
    headers: &[(&str, HeaderValue)],
    body: Bytes,
) -> Result<(Connection, Response<Incoming>), RpcError> {
    let stream = tokio::time::timeout(CALL_TIMEOUT, TcpStream::connect(addr))
        .await
        .map_err(|_| transport("connecting to Node took too long"))?
        .map_err(transport)?;
    let _ = stream.set_nodelay(true);
    let (mut sender, conn) =
        hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.map_err(transport)?;
    tokio::spawn(conn);
    let mut req = Request::post(path)
        .header(header::HOST, addr.to_string())
        .header(header::CONTENT_TYPE, content_type);
    for (name, value) in headers {
        req = req.header(*name, value);
    }
    let req = req.body(Full::new(body)).map_err(transport)?;
    let res = sender.send_request(req).await.map_err(transport)?;
    Ok((sender, res))
}

/// The whole body of a successful answer.
async fn read(res: Response<Incoming>) -> Result<Bytes, RpcError> {
    let status = res.status();
    let body = res.into_body().collect().await.map_err(transport)?.to_bytes();
    if !status.is_success() {
        return Err(RpcError::Status(status, String::from_utf8_lossy(&body).into_owned()));
    }
    Ok(body)
}

/// One POST to the Node server, over a connection of an earlier one if there is
/// one; answers a successful response's body.
async fn post(
    addr: SocketAddr,
    path: &str,
    content_type: &str,
    header: (&str, HeaderValue),
    body: Vec<u8>,
    limit: Duration,
) -> Result<Bytes, RpcError> {
    let call = async {
        let (name, value) = header;
        let req = Request::post(format!("http://{addr}{path}"))
            .header(header::CONTENT_TYPE, content_type)
            .header(name, value)
            .body(Full::new(body.into()))
            .map_err(transport)?;
        read(CALLS.request(req).await.map_err(transport)?).await
    };
    tokio::time::timeout(limit, call).await.map_err(|_| no_answer(limit))?
}

/// Run the server stream `method` (`coc.v1.Service/Method`) on the Node server
/// for a client whose request message is `body`: its messages as they came,
/// then its end. Dropping the stream ends it in Node, which allows less to a
/// phone.
pub fn server_stream(
    node: Upstream,
    method: &str,
    codec: Codec,
    body: Bytes,
    from_phone: bool,
) -> Items {
    let (out, items) = mpsc::channel(16);
    let method = method.to_owned();
    tokio::spawn(async move {
        tokio::select! {
            end = run_stream(&node, &method, codec, &body, from_phone, &out) => {
                let _ = out.send(Item::End(end)).await;
            }
            () = out.closed() => {}
        }
    });
    items
}

/// Pass on one stream's messages; answers its end.
async fn run_stream(
    node: &Upstream,
    method: &str,
    codec: Codec,
    body: &[u8],
    from_phone: bool,
    out: &mpsc::Sender<Item>,
) -> Bytes {
    let path = format!("{RPC_PATH_PREFIX}/{method}");
    let one = HeaderValue::from_static("1");
    let mut headers = vec![("connect-protocol-version", one.clone())];
    if from_phone {
        headers.push((RELAYED_PHONE_HEADER, one));
    }
    let mut request = BytesMut::new();
    streams::put_envelope(&mut request, 0, body);
    let opened = open(node.addr, &path, streams::content_type(codec), &headers, request.freeze());
    let (_connection, res) = match tokio::time::timeout(CALL_TIMEOUT, opened).await {
        Ok(Ok(opened)) => opened,
        failed => {
            let error =
                failed.map_or_else(|_| no_answer(CALL_TIMEOUT), |opened| opened.err().unwrap());
            eprintln!("[coc-server] the Node server did not open {method}: {error}");
            return streams::unreachable();
        }
    };
    match res.status() {
        StatusCode::OK => {}
        StatusCode::NOT_FOUND => {
            return streams::end(Code::Unimplemented, &format!("{method} is not served here"));
        }
        StatusCode::UNSUPPORTED_MEDIA_TYPE => {
            return streams::end(
                Code::InvalidArgument,
                &format!("{method} is not a server stream"),
            );
        }
        status => return streams::end(Code::Unknown, &format!("HTTP {}", status.as_u16())),
    }
    let mut envelopes = Envelopes::new(res.into_body().boxed());
    while let Some((flags, message)) = envelopes.next().await {
        match flags {
            0 => {
                let _ = out.send(Item::Message(message)).await;
            }
            END_STREAM => return message,
            _ => break,
        }
    }
    // Node went away before the stream's end.
    streams::unreachable()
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
    let body =
        post(addr, &path, "application/proto", version, request.encode_to_vec(), CALL_TIMEOUT)
            .await?;
    Res::decode(body).map_err(|e| RpcError::Decode(e.to_string()))
}

/// One call to the Node server's side of the internal channel (coc's
/// `server/front-registrations.ts` lists the names); answers its result.
async fn internal_call(
    node: &Upstream,
    route: &str,
    body: &Value,
    limit: Duration,
) -> Result<Value, RpcError> {
    let path = format!("{}{route}", crate::internal::PATH_PREFIX);
    let secret = (FRONT_HEADER, node.secret.clone());
    let body = body.to_string().into_bytes();
    let answer = post(node.addr, &path, "application/json", secret, body, limit).await?;
    let mut answer: Value =
        serde_json::from_slice(&answer).map_err(|e| RpcError::Decode(e.to_string()))?;
    match answer.get_mut("result") {
        Some(result) => Ok(result.take()),
        None => Err(RpcError::Decode("the answer has no result".into())),
    }
}

/// Tell the Node server that something this process did has happened. Returns
/// once Node has acted on it, and whether it did. A failure is logged here: the
/// work it reports is already done.
pub async fn send_event(node: &Upstream, name: &str, body: &Value) -> bool {
    let sent = internal_call(node, &format!("event/{name}"), body, CALL_TIMEOUT).await;
    if let Err(error) = &sent {
        eprintln!("[coc-server] the Node server did not take the event {name}: {error}");
    }
    sent.is_ok()
}

/// Ask the Node server for something only it knows. Ask on every request and
/// never keep the answer.
pub async fn query(node: &Upstream, name: &str, body: &Value) -> Result<Value, RpcError> {
    internal_call(node, &format!("query/{name}"), body, CALL_TIMEOUT).await
}

/// [`query`] for work that may take up to `limit`.
pub async fn query_within(
    node: &Upstream,
    name: &str,
    body: &Value,
    limit: Duration,
) -> Result<Value, RpcError> {
    internal_call(node, &format!("query/{name}"), body, limit).await
}

/// [`query`] for an answer that can take Node minutes.
pub async fn slow_query(node: &Upstream, name: &str, body: &Value) -> Result<Value, RpcError> {
    internal_call(node, &format!("query/{name}"), body, SLOW_QUERY_TIMEOUT).await
}

/// [`query`] for a call that changes something and must not be left in doubt: it
/// waits however long Node is busy, and fails only when Node refuses or is gone.
pub async fn query_and_wait(node: &Upstream, name: &str, body: &Value) -> Result<Value, RpcError> {
    internal_call(node, &format!("query/{name}"), body, Duration::MAX).await
}

/// A stream of JSON lines from the Node server (coc's `front-events.ts`).
pub struct Lines {
    _connection: Connection,
    body: Incoming,
    buffer: BytesMut,
}

/// Open the stream `name` of the internal channel. Once this answers, Node is
/// listening for what the stream reports; dropping it ends that.
pub async fn stream(node: &Upstream, name: &str, body: &Value) -> Result<Lines, RpcError> {
    open_lines(node, name, body, CALL_TIMEOUT).await
}

/// [`stream`] for one that starts something, as [`query_and_wait`].
pub async fn stream_and_wait(node: &Upstream, name: &str, body: &Value) -> Result<Lines, RpcError> {
    open_lines(node, name, body, Duration::MAX).await
}

async fn open_lines(
    node: &Upstream,
    name: &str,
    body: &Value,
    limit: Duration,
) -> Result<Lines, RpcError> {
    let path = format!("{}stream/{name}", crate::internal::PATH_PREFIX);
    let secret = (FRONT_HEADER, node.secret.clone());
    let call = async {
        let body = body.to_string().into();
        let (connection, res) = open(node.addr, &path, "application/json", &[secret], body).await?;
        if !res.status().is_success() {
            return Err(read(res).await.err().unwrap_or_else(|| no_answer(limit)));
        }
        Ok(Lines { _connection: connection, body: res.into_body(), buffer: BytesMut::new() })
    };
    tokio::time::timeout(limit, call).await.map_err(|_| no_answer(limit))?
}

/// After a stream that follows Node ended with `error`: log it, and wait
/// `delay` before the next try. Without a Node server (`without_node`) there is
/// no next try, so this never returns.
pub async fn before_reconnect(what: &str, error: &RpcError, delay: Duration) {
    eprintln!("[coc-server] {what} from the Node server ended: {error}");
    if matches!(error, RpcError::Status(StatusCode::NOT_IMPLEMENTED, _)) {
        std::future::pending::<()>().await;
    }
    tokio::time::sleep(delay).await;
}

impl Lines {
    /// The next line. A stream has no end of its own, so its close is an
    /// error.
    pub async fn next<T: DeserializeOwned>(&mut self) -> Result<T, RpcError> {
        let line = self.line().await?;
        serde_json::from_slice(&line).map_err(|e| RpcError::Decode(e.to_string()))
    }

    /// The next line, its fields in the order Node wrote them.
    pub async fn next_js(&mut self) -> Result<Js, RpcError> {
        let line = self.line().await?;
        let line = std::str::from_utf8(&line).ok().and_then(Js::parse);
        line.ok_or_else(|| RpcError::Decode("not a line of JSON".to_owned()))
    }

    async fn line(&mut self) -> Result<BytesMut, RpcError> {
        // How much of the buffer is known to hold no line end.
        let mut searched = 0;
        loop {
            if let Some(end) = self.buffer[searched..].iter().position(|byte| *byte == b'\n') {
                return Ok(self.buffer.split_to(searched + end + 1));
            }
            searched = self.buffer.len();
            let frame = self.body.frame().await.ok_or_else(|| transport("the stream closed"))?;
            if let Ok(data) = frame.map_err(transport)?.into_data() {
                self.buffer.extend_from_slice(&data);
            }
        }
    }
}

/// [`query`] with a typed answer.
pub async fn query_as<T: DeserializeOwned>(
    node: &Upstream,
    name: &str,
    body: &Value,
) -> Result<T, RpcError> {
    let answer = query(node, name, body).await?;
    serde_json::from_value(answer).map_err(|e| RpcError::Decode(e.to_string()))
}

/// `ServerService.GetServer`: the Node server's name, version, identity and
/// API version (the cheap fields only).
pub async fn get_server(addr: SocketAddr) -> Result<Server, RpcError> {
    let response: GetServerResponse =
        unary(addr, "ServerService", "GetServer", &GetServerRequest::default()).await?;
    response.server.ok_or_else(|| RpcError::Decode("GetServerResponse has no server".into()))
}

/// `ChatService.GetChat` of a chat still in Node's queue; `None` when Node
/// does not have it either.
pub async fn get_chat(addr: SocketAddr, id: &str) -> Result<Option<Chat>, RpcError> {
    let request = GetChatRequest { id: id.to_owned(), ..Default::default() };
    match unary::<_, GetChatResponse>(addr, "ChatService", "GetChat", &request).await {
        Ok(response) => Ok(response.chat),
        Err(RpcError::Status(StatusCode::NOT_FOUND, _)) => Ok(None),
        Err(error) => Err(error),
    }
}

/// `method` (`coc.v1.Service/Method`) of the Node server, for a handler that
/// passes Node's refusal on as its own.
pub async fn call<Req: Message + Name, Res: Message + Name + Default>(
    node: &Upstream,
    method: &str,
    request: &Req,
) -> Result<Res, Answer> {
    let path = format!("{RPC_PATH_PREFIX}/{method}");
    let version = ("connect-protocol-version", HeaderValue::from_static("1"));
    let body = json::encode(request).into();
    let limit = SLOW_QUERY_TIMEOUT;
    match post(node.addr, &path, "application/json", version, body, limit).await {
        Ok(body) => json::decode(&body).map_err(|why| failed(method, why)),
        Err(RpcError::Status(status, body)) => Err(refusal(&body)
            .map_or_else(|| failed(method, RpcError::Status(status, body)), Answer::Error)),
        Err(error) => Err(node_query_failed(method, error)),
    }
}

/// The Connect error in the `body` of an answer.
fn refusal(body: &str) -> Option<ConnectError> {
    let error: serde_json::Value = serde_json::from_str(body).ok()?;
    let code = Code::named(error["code"].as_str()?);
    Some(ConnectError::new(code, error["message"].as_str().unwrap_or_default()))
}

/// The folder of a repo or sandbox checkout, as the Node server resolves
/// `repo_id` now. Ask on every request and never keep the answer: Node owns
/// the workspaces, and a repo can move or go away at any time.
///
/// `Err` is the answer the asking handler gives: Node's own refusal of the id;
/// `Unavailable` when Node does not answer; `Internal` when the lookup fails.
/// `Decline` when Node answers without a folder.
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
        Err(RpcError::Status(status, body)) if status.is_client_error() => {
            Err(refusal(&body).map_or(Answer::Decline, Answer::Error))
        }
        Err(RpcError::Transport(_)) => Err(Answer::Error(ConnectError::new(
            Code::Unavailable,
            "the CoC server is not reachable",
        ))),
        Err(error @ RpcError::Timeout(_)) => {
            Err(node_query_failed("asking Node for the repo's folder", error))
        }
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
    let repos = registered_repos(addr, vec![id.to_owned()], all).await?;
    Ok(repos.into_iter().find(|repo| repo.id == id))
}

/// The workspaces of `ids` that Node's workspace list has, as [`registered_repo`].
pub async fn registered_repos(
    addr: SocketAddr,
    ids: Vec<String>,
    all: bool,
) -> Result<Vec<Repo>, RpcError> {
    let request = ListReposRequest { ids, all, ..Default::default() };
    let response: ListReposResponse = unary(addr, "ProjectService", "ListRepos", &request).await?;
    Ok(response.repos)
}

#[cfg(test)]
mod tests {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;

    #[tokio::test]
    async fn calls_after_each_other_share_a_connection() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        // It takes one connection only, and answers every call on it.
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            drop(listener);
            let mut read = [0; 4096];
            while stream.read(&mut read).await.unwrap() > 0 {
                stream.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok").await.unwrap();
            }
        });
        for _ in 0..3 {
            let header = ("x-test", HeaderValue::from_static("1"));
            let answer = post(addr, "/call", "text/plain", header, vec![], CALL_TIMEOUT);
            assert_eq!(answer.await.unwrap(), "ok");
        }
        server.abort();
    }
}
