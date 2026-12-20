//! N-API binding for `coc-api-core`, the Verus-proved API decision logic.
//!
//! Only marshalling lives here: id strings become `u64` keys (one key per
//! distinct string, first seen first) so the proved functions work on plain
//! numbers, and the keys map back to the same strings.

use std::collections::HashMap;

use coc_api_core::change_feed::{self, Scope, WatchStep};
use coc_api_core::chat_delivery::{self, FollowUpFacts, Route};
use coc_api_core::chat_status::{self, Status};
use coc_api_core::field_mask;
use coc_api_core::paging;
use coc_api_core::project_order;
use coc_api_core::sandbox_capacity::{self, Admission, PrepareSlots};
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

/// Whether one more sandbox may start; see `admit` in coc-api-core.
#[napi(object)]
pub struct NativeSandboxAdmission {
    /// `admit`, `server-full` or `repo-full`.
    pub kind: String,
    /// For `repo-full`: the index in `requested` of the first full repository.
    pub index: Option<u32>,
}

/// May a sandbox holding the `requested` repository keys start, given the
/// `active` sandboxes' keys, the server cap and `limits[i]` for
/// `requested[i]`? Proved: admitted only when the server is below its cap
/// and every requested repository below its own (each active sandbox counts
/// once per repository it holds); a refusal names the server cap first, then
/// the first full repository. Missing limits count as 0.
#[napi]
pub fn sandbox_admission(
    active: Vec<Vec<String>>,
    max_total: f64,
    requested: Vec<String>,
    limits: Vec<f64>,
) -> NativeSandboxAdmission {
    let mut keys: HashMap<String, u64> = HashMap::new();
    let mut key_of = |s: &str| -> u64 {
        let next = keys.len() as u64;
        *keys.entry(s.to_owned()).or_insert(next)
    };
    let active: Vec<Vec<u64>> =
        active.iter().map(|record| record.iter().map(|k| key_of(k)).collect()).collect();
    let requested_keys: Vec<u64> = requested.iter().map(|k| key_of(k)).collect();
    let limits: Vec<u64> =
        (0..requested_keys.len()).map(|i| whole(limits.get(i).copied().unwrap_or(0.0))).collect();
    match sandbox_capacity::admit(&active, whole(max_total), &requested_keys, &limits) {
        Admission::Admit => NativeSandboxAdmission { kind: "admit".to_owned(), index: None },
        Admission::ServerFull => {
            NativeSandboxAdmission { kind: "server-full".to_owned(), index: None }
        }
        Admission::RepoFull(i) => {
            NativeSandboxAdmission { kind: "repo-full".to_owned(), index: Some(i as u32) }
        }
    }
}

/// The preparation semaphore's counts.
#[napi(object)]
pub struct NativePrepareSlots {
    pub running: u32,
    pub waiting: u32,
}

/// The semaphore after a step, and whether the caller runs (take) or wakes
/// the oldest waiter (release).
#[napi(object)]
pub struct NativePrepareSlotStep {
    pub slots: NativePrepareSlots,
    pub granted: bool,
}

fn slots_in(s: &NativePrepareSlots, max: u32) -> PrepareSlots {
    // Counts from the caller are clamped into the proved invariant.
    let cap = max.max(1) as u64;
    let running = (s.running as u64).min(cap);
    let waiting = if running == cap { s.waiting as u64 } else { 0 };
    PrepareSlots { running, waiting }
}

fn slot_step((s, granted): (PrepareSlots, bool)) -> NativePrepareSlotStep {
    NativePrepareSlotStep {
        slots: NativePrepareSlots {
            running: s.running as u32,
            waiting: s.waiting.min(u32::MAX as u64) as u32,
        },
        granted,
    }
}

