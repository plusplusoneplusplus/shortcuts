//! A short-lived memo over a secret reader, so one MCP panel render does not
//! spawn a keychain lookup per server.

use std::collections::HashMap;
use std::sync::Mutex;

use super::now_ms;

/// How long a lookup, hit or miss, is reused.
pub const SECRET_CACHE_TTL_MS: f64 = 10_000.0;

type Clock = Box<dyn Fn() -> f64 + Send + Sync>;
/// `(service, account)` to `(looked up at, value)`.
type Entries = HashMap<(String, String), (f64, Option<String>)>;

/// Results keyed by `(service, account)`; a lookup that fails is not cached.
pub struct SecretCache {
    clock: Clock,
    entries: Mutex<Entries>,
}

impl Default for SecretCache {
    fn default() -> Self {
        Self::with_clock(now_ms)
    }
}

impl SecretCache {
    pub fn with_clock(clock: impl Fn() -> f64 + Send + Sync + 'static) -> Self {
        SecretCache { clock: Box::new(clock), entries: Mutex::new(HashMap::new()) }
    }

    /// The cached value when younger than the TTL, else `read`'s answer.
    pub fn get<E>(
        &self,
        service: &str,
        account: &str,
        read: impl FnOnce(&str, &str) -> Result<Option<String>, E>,
    ) -> Result<Option<String>, E> {
        let key = (service.to_owned(), account.to_owned());
        if let Some((at, value)) = self.lock().get(&key) {
            if (self.clock)() - at < SECRET_CACHE_TTL_MS {
                return Ok(value.clone());
            }
        }
        let value = read(service, account)?;
        self.lock().insert(key, ((self.clock)(), value.clone()));
        Ok(value)
    }

    /// Forget every lookup.
    pub fn invalidate(&self) {
        self.lock().clear();
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Entries> {
        self.entries.lock().unwrap_or_else(|e| e.into_inner())
    }
}
