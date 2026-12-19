//! N-API binding for `coc-api-core`, the Verus-proved API decision logic.
//!
//! Only marshalling lives here: id strings become `u64` keys (one key per
//! distinct string, first seen first) so the proved functions work on plain
//! numbers, and the keys map back to the same strings.

use std::collections::HashMap;

use coc_api_core::change_feed::{self, Scope, WatchStep};
use coc_api_core::chat_delivery::{self, FollowUpFacts, Route};
use coc_api_core::project_order;
use napi_derive::napi;

/// Keys for `ids` and `id`, plus the table to map keys back.
fn keyed(ids: &[String], id: &str) -> (Vec<u64>, u64, Vec<String>) {
    let mut keys: HashMap<String, u64> = HashMap::new();
    let mut names: Vec<String> = Vec::new();
    let mut key_of = |s: &str| -> u64 {
        *keys.entry(s.to_owned()).or_insert_with(|| {
            names.push(s.to_owned());
            names.len() as u64 - 1
        })
    };
    let seq: Vec<u64> = ids.iter().map(|s| key_of(s)).collect();
    let target = key_of(id);
    (seq, target, names)
}

fn names_of(keys: Vec<u64>, names: &[String]) -> Vec<String> {
    keys.into_iter().map(|k| names[k as usize].clone()).collect()
}

/// Move `id` to `place` (from 0) in the full project order; the ids between
/// shift by one. A place past the end moves it last, a negative one first; an
/// id not in the order leaves the order as it is. Proved in coc-api-core.
#[napi]
pub fn move_project_to_place(current: Vec<String>, id: String, place: i64) -> Vec<String> {
    let (seq, target, names) = keyed(&current, &id);
    let place = usize::try_from(place.max(0)).unwrap_or(usize::MAX);
    names_of(project_order::move_to_place(&seq, target, place), &names)
}

/// Move `id` to the front of the full project order (a newly pinned project
/// lands on top of Pinned); added when absent. Proved in coc-api-core.
#[napi]
pub fn move_project_to_front(current: Vec<String>, id: String) -> Vec<String> {
    let (seq, target, names) = keyed(&current, &id);
    names_of(project_order::move_to_front(&seq, target), &names)
}

/// What the server knows when a follow-up message arrives for a chat; see
/// `FollowUpFacts` in coc-api-core for each field.
#[napi(object)]
pub struct NativeFollowUpFacts {
    pub has_queue: bool,
    pub compaction_pending: bool,
    pub task_exists: bool,
    pub task_running: bool,
    pub task_queued: bool,
    pub process_live: bool,
    pub changes_mode: bool,
    pub browser_demo: bool,
    pub can_steer: bool,
    pub immediate: bool,
    pub plain_while_idle: bool,
    pub review: bool,
    pub waiting_input: bool,
}

/// Where a follow-up goes: `direct`, `buffer`, `steer` or `enqueue`. Proved in
/// coc-api-core: a new turn never starts while one is live for the chat or a
/// compaction is pending, and a steer only joins a running turn in the same
/// mode. A running task implies `taskExists`.
#[napi]
pub fn route_follow_up(facts: NativeFollowUpFacts) -> String {
    let f = FollowUpFacts {
        has_queue: facts.has_queue,
        compaction_pending: facts.compaction_pending,
        task_exists: facts.task_exists || facts.task_running || facts.task_queued,
        task_running: facts.task_running,
        task_queued: facts.task_queued,
        process_live: facts.process_live,
        changes_mode: facts.changes_mode,
        browser_demo: facts.browser_demo,
        can_steer: facts.can_steer,
        immediate: facts.immediate,
        plain_while_idle: facts.plain_while_idle,
        review: facts.review,
        waiting_input: facts.waiting_input,
    };
    match chat_delivery::route_follow_up(&f) {
        Route::Direct => "direct",
        Route::Buffer => "buffer",
        Route::Steer => "steer",
        Route::Enqueue => "enqueue",
    }
    .to_owned()
}

/// The index of the buffered message a finished turn starts (the first one
/// not obsolete; the obsolete ones before it are dropped), or `null` when
/// none remains or the chat was cancelled. Proved in coc-api-core.
#[napi]
pub fn next_pending_to_drain(obsolete: Vec<bool>, cancelled: bool) -> Option<u32> {
    chat_delivery::next_to_drain(&obsolete, cancelled).map(|i| i as u32)
}

/// The workspaces and items one topic changed in since the subscription last
/// sent it. Empty when a change named none (meaning any).
#[napi(object)]
pub struct NativeChangeScope {
    pub workspace_ids: Vec<String>,
    pub ids: Vec<String>,
}

/// One `EventService.Watch` changes subscription's pending scopes, a pair per
/// topic (by index). Each signal merges in with the proved `merge_scope`: no
/// workspace or item is lost or repeated, and a signal that names none widens
/// the topic to "any" until it is taken.
#[napi]
pub struct NativeChangeScopes {
    keys: HashMap<String, u64>,
    names: Vec<String>,
    pending: Vec<(Scope, Scope)>,
}

fn empty() -> (Scope, Scope) {
    (Scope::Keys(Vec::new()), Scope::Keys(Vec::new()))
}

fn is_empty(p: &(Scope, Scope)) -> bool {
    matches!(p, (Scope::Keys(w), Scope::Keys(i)) if w.is_empty() && i.is_empty())
}

#[napi]
impl NativeChangeScopes {
    #[napi(constructor)]
    pub fn new(topics: u32) -> Self {
        NativeChangeScopes {
            keys: HashMap::new(),
            names: Vec::new(),
            pending: (0..topics).map(|_| empty()).collect(),
        }
    }

