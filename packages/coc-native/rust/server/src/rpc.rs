//! Calls the front makes to the Node server's Connect RPCs. Requests and
//! responses are the `coc.v1` messages from `coc-api`, sent in the protocol's
//! binary format (`application/proto`), so nothing here describes a message by
//! hand.

use std::net::SocketAddr;
use std::time::Duration;

use bytes::Bytes;
use coc_api::v1::{GetServerRequest, GetServerResponse, Server};
use coc_api::Message;
use http_body_util::{BodyExt, Full};
use hyper::{header, Request, StatusCode};
use hyper_util::rt::TokioIo;
use tokio::net::TcpStream;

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

/// One unary Connect call: `request` encoded as `application/proto`, the answer
/// decoded as `Res`.
async fn unary<Req: Message, Res: Message + Default>(
    addr: SocketAddr,
    service: &str,
    method: &str,
    request: &Req,
) -> Result<Res, RpcError> {
    let transport = |e: &dyn std::fmt::Display| RpcError::Transport(e.to_string());
    let call = async {
        let stream = TcpStream::connect(addr).await.map_err(|e| transport(&e))?;
        let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
            .await
            .map_err(|e| transport(&e))?;
        tokio::spawn(conn);
        let req = Request::post(format!("{RPC_PATH_PREFIX}/coc.v1.{service}/{method}"))
            .header(header::HOST, addr.to_string())
            .header(header::CONTENT_TYPE, "application/proto")
            .header("connect-protocol-version", "1")
            .body(Full::new(Bytes::from(request.encode_to_vec())))
            .map_err(|e| transport(&e))?;
        let res = sender.send_request(req).await.map_err(|e| transport(&e))?;
        let status = res.status();
        let body = res.into_body().collect().await.map_err(|e| transport(&e))?.to_bytes();
        if !status.is_success() {
            return Err(RpcError::Status(status, String::from_utf8_lossy(&body).into_owned()));
        }
        Res::decode(body).map_err(|e| RpcError::Decode(e.to_string()))
    };
    tokio::time::timeout(CALL_TIMEOUT, call)
        .await
        .map_err(|_| RpcError::Transport(format!("no answer within {}s", CALL_TIMEOUT.as_secs())))?
}

/// `ServerService.GetServer`: the Node server's name, version, identity and
/// API version (the cheap fields only).
pub async fn get_server(addr: SocketAddr) -> Result<Server, RpcError> {
    let response: GetServerResponse =
        unary(addr, "ServerService", "GetServer", &GetServerRequest::default()).await?;
    response.server.ok_or_else(|| RpcError::Decode("GetServerResponse has no server".into()))
}
