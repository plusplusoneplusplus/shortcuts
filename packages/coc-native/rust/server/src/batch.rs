//! `ServerService.BatchReads` with this front's own services in it.
//!
//! The dashboard sends reads that start together as one batch, which Node
//! runs on its own router. A read whose method is in the [`Registry`] is
//! answered here instead; the others go to Node as a smaller batch, and the
//! two streams of answers are joined under the client's indexes. As in coc-api's
//! `batch-reads.ts`, each answer is sent as soon as it is ready, tagged with
//! its index, whatever the order.
//!
//! A batch without a read of ours goes to Node as it came; one that no server
//! can run is refused here.

use std::future::Future;
use std::sync::Arc;

use bytes::{Bytes, BytesMut};
use coc_api::v1::{BatchRead, BatchReadsRequest, BatchReadsResponse};
use coc_native_core::transcripts::json::Json;
use hyper::header::{self, HeaderMap, HeaderValue};
use hyper::http::request::Parts;
use hyper::{Response, StatusCode};
use tokio::task::JoinSet;

use crate::proxy::ProxyBody;
use crate::services::{self, Answer, Code, Codec, ConnectError, Handler, Registry};
use crate::streams::{
    self, put_envelope, unreachable, Envelopes, Out, ACCEPT, COMPRESSED, ENCODING, END_STREAM,
};

pub const METHOD: &str = "coc.v1.ServerService/BatchReads";
/// coc-api's `MAX_BATCH_READS`.
const MAX_READS: usize = 64;

/// A batch's reads, each with its index in the client's request.
pub struct Split {
    codec: Codec,
    owned: Vec<(u32, Handler, BatchRead)>,
    /// Calls of ours that a batch may not run.
    refused: Vec<(u32, ConnectError)>,
    node: Vec<(u32, BatchRead)>,
}

/// The reads in `message`; `None` when none is ours, so that Node gets the
/// batch as it came.
pub fn split(
    registry: &Registry,
    headers: &HeaderMap,
    codec: Codec,
    message: Bytes,
) -> Result<Option<Split>, ConnectError> {
    let request: BatchReadsRequest = services::decode(codec, message)?;
    let count = request.reads.len();
    if count > MAX_READS {
        let why = format!("a batch carries at most {MAX_READS} reads (got {count})");
        return Err(ConnectError::new(Code::InvalidArgument, why));
    }
    let mut split = Split { codec, owned: Vec::new(), refused: Vec::new(), node: Vec::new() };
    for (index, read) in (0..).zip(request.reads) {
        let method = &read.method;
        let handler = registry.handler_for(method, headers);
        if handler.is_none() && registry.stream(method).is_none() {
            split.node.push((index, read));
            continue;
        }
        match handler.filter(|_| is_read(method)) {
            Some(handler) => split.owned.push((index, handler, read)),
            None => {
                let why = format!("{method} is not a read; a batch runs only Get* and List* calls");
                split.refused.push((index, ConnectError::new(Code::InvalidArgument, why)));
            }
        }
    }
    let ours = !split.owned.is_empty() || !split.refused.is_empty();
    Ok(ours.then_some(split))
}

/// coc-api's `READ_NAME`: `Get` or `List`, then a capital.
fn is_read(method: &str) -> bool {
    let name = method.rsplit('/').next().unwrap_or(method);
    let rest = name.strip_prefix("Get").or_else(|| name.strip_prefix("List"));
    rest.is_some_and(|rest| rest.starts_with(|c: char| c.is_ascii_uppercase()))
}

/// Run a split batch. `forward` sends a request to the Node server.
pub fn run<F, Fut>(split: Split, parts: Parts, forward: F) -> Response<ProxyBody>
where
    F: Fn(Parts, Bytes) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Response<ProxyBody>> + Send + 'static,
{
    let (out, res) = Out::open(streams::content_type(split.codec), &parts.headers);
    let batch = Arc::new(Batch { parts, codec: split.codec, forward, out });
    tokio::spawn(async move {
        let mut reads = JoinSet::new();
        if !split.node.is_empty() {
            let batch = Arc::clone(&batch);
            reads.spawn(async move { batch.ask_node(split.node).await });
        }
        for (index, refusal) in split.refused {
            let batch = Arc::clone(&batch);
            reads.spawn(async move { batch.refuse(index, refusal).await });
        }
        for (index, handler, read) in split.owned {
            let batch = Arc::clone(&batch);
            reads.spawn(async move { batch.answer(index, handler, read).await });
        }
        let mut end = Bytes::from_static(b"{}");
        loop {
            tokio::select! {
                read = reads.join_next() => match read {
                    Some(Ok(Ok(()))) => {}
                    Some(Ok(Err(error))) => end = error,
                    Some(Err(_)) => end = streams::end(Code::Internal, "a read of the batch failed"),
                    None => break,
                },
                // The client is gone: dropping the set ends every read.
                () = batch.out.closed() => return,
            }
        }
        batch.out.message(END_STREAM, end).await;
    });
    res
}

