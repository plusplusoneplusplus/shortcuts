//! The queue's history: which tasks finished (or were cancelled), newest
//! first, each as its id and status under a key, and the cap that trims it.
//!
//! forge's `TaskQueueManager` keeps the task objects in a map from the key
//! each entry gets here, and re-syncs an entry when it changes the task's id
//! or status (`updateTask`). Lookups by id find the newest entry, as the
//! array it replaced did; history may hold two tasks with one id. The
//! statuses a predecessor lookup reaches, the status counts `getStats()`
//! reports and the per-status listings are derived from here. Pinned to the
//! TypeScript it replaced by `tests/fixtures/queue_history/golden.json`.
//!
//! Adding and trimming, and which entry a lookup by id finds, are
//! `coc_api_core::queue_history`'s proved functions: the new task goes first,
//! the cap trims only the oldest end and nothing is lost or duplicated, and a
//! lookup finds the newest entry with the id.

use std::collections::HashMap;

use coc_api_core::queue_history::{self, Cap};

/// One history entry: the key the manager maps to its task object, the
/// task's id and its status (`None` when not a string).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HistoryEntry {
    pub key: u32,
    pub id: String,
    pub status: Option<String>,
}

/// What adding a task did: its key, and the keys trimmed off the oldest end
/// (the new key among them when the cap keeps nothing).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HistoryAdd {
    pub key: u32,
    pub trimmed: Vec<u32>,
}

/// The history, newest first, and its cap. See the module docs.
#[derive(Clone, Debug, PartialEq)]
pub struct QueueHistory {
    entries: Vec<HistoryEntry>,
    next_key: u32,
    keep: bool,
    /// `maxHistorySize` as JavaScript's `Number()` reads it.
    max_size: f64,
}

impl Default for QueueHistory {
    /// The manager's defaults: keep history, at most 100 entries.
    fn default() -> Self {
        Self { entries: Vec::new(), next_key: 0, keep: true, max_size: 100.0 }
    }
}

/// `maxHistorySize` as the cap `history.length > maxSize` then
/// `slice(0, maxSize)` applies: `NaN` and `Infinity` never trim; a fraction
/// counts as its whole part (`-0.5` is `0`); a negative cap drops that many.
fn cap_of(max_size: f64) -> Cap {
    if max_size.is_nan() {
        return Cap::Unbounded;
    }
    let end = max_size.trunc();
    if end >= 0.0 {
        if end >= usize::MAX as f64 {
            Cap::Unbounded
        } else {
            Cap::AtMost(end as usize)
        }
    } else if -end >= usize::MAX as f64 {
        Cap::DropLast(usize::MAX)
    } else {
        Cap::DropLast((-end) as usize)
    }
}

/// Each id as a number (equal ids, equal numbers), newest first, plus the
/// number of `id` when an entry has it.
fn id_keys(entries: &[HistoryEntry], id: Option<&str>) -> (Vec<u64>, Option<u64>) {
    let mut seen: HashMap<&str, u64> = HashMap::new();
    let mut keys = Vec::with_capacity(entries.len());
    for e in entries {
        let next = seen.len() as u64;
        keys.push(*seen.entry(e.id.as_str()).or_insert(next));
    }
    let wanted = id.and_then(|id| seen.get(id).copied());
    (keys, wanted)
}

impl QueueHistory {
    /// Whether finished tasks are kept, and the cap. A cap that is `NaN`
    /// never trims; one that is not a positive whole number trims as
    /// `slice(0, maxSize)` does.
    pub fn configure(&mut self, keep: bool, max_size: f64) {
        self.keep = keep;
        self.max_size = max_size;
    }

    pub fn limits(&self) -> (bool, f64) {
        (self.keep, self.max_size)
    }

