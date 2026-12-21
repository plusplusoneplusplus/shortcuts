//! N-API binding for the warm client bookkeeping (`core::warm_scopes`).
//!
//! coc-agent-sdk's `WarmClientRegistry` owns the clients, their start promises
//! and one `setTimeout` to `nextDeadline()` (with `Date.now()`, so fake timers
//! in tests still drive it); every decision comes from here.

use coc_native_core::warm_scopes::{
    AcquirePath, PrewarmAction, ReleaseAction, StatusChange, WarmScopes,
};
use napi_derive::napi;

/// A key's status changed to `status`.
#[napi(object)]
pub struct WarmStatusChange {
    pub key: String,
    #[napi(ts_type = "'cold' | 'warming' | 'warm' | 'active'")]
    pub status: String,
}

/// How an acquire gets its client.
#[napi(object)]
pub struct WarmAcquire {
    /// The key's generation; pass it back with the start's result.
    pub generation: f64,
    /// `hit`: reuse the parked client; `attach`: wait for the start in flight;
    /// `cold`: start one now and report `coldStarted` or `coldFailed`.
    #[napi(ts_type = "'hit' | 'attach' | 'cold'")]
    pub path: String,
    pub changes: Vec<WarmStatusChange>,
}

/// What a release asks for.
#[napi(object)]
pub struct WarmRelease {
    /// `none`: nothing to do; `park`: the client stays, idle deadline running;
    /// `evict`: tear the key down now.
    #[napi(ts_type = "'none' | 'park' | 'evict'")]
    pub action: String,
    pub changes: Vec<WarmStatusChange>,
}

/// What a prewarm asks for.
#[napi(object)]
pub struct WarmPrewarm {
    pub generation: f64,
    /// `skip`, `await` (the start in flight) or `start` (start one now and
    /// report `prewarmed` or `prewarmFailed`).
    #[napi(ts_type = "'skip' | 'await' | 'start'")]
    pub action: String,
    pub changes: Vec<WarmStatusChange>,
}

/// A prewarm's start finished.
#[napi(object)]
pub struct WarmPrewarmed {
    /// The key was evicted meanwhile: stop the new client.
    pub stale: bool,
    pub changes: Vec<WarmStatusChange>,
}

/// An eviction.
#[napi(object)]
pub struct WarmEviction {
    /// The evicted generation, whose client (parked or starting) to stop;
    /// absent when the key had no entry.
    pub generation: Option<f64>,
    pub changes: Vec<WarmStatusChange>,
}

fn changes(changes: Vec<StatusChange>) -> Vec<WarmStatusChange> {
    changes
        .into_iter()
        .map(|change| WarmStatusChange {
            key: change.key,
            status: change.status.as_str().to_owned(),
        })
        .collect()
}

// Generations count up from 1, far below 2^53.
fn generation(value: f64) -> u64 {
    value as u64
}

/// Every warm key of one registry: refcounts, starts in flight, idle
/// deadlines, pins and the statuses observers saw.
#[napi]
pub struct NativeWarmScopes {
    inner: WarmScopes,
}

#[napi]
impl NativeWarmScopes {
    /// `ttlMs` above zero turns warming on; `maxPinned` at or below zero turns
    /// pinning off.
    #[napi(constructor)]
    pub fn new(ttl_ms: f64, max_pinned: f64) -> Self {
        Self { inner: WarmScopes::new(ttl_ms, max_pinned) }
    }

    #[napi(getter)]
    pub fn warming_enabled(&self) -> bool {
        self.inner.warming_enabled()
    }

    #[napi(getter)]
    pub fn ttl_ms(&self) -> f64 {
        self.inner.ttl_ms()
    }

    /// A turn takes the key. Pair it with one `release`.
    #[napi]
    pub fn acquire(&mut self, key: String, pin: bool, now: f64) -> WarmAcquire {
        let (generation, path, list) = self.inner.acquire(&key, pin, now);
        let path = match path {
            AcquirePath::Hit => "hit",
            AcquirePath::Attach => "attach",
            AcquirePath::Cold => "cold",
        };
        WarmAcquire { generation: generation as f64, path: path.to_owned(), changes: changes(list) }
    }

