//! The outside of a Connect call, as connect-node reads and writes it: how
//! bodies and messages are compressed, and what a call with wrong headers or
//! framing is told.
//!
//! A plain call and a stream name their compression in headers of their own
//! ([`UNARY`], [`STREAM`]). A header that does not apply to the kind of call is
//! ignored, as connect-node does.

use std::io::{self, Read};

use bytes::Bytes;
use hyper::header::HeaderMap;
use zlib_rs::{Deflate, DeflateFlush, Inflate, InflateError, InflateFlush, Status};

use crate::services::{Code, ConnectError, MAX_BODY};
use crate::streams::{self, envelope, COMPRESSED, END_STREAM};
use crate::web_pages;

/// connect-node's `compressMinBytes`: smaller answers are sent as they are.
pub const COMPRESS_MIN_BYTES: usize = 1024;

/// The headers that name a kind of call's compression.
pub struct Encodings {
    /// How the request is compressed.
    request: &'static str,
    /// What the client takes for the answer.
    accept: &'static str,
}

pub const UNARY: Encodings = Encodings { request: "content-encoding", accept: "accept-encoding" };
pub const STREAM: Encodings =
    Encodings { request: "connect-content-encoding", accept: "connect-accept-encoding" };
/// The names of the ways below.
const SUPPORTED: &str = "gzip,br";

impl Encodings {
    /// How the request is compressed; an error for a way unknown here, or for
    /// a timeout that is none.
    fn check(&self, headers: &HeaderMap) -> Result<Compression, ConnectError> {
        let compression = match joined(headers, self.request).as_deref() {
            None | Some("identity") => Compression::None,
            Some(name) => Compression::named(name).ok_or_else(|| {
                let message =
                    format!("unknown compression \"{name}\": supported encodings are {SUPPORTED}");
                ConnectError::new(Code::Unimplemented, message)
            })?,
        };
        streams::timeout(headers).map_err(|value| {
            let message = format!("protocol error: invalid connect timeout value: {value}");
            ConnectError::new(Code::InvalidArgument, message)
        })?;
        Ok(compression)
    }

    /// How to compress the answer: the first way listed that connect-node has,
    /// matched as it does (whole names, so `gzip;q=1` is not `gzip`), or for a
    /// client that lists none, the request's own.
    pub fn accepted(&self, headers: &HeaderMap) -> Compression {
        let accepted = joined(headers, self.accept).unwrap_or_default();
        let known = if accepted.is_empty() {
            joined(headers, self.request).and_then(|name| Compression::named(&name))
        } else {
            accepted.split(',').find_map(|name| Compression::named(name.trim()))
        };
        known.unwrap_or(Compression::None)
    }
}

/// A header as Node joins it when it was sent more than once.
fn joined(headers: &HeaderMap, name: &str) -> Option<String> {
    let values: Vec<_> = headers
        .get_all(name)
        .iter()
        .map(|value| String::from_utf8_lossy(value.as_bytes()))
        .collect();
    (!values.is_empty()).then(|| values.join(", "))
}

/// The message in the body of a plain call.
pub async fn unary_message(headers: &HeaderMap, body: Bytes) -> Result<Bytes, ConnectError> {
    UNARY.check(headers)?.decompress(body).await
}

/// The one message in the body of a server stream's call.
pub async fn stream_message(headers: &HeaderMap, body: &Bytes) -> Result<Bytes, ConnectError> {
    let compression = STREAM.check(headers)?;
    let refused = |code, message: &str| Err(ConnectError::new(code, message));
    let mut rest = &body[..];
    let mut only = None;
    // A second message is read before the first is used, so its faults come first.
    while !rest.is_empty() && only.as_ref().is_none_or(|(count, _)| *count < 2) {
        let Some((flags, message, after)) = envelope(rest) else {
            return refused(Code::Internal, "protocol error: incomplete envelope");
        };
        rest = after;
        let mut message = body.slice_ref(message);
        if flags & COMPRESSED != 0 {
            if compression == Compression::None {
                let why = "received compressed envelope, but do not know how to decompress";
                return refused(Code::Internal, why);
            }
            message = compression.decompress(message).await?;
        }
        if flags & END_STREAM != 0 {
            return refused(Code::InvalidArgument, "unexpected end flag");
        }
        only = Some((only.map_or(1, |(count, _)| count + 1), message));
    }
    match only {
        Some((1, message)) => Ok(message),
        None => refused(
            Code::Unimplemented,
            "protocol error: missing input message for server-streaming method",
        ),
        Some(_) => refused(
            Code::Unimplemented,
            "protocol error: received extra input message for server-streaming method",
        ),
    }
}

