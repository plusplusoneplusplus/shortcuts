//! N-API binding for `coc-api-core`, the Verus-proved API decision logic.
//!
//! Only marshalling lives here: id strings become `u64` keys (one key per
//! distinct string, first seen first) so the proved functions work on plain
//! numbers, and the keys map back to the same strings.

use std::collections::HashMap;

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
}
