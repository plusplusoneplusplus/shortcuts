//! Server streams this front answers itself: Connect's framing, and the two
//! ways a stream reaches a client.
//!
//! A handler ([`Registry::register_stream`](crate::services::Registry)) sends
//! encoded messages and ends with success or an error; it never knows how they
//! travel:
//!
//! - over HTTP ([`respond`]), as connect-node streams them: each message in an
//!   envelope (flags, length, bytes), then an end envelope with a JSON body;
//! - over the dashboard's WebSocket (`websocket`).
//!
//! A client that goes away stops the handler.

use std::pin::Pin;
use std::task::{Context, Poll};

use bytes::{BufMut, Bytes, BytesMut};
use http_body_util::{combinators::BoxBody, BodyExt};
use hyper::body::{Body, Frame};
use hyper::header::{self, HeaderMap, HeaderName, HeaderValue};
use hyper::Response;
use tokio::sync::mpsc;

use crate::proxy::ProxyBody;
use crate::services::{self, Code, Codec, Compression, ConnectError};

/// Connect's envelope flags.
pub const COMPRESSED: u8 = 1;
pub const END_STREAM: u8 = 2;
/// Flags and length before each message.
const ENVELOPE: usize = 5;

pub const ACCEPT: HeaderName = HeaderName::from_static("connect-accept-encoding");
pub const ENCODING: HeaderName = HeaderName::from_static("connect-content-encoding");

/// What a stream's handler sends: messages in the call's codec, then the end.
#[derive(Debug, PartialEq, Eq)]
pub enum Item {
    Message(Bytes),
    /// Connect's end-of-stream JSON: `{}`, or `{"error":{…}}`.
    End(Bytes),
}

/// A running stream. It closes without an [`Item::End`] only when its handler
/// broke.
pub type Items = mpsc::Receiver<Item>;

/// The end of a stream that failed.
pub fn end(code: Code, message: &str) -> Bytes {
    end_with(&ConnectError::new(code, message))
}

/// [`end`] with a handler's error.
pub fn end_with(error: &ConnectError) -> Bytes {
    format!("{{\"error\":{}}}", error.json()).into()
}

/// The end of a stream whose Node part went away.
pub fn unreachable() -> Bytes {
    end(Code::Unavailable, "the CoC server is not reachable")
}

/// The end of a stream whose handler broke.
pub fn broken() -> Bytes {
    end(Code::Internal, "the stream failed")
}

/// The codec of a Connect stream this front may answer, from its headers. The
/// caller has checked what every plain call needs.
pub fn codec_of(headers: &HeaderMap) -> Option<Codec> {
    let codec = match headers.get(header::CONTENT_TYPE)?.as_bytes() {
        b"application/connect+json" => Codec::Json,
        b"application/connect+proto" => Codec::Proto,
        _ => return None,
    };
    let plain = headers.get("connect-protocol-version").is_none_or(|version| version == "1")
        // Node keeps the deadline.
        && !headers.contains_key("connect-timeout-ms")
        && Compression::accepted(headers, &ACCEPT)? != Compression::Brotli;
    plain.then_some(codec)
}

pub fn content_type(codec: Codec) -> &'static str {
    match codec {
        Codec::Json => "application/connect+json",
        Codec::Proto => "application/connect+proto",
    }
}

/// The one message of a stream's request body.
pub fn only_message(body: &Bytes) -> Option<Bytes> {
    match envelope(body)? {
        (0, message, []) => Some(body.slice_ref(message)),
        _ => None,
    }
}

/// `items` as the HTTP answer to `request`.
pub fn respond(mut items: Items, codec: Codec, request: &HeaderMap) -> Response<ProxyBody> {
    let (out, res) = Out::open(content_type(codec), request);
    tokio::spawn(async move {
        loop {
            let item = tokio::select! {
                item = items.recv() => item,
                () = out.closed() => return,
            };
            match item {
                Some(Item::Message(message)) => out.message(0, message).await,
                Some(Item::End(end)) => return out.message(END_STREAM, end).await,
                None => return out.message(END_STREAM, broken()).await,
            }
        }
    });
    res
}

/// The first message in `bytes`: its flags, itself and what follows, once all
/// of it is there.
pub fn envelope(bytes: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let (head, rest) = bytes.split_at_checked(ENVELOPE)?;
    let length = u32::from_be_bytes(head[1..].try_into().unwrap());
    let (message, rest) = rest.split_at_checked(length as usize)?;
    Some((head[0], message, rest))
}