/// A preparation asks for a slot (`maxPreparing`, at least 1): granted =
/// run now, else it waits. With `wait` false (prewarming) it never waits.
/// Proved: never more running than the cap, and a wait only while every slot
/// is taken.
#[napi]
pub fn take_prepare_slot(slots: NativePrepareSlots, max: u32, wait: bool) -> NativePrepareSlotStep {
    let s = slots_in(&slots, max);
    if wait && s.waiting < u64::MAX {
        slot_step(sandbox_capacity::take_slot(s, max as u64))
    } else {
        slot_step(sandbox_capacity::try_take_slot(s, max as u64))
    }
}

/// A preparation finished: granted = its slot goes to the oldest waiter,
/// else the slot is freed. Proved: a waiter is woken whenever there is one.
#[napi]
pub fn release_prepare_slot(slots: NativePrepareSlots, max: u32) -> NativePrepareSlotStep {
    let s = slots_in(&slots, max);
    if s.running == 0 {
        return slot_step((s, false));
    }
    slot_step(sandbox_capacity::release_slot(s, max as u64))
}

/// Whether writing `bytes` leaves at least `reserve` free on a disk with
/// `free` bytes, `held` of which other preparations hold. Proved exact.
#[napi]
pub fn sandbox_fits_disk(free: f64, held: f64, bytes: f64, reserve: f64) -> bool {
    sandbox_capacity::fits_disk(whole(free), whole(held), whole(bytes), whole(reserve))
}

/// The offset a list RPC's `page_token` names: 0 for the empty token, the
/// number for 1 to 15 ASCII digits, `None` (a bad token) for anything else.
/// Proved in coc-api-core.
#[napi]
pub fn page_offset(token: String) -> Option<f64> {
    paging::parse_offset_token(&token.into_bytes()).map(|v| v as f64)
}

/// The page size to serve: `requested`, or `fallback` when it is 0 or not a
/// whole number, never above `max`. `max` counts as at least 1 and `fallback`
/// is kept between 1 and `max`.
#[napi]
pub fn page_size(requested: f64, fallback: f64, max: f64) -> f64 {
    let max = whole(max).max(1);
    let fallback = whole(fallback).clamp(1, max);
    paging::page_size(whole(requested), fallback, max) as f64
}

#[napi(object)]
pub struct NativePageWindow {
    pub start: f64,
    pub end: f64,
    /// The token of the next page; empty on the last page.
    pub next_page_token: String,
}

/// The window of a `total`-item list starting at `offset` with at most `size`
/// items (at least 1). Proved to stay in the list, end the paging and meet
/// the next window.
#[napi]
pub fn page_window(total: f64, offset: f64, size: f64) -> NativePageWindow {
    let w = paging::offset_page(whole(total), whole(offset), whole(size).max(1));
    NativePageWindow {
        start: w.start as f64,
        end: w.end as f64,
        next_page_token: if w.more { w.end.to_string() } else { String::new() },
    }
}

/// The next page token after a store page that started at `offset`, returned
/// `returned` rows and says whether more follow; empty when paging ends.
#[napi]
pub fn continue_page(offset: f64, returned: f64, has_more: bool) -> String {
    paging::continue_after(whole(offset), whole(returned), has_more)
        .map(|v| v.to_string())
        .unwrap_or_default()
}

#[napi(object)]
pub struct NativeMaskVerdict {
    /// The mask names at least one path and every path is updatable.
    pub accepted: bool,
    /// The indices of the paths that are not updatable, in mask order.
    pub unknown: Vec<u32>,
}

/// Whether an update mask is accepted, given whether each path is updatable.
/// Proved in coc-api-core.
#[napi]
pub fn update_mask_verdict(known: Vec<bool>) -> NativeMaskVerdict {
    NativeMaskVerdict {
        accepted: field_mask::mask_accepts(&known),
        unknown: field_mask::unknown_paths(&known).into_iter().map(|i| i as u32).collect(),
    }
}

#[napi(object)]
pub struct NativeChatRecovery {
    /// The status to store: queued, completed, failed or cancelled.
    pub status: String,
    /// Schedule the restart "continue" resume for the chat.
    pub resume: bool,
}

