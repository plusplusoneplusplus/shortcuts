//! `ServerService.BatchReads` with this front's own services in it.
//!
//! The dashboard sends reads that start together as one batch, which Node
//! runs on its own router. A read whose method is in the [`Registry`] is
//! answered here instead; the others go to Node as a smaller batch, and the
//! two streams of answers are joined under the client's indexes. As in coc-api's
//! `batch-reads.ts`, each answer is sent as soon as it is ready, tagged with
//! its index, whatever the order.
//!
//! Only the plain form is split: the Connect streaming protocol in JSON, under
//! the same rules as a unary call (`Registry::is_plain_call`). A batch in any
//! other form, or without a read of ours, goes to Node as it came.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};

use bytes::{BufMut, Bytes, BytesMut};
use coc_api::v1::{BatchRead, BatchReadsRequest, BatchReadsResponse};
use coc_native_core::transcripts::json::write_js_string;
use http_body_util::BodyExt;
use hyper::body::{Body, Frame};
use hyper::header::{self, HeaderMap, HeaderName, HeaderValue};
use hyper::http::request::Parts;
use hyper::{Response, StatusCode};
use tokio::sync::mpsc;
use tokio::task::JoinSet;

use crate::json;
use crate::proxy::ProxyBody;
use crate::services::{self, Answer, Codec, Compression, Handler, Registry};

pub const METHOD: &str = "coc.v1.ServerService/BatchReads";
const CONTENT_TYPE: &str = "application/connect+json";
/// coc-api's `MAX_BATCH_READS`; Node words the refusal of a larger batch.
const MAX_READS: usize = 64;
/// Connect's envelope flags.
const COMPRESSED: u8 = 1;
const END_STREAM: u8 = 2;
/// Flags and length before each message.
const ENVELOPE: usize = 5;

const ACCEPT: HeaderName = HeaderName::from_static("connect-accept-encoding");
const ENCODING: HeaderName = HeaderName::from_static("connect-content-encoding");

/// A batch's reads, each with its index in the client's request.
pub struct Split {
    owned: Vec<(u32, Handler, BatchRead)>,
    node: Vec<(u32, BatchRead)>,
}

/// Whether the headers are those of a batch that may be split. The caller has
/// checked what every plain call needs.
pub fn is_plain(headers: &HeaderMap) -> bool {
    let is = |name: &str, wanted: &str| headers.get(name).is_some_and(|value| value == wanted);
    is("content-type", CONTENT_TYPE)
        && headers.get("connect-protocol-version").is_none_or(|version| version == "1")
        // Node keeps the deadline.
        && !headers.contains_key("connect-timeout-ms")
        && matches!(
            Compression::accepted(headers, &ACCEPT),
            Some(Compression::None | Compression::Gzip)
        )
}

/// The reads in `body`, or `None` when none is ours or the batch is one Node
/// refuses: then Node gets it as it came.
pub fn split(registry: &Registry, body: &[u8]) -> Option<Split> {
    let (0, message, rest) = envelope(body)? else { return None };
    if !rest.is_empty() {
        return None;
    }
    let request: BatchReadsRequest = json::decode(message)?;
    if request.reads.len() > MAX_READS {
        return None;
    }
    let mut split = Split { owned: Vec::new(), node: Vec::new() };
    for (index, read) in (0..).zip(request.reads) {
        match registry.handler(&read.method).filter(|_| is_read(&read.method)) {
            Some(handler) => split.owned.push((index, handler, read)),
            None => split.node.push((index, read)),
        }
    }
    (!split.owned.is_empty()).then_some(split)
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
    let gzip = Compression::accepted(&parts.headers, &ACCEPT) == Some(Compression::Gzip);
    let (send, receive) = mpsc::channel(16);
    let mut res = Response::new(Stream(receive).boxed());
    services::add_cors(res.headers_mut(), &parts.headers);
    res.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static(CONTENT_TYPE));
    if gzip {
        res.headers_mut().insert(ENCODING, HeaderValue::from_static("gzip"));
    }

    let batch = Arc::new(Batch { parts, forward, out: Out { send, gzip } });
    tokio::spawn(async move {
        let mut reads = JoinSet::new();
        if !split.node.is_empty() {
            let batch = Arc::clone(&batch);
            reads.spawn(async move { batch.ask_node(split.node).await });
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
                    Some(Err(_)) => end = failed("internal", "a read of the batch failed"),
                    None => break,
                },
                // The client is gone: dropping the set ends every read.
                () = batch.out.send.closed() => return,
            }
        }
        batch.out.message(END_STREAM, end).await;
    });
    res
}