/// The ways connect-node compresses.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Compression {
    None,
    Gzip,
    Brotli,
}

impl Compression {
    fn named(name: &str) -> Option<Compression> {
        match name {
            "gzip" => Some(Compression::Gzip),
            "br" => Some(Compression::Brotli),
            _ => None,
        }
    }

    /// Its name in a header; `None` for none.
    pub fn name(self) -> Option<&'static str> {
        match self {
            Compression::None => None,
            Compression::Gzip => Some("gzip"),
            Compression::Brotli => Some("br"),
        }
    }

    /// `data` compressed, off the async threads; `None` when it is not worth
    /// it, or failed: every client also reads it as it is.
    pub async fn compress(self, data: &Bytes) -> Option<Bytes> {
        if data.len() < COMPRESS_MIN_BYTES {
            return None;
        }
        match self {
            Compression::None => None,
            Compression::Gzip => {
                let data = data.clone();
                tokio::task::spawn_blocking(move || gzip(&data)).await.ok()?.ok().map(Bytes::from)
            }
            Compression::Brotli => web_pages::brotli(data.clone()).await.ok(),
        }
    }

    /// `data` as it was before a client compressed it, off the async threads.
    async fn decompress(self, data: Bytes) -> Result<Bytes, ConnectError> {
        let decompress = match self {
            Compression::Gzip => gunzip,
            Compression::Brotli => unbrotli,
            Compression::None => return Ok(data),
        };
        if data.is_empty() {
            return Ok(data);
        }
        let limit = MAX_BODY as usize;
        let done = tokio::task::spawn_blocking(move || decompress(&data, limit)).await;
        let (code, message) = match done.unwrap_or(Err(Broken::Cut)) {
            Ok(data) => return Ok(data.into()),
            Err(Broken::Wrong) => (Code::InvalidArgument, "decompression failed".to_owned()),
            Err(Broken::Cut) => (Code::Internal, "decompression failed".to_owned()),
            Err(Broken::TooLarge) => {
                let what = "message is larger than configured readMaxBytes";
                (Code::ResourceExhausted, format!("{what} {limit} after decompression"))
            }
        };
        Err(ConnectError::new(code, message))
    }
}

/// `data` as one gzip member, at zlib's default level.
fn gzip(data: &[u8]) -> io::Result<Vec<u8>> {
    // 15 window bits, + 16 for the gzip wrapper.
    let mut deflate = Deflate::new(6, true, 15 + 16);
    let mut out = Vec::new();
    let mut buffer = vec![0u8; 32 * 1024];
    loop {
        let (read, written) = (deflate.total_in() as usize, deflate.total_out());
        let status = deflate
            .compress(&data[read..], &mut buffer, DeflateFlush::Finish)
            .map_err(|e| io::Error::other(e.as_str()))?;
        out.extend_from_slice(&buffer[..(deflate.total_out() - written) as usize]);
        if matches!(status, Status::StreamEnd) {
            return Ok(out);
        }
    }
}

/// Why compressed bytes could not be read.
#[derive(Debug, PartialEq, Eq)]
enum Broken {
    /// They are not in the format they claim.
    Wrong,
    /// They end too early.
    Cut,
    /// More comes out than one call may hold.
    TooLarge,
}