    /// The start an acquire attached to failed.
    #[napi]
    pub fn attach_failed(&mut self, key: String, generation_id: f64) -> Vec<WarmStatusChange> {
        changes(self.inner.attach_failed(&key, generation(generation_id)))
    }

    /// An acquire's own start succeeded; false when the key was evicted meanwhile.
    #[napi]
    pub fn cold_started(&mut self, key: String, generation_id: f64) -> bool {
        self.inner.cold_started(&key, generation(generation_id))
    }

    /// An acquire's own start failed.
    #[napi]
    pub fn cold_failed(&mut self, key: String, generation_id: f64) -> Vec<WarmStatusChange> {
        changes(self.inner.cold_failed(&key, generation(generation_id)))
    }

    /// A turn lets go of the key.
    #[napi]
    pub fn release(&mut self, key: String, keep: bool, now: f64) -> WarmRelease {
        let (action, list) = self.inner.release(&key, keep, now);
        let action = match action {
            ReleaseAction::None => "none",
            ReleaseAction::Park => "park",
            ReleaseAction::Evict => "evict",
        };
        WarmRelease { action: action.to_owned(), changes: changes(list) }
    }

    /// Start a client ahead of the next turn.
    #[napi]
    pub fn prewarm(&mut self, key: String, pin: bool, now: f64) -> WarmPrewarm {
        let (generation, action, list) = self.inner.prewarm(&key, pin, now);
        let action = match action {
            PrewarmAction::Skip => "skip",
            PrewarmAction::Await => "await",
            PrewarmAction::Start => "start",
        };
        WarmPrewarm {
            generation: generation as f64,
            action: action.to_owned(),
            changes: changes(list),
        }
    }

    /// A prewarm's start succeeded.
    #[napi]
    pub fn prewarmed(&mut self, key: String, generation_id: f64, now: f64) -> WarmPrewarmed {
        let (stale, list) = self.inner.prewarmed(&key, generation(generation_id), now);
        WarmPrewarmed { stale, changes: changes(list) }
    }

    /// A prewarm's start failed.
    #[napi]
    pub fn prewarm_failed(&mut self, key: String, generation_id: f64) -> Vec<WarmStatusChange> {
        changes(self.inner.prewarm_failed(&key, generation(generation_id)))
    }

    /// Drop the key.
    #[napi]
    pub fn evict(&mut self, key: String) -> WarmEviction {
        let (generation, list) = self.inner.evict(&key);
        WarmEviction { generation: generation.map(|g| g as f64), changes: changes(list) }
    }

    /// The earliest idle deadline (same clock as the times passed in).
    #[napi]
    pub fn next_deadline(&self) -> Option<f64> {
        self.inner.next_deadline()
    }

    /// Keys whose idle deadline passed, earliest first; evict them.
    #[napi]
    pub fn take_due(&mut self, now: f64) -> Vec<String> {
        self.inner.take_due(now)
    }

    #[napi(ts_return_type = "'cold' | 'warming' | 'warm' | 'active'")]
    pub fn status(&self, key: String) -> &'static str {
        self.inner.status(&key).as_str()
    }

    #[napi]
    pub fn has(&self, key: String) -> bool {
        self.inner.has(&key)
    }

    #[napi]
    pub fn is_warm(&self, key: String) -> bool {
        self.inner.is_warm(&key)
    }

    #[napi]
    pub fn is_active(&self, key: String) -> bool {
        self.inner.is_active(&key)
    }

    #[napi]
    pub fn is_pinned(&self, key: String) -> bool {
        self.inner.is_pinned(&key)
    }

    #[napi(getter)]
    pub fn size(&self) -> u32 {
        self.inner.len() as u32
    }

    /// Keys in insertion order.
    #[napi]
    pub fn keys(&self) -> Vec<String> {
        self.inner.keys()
    }

    /// The first key with a parked client and no turn.
    #[napi]
    pub fn idle_key(&self) -> Option<String> {
        self.inner.idle_key()
    }
}
