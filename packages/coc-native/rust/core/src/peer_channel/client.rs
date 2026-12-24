//! PeerService calls to a peer at a base URL (`http://127.0.0.1:<port>` for a
//! tunnel or SSH forward, or a remote's own URL), with `coc-api` messages in
//! Connect's binary format.

use std::time::Duration;

use coc_api::v1::{
    PeerServiceAckRequest, PeerServiceAckResponse, PeerServiceAnswerRequest,
    PeerServiceAnswerResponse, PeerServiceDeliverRequest, PeerServiceDeliverResponse,
    PeerServiceFetchRequest, PeerServiceFetchResponse, PeerServicePutRequest,
    PeerServicePutResponse, PeerServiceStreamRequest, PeerServiceStreamResponse,
};
use coc_api::Message;

use super::wire::{self, ConnectError, Decoder, Frame};

const SERVICE_PATH: &str = "/rpc/coc.v1.PeerService";
const UNARY_TIMEOUT: Duration = Duration::from_secs(30);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CallError {
    /// The peer has no PeerService (an older CoC).
    Unimplemented,
    /// The peer answered with a Connect error.
    Status(ConnectError),
    /// Connecting, sending or reading failed.
    Transport(String),
}

impl std::fmt::Display for CallError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CallError::Unimplemented => write!(f, "the peer has no event channel (older CoC)"),
            CallError::Status(e) => write!(f, "{}: {}", e.code, e.message),
            CallError::Transport(e) => write!(f, "{e}"),
        }
    }
}

fn status_error(status: reqwest::StatusCode, body: &[u8]) -> CallError {
    match wire::parse_error(body) {
        Some(e) if e.code == "unimplemented" => CallError::Unimplemented,
        Some(e) => CallError::Status(e),
        // A server without the route answers its own 404 page.
        None if status == reqwest::StatusCode::NOT_FOUND => CallError::Unimplemented,
        None => CallError::Transport(format!("HTTP {status}")),
    }
}

#[derive(Clone)]
pub struct Client {
    http: reqwest::Client,
}

impl Default for Client {
    fn default() -> Self {
        Self::new()
    }
}

impl Client {
    pub fn new() -> Self {
        let http = reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self { http }
    }

    fn url(base: &str, method: &str) -> String {
        format!("{}{SERVICE_PATH}/{method}", base.trim_end_matches('/'))
    }

    async fn unary<Req: Message, Res: Message + Default>(
        &self,
        base: &str,
        method: &str,
        req: &Req,
    ) -> Result<Res, CallError> {
        let res = self
            .http
            .post(Self::url(base, method))
            .header("content-type", "application/proto")
            .header("connect-protocol-version", "1")
            .timeout(UNARY_TIMEOUT)
            .body(req.encode_to_vec())
            .send()
            .await
            .map_err(|e| CallError::Transport(e.to_string()))?;
        let status = res.status();
        let body = res.bytes().await.map_err(|e| CallError::Transport(e.to_string()))?;
        if !status.is_success() {
            return Err(status_error(status, &body));
        }
        Res::decode(body).map_err(|e| CallError::Transport(format!("undecodable answer: {e}")))
    }

    pub async fn deliver(
        &self,
        base: &str,
        req: &PeerServiceDeliverRequest,
    ) -> Result<PeerServiceDeliverResponse, CallError> {
        self.unary(base, "Deliver", req).await
    }

    pub async fn ack(&self, base: &str, req: &PeerServiceAckRequest) -> Result<(), CallError> {
        self.unary::<_, PeerServiceAckResponse>(base, "Ack", req).await.map(|_| ())
    }

    pub async fn fetch(
        &self,
        base: &str,
        req: &PeerServiceFetchRequest,
    ) -> Result<PeerServiceFetchResponse, CallError> {
        self.unary(base, "Fetch", req).await
    }

    pub async fn put(
        &self,
        base: &str,
        req: &PeerServicePutRequest,
    ) -> Result<PeerServicePutResponse, CallError> {
        self.unary(base, "Put", req).await
    }

    /// Answer a request `base` sent on its stream.
    pub async fn answer(
        &self,
        base: &str,
        req: &PeerServiceAnswerRequest,
    ) -> Result<(), CallError> {
        self.unary::<_, PeerServiceAnswerResponse>(base, "Answer", req).await.map(|_| ())
    }

    /// Open the stream of events `base` keeps for this server.
    pub async fn stream(
        &self,
        base: &str,
        req: &PeerServiceStreamRequest,
    ) -> Result<EventStream, CallError> {
        let res = self
            .http
            .post(Self::url(base, "Stream"))
            .header("content-type", "application/connect+proto")
            .header("connect-protocol-version", "1")
            .body(wire::envelope(&req.encode_to_vec()))
            .send()
            .await
            .map_err(|e| CallError::Transport(e.to_string()))?;
        let status = res.status();
        if !status.is_success() {
            let body = res.bytes().await.unwrap_or_default();
            return Err(status_error(status, &body));
        }
        Ok(EventStream { res, decoder: Decoder::default(), ended: false })
    }
}

/// An open `PeerService.Stream`.
pub struct EventStream {
    res: reqwest::Response,
    decoder: Decoder,
    ended: bool,
}

impl EventStream {
    /// The next item; `Ok(None)` when the stream ended cleanly.
    pub async fn next(&mut self) -> Result<Option<PeerServiceStreamResponse>, CallError> {
        loop {
            if self.ended {
                return Ok(None);
            }
            match self.decoder.next_frame().map_err(CallError::Transport)? {
                Some(Frame::Message(bytes)) => {
                    return PeerServiceStreamResponse::decode(bytes)
                        .map(Some)
                        .map_err(|e| CallError::Transport(format!("undecodable event: {e}")));
                }
                Some(Frame::End(error)) => {
                    self.ended = true;
                    return match error {
                        None => Ok(None),
                        Some(e) if e.code == "unimplemented" => Err(CallError::Unimplemented),
                        Some(e) => Err(CallError::Status(e)),
                    };
                }
                None => {}
            }
            match self.res.chunk().await.map_err(|e| CallError::Transport(e.to_string()))? {
                Some(chunk) => self.decoder.push(&chunk),
                None => {
                    return Err(CallError::Transport("the stream closed without an end".into()))
                }
            }
        }
    }
}
