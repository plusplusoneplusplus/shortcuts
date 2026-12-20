//! Request ids and cancellation shared by the bots' N-API classes.

use messaging_connector::{CancellationToken, Delivery, ErrorCode, MessagingError};
use napi::{Error, Result};
use std::{
    collections::HashMap,
    future::Future,
    sync::{Arc, Mutex},
};
use whatsapp::WhatsAppError;

/// The error string the TypeScript decodes into a `MessagingError`.
pub(crate) fn error(value: MessagingError) -> Error {
    Error::from_reason(format!(
        "[messaging]{}",
        serde_json::to_string(&value.safe()).unwrap()
    ))
}

pub(crate) fn failure(error: WhatsAppError, write: bool) -> MessagingError {
    let code = match error {
        WhatsAppError::Disconnected => ErrorCode::Disconnected,
        WhatsAppError::Storage => ErrorCode::Storage,
        WhatsAppError::Start => ErrorCode::Connection,
        WhatsAppError::Invalid | WhatsAppError::InvalidMedia => ErrorCode::Invalid,
        WhatsAppError::SizeLimit => ErrorCode::SizeLimit,
        WhatsAppError::UnsupportedImage => ErrorCode::Unsupported,
        WhatsAppError::Timeout => ErrorCode::Timeout,
        WhatsAppError::Cancelled => ErrorCode::Cancelled,
        WhatsAppError::Send => ErrorCode::Send,
        WhatsAppError::Groups => ErrorCode::Read,
        WhatsAppError::Download => ErrorCode::Download,
    };
    MessagingError {
        code,
        delivery: if write && error.delivery_unknown() {
            Delivery::Unknown
        } else {
            Delivery::NotAttempted
        },
        ..MessagingError::new(code)
    }
}

#[derive(Default)]
pub(crate) struct Requests {
    pending: Mutex<HashMap<u32, CancellationToken>>,
}

impl Requests {
    pub(crate) fn cancel(&self, id: u32) {
        if let Some(token) = self.pending.lock().unwrap().get(&id) {
            token.cancel();
        }
    }

    /// Cancel every pending request except `keep`.
    pub(crate) fn cancel_all(&self, keep: Option<u32>) {
        for (id, token) in self.pending.lock().unwrap().iter() {
            if Some(*id) != keep {
                token.cancel();
            }
        }
    }
}

pub(crate) struct Pending {
    requests: Arc<Requests>,
    id: u32,
    pub(crate) token: CancellationToken,
}

impl Pending {
    pub(crate) fn new(requests: Arc<Requests>, id: u32) -> Result<Self> {
        let token = CancellationToken::new();
        let mut pending = requests.pending.lock().unwrap();
        if pending.contains_key(&id) || pending.len() >= 1024 {
            return Err(error(MessagingError::new(ErrorCode::Invalid)));
        }
        pending.insert(id, token.clone());
        drop(pending);
        Ok(Self {
            requests,
            id,
            token,
        })
    }

    /// Runs the request until it finishes or is cancelled. A cancelled write
    /// reports unknown delivery.
    pub(crate) async fn run<T>(
        &self,
        write: bool,
        future: impl Future<Output = std::result::Result<T, WhatsAppError>>,
    ) -> Result<T> {
        let cancelled = || {
            error(MessagingError {
                delivery: if write {
                    Delivery::Unknown
                } else {
                    Delivery::NotAttempted
                },
                ..MessagingError::new(ErrorCode::Cancelled)
            })
        };
        tokio::select! {
            biased;
            _ = self.token.cancelled() => Err(cancelled()),
            value = future => {
                if self.token.is_cancelled() { Err(cancelled()) } else { value.map_err(|e| error(failure(e, write))) }
            }
        }
    }
}

impl Drop for Pending {
    fn drop(&mut self) {
        self.token.cancel();
        self.requests.pending.lock().unwrap().remove(&self.id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn write_failures_keep_unknown_delivery() {
        assert_eq!(
            failure(WhatsAppError::Send, true).delivery,
            Delivery::Unknown
        );
        assert_eq!(
            failure(WhatsAppError::Send, false).delivery,
            Delivery::NotAttempted
        );
        assert_eq!(
            failure(WhatsAppError::Invalid, true).delivery,
            Delivery::NotAttempted
        );
        assert_eq!(failure(WhatsAppError::Groups, false).code, ErrorCode::Read);
    }

    #[tokio::test]
    async fn duplicate_ids_are_refused_and_cancel_wins() {
        let requests = Arc::new(Requests::default());
        let first = Pending::new(requests.clone(), 1).unwrap();
        assert!(Pending::new(requests.clone(), 1).is_err());
        requests.cancel(1);
        let result: Result<()> = first
            .run(
                true,
                std::future::pending::<std::result::Result<(), WhatsAppError>>(),
            )
            .await;
        let message = result.unwrap_err().reason.clone();
        assert!(
            message.contains("Cancelled") && message.contains("Unknown"),
            "{message}"
        );
        drop(first);
        assert!(Pending::new(requests, 1).is_ok());
    }
}
