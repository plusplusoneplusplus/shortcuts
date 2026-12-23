//! N-API bindings for coc's schedule rules (`core::schedules::{rules, fire,
//! repo_event_watch}`). `src/schedule-rules.ts` wraps them.

use std::sync::{Mutex, MutexGuard, PoisonError};

use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::fire::FireRateLimiter;
use coc_native_core::schedules::repo_event_watch::RepoEventWatch;
use coc_native_core::schedules::rules;
use napi::{Error, Result};
use napi_derive::napi;

fn json(text: &str) -> Result<Js> {
    Js::parse(text).ok_or_else(|| Error::from_reason("invalid schedule rule JSON"))
}

fn locked<T>(state: &Mutex<T>) -> MutexGuard<'_, T> {
    state.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Runs one stateless rule (`op` names it; see `schedules::rules::run`).
/// Arguments and answers are JSON text; `null` stands for `undefined`.
#[napi]
pub fn schedule_rule(op: String, args_json: String) -> Result<Option<String>> {
    Ok(rules::run(&op, &json(&args_json)?).map_err(Error::from_reason)?.stringify())
}

/// A rolling count of fires per schedule.
#[napi]
pub struct NativeFireRateLimiter {
    inner: Mutex<FireRateLimiter>,
}

#[napi]
impl NativeFireRateLimiter {
    #[napi(constructor)]
    pub fn new(limit: u32, window_ms: f64) -> Self {
        Self { inner: Mutex::new(FireRateLimiter::new(limit, window_ms)) }
    }

    /// Counts a fire if the key is under its limit; false refuses it.
    #[napi]
    pub fn try_acquire(&self, key: String, now: f64) -> bool {
        locked(&self.inner).try_acquire(&key, now)
    }

    #[napi]
    pub fn forget(&self, key: String) {
        locked(&self.inner).forget(&key);
    }
}

/// What the repo-event poller remembers between passes: when each schedule's
/// triggers were first seen, and the loop guards.
#[napi]
pub struct NativeRepoEventWatch {
    inner: Mutex<RepoEventWatch>,
}

#[napi]
impl NativeRepoEventWatch {
    #[napi(constructor)]
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        Self { inner: Mutex::new(RepoEventWatch::new()) }
    }

    /// Starts a pass: which workspaces to poll and which were dropped (JSON).
    #[napi]
    pub fn begin(&self, schedules_json: String, now: f64) -> Result<String> {
        Ok(locked(&self.inner).begin(&json(&schedules_json)?, now).to_json())
    }

    /// Fire, skip or ignore one event for one schedule (JSON); null ignores.
    #[napi]
    pub fn deliver(
        &self,
        repo_id: String,
        schedule_json: String,
        event_json: String,
        has_receipt: bool,
        now: f64,
    ) -> Result<Option<String>> {
        let (schedule, event) = (json(&schedule_json)?, json(&event_json)?);
        Ok(locked(&self.inner)
            .deliver(&repo_id, &schedule, &event, has_receipt, now)
            .map_err(Error::from_reason)?
            .stringify())
    }

    /// A fire finished (`cooldown`) or never started.
    #[napi]
    pub fn release(&self, guard: String, cooldown: bool, now: f64) {
        locked(&self.inner).release(&guard, cooldown, now);
    }
}