/// What a chat a restart left `running` or `cancelling` becomes. Proved in
/// coc-api-core. Any other `status` is returned as is, without a resume.
#[napi]
pub fn chat_restart_recovery(
    status: String,
    compacting: bool,
    prior: String,
    follow_up_queued: bool,
) -> NativeChatRecovery {
    let current = Status::parse(&status);
    if !matches!(current, Status::Running | Status::Cancelling) {
        return NativeChatRecovery { status, resume: false };
    }
    let r = chat_status::restart_recovery(
        &current,
        compacting,
        &Status::parse(&prior),
        follow_up_queued,
    );
    NativeChatRecovery { status: r.status.name().unwrap_or("failed").to_string(), resume: r.resume }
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
    fn sandbox_capacity_maps_keys() {
        let active = vec![v(&["a", "b"]), v(&["a"])];
        assert_eq!(
            sandbox_admission(active.clone(), 5.0, v(&["b", "a"]), vec![3.0, 2.0]).index,
            Some(1)
        );
        assert_eq!(
            sandbox_admission(active.clone(), 2.0, v(&["c"]), vec![3.0]).kind,
            "server-full"
        );
        assert_eq!(sandbox_admission(active, 5.0, v(&["c"]), vec![1.0]).kind, "admit");
        let s = take_prepare_slot(NativePrepareSlots { running: 1, waiting: 0 }, 1, false);
        assert!(!s.granted && s.slots.waiting == 0);
        let s = take_prepare_slot(NativePrepareSlots { running: 1, waiting: 0 }, 1, true);
        assert!(!s.granted && s.slots.waiting == 1);
        let s = release_prepare_slot(s.slots, 1);
        assert!(s.granted && s.slots.running == 1 && s.slots.waiting == 0);
        assert!(sandbox_fits_disk(100.0, 10.0, 40.0, 50.0));
        assert!(!sandbox_fits_disk(100.0, 10.0, 41.0, 50.0));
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

    #[test]
    fn restart_recovery_maps_names() {
        let r = chat_restart_recovery("running".into(), false, String::new(), false);
        assert_eq!((r.status.as_str(), r.resume), ("failed", true));
        let r = chat_restart_recovery("running".into(), false, String::new(), true);
        assert_eq!((r.status.as_str(), r.resume), ("queued", false));
        let r = chat_restart_recovery("cancelling".into(), false, String::new(), false);
        assert_eq!((r.status.as_str(), r.resume), ("cancelled", false));
        let r = chat_restart_recovery("running".into(), true, "failed".into(), false);
        assert_eq!((r.status.as_str(), r.resume), ("failed", false));
        let r = chat_restart_recovery("cancelling".into(), true, "running".into(), false);
        assert_eq!((r.status.as_str(), r.resume), ("completed", false));
        let r = chat_restart_recovery("completed".into(), false, String::new(), false);
        assert_eq!((r.status.as_str(), r.resume), ("completed", false));
    }

    #[test]
    fn pages_and_masks() {
        assert_eq!(page_offset(String::new()), Some(0.0));
        assert_eq!(page_offset("40".into()), Some(40.0));
        assert_eq!(page_offset("-1".into()), None);
        assert_eq!(page_size(0.0, 50.0, 200.0), 50.0);
        assert_eq!(page_size(-4.0, 500.0, 200.0), 200.0);
        let w = page_window(10.0, 8.0, 5.0);
        assert_eq!((w.start, w.end, w.next_page_token.as_str()), (8.0, 10.0, ""));
        let w = page_window(10.0, 0.0, 0.0);
        assert_eq!((w.start, w.end, w.next_page_token.as_str()), (0.0, 1.0, "1"));
        assert_eq!(continue_page(5.0, 3.0, true), "8");
        assert_eq!(continue_page(5.0, 0.0, true), "");
        let m = update_mask_verdict(vec![true, false, true, false]);
        assert!(!m.accepted);
        assert_eq!(m.unknown, vec![1, 3]);
        assert!(!update_mask_verdict(vec![]).accepted);
    }
}