    fn key(&mut self, s: &str) -> u64 {
        if let Some(k) = self.keys.get(s) {
            return *k;
        }
        let k = self.names.len() as u64;
        self.names.push(s.to_owned());
        self.keys.insert(s.to_owned(), k);
        k
    }

    fn slot(&self, topic: u32) -> Option<usize> {
        let t = topic as usize;
        (t < self.pending.len()).then_some(t)
    }

    /// One signal of `topic`: its workspace (none = any) and the items it
    /// names (none = none named). An unknown topic index is ignored.
    #[napi]
    pub fn record(&mut self, topic: u32, workspace_id: Option<String>, ids: Option<Vec<String>>) {
        let Some(t) = self.slot(topic) else { return };
        let ws = workspace_id.map(|w| vec![self.key(&w)]);
        let items = ids
            .filter(|v| !v.is_empty())
            .map(|v| v.iter().map(|s| self.key(s)).collect::<Vec<u64>>());
        let (w, i) = std::mem::replace(&mut self.pending[t], empty());
        self.pending[t] =
            (change_feed::merge_scope(w, ws.as_ref()), change_feed::merge_scope(i, items.as_ref()));
    }

    /// The topic's pending scope, cleared (empty for an unknown topic index).
    #[napi]
    pub fn take(&mut self, topic: u32) -> NativeChangeScope {
        let Some(t) = self.slot(topic) else {
            return NativeChangeScope { workspace_ids: Vec::new(), ids: Vec::new() };
        };
        let (w, i) = std::mem::replace(&mut self.pending[t], empty());
        let names = |s: Scope| match s {
            Scope::All => Vec::new(),
            Scope::Keys(k) => k.into_iter().map(|k| self.names[k as usize].clone()).collect(),
        };
        let out = NativeChangeScope { workspace_ids: names(w), ids: names(i) };
        // Nothing pending anywhere: forget the strings seen so far.
        if self.pending.iter().all(is_empty) {
            self.keys.clear();
            self.names.clear();
        }
        out
    }
}

fn whole(n: f64) -> u64 {
    if n.is_finite() && n > 0.0 {
        n.trunc() as u64
    } else {
        0
    }
}

/// The topics (by index) whose feed version moved since a subscription last
/// sent them, in order. Proved: exactly those. Extra entries of the longer
/// list are ignored.
#[napi]
pub fn changed_feed_topics(seen: Vec<f64>, versions: Vec<f64>) -> Vec<u32> {
    let n = seen.len().min(versions.len());
    let seen: Vec<u64> = seen.into_iter().take(n).map(whole).collect();
    let versions: Vec<u64> = versions.into_iter().take(n).map(whole).collect();
    change_feed::changed_topics(&seen, &versions).into_iter().map(|t| t as u32).collect()
}

/// What a feed-driven Watch stream does next.
#[napi(object)]
pub struct NativeWatchStep {
    /// `delay` (sleep `ms`, then ask again), `read`, or `wait` (wait for the
    /// topic at most `ms`, then ask again).
    pub kind: String,
    pub ms: f64,
}

/// The next step of a Watch stream that last read at `readAt` (ms since the
/// epoch). Proved: never reads sooner than `minIntervalMs` after the last
/// read; reads once the topic moved or `resyncMs` passed; never waits past
/// the resync or `idleMs`. Without a feed it polls every `minIntervalMs`.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn watch_step(
    now: f64,
    read_at: f64,
    min_interval_ms: f64,
    resync_ms: f64,
    idle_ms: f64,
    has_feed: bool,
    moved: bool,
) -> NativeWatchStep {
    let step = change_feed::watch_step(
        whole(now),
        whole(read_at),
        whole(min_interval_ms),
        whole(resync_ms),
        whole(idle_ms),
        has_feed,
        moved,
    );
    let (kind, ms) = match step {
        WatchStep::Delay(ms) => ("delay", ms),
        WatchStep::Read => ("read", 0),
        WatchStep::Wait(ms) => ("wait", ms),
    };
    NativeWatchStep { kind: kind.to_owned(), ms: ms as f64 }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn maps_ids_through_the_proved_moves() {
        assert_eq!(move_project_to_place(v(&["a", "b", "c"]), "c".into(), 0), v(&["c", "a", "b"]));
        assert_eq!(move_project_to_place(v(&["a", "b", "a"]), "a".into(), 5), v(&["b", "a"]));
        assert_eq!(move_project_to_place(v(&["a", "b"]), "z".into(), 0), v(&["a", "b"]));
        assert_eq!(move_project_to_place(v(&["a", "b"]), "b".into(), -3), v(&["b", "a"]));
        assert_eq!(move_project_to_front(v(&["a", "b"]), "z".into()), v(&["z", "a", "b"]));
    }

    #[test]
    fn change_scopes_merge_and_clear() {
        let mut s = NativeChangeScopes::new(2);
        s.record(0, Some("w1".into()), Some(v(&["c1"])));
        s.record(0, Some("w1".into()), Some(v(&["c2", "c1"])));
        s.record(1, None, None);
        let a = s.take(0);
        assert_eq!((a.workspace_ids, a.ids), (v(&["w1"]), v(&["c1", "c2"])));
        s.record(0, Some("w2".into()), None);
        let b = s.take(0);
        assert_eq!((b.workspace_ids, b.ids), (v(&["w2"]), v(&[])));
        let c = s.take(1);
        assert!(c.workspace_ids.is_empty() && c.ids.is_empty());
        s.record(2, None, None);
        assert_eq!(changed_feed_topics(vec![1.0, 2.0], vec![1.0, 3.0]), vec![1]);
        assert_eq!(watch_step(1000.0, 0.0, 100.0, 5000.0, 30.0, true, false).kind, "wait");
    }
}