/// The end of a stream that failed as a whole.
fn failed(code: &str, message: &str) -> Bytes {
    format!(r#"{{"error":{{"code":"{code}","message":"{message}"}}}}"#).into()
}

struct Batch<F> {
    /// The client's request.
    parts: Parts,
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
        let body = if blank { "{}".to_owned() } else { read.request_json.clone() };
        let (field, value) = match handler(Codec::Json, body.into()).await {
            Answer::Decline => return self.ask_node(vec![(index, read)]).await,
            Answer::Message(bytes) => {
                let mut message = open(index);
                message.push_str("\"responseJson\":");
                write_js_string(&mut message, &String::from_utf8_lossy(&bytes));
                message.push('}');
                self.out.message(0, message.into()).await;
                return Ok(());
            }
            Answer::Error(error) => (error.code.as_str(), error.message),
        };
        let mut message = open(index);
        message.push_str("\"errorCode\":");
        write_js_string(&mut message, field);
        if !value.is_empty() {
            message.push_str(",\"errorMessage\":");
            write_js_string(&mut message, &value);
        }
        message.push('}');
        self.out.message(0, message.into()).await;
        Ok(())
    }

    /// Have Node run `reads` as a batch of their own and pass its answers on
    /// under the client's indexes.
    async fn ask_node(&self, reads: Vec<(u32, BatchRead)>) -> Result<(), Bytes> {
        let unreachable = || failed("unavailable", "the CoC server is not reachable");
        let (indexes, reads): (Vec<u32>, Vec<BatchRead>) = reads.into_iter().unzip();
        let mut body = BytesMut::new();
        put_envelope(&mut body, 0, json::encode(&BatchReadsRequest { reads }).as_bytes());
        let mut parts = self.parts.clone();
        parts.headers.insert(header::CONTENT_LENGTH, HeaderValue::from(body.len()));
        // The answers are read here, and compressed again for the client.
        parts.headers.remove(ACCEPT);
        let res = (self.forward)(parts, body.freeze()).await;
        let plain = res.headers().get(ENCODING).is_none_or(|encoding| encoding == "identity");
        if res.status() != StatusCode::OK || !plain {
            return Err(unreachable());
        }
        let mut stream = res.into_body();
        let mut buffer = BytesMut::new();
        while let Some(frame) = stream.frame().await {
            let Some(data) = frame.map_err(|_| unreachable())?.into_data().ok() else { continue };
            buffer.extend_from_slice(&data);
            while let Some((flags, message, rest)) = envelope(&buffer) {
                let (message, left) = (message.to_vec(), rest.len());
                let _ = buffer.split_to(buffer.len() - left);
                if flags & COMPRESSED != 0 {
                    return Err(unreachable());
                }
                if flags & END_STREAM != 0 {
                    let fine = message == b"{}";
                    return if fine { Ok(()) } else { Err(message.into()) };
                }
                let answer: Option<BatchReadsResponse> = json::decode(&message);
                let Some(mut answer) = answer else { return Err(unreachable()) };
                let Some(index) = indexes.get(answer.index as usize) else {
                    return Err(unreachable());
                };
                answer.index = *index;
                self.out.message(0, json::encode(&answer).into()).await;
            }
        }
        // Node went away before it had answered everything.
        Err(unreachable())
    }
}

/// A `BatchReadsResponse` up to its index; JSON leaves out a zero.
fn open(index: u32) -> String {
    if index == 0 {
        "{".to_owned()
    } else {
        format!("{{\"index\":{index},")
    }
}

/// The first message in `bytes`: its flags, itself and what follows, once all
/// of it is there.
fn envelope(bytes: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let (head, rest) = bytes.split_at_checked(ENVELOPE)?;
    let length = u32::from_be_bytes(head[1..].try_into().unwrap());
    let (message, rest) = rest.split_at_checked(length as usize)?;
    Some((head[0], message, rest))
}

fn put_envelope(out: &mut BytesMut, flags: u8, message: &[u8]) {
    out.reserve(ENVELOPE + message.len());
    out.put_u8(flags);
    // Every message is an answer held in memory, far below 4 GiB.
    out.put_u32(message.len() as u32);
    out.put_slice(message);
}

/// Where the answers go.
struct Out {
    send: mpsc::Sender<Bytes>,
    gzip: bool,
}

impl Out {
    async fn message(&self, mut flags: u8, mut message: Bytes) {
        if self.gzip && message.len() >= services::COMPRESS_MIN_BYTES {
            // On failure it goes out as it is, which the flags say.
            if let Some(gzipped) = services::gzipped(message.clone()).await {
                (flags, message) = (flags | COMPRESSED, gzipped);
            }
        }
        let mut out = BytesMut::new();
        put_envelope(&mut out, flags, &message);
        // An error means that the client is gone.
        let _ = self.send.send(out.freeze()).await;
    }
}

/// A response body of whatever arrives on a channel.
struct Stream(mpsc::Receiver<Bytes>);

impl Body for Stream {
    type Data = Bytes;
    type Error = hyper::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, hyper::Error>>> {
        self.0.poll_recv(cx).map(|bytes| bytes.map(|bytes| Ok(Frame::data(bytes))))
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

    #[test]
    fn reads_whole_envelopes_only() {
        let mut bytes = BytesMut::new();
        put_envelope(&mut bytes, 2, b"{}");
        bytes.extend_from_slice(b"next");
        assert_eq!(envelope(&bytes), Some((2, &b"{}"[..], &b"next"[..])));
        for cut in [0, 4, 6] {
            assert_eq!(envelope(&bytes[..cut]), None, "{cut}");
        }
    }
}
