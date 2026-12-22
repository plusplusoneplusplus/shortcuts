//! A session's server-side scrollback: raw PTY output chunks (ANSI escapes
//! included), trimmed from the front on whole-chunk boundaries once the byte
//! cap is exceeded, so the retained size can dip slightly under the cap.

use std::collections::VecDeque;

use super::SCROLLBACK_MAX_BYTES;

#[derive(Clone, Debug, Default)]
pub struct Scrollback {
    chunks: VecDeque<Vec<u8>>,
    bytes: usize,
    truncated: bool,
}

impl Scrollback {
    pub fn new() -> Self {
        Self::default()
    }

    /// A buffer holding `bytes` as one chunk (an empty one holds none), as
    /// hydration builds it from a `.log`. It is not trimmed.
    pub fn from_log(bytes: Vec<u8>, truncated: bool) -> Self {
        let len = bytes.len();
        let mut chunks = VecDeque::new();
        if len > 0 {
            chunks.push_back(bytes);
        }
        Self { chunks, bytes: len, truncated }
    }

    pub fn chunks(&self) -> impl Iterator<Item = &[u8]> {
        self.chunks.iter().map(Vec::as_slice)
    }

    pub fn chunk_lengths(&self) -> Vec<usize> {
        self.chunks.iter().map(Vec::len).collect()
    }

    /// Sum of the chunk lengths.
    pub fn bytes(&self) -> usize {
        self.bytes
    }

    /// True once any output has been dropped from the front.
    pub fn truncated(&self) -> bool {
        self.truncated
    }

    pub fn set_truncated(&mut self, truncated: bool) {
        self.truncated = truncated;
    }

    /// All chunks concatenated (what the `.log` holds).
    pub fn concat(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.bytes);
        for chunk in &self.chunks {
            out.extend_from_slice(chunk);
        }
        out
    }

    /// The concatenated bytes decoded as UTF-8, invalid sequences as U+FFFD
    /// (`Buffer.concat(chunks).toString('utf-8')`).
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.concat()).into_owned()
    }

    /// Append one PTY chunk, trimming the oldest chunks whole once the cap is
    /// exceeded. A chunk larger than the cap is kept as its tail.
    pub fn append(&mut self, data: &str) {
        let bytes = data.as_bytes();
        if bytes.is_empty() {
            return;
        }
        let chunk = if bytes.len() > SCROLLBACK_MAX_BYTES {
            self.chunks.clear();
            self.bytes = 0;
            self.truncated = true;
            bytes[bytes.len() - SCROLLBACK_MAX_BYTES..].to_vec()
        } else {
            bytes.to_vec()
        };
        self.bytes += chunk.len();
        self.chunks.push_back(chunk);
        self.trim_front();
    }

    /// Replace the chunks wholesale (restart carry-over) and re-trim.
    pub fn rebuild(&mut self, chunks: Vec<Vec<u8>>) {
        self.bytes = chunks.iter().map(Vec::len).sum();
        self.chunks = chunks.into();
        self.trim_front();
    }

    pub fn into_chunks(self) -> Vec<Vec<u8>> {
        self.chunks.into()
    }

    fn trim_front(&mut self) {
        while self.bytes > SCROLLBACK_MAX_BYTES && self.chunks.len() > 1 {
            let dropped = self.chunks.pop_front().expect("more than one chunk");
            self.bytes -= dropped.len();
            self.truncated = true;
        }
    }
}
