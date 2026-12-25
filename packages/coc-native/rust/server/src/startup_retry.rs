//! Retry read-only startup queries until Node answers or the server stops.

use std::fmt::Display;
use std::future::Future;
use std::time::Duration;

use tokio_util::sync::CancellationToken;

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
                    eprintln!("{what}: recovered");
                }
                return Some(answer);
            }
            // The end of the server: its own last words come last.
            Err(_) if stop.is_cancelled() => return None,
            Err(error) => {
                let pause = pauses[failures.min(pauses.len() - 1)];
                eprintln!("{what}: failed: {error}; retrying in {pause}s");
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
