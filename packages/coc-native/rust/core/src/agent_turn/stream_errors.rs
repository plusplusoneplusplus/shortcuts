//! Classify the errors an agent CLI's broken stdio produces.

const STREAM_DESTROYED: [&str; 6] = [
    "stream was destroyed",
    "err_stream_destroyed",
    "cannot call write after a stream was destroyed",
    "epipe",
    // Windows reports a broken pipe as EOF (libuv maps ERROR_BROKEN_PIPE to UV_EOF).
    "write eof",
    "econnreset",
];

const CONNECTION_DISPOSED: [&str; 3] =
    ["Connection is disposed", "connection closed", "Connection got disposed"];

/// Whether an error message says the JSON-RPC stream to the agent is gone
/// (broken pipe, reset, destroyed stream). Case-insensitive.
pub fn is_stream_destroyed(message: &str) -> bool {
    let lower = message.to_lowercase();
    STREAM_DESTROYED.iter().any(|p| lower.contains(p))
}

/// Whether an error message says the JSON-RPC connection was disposed or
/// closed. Case-sensitive, like the vendor messages it matches.
pub fn is_connection_disposed(message: &str) -> bool {
    CONNECTION_DISPOSED.iter().any(|p| message.contains(p))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stream_destroyed_matches_every_variant_case_insensitively() {
        for m in [
            "Cannot call write after a stream was destroyed",
            "ERR_STREAM_DESTROYED",
            "write EPIPE",
            "write EOF",
            "read ECONNRESET",
            "The Stream Was Destroyed",
        ] {
            assert!(is_stream_destroyed(m), "{m}");
        }
        for m in ["", "timeout", "EOF while parsing", "stream ended"] {
            assert!(!is_stream_destroyed(m), "{m}");
        }
    }

    #[test]
    fn connection_disposed_is_case_sensitive() {
        assert!(is_connection_disposed("Error: Connection is disposed."));
        assert!(is_connection_disposed("connection closed by peer"));
        assert!(is_connection_disposed("Connection got disposed"));
        assert!(!is_connection_disposed("Connection Closed"));
        assert!(!is_connection_disposed(""));
    }
}
