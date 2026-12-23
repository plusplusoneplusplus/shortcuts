//! Small helpers the adapters share.

use jiff::Timestamp;

/// `new Date(value).toISOString()` for an RFC 3339 string; `None` where the
/// date would be invalid (JavaScript's `Invalid Date`).
pub fn iso(value: &str) -> Option<String> {
    let ts: Timestamp = value.trim().parse().ok()?;
    Some(iso_from_millis(ts.as_millisecond()))
}

/// `new Date(ms).toISOString()`.
pub fn iso_from_millis(ms: i64) -> String {
    let ts = Timestamp::from_millisecond(ms).unwrap_or(Timestamp::UNIX_EPOCH);
    let s = ts.strftime("%Y-%m-%dT%H:%M:%S%.3fZ").to_string();
    s
}

/// `new Date(0).toISOString()`.
pub fn epoch_iso() -> String {
    iso_from_millis(0)
}

/// Milliseconds since the epoch of an RFC 3339 string.
pub fn millis(value: &str) -> Option<i64> {
    value.trim().parse::<Timestamp>().ok().map(|t| t.as_millisecond())
}

/// `Promise.all` over a dynamic list: every future runs together, results
/// keep input order, and the first failure (by completion) is returned.
pub(crate) async fn join_all<T, E>(
    futures: Vec<impl std::future::Future<Output = Result<T, E>>>,
) -> Result<Vec<T>, E> {
    let mut slots: Vec<Option<std::pin::Pin<Box<_>>>> =
        futures.into_iter().map(|f| Some(Box::pin(f))).collect();
    let mut results: Vec<Option<T>> = (0..slots.len()).map(|_| None).collect();
    std::future::poll_fn(|cx| {
        let mut pending = false;
        for (slot, result) in slots.iter_mut().zip(results.iter_mut()) {
            if let Some(future) = slot {
                match future.as_mut().poll(cx) {
                    std::task::Poll::Ready(Ok(value)) => {
                        *result = Some(value);
                        *slot = None;
                    }
                    std::task::Poll::Ready(Err(error)) => {
                        return std::task::Poll::Ready(Err(error))
                    }
                    std::task::Poll::Pending => pending = true,
                }
            }
        }
        if pending {
            std::task::Poll::Pending
        } else {
            std::task::Poll::Ready(Ok(()))
        }
    })
    .await?;
    Ok(results.into_iter().flatten().collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_like_to_iso_string() {
        assert_eq!(iso("2024-01-02T03:04:05Z").unwrap(), "2024-01-02T03:04:05.000Z");
        assert_eq!(iso("2024-01-02T03:04:05.1234567Z").unwrap(), "2024-01-02T03:04:05.123Z");
        assert_eq!(iso("2024-01-02T05:04:05+02:00").unwrap(), "2024-01-02T03:04:05.000Z");
        assert_eq!(epoch_iso(), "1970-01-01T00:00:00.000Z");
        assert!(iso("nope").is_none());
    }
}