struct Batch<F> {
    /// The client's request.
    parts: Parts,
    codec: Codec,
    forward: F,
    out: Out,
}

impl<F, Fut> Batch<F>
where
    F: Fn(Parts, Bytes) -> Fut,
    Fut: Future<Output = Response<ProxyBody>>,
{
    /// Run one read here. `Err` ends the whole stream with that message.
    async fn answer(&self, index: u32, handler: Handler, read: BatchRead) -> Result<(), Bytes> {
        // Node takes blank text for an empty request; its `trim` also strips
        // characters that no JSON text has.
        let blank = read.request_json.trim().is_empty();
        if !blank && Json::parse(&read.request_json).is_none() {
            let why = format!("request_json for {} is not JSON", read.method);
            return self.refuse(index, ConnectError::new(Code::InvalidArgument, why)).await;
        }
        let body = if blank { "{}".to_owned() } else { read.request_json.clone() };
        match handler(Codec::Json, body.into()).await {
            Answer::Decline => self.ask_node(vec![(index, read)]).await,
            Answer::Message(bytes) => {
                let response_json = String::from_utf8_lossy(&bytes).into_owned();
                self.send(&BatchReadsResponse { index, response_json, ..Default::default() }).await;
                Ok(())
            }
            Answer::Error(error) => self.refuse(index, error).await,
        }
    }

    /// Tell the client that one of its reads failed.
    async fn refuse(&self, index: u32, error: ConnectError) -> Result<(), Bytes> {
        let answer = BatchReadsResponse {
            index,
            error_code: error.code.as_str().to_owned(),
            error_message: error.message,
            ..Default::default()
        };
        self.send(&answer).await;
        Ok(())
    }

    async fn send(&self, answer: &BatchReadsResponse) {
        self.out.message(0, services::encode(self.codec, answer)).await;
    }

    /// Have Node run `reads` as a batch of their own and pass its answers on
    /// under the client's indexes.
    async fn ask_node(&self, reads: Vec<(u32, BatchRead)>) -> Result<(), Bytes> {
        let (indexes, reads): (Vec<u32>, Vec<BatchRead>) = reads.into_iter().unzip();
        let mut body = BytesMut::new();
        put_envelope(&mut body, 0, &services::encode(self.codec, &BatchReadsRequest { reads }));
        let mut parts = self.parts.clone();
        parts.headers.insert(header::CONTENT_LENGTH, HeaderValue::from(body.len()));
        // The answers are read here, and compressed again for the client.
        parts.headers.remove(ACCEPT);
        parts.headers.remove(ENCODING);
        let res = (self.forward)(parts, body.freeze()).await;
        let plain = res.headers().get(ENCODING).is_none_or(|encoding| encoding == "identity");
        if res.status() != StatusCode::OK || !plain {
            return Err(unreachable());
        }
        let mut envelopes = Envelopes::new(res.into_body());
        while let Some((flags, message)) = envelopes.next().await {
            if flags & COMPRESSED != 0 {
                return Err(unreachable());
            }
            if flags & END_STREAM != 0 {
                return if &message[..] == b"{}" { Ok(()) } else { Err(message) };
            }
            let answer = services::decode::<BatchReadsResponse>(self.codec, message);
            let Ok(mut answer) = answer else { return Err(unreachable()) };
            let Some(index) = indexes.get(answer.index as usize) else {
                return Err(unreachable());
            };
            answer.index = *index;
            self.send(&answer).await;
        }
        // Node went away before it had answered everything.
        Err(unreachable())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_get_and_list_are_reads() {
        for method in ["coc.v1.GitService/GetOperation", "coc.v1.FileService/ListFiles"] {
            assert!(is_read(method), "{method}");
        }
        for method in ["coc.v1.GitService/Compare", "coc.v1.X/Getaway", "coc.v1.X/List", ""] {
            assert!(!is_read(method), "{method}");
        }
    }
}
// sccache trial: a change to coc-server only