pub fn put_envelope(out: &mut BytesMut, flags: u8, message: &[u8]) {
    out.reserve(ENVELOPE + message.len());
    out.put_u8(flags);
    // Every message is an answer held in memory, far below 4 GiB.
    out.put_u32(message.len() as u32);
    out.put_slice(message);
}

/// A streamed body's envelopes as they arrive.
pub struct Envelopes {
    body: BoxBody<Bytes, hyper::Error>,
    buffer: BytesMut,
}

impl Envelopes {
    pub fn new(body: BoxBody<Bytes, hyper::Error>) -> Self {
        Self { body, buffer: BytesMut::new() }
    }

    /// The next message with its flags; `None` when the body ended or broke,
    /// which before an end envelope is a failure either way.
    pub async fn next(&mut self) -> Option<(u8, Bytes)> {
        loop {
            if let Some((flags, message, _)) = envelope(&self.buffer) {
                let length = message.len();
                let mut whole = self.buffer.split_to(ENVELOPE + length);
                return Some((flags, whole.split_off(ENVELOPE).freeze()));
            }
            if let Ok(data) = self.body.frame().await?.ok()?.into_data() {
                self.buffer.extend_from_slice(&data);
            }
        }
    }
}

/// Where a streamed answer goes.
pub struct Out {
    send: mpsc::Sender<Bytes>,
    gzip: bool,
}

impl Out {
    /// A streamed answer to `request`, and where its messages go. The caller
    /// has left clients that would get Brotli to Node.
    pub fn open(content_type: &'static str, request: &HeaderMap) -> (Out, Response<ProxyBody>) {
        let gzip = Compression::accepted(request, &ACCEPT) == Some(Compression::Gzip);
        let (send, receive) = mpsc::channel(16);
        let mut res = Response::new(Stream(receive).boxed());
        let headers = res.headers_mut();
        services::add_cors(headers, request);
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
        if gzip {
            headers.insert(ENCODING, HeaderValue::from_static("gzip"));
        }
        (Out { send, gzip }, res)
    }

    pub async fn message(&self, mut flags: u8, mut message: Bytes) {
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

    /// Resolves once the client is gone.
    pub async fn closed(&self) {
        self.send.closed().await;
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
    fn reads_whole_envelopes_only() {
        let mut bytes = BytesMut::new();
        put_envelope(&mut bytes, 2, b"{}");
        bytes.extend_from_slice(b"next");
        assert_eq!(envelope(&bytes), Some((2, &b"{}"[..], &b"next"[..])));
        for cut in [0, 4, 6] {
            assert_eq!(envelope(&bytes[..cut]), None, "{cut}");
        }
    }

    #[test]
    fn a_request_is_one_uncompressed_message() {
        let framed = |flags, count| {
            let mut out = BytesMut::new();
            (0..count).for_each(|_| put_envelope(&mut out, flags, b"{}"));
            out.freeze()
        };
        assert_eq!(only_message(&framed(0, 1)), Some(Bytes::from_static(b"{}")));
        for refused in [framed(COMPRESSED, 1), framed(0, 0), framed(0, 2)] {
            assert_eq!(only_message(&refused), None);
        }
    }

    #[tokio::test]
    async fn a_handler_that_broke_ends_the_stream_with_an_error() {
        let (send, items) = mpsc::channel(1);
        drop(send);
        let body = respond(items, Codec::Json, &HeaderMap::new()).into_body();
        let body = body.collect().await.unwrap().to_bytes();
        assert_eq!(envelope(&body), Some((END_STREAM, &broken()[..], &[][..])));
    }

    #[test]
    fn streams_with_a_deadline_or_brotli_are_left_to_node() {
        let of = |pairs: &[(&'static str, &'static str)]| {
            let headers = pairs.iter().map(|(name, value)| {
                (HeaderName::from_static(name), HeaderValue::from_static(value))
            });
            codec_of(&headers.collect())
        };
        let json = ("content-type", "application/connect+json");
        assert_eq!(of(&[json]), Some(Codec::Json));
        assert_eq!(of(&[("content-type", "application/connect+proto")]), Some(Codec::Proto));
        assert_eq!(of(&[json, ("connect-accept-encoding", "gzip, br")]), Some(Codec::Json));
        assert_eq!(of(&[json, ("connect-accept-encoding", "br")]), None);
        assert_eq!(of(&[json, ("connect-timeout-ms", "5")]), None);
        assert_eq!(of(&[json, ("connect-protocol-version", "2")]), None);
        assert_eq!(of(&[("content-type", "application/json")]), None);
    }
}
