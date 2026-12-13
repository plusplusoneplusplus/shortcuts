//! Cancellation, ported from `coc-core/src/runtime/cancellation.ts`.
//!
//! The token is tokio-util's [`CancellationToken`] (tokio is already in the
//! workspace through napi's `tokio_rt`): cloneable, hierarchical via
//! `child_token()`, checkable synchronously with `is_cancelled()` and
//! awaitable with `cancelled()`. The helpers here add the TypeScript
//! `throwIfCancelled` contract on top, returning a `CANCELLED` [`CocError`].

pub use tokio_util::sync::{CancellationToken, DropGuard, WaitForCancellationFuture};

use crate::errors::CocError;

/// The message `CancellationError` uses by default.
pub const CANCELLED_MESSAGE: &str = "Operation cancelled";

/// `throwIfCancelled(isCancelled)`: `Err` with a `CANCELLED` error when the
/// token has been cancelled, `Ok(())` otherwise (including no token at all).
pub fn throw_if_cancelled(token: Option<&CancellationToken>) -> Result<(), CocError> {
    match token {
        Some(t) if t.is_cancelled() => Err(CocError::cancelled(CANCELLED_MESSAGE)),
        _ => Ok(()),
    }
}

/// Extension for checking a token with `?` at strategic points.
pub trait CancellationTokenExt {
    /// `Err(CANCELLED)` once the token is cancelled.
    fn check(&self) -> Result<(), CocError>;
}

impl CancellationTokenExt for CancellationToken {
    fn check(&self) -> Result<(), CocError> {
        throw_if_cancelled(Some(self))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::errors::ErrorCode;

    #[test]
    fn throw_if_cancelled_follows_the_token() {
        assert!(throw_if_cancelled(None).is_ok());
        let token = CancellationToken::new();
        assert!(token.check().is_ok());
        token.cancel();
        let err = token.check().unwrap_err();
        assert_eq!(err.error_code(), ErrorCode::Cancelled);
        assert_eq!(err.message(), "Operation cancelled");
        assert!(err.is_cancellation());
    }

    #[test]
    fn parent_cancels_children_but_not_the_reverse() {
        let parent = CancellationToken::new();
        let child = parent.child_token();
        let sibling = parent.child_token();
        child.cancel();
        assert!(!parent.is_cancelled() && !sibling.is_cancelled());
        parent.cancel();
        assert!(sibling.is_cancelled());
    }

    #[test]
    fn cancelled_future_resolves_across_threads() {
        let token = CancellationToken::new();
        let remote = token.clone();
        let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
        rt.block_on(async move {
            let handle = std::thread::spawn(move || remote.cancel());
            token.cancelled().await;
            handle.join().unwrap();
        });
    }

    #[test]
    fn drop_guard_cancels_on_drop() {
        let token = CancellationToken::new();
        {
            let _guard = token.clone().drop_guard();
        }
        assert!(token.is_cancelled());
    }
}
