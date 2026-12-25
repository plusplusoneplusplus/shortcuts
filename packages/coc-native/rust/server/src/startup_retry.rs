//! Retry read-only startup queries until Node answers or the server stops,
//! and keep what background tasks say from coming after the reason a start
//! failed.

use std::fmt::Display;
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{PoisonError, RwLock};
use std::time::Duration;

use tokio_util::sync::CancellationToken;

/// Whether the start failed and said why: nothing comes after that.
static ENDED: AtomicBool = AtomicBool::new(false);
/// Read while a line is checked and printed, written by [`end`].
static SAYING: RwLock<()> = RwLock::new(());

/// A background task's line on stderr, unless the start already failed;
/// whether it was printed.
pub fn say(line: impl Display) -> bool {
    let _saying = SAYING.read().unwrap_or_else(PoisonError::into_inner);
    let open = !ENDED.load(Ordering::SeqCst);
    if open {
        eprintln!("{line}");
    }
    open
}

/// The start failed: [`say`] prints nothing from now on, so the caller's
/// next line, the reason, is the last one. A line being printed now is
/// finished first.
pub fn end() {
    ENDED.store(true, Ordering::SeqCst);
    drop(SAYING.write().unwrap_or_else(PoisonError::into_inner));
}

pub async fn until_ready<T, E: Display, F: Future<Output = Result<T, E>>>(
    stop: &CancellationToken,
    what: &str,
    mut query: impl FnMut() -> F,
) -> Option<T> {
    let pauses = [5, 15, 60, 300];
    let mut failures = 0_usize;
    loop {
        let answer = tokio::select! {
            biased;
            () = stop.cancelled() => return None,
            answer = query() => answer,
        };
        match answer {
            Ok(answer) => {
                if failures > 0 {
                    say(format_args!("{what}: recovered"));
                }
                return Some(answer);
            }
            // The end of the server: its own last words come last.
            Err(_) if stop.is_cancelled() => return None,
            Err(error) => {
                let pause = pauses[failures.min(pauses.len() - 1)];
                say(format_args!("{what}: failed: {error}; retrying in {pause}s"));
                failures = failures.saturating_add(1);
                tokio::select! {
                    biased;
                    () = stop.cancelled() => return None,
                    () = tokio::time::sleep(Duration::from_secs(pause)) => {}
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    use super::*;

    #[test]
    fn says_nothing_once_the_start_has_failed() {
        assert!(say("[test] before the start failed"));
        end();
        assert!(!say("[test] after the start failed"));
        end();
        assert!(!say("[test] still nothing"));
    }

    #[tokio::test(start_paused = true)]
    async fn backs_off_until_the_third_answer() {
        let attempts = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&attempts);
        let stop = CancellationToken::new();
        let task = tokio::spawn(async move {
            until_ready(&stop, "test", || {
                let attempt = count.fetch_add(1, Ordering::SeqCst);
                async move {
                    if attempt < 2 {
                        Err("busy")
                    } else {
                        Ok(42)
                    }
                }
            })
            .await
        });
        tokio::task::yield_now().await;
        assert_eq!(attempts.load(Ordering::SeqCst), 1);
        tokio::time::advance(Duration::from_secs(5)).await;
        tokio::task::yield_now().await;
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        tokio::time::advance(Duration::from_secs(14)).await;
        tokio::task::yield_now().await;
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        tokio::time::advance(Duration::from_secs(1)).await;
        assert_eq!(task.await.unwrap(), Some(42));
        assert_eq!(attempts.load(Ordering::SeqCst), 3);
    }

    #[tokio::test(start_paused = true)]
    async fn keeps_retrying_at_five_minutes_until_stopped() {
        let attempts = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&attempts);
        let stop = CancellationToken::new();
        let stopped = stop.clone();
        let task = tokio::spawn(async move {
            until_ready(&stopped, "test", || {
                count.fetch_add(1, Ordering::SeqCst);
                async { Err::<(), _>("busy") }
            })
            .await
        });
        tokio::task::yield_now().await;
        assert_eq!(attempts.load(Ordering::SeqCst), 1);
        for (index, seconds) in [5, 15, 60, 300, 300, 300].into_iter().enumerate() {
            tokio::time::advance(Duration::from_secs(seconds - 1)).await;
            tokio::task::yield_now().await;
            assert_eq!(attempts.load(Ordering::SeqCst), index + 1);
            tokio::time::advance(Duration::from_secs(1)).await;
            tokio::task::yield_now().await;
            assert_eq!(attempts.load(Ordering::SeqCst), index + 2);
        }
        stop.cancel();
        assert_eq!(task.await.unwrap(), None);
    }

    #[tokio::test(start_paused = true)]
    async fn stopping_cancels_the_wait_and_an_in_flight_query() {
        let stop = CancellationToken::new();
        let stopped = stop.clone();
        let attempts = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&attempts);
        let task = tokio::spawn(async move {
            until_ready(&stopped, "test", || {
                count.fetch_add(1, Ordering::SeqCst);
                async { Err::<(), _>("busy") }
            })
            .await
        });
        tokio::task::yield_now().await;
        stop.cancel();
        assert_eq!(task.await.unwrap(), None);
        tokio::time::advance(Duration::from_secs(600)).await;
        assert_eq!(attempts.load(Ordering::SeqCst), 1);

        let stop = CancellationToken::new();
        let stopped = stop.clone();
        let task = tokio::spawn(async move {
            until_ready(&stopped, "test", std::future::pending::<Result<(), &str>>).await
        });
        tokio::task::yield_now().await;
        stop.cancel();
        assert_eq!(task.await.unwrap(), None);
    }
}
