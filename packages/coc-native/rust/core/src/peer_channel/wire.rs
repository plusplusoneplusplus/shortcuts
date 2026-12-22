//! Connect protocol framing for PeerService calls (binary Protobuf): unary
//! calls send and answer one message; a server stream answers envelopes of
//! `flags (1 byte) | length (4 bytes, big endian) | message`, the last one
//! flagged end-of-stream with a JSON trailer that may carry an error.

use bytes::{Buf, Bytes, BytesMut};

const END_STREAM: u8 = 0x02;
const COMPRESSED: u8 = 0x01;
/// The most a single frame may claim; anything larger is a broken stream.
const MAX_FRAME: usize = 16 * 1024 * 1024;

/// A Connect error: its code (such as `unimplemented`) and message.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConnectError {
    pub code: String,
    pub message: String,
}

/// One envelope off a server stream.
#[derive(Debug, PartialEq, Eq)]
pub enum Frame {
    Message(Bytes),
    /// The stream ended; `Some` when it ended with an error.
    End(Option<ConnectError>),
}

/// Wrap one message in an envelope (the request body of a stream call).
pub fn envelope(message: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(5 + message.len());
    out.push(0);
    out.extend_from_slice(&(message.len() as u32).to_be_bytes());
    out.extend_from_slice(message);
    out
}

/// Parse a Connect error body (`{"code": "...", "message": "..."}`), as a
/// unary call answers it or as an end-of-stream trailer carries it.
pub fn parse_error(json: &[u8]) -> Option<ConnectError> {
    let value: serde_json::Value = serde_json::from_slice(json).ok()?;
    let error = value.get("error").unwrap_or(&value);
    let code = error.get("code")?.as_str()?.to_owned();
    let message = error.get("message").and_then(|m| m.as_str()).unwrap_or_default().to_owned();
    Some(ConnectError { code, message })
}

/// Splits a server stream's bytes into frames as they arrive.
#[derive(Default)]
pub struct Decoder {
    buf: BytesMut,
}

impl Decoder {
    pub fn push(&mut self, chunk: &[u8]) {
        self.buf.extend_from_slice(chunk);
    }

    /// The next whole frame, if one has arrived.
    pub fn next_frame(&mut self) -> Result<Option<Frame>, String> {
        if self.buf.len() < 5 {
            return Ok(None);
        }
        let flags = self.buf[0];
        let len = u32::from_be_bytes([self.buf[1], self.buf[2], self.buf[3], self.buf[4]]) as usize;
        if len > MAX_FRAME {
            return Err(format!("frame of {len} bytes is too large"));
        }
        if self.buf.len() < 5 + len {
            return Ok(None);
        }
        self.buf.advance(5);
        let body = self.buf.split_to(len).freeze();
        if flags & COMPRESSED != 0 {
            return Err("compressed frames are not supported".into());
        }
        if flags & END_STREAM != 0 {
            return Ok(Some(Frame::End(parse_error(&body))));
        }
        Ok(Some(Frame::Message(body)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn end(json: &str) -> Vec<u8> {
        let mut out = vec![END_STREAM];
        out.extend_from_slice(&(json.len() as u32).to_be_bytes());
        out.extend_from_slice(json.as_bytes());
        out
    }

    #[test]
    fn frames_split_across_chunks() {
        let mut bytes = envelope(b"hello");
        bytes.extend(envelope(b""));
        bytes.extend(end("{}"));
        let mut decoder = Decoder::default();
        let mut frames = Vec::new();
        for byte in bytes {
            decoder.push(&[byte]);
            while let Some(frame) = decoder.next_frame().unwrap() {
                frames.push(frame);
            }
        }
        assert_eq!(
            frames,
            [
                Frame::Message(Bytes::from_static(b"hello")),
                Frame::Message(Bytes::new()),
                Frame::End(None)
            ]
        );
    }

    #[test]
    fn end_of_stream_error() {
        let mut decoder = Decoder::default();
        decoder.push(&end(r#"{"error":{"code":"unimplemented","message":"no"}}"#));
        assert_eq!(
            decoder.next_frame().unwrap(),
            Some(Frame::End(Some(ConnectError {
                code: "unimplemented".into(),
                message: "no".into()
            })))
        );
    }

    #[test]
    fn unary_error_body() {
        assert_eq!(
            parse_error(br#"{"code":"not_found","message":"x"}"#),
            Some(ConnectError { code: "not_found".into(), message: "x".into() })
        );
        assert_eq!(parse_error(b"<html>"), None);
    }

    #[test]
    fn rejects_huge_frames() {
        let mut decoder = Decoder::default();
        decoder.push(&[0, 0xff, 0xff, 0xff, 0xff]);
        assert!(decoder.next_frame().is_err());
    }
}
