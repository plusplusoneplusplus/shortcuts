//! Streaming UTF-8 decoding for PTY output.
//!
//! A PTY read can end anywhere, including in the middle of a multi-byte
//! character. Decoding each read on its own would turn both halves of that
//! character into U+FFFD, so the decoder holds an incomplete trailing sequence
//! back until the next read completes it.

/// Decodes a byte stream into `String` chunks without ever splitting a
/// character across two chunks.
#[derive(Debug, Default)]
pub struct Utf8StreamDecoder {
    pending: Vec<u8>,
}

impl Utf8StreamDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    /// Decode `bytes` after whatever an earlier call held back. Invalid
    /// sequences become U+FFFD, as `TextDecoder` does; an incomplete sequence
    /// at the very end is kept for the next call. The result may be empty.
    pub fn decode(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let mut out = String::with_capacity(self.pending.len());
        let mut rest: &[u8] = &self.pending;
        loop {
            match std::str::from_utf8(rest) {
                Ok(valid) => {
                    out.push_str(valid);
                    rest = &[];
                    break;
                }
                Err(error) => {
                    let (valid, after) = rest.split_at(error.valid_up_to());
                    // `valid_up_to` marks a valid prefix, so this never falls back.
                    out.push_str(std::str::from_utf8(valid).unwrap_or_default());
                    match error.error_len() {
                        Some(len) => {
                            out.push(char::REPLACEMENT_CHARACTER);
                            rest = &after[len..];
                        }
                        // Truncated sequence at the end: wait for more bytes.
                        None => {
                            rest = after;
                            break;
                        }
                    }
                }
            }
        }
        let held = rest.to_vec();
        self.pending = held;
        out
    }

    /// Flush a sequence the stream ended in the middle of, lossily.
    pub fn finish(&mut self) -> String {
        let pending = std::mem::take(&mut self.pending);
        String::from_utf8_lossy(&pending).into_owned()
    }
}
