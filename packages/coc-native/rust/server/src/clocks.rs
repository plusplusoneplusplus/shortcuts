//! One-shot clocks that wait for a time of day, one per key.

use std::collections::HashMap;
use std::future::Future;
use std::hash::Hash;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

/// The zone this computer is in, `TZ` first.
pub fn time_zone() -> String {
    let named = std::env::var("TZ").ok();
    let named =
        named.filter(|zone| zone == "UTC" || (zone.contains('/') && !zone.starts_with([':', '/'])));
    named.or_else(|| iana_time_zone::get_timezone().ok()).unwrap_or_else(|| "UTC".into())
}

/// The longest sleep before the wall clock is read again: a computer that was
/// suspended or had its clock set still fires in time.
const LONGEST_SLEEP_MS: f64 = 30_000.0;

pub struct Clocks<K> {
    /// What time it is, in milliseconds.
    now: fn() -> f64,
    state: Arc<Mutex<State<K>>>,
}

struct State<K> {
    /// The number of each key's clock. A clock stops when it no longer finds
    /// its own.
    set: HashMap<K, u64>,
    numbers: u64,
    stopped: bool,
}

impl<K: Eq + Hash + Send + 'static> Clocks<K> {
    pub fn new(now: fn() -> f64) -> Self {
        let state = State { set: HashMap::new(), numbers: 0, stopped: false };
        Self { now, state: Arc::new(Mutex::new(state)) }
    }

    /// Run `when_due` at `due_ms`, in place of what `key` waits for now. Does
    /// nothing once stopped.
    pub fn set(&self, key: K, due_ms: f64, when_due: impl Future<Output = ()> + Send + 'static)
    where
        K: Clone + Sync,
    {
        let mut state = lock(&self.state);
        if state.stopped {
            return;
        }
        state.numbers += 1;
        let number = state.numbers;
        state.set.insert(key.clone(), number);
        drop(state);
        let (now, state) = (self.now, Arc::clone(&self.state));
        tokio::spawn(async move {
            loop {
                let left = due_ms - now();
                if left <= 0.0 {
                    break;
                }
                let sleep = Duration::from_millis(left.min(LONGEST_SLEEP_MS).ceil() as u64);
                tokio::time::sleep(sleep).await;
                if lock(&state).set.get(&key) != Some(&number) {
                    return;
                }
            }
            // Whoever replaced or stopped this clock got here first.
            {
                let mut state = lock(&state);
                if state.set.get(&key) != Some(&number) {
                    return;
                }
                state.set.remove(&key);
            }
            when_due.await;
        });
    }

    pub fn clear(&self, key: &K) {
        lock(&self.state).set.remove(key);
    }

    /// Stop every clock; none can be set afterwards.
    pub fn stop(&self) {
        let mut state = lock(&self.state);
        state.stopped = true;
        state.set.clear();
    }

    pub fn stopped(&self) -> bool {
        lock(&self.state).stopped
    }
}

fn lock<K>(state: &Mutex<State<K>>) -> MutexGuard<'_, State<K>> {
    state.lock().unwrap_or_else(PoisonError::into_inner)
}
