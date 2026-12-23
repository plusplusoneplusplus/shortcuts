//! Reads `text/event-stream` bytes as they arrive.

/// One dispatched event.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServerEvent {
    /// `None` for a plain message.
    pub name: Option<String>,
    pub data: String,
    pub id: Option<String>,
}

#[derive(Default)]
pub struct EventReader {
    pending: Vec<u8>,
    started: bool,
    name: Option<String>,
    data: Vec<String>,
    id: Option<String>,
    /// The last delay the server asked for, in milliseconds.
    pub retry_ms: Option<u64>,
}

impl EventReader {
    /// Feeds `bytes`; returns the events they complete. One without data still
    /// counts when it has an id.
    pub fn push(&mut self, bytes: &[u8]) -> Vec<ServerEvent> {
        self.pending.extend_from_slice(bytes);
        let mut events = Vec::new();
        let mut start = 0;
        while let Some(end) = self.pending[start..].iter().position(|b| matches!(b, b'\n' | b'\r'))
        {
            let end = start + end;
            // The `\n` of this `\r\n` may still be on its way.
            if self.pending[end] == b'\r' && end + 1 == self.pending.len() {
                break;
            }
            let line = String::from_utf8_lossy(&self.pending[start..end]).into_owned();
            let pair = self.pending[end] == b'\r' && self.pending[end + 1] == b'\n';
            start = end + if pair { 2 } else { 1 };
            events.extend(self.line(&line));
        }
        self.pending.drain(..start);
        events
    }

    fn line(&mut self, line: &str) -> Option<ServerEvent> {
        let line = if self.started { line } else { line.trim_start_matches('\u{feff}') };
        self.started = true;
        if line.is_empty() {
            let (name, id) = (self.name.take(), self.id.take());
            let data = std::mem::take(&mut self.data);
            return (!data.is_empty() || id.is_some()).then(|| ServerEvent {
                name,
                data: data.join("\n"),
                id,
            });
        }
        let (field, value) = line.split_once(':').unwrap_or((line, ""));
        let value = value.strip_prefix(' ').unwrap_or(value);
        match field {
            "event" => self.name = Some(value.to_owned()).filter(|name| !name.is_empty()),
            "data" => self.data.push(value.to_owned()),
            "id" if !value.contains('\0') => self.id = Some(value.to_owned()),
            "retry" if value.bytes().all(|b| b.is_ascii_digit()) => {
                self.retry_ms = value.parse().ok().or(self.retry_ms);
            }
            _ => {}
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn events_survive_any_split() {
        let stream = "\u{feff}: hi\r\nid: 1\nretry: 50\ndata:\n\nevent: message\ndata: {\"a\":\r\ndata: \"é\"}\r\n\r\nevent: x\n\ndata: last\r\r\n";
        let expected = vec![
            ServerEvent { name: None, data: String::new(), id: Some("1".into()) },
            ServerEvent { name: Some("message".into()), data: "{\"a\":\n\"é\"}".into(), id: None },
            ServerEvent { name: None, data: "last".into(), id: None },
        ];
        for size in 1..=stream.len() {
            let mut reader = EventReader::default();
            let events: Vec<_> =
                stream.as_bytes().chunks(size).flat_map(|chunk| reader.push(chunk)).collect();
            assert_eq!(events, expected, "in chunks of {size}");
            assert_eq!(reader.retry_ms, Some(50));
        }
    }
}
