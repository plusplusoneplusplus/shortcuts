//! One lock per key with work under way.

use std::collections::HashMap;
use std::future::Future;
use std::sync::Arc;

use parking_lot::Mutex;

pub(super) struct KeyedLocks(Mutex<Option<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>);

impl KeyedLocks {
    pub(super) const fn new() -> Self {
        KeyedLocks(Mutex::new(None))
    }

    /// Run `work` once earlier work on `key` has ended, in arrival order.
    pub(super) async fn hold<T>(&self, key: &str, work: impl Future<Output = T>) -> T {
        let lock = self.0.lock().get_or_insert_default().entry(key.to_owned()).or_default().clone();
        let result = {
            let _held = lock.lock().await;
            work.await
        };
        drop(lock);
        let mut locks = self.0.lock();
        if let Some(locks) = locks.as_mut() {
            if locks.get(key).is_some_and(|lock| Arc::strong_count(lock) == 1) {
                locks.remove(key);
            }
        }
        result
    }
}
