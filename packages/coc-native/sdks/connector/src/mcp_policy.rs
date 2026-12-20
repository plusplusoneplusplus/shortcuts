//! Teams MCP transport rules: Retry-After, SSE bodies and session recovery.

use chrono::DateTime;
use napi_derive::napi;

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// Retry-After in milliseconds: whole seconds or an HTTP date. Values that
/// would overflow a safe integer once `now_ms` is added are unusable.
#[napi]
pub fn mcp_retry_after_ms(header: String, now_ms: f64) -> Option<f64> {
    let trimmed = header.trim();
    if !trimmed.is_empty() && trimmed.bytes().all(|b| b.is_ascii_digit()) {
        let ms = trimmed.parse::<f64>().ok()? * 1000.0;
        return (ms <= MAX_SAFE_INTEGER && ms <= MAX_SAFE_INTEGER - now_ms).then_some(ms);
    }
    if trimmed.is_empty() {
        return None;
    }
    let date = DateTime::parse_from_rfc2822(trimmed)
        .or_else(|_| DateTime::parse_from_rfc3339(trimmed))
        .ok()?;
    let ms = (date.timestamp_millis() as f64 - now_ms).max(0.0);
    (ms <= MAX_SAFE_INTEGER - now_ms).then_some(ms)
}

/// The last `data: ` line of an event-stream body, which carries the JSON-RPC reply.
#[napi]
pub fn mcp_sse_last_data(body: String) -> Option<String> {
    body.split('\n')
        .filter_map(|line| line.strip_prefix("data: "))
        .next_back()
        .map(str::to_owned)
}

/// A 404 on an established session means it expired: start a new one once,
/// except for the handshake itself.
#[napi]
pub fn mcp_should_restart_session(
    status: u32,
    has_session: bool,
    retry_allowed: bool,
    method: Option<String>,
) -> bool {
    status == 404
        && has_session
        && retry_allowed
        && !matches!(
            method.as_deref(),
            Some("initialize" | "notifications/initialized")
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retry_after() {
        assert_eq!(mcp_retry_after_ms(" 5 ".into(), 0.0), Some(5000.0));
        assert_eq!(mcp_retry_after_ms("".into(), 0.0), None);
        assert_eq!(mcp_retry_after_ms("99999999999999999".into(), 0.0), None);
        assert_eq!(
            mcp_retry_after_ms("Thu, 01 Jan 1970 00:00:10 GMT".into(), 4000.0),
            Some(6000.0)
        );
        assert_eq!(
            mcp_retry_after_ms("Thu, 01 Jan 1970 00:00:01 GMT".into(), 4000.0),
            Some(0.0)
        );
        assert_eq!(mcp_retry_after_ms("-3".into(), 0.0), None);
        assert_eq!(mcp_retry_after_ms("soon".into(), 0.0), None);
    }

    #[test]
    fn sse_takes_the_last_data_line() {
        assert_eq!(
            mcp_sse_last_data("event: m\ndata: {\"a\":1}\ndata: {\"b\":2}\n".into()).as_deref(),
            Some("{\"b\":2}")
        );
        assert_eq!(mcp_sse_last_data("data:{}\n".into()), None);
    }

    #[test]
    fn session_restart_rules() {
        assert!(mcp_should_restart_session(
            404,
            true,
            true,
            Some("tools/call".into())
        ));
        assert!(!mcp_should_restart_session(
            404,
            true,
            true,
            Some("initialize".into())
        ));
        assert!(!mcp_should_restart_session(404, false, true, None));
        assert!(!mcp_should_restart_session(404, true, false, None));
        assert!(!mcp_should_restart_session(500, true, true, None));
    }
}