    /// The entries, newest first.
    pub fn entries(&self) -> &[HistoryEntry] {
        &self.entries
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Record a finished task as the newest entry and trim to the cap.
    /// `None` when history is off.
    pub fn add(&mut self, id: &str, status: Option<String>) -> Option<HistoryAdd> {
        if !self.keep {
            return None;
        }
        let key = self.next_key;
        self.next_key = self.next_key.wrapping_add(1);
        let keys: Vec<u64> = self.entries.iter().map(|e| u64::from(e.key)).collect();
        let (kept, trimmed) =
            queue_history::add_newest(&keys, u64::from(key), &cap_of(self.max_size));
        self.entries.insert(0, HistoryEntry { key, id: id.to_owned(), status });
        self.entries.truncate(kept.len());
        let trimmed = trimmed.into_iter().map(|k| k as u32).collect();
        Some(HistoryAdd { key, trimmed })
    }

    /// The key of the newest entry with `id`.
    pub fn find(&self, id: &str) -> Option<u32> {
        self.newest(id).map(|e| e.key)
    }

    /// The newest entry with `id`.
    fn newest(&self, id: &str) -> Option<&HistoryEntry> {
        let (ids, wanted) = id_keys(&self.entries, Some(id));
        let index = queue_history::newest_index(&ids, wanted?)?;
        self.entries.get(index)
    }

    /// Remove the entry with `key`. Whether it was there.
    pub fn remove(&mut self, key: u32) -> bool {
        let before = self.entries.len();
        self.entries.retain(|e| e.key != key);
        self.entries.len() != before
    }

    /// Replace the id and status of the entry with `key`, which keeps its
    /// place. Whether it was there.
    pub fn sync(&mut self, key: u32, id: &str, status: Option<String>) -> bool {
        let Some(entry) = self.entries.iter_mut().find(|e| e.key == key) else {
            return false;
        };
        entry.id = id.to_owned();
        entry.status = status;
        true
    }

    /// Empty the history; the keys it held, newest first.
    pub fn clear(&mut self) -> Vec<u32> {
        self.entries.drain(..).map(|e| e.key).collect()
    }

    /// The keys of the entries with `status` (all when `None`), newest first.
    pub fn keys(&self, status: Option<&str>) -> Vec<u32> {
        self.with_status(status).map(|e| e.key).collect()
    }

    /// How many entries have `status` (all when `None`).
    pub fn count(&self, status: Option<&str>) -> usize {
        self.with_status(status).count()
    }

    fn with_status<'a>(
        &'a self,
        status: Option<&'a str>,
    ) -> impl Iterator<Item = &'a HistoryEntry> {
        self.entries.iter().filter(move |e| status.is_none_or(|s| e.status.as_deref() == Some(s)))
    }

    /// The status a predecessor lookup of `id` reaches here: the newest
    /// entry's, when it is `queued` or `running` (finished statuses hold
    /// nothing back).
    pub fn reachable_status(&self, id: &str) -> Option<&str> {
        let status = self.newest(id)?.status.as_deref()?;
        matches!(status, "queued" | "running").then_some(status)
    }

    /// Per id, the newest entry's status when it is `queued` or `running`,
    /// newest first.
    pub fn reachable_statuses(&self) -> Vec<(String, String)> {
        let (ids, _) = id_keys(&self.entries, None);
        let mut out = Vec::new();
        for index in queue_history::newest_per_id(&ids) {
            let e = &self.entries[index];
            if let Some(status @ ("queued" | "running")) = e.status.as_deref() {
                out.push((e.id.clone(), status.to_owned()));
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(h: &QueueHistory) -> Vec<&str> {
        h.entries().iter().map(|e| e.id.as_str()).collect()
    }

    #[test]
    fn slice_semantics_for_odd_caps() {
        // Five entries after the add: how many each cap keeps.
        let kept = |max: f64| {
            let mut h = QueueHistory::default();
            for id in ["a", "b", "c", "d"] {
                h.add(id, None);
            }
            h.configure(true, max);
            h.add("e", None).unwrap();
            h.len()
        };
        assert_eq!(kept(3.0), 3);
        assert_eq!(kept(2.5), 2);
        assert_eq!(kept(-1.0), 4);
        assert_eq!(kept(-9.0), 0);
        assert_eq!(kept(f64::NEG_INFINITY), 0);
        assert_eq!(kept(f64::INFINITY), 5);
        assert_eq!(kept(f64::NAN), 5);
        assert_eq!(kept(0.0), 0);
        assert_eq!(kept(-0.5), 0);
        assert_eq!(kept(5.0), 5);
        assert_eq!(kept(7.0), 5);
    }

    #[test]
    fn adds_newest_first_and_trims_the_oldest() {
        let mut h = QueueHistory::default();
        h.configure(true, 2.0);
        let a = h.add("a", Some("completed".into())).unwrap();
        assert!(a.trimmed.is_empty());
        h.add("b", Some("failed".into()));
        let c = h.add("c", None).unwrap();
        assert_eq!(c.trimmed, [a.key]);
        assert_eq!(ids(&h), ["c", "b"]);
        h.configure(true, 0.0);
        let d = h.add("d", None).unwrap();
        assert_eq!(d.trimmed.len(), 3);
        assert!(d.trimmed.contains(&d.key));
        assert!(h.is_empty());
        h.configure(true, f64::NAN);
        for id in ["x", "y", "z"] {
            assert!(h.add(id, None).unwrap().trimmed.is_empty());
        }
        h.configure(false, 1.0);
        assert_eq!(h.add("w", None), None);
        assert_eq!(h.len(), 3);
    }

    #[test]
    fn lookups_find_the_newest_and_statuses_derive() {
        let mut h = QueueHistory::default();
        let old = h.add("x", Some("running".into())).unwrap().key;
        let new = h.add("x", Some("completed".into())).unwrap().key;
        h.add("y", Some("queued".into()));
        assert_eq!(h.find("x"), Some(new));
        assert_eq!(h.reachable_status("x"), None);
        assert_eq!(h.reachable_status("y"), Some("queued"));
        assert_eq!(h.reachable_statuses(), [("y".to_owned(), "queued".to_owned())]);
        assert!(h.sync(new, "x", Some("running".into())));
        assert_eq!(h.reachable_status("x"), Some("running"));
        assert!(h.remove(new));
        assert!(!h.remove(new));
        assert_eq!(h.find("x"), Some(old));
        assert_eq!(h.count(Some("running")), 1);
        assert_eq!(h.keys(Some("queued")).len(), 1);
        assert_eq!(h.count(None), 2);
        assert_eq!(h.clear().len(), 2);
        assert!(!h.sync(old, "x", None));
    }
}
