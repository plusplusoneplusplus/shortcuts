use serde_json::Value;
use std::io::{self, Write};
use std::sync::atomic::{AtomicBool, Ordering};

pub const MAX_TRANSPORT_BYTES: usize = 1_048_576;
pub const MAX_CAPTURE_REPLY_BYTES: usize = 28_000_000;
pub const MAX_FAVICON_BYTES: usize = 64 * 1024;
pub const MAX_ANNOTATION_PNG_BYTES: usize = 20 * 1024 * 1024;
pub const MAX_ANNOTATION_PIXELS: u64 = 16 * 1024 * 1024;

static OUTPUT_FAILED: AtomicBool = AtomicBool::new(false);

pub fn output_failed() -> bool {
    OUTPUT_FAILED.load(Ordering::Relaxed)
}

pub fn read_command<C: serde::de::DeserializeOwned>(
    input: &mut impl io::BufRead,
) -> io::Result<Option<std::result::Result<C, &'static str>>> {
    let mut line = Vec::new();
    let mut bytes = 0usize;
    let mut oversized = false;
    loop {
        let buffer = input.fill_buf()?;
        if buffer.is_empty() {
            if bytes == 0 {
                return Ok(None);
            }
            break;
        }
        let end = buffer.iter().position(|&byte| byte == b'\n');
        let length = end.map_or(buffer.len(), |end| end + 1);
        bytes = bytes.saturating_add(length);
        oversized |= bytes > MAX_TRANSPORT_BYTES;
        if !oversized {
            line.extend_from_slice(&buffer[..length]);
        }
        input.consume(length);
        if end.is_some() {
            break;
        }
    }
    if oversized {
        return Ok(Some(Err("Browser command exceeds the transport limit.")));
    }
    Ok(Some(serde_json::from_slice(&line).map_err(|_| "Invalid browser command.")))
}

/// Leave shutdown to the engine's UI loop so pending native callbacks can be retired.
pub fn write_line(line: &str) {
    if output_failed() {
        return;
    }
    let stdout = io::stdout();
    let mut output = stdout.lock();
    if writeln!(output, "{line}").and_then(|_| output.flush()).is_err() {
        OUTPUT_FAILED.store(true, Ordering::Relaxed);
    }
}

pub fn emit(value: Value) {
    write_line(&value.to_string());
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;
    use std::io::{BufReader, Cursor};

    #[derive(Debug, Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Command {
        id: u64,
        text: String,
    }

    #[test]
    fn frame_limits_count_bytes_including_the_delimiter_and_resync_after_overflow() {
        for extra in [0, 1] {
            let prefix = r#"{"id":1,"text":""#;
            let suffix = "\"}\n";
            let text = "x".repeat(MAX_TRANSPORT_BYTES + extra - prefix.len() - suffix.len());
            let data = format!("{prefix}{text}{suffix}{{\"id\":2,\"text\":\"next\"}}\n");
            let mut input = BufReader::with_capacity(17, Cursor::new(data));
            let first = read_command::<Command>(&mut input).unwrap().unwrap();
            if extra == 0 {
                assert_eq!(first.unwrap().text, text);
            } else {
                assert_eq!(first.unwrap_err(), "Browser command exceeds the transport limit.");
            }
            assert_eq!(read_command::<Command>(&mut input).unwrap().unwrap().unwrap().id, 2);
            assert!(read_command::<Command>(&mut input).unwrap().is_none());
        }
    }

    #[test]
    fn split_utf8_and_final_eof_frames_preserve_values() {
        let mut input = BufReader::with_capacity(1, Cursor::new(r#"{"id":1,"text":"🦀"}"#));
        assert_eq!(read_command::<Command>(&mut input).unwrap().unwrap().unwrap().text, "🦀");
        assert!(read_command::<Command>(&mut input).unwrap().is_none());
    }

    #[test]
    fn invalid_frames_do_not_echo_input_or_consume_the_following_frame() {
        for line in [r#"{"id":1,"text":"private","unexpected":true}"#, "private", "\u{fffd}"] {
            let mut input = Cursor::new(format!("{line}\n{{\"id\":2,\"text\":\"next\"}}\n"));
            assert_eq!(
                read_command::<Command>(&mut input).unwrap().unwrap().unwrap_err(),
                "Invalid browser command."
            );
            assert_eq!(read_command::<Command>(&mut input).unwrap().unwrap().unwrap().id, 2);
        }
    }
}