/// The gzip members in `data`, as Node's `gunzip` reads them: up to a zero
/// byte after one of them.
fn gunzip(data: &[u8], limit: usize) -> Result<Vec<u8>, Broken> {
    let mut out = Vec::new();
    let mut buffer = vec![0u8; 32 * 1024];
    let mut rest = data;
    loop {
        // 15 window bits, + 16 for the gzip wrapper.
        let mut inflate = Inflate::new(true, 15 + 16);
        loop {
            let (read, written) = (inflate.total_in(), inflate.total_out());
            let status = inflate.decompress(rest, &mut buffer, InflateFlush::NoFlush);
            rest = &rest[(inflate.total_in() - read) as usize..];
            let new = (inflate.total_out() - written) as usize;
            out.extend_from_slice(&buffer[..new]);
            if out.len() > limit {
                return Err(Broken::TooLarge);
            }
            match status {
                Ok(Status::StreamEnd) => break,
                Err(InflateError::DataError | InflateError::NeedDict { .. }) => {
                    return Err(Broken::Wrong)
                }
                _ if new == 0 && rest.is_empty() => return Err(Broken::Cut),
                Ok(_) => {}
                Err(_) => return Err(Broken::Cut),
            }
        }
        if rest.first().is_none_or(|byte| *byte == 0) {
            return Ok(out);
        }
    }
}

/// Behind the last byte: a decoder that asks for more was cut off.
struct End;

impl Read for End {
    fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
        Err(io::ErrorKind::UnexpectedEof.into())
    }
}

fn unbrotli(data: &[u8], limit: usize) -> Result<Vec<u8>, Broken> {
    let mut out = Vec::new();
    // One byte more than may come out shows that there is too much.
    let reader = brotli::Decompressor::new(data.chain(End), 32 * 1024);
    let mut reader = reader.take(limit as u64 + 1);
    match reader.read_to_end(&mut out) {
        Ok(_) if out.len() > limit => Err(Broken::TooLarge),
        Ok(_) => Ok(out),
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => Err(Broken::Cut),
        Err(_) => Err(Broken::Wrong),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::BytesMut;

    use crate::streams::put_envelope;

    fn headers(given: &[(&'static str, &'static str)]) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for (name, value) in given {
            headers.append(*name, hyper::header::HeaderValue::from_static(value));
        }
        headers
    }

    // What Node's zlib made of the same bytes.
    #[test]
    fn reads_gzip_as_node_does() {
        let one = gzip(b"{}").unwrap();
        let and = |more: &[u8]| [&one[..], more].concat();
        let read = |data: &[u8]| gunzip(data, 100).map(|out| String::from_utf8(out).unwrap());
        assert_eq!(read(&one), Ok("{}".into()));
        assert_eq!(read(&and(&one)), Ok("{}{}".into()));
        assert_eq!(read(&and(&[0, 0, 1])), Ok("{}".into()));
        assert_eq!(read(&and(b"junkjunk")), Err(Broken::Wrong));
        assert_eq!(read(&and(&[0x1f, 0x8b])), Err(Broken::Cut));
        assert_eq!(read(&one[..one.len() - 3]), Err(Broken::Cut));
        assert_eq!(read(b"{}"), Err(Broken::Wrong));
        let mut wrong = one.clone();
        wrong[one.len() - 8] ^= 1;
        assert_eq!(read(&wrong), Err(Broken::Wrong));
        assert_eq!(read(&gzip(&[b'x'; 100]).unwrap()), Ok("x".repeat(100)));
        assert_eq!(read(&gzip(&[b'x'; 101]).unwrap()), Err(Broken::TooLarge));
        let large: Vec<u8> = (0..200_000u32).flat_map(|n| (n % 251).to_le_bytes()).collect();
        assert_eq!(gunzip(&gzip(&large).unwrap(), large.len()), Ok(large));
    }

    #[tokio::test]
    async fn reads_brotli_as_node_does() {
        let pack = |text: String| async { web_pages::brotli(text.into()).await.unwrap() };
        let one = pack("{}".into()).await;
        let read = |data: &[u8]| unbrotli(data, 100).map(|out| String::from_utf8(out).unwrap());
        assert_eq!(read(&one), Ok("{}".into()));
        assert_eq!(read(&[&one[..], b"junk"].concat()), Ok("{}".into()));
        assert_eq!(read(&one[..one.len() - 1]), Err(Broken::Cut));
        assert_eq!(read(b"{}"), Err(Broken::Wrong));
        assert_eq!(read(&[0xff; 4]), Err(Broken::Wrong));
        assert_eq!(read(&pack("x".repeat(100)).await), Ok("x".repeat(100)));
        assert_eq!(read(&pack("x".repeat(101)).await), Err(Broken::TooLarge));
    }

    #[test]
    fn an_answer_is_compressed_as_the_client_asks() {
        for (given, way) in [
            (&[][..], Compression::None),
            (&[("accept-encoding", "gzip;q=1, br, gzip")], Compression::Brotli),
            (&[("accept-encoding", "gzip, deflate")], Compression::Gzip),
            (&[("accept-encoding", "deflate"), ("content-encoding", "br")], Compression::None),
            (&[("content-encoding", "br")], Compression::Brotli),
            (&[("accept-encoding", ""), ("content-encoding", "gzip")], Compression::Gzip),
            (&[("connect-content-encoding", "gzip")], Compression::None),
        ] {
            assert_eq!(UNARY.accepted(&headers(given)), way, "{given:?}");
        }
    }

    #[tokio::test]
    async fn a_plain_call_with_wrong_headers_is_told_so() {
        let ask = |given: &[(&'static str, &'static str)]| {
            let headers = headers(given);
            async move { unary_message(&headers, "{}".into()).await }
        };
        for fine in [
            &[][..],
            &[("content-encoding", "identity")],
            &[("connect-content-encoding", "deflate")],
            &[("connect-timeout-ms", "5000")],
        ] {
            assert_eq!(ask(fine).await, Ok("{}".into()), "{fine:?}");
        }
        let unknown = ask(&[("content-encoding", "deflate"), ("connect-timeout-ms", "-")]).await;
        let unknown = unknown.unwrap_err();
        assert_eq!(unknown.code, Code::Unimplemented);
        let message = "unknown compression \"deflate\": supported encodings are gzip,br";
        assert_eq!(unknown.message, message);
        for wrong in ["", "5s", "-1", "12345678901"] {
            let refusal = ask(&[("connect-timeout-ms", wrong)]).await.unwrap_err();
            assert_eq!(refusal.code, Code::InvalidArgument);
            let message = format!("protocol error: invalid connect timeout value: {wrong}");
            assert_eq!(refusal.message, message);
        }
        let refusal = ask(&[("content-encoding", "gzip")]).await.unwrap_err();
        assert_eq!(refusal, ConnectError::new(Code::InvalidArgument, "decompression failed"));
    }

    #[tokio::test]
    async fn a_stream_is_asked_with_one_message() {
        let body = |envelopes: &[(u8, &[u8])]| {
            let mut out = BytesMut::new();
            envelopes.iter().for_each(|(flags, message)| put_envelope(&mut out, *flags, message));
            out.freeze()
        };
        let packed = gzip(b"{}").unwrap();
        let gzipped = headers(&[("connect-content-encoding", "gzip")]);
        for (headers, body) in [
            (&HeaderMap::new(), body(&[(0, b"{}")])),
            (&gzipped, body(&[(0, b"{}")])),
            (&gzipped, body(&[(COMPRESSED, &packed)])),
        ] {
            assert_eq!(stream_message(headers, &body).await, Ok("{}".into()));
        }
        let mut cut = body(&[(0, b"{}")]);
        cut.truncate(6);
        for (body, code, message) in [
            (cut, Code::Internal, "protocol error: incomplete envelope"),
            (
                Bytes::new(),
                Code::Unimplemented,
                "protocol error: missing input message for server-streaming method",
            ),
            (
                body(&[(0, b"{}"), (0, b"{}"), (0, b"{}")]),
                Code::Unimplemented,
                "protocol error: received extra input message for server-streaming method",
            ),
            (body(&[(END_STREAM, b"{}")]), Code::InvalidArgument, "unexpected end flag"),
            (
                body(&[(COMPRESSED, &packed)]),
                Code::Internal,
                "received compressed envelope, but do not know how to decompress",
            ),
        ] {
            let refusal = stream_message(&HeaderMap::new(), &body).await.unwrap_err();
            assert_eq!(refusal, ConnectError::new(code, message));
        }
    }
}
