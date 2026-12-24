//! The queue order and the running set: what forge's `TaskQueueManager`
//! queued, in order, and what it is running, each as the scheduling fields
//! the decisions read ([`QueueEntry`]) plus the task's status.
//!
//! The manager keeps the task objects (callers hold and mutate them by
//! reference) in a map from the key each queued item gets here, and re-syncs
//! an item's fields whenever it changes one; the decisions then scan this
//! order instead of a projection rebuilt on every call. Keys, not task ids,
//! name queued items: the queue may hold two tasks with one id, or a pause
//! marker sharing a task's id, and a lookup by id finds the first, as the
//! array it replaced did. The running set is keyed by task id, like the
//! manager's `Map`: setting an id that runs already replaces it in place.
//!
//! A pick reads the status of the task a queued item waits for
//! (`predecessor_id`) from here: the first queued task with that id, else
//! the running one, else the newest history entry with that id (only a
//! `queued` or `running` one can hold anything back; see [`QueueHistory`]).
//! Pinned to the TypeScript it replaced by
//! `tests/fixtures/queue_order/golden.json`.
//!
//! The manager's edits by id (move a task up, down, to the top or to a
//! position; insert a pause marker at a clamped index; a 1-based position) run
//! here with the index rules the manager applied over its array, JavaScript
//! `Math.min`/`Math.max` clamping and `splice`'s truncation included. Pinned
//! by `tests/fixtures/queue_edits/golden.json`.

use super::history::QueueHistory;
use crate::queue_scheduler::{admission_insert_index, priority_insert_index, QueueEntry};

/// What a lookup by id matches.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ItemKind {
    Task,
    Marker,
    Any,
}

impl ItemKind {
    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "task" => Some(Self::Task),
            "marker" => Some(Self::Marker),
            "any" => Some(Self::Any),
            _ => None,
        }
    }

    fn matches(self, entry: &QueueEntry) -> bool {
        match self {
            Self::Task => !entry.marker,
            Self::Marker => entry.marker,
            Self::Any => true,
        }
    }
}

/// An edit by id: the edited task's key and whether it moved.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct QueueMove {
    pub key: u32,
    pub moved: bool,
}

/// `Math.min`: `NaN` when either is.
fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.min(b)
    }
}

/// `Math.max`: `NaN` when either is.
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.max(b)
    }
}

/// A clamped (non-negative or `NaN`) position as `splice` reads it:
/// `Math.trunc(index) || 0`.
fn splice_index(index: f64) -> usize {
    if index.is_nan() {
        0
    } else {
        index.trunc() as usize
    }
}

/// The queued items in order, the running tasks in start order, and the
/// history. See the module docs.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct QueueOrder {
    entries: Vec<QueueEntry>,
    /// Parallel to `entries`: each item's key and status.
    slots: Vec<(u32, Option<String>)>,
    running: Vec<(QueueEntry, Option<String>)>,
    history: QueueHistory,
    next_key: u32,
}

impl QueueOrder {
    /// The queued items, in order. `predecessor_status` is filled only while
    /// a pick runs.
    pub fn entries(&self) -> &[QueueEntry] {
        &self.entries
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Queued tasks, pause markers excluded.
    pub fn task_count(&self) -> usize {
        self.entries.iter().filter(|e| !e.marker).count()
    }

    /// Each queued item's key, in order.
    pub fn keys(&self) -> Vec<u32> {
        self.slots.iter().map(|(key, _)| *key).collect()
    }

    pub fn key_at(&self, index: usize) -> Option<u32> {
        self.slots.get(index).map(|(key, _)| *key)
    }

    pub fn status_at(&self, index: usize) -> Option<&str> {
        self.slots.get(index).and_then(|(_, status)| status.as_deref())
    }

    pub fn index_of_key(&self, key: u32) -> Option<usize> {
        self.slots.iter().position(|(k, _)| *k == key)
    }

    /// The first queued item of `kind` with `id`.
    pub fn find(&self, id: &str, kind: ItemKind) -> Option<usize> {
        self.entries.iter().position(|e| e.id == id && kind.matches(e))
    }

    /// Insert at `index` (clamped to the end); the new item's key.
    pub fn insert_at(&mut self, index: usize, entry: QueueEntry, status: Option<String>) -> u32 {
        let key = self.next_key;
        self.next_key = self.next_key.wrapping_add(1);
        let index = index.min(self.entries.len());
        self.entries.insert(index, entry);
        self.slots.insert(index, (key, status));
        key
    }

    /// Append; the new item's key.
    pub fn push(&mut self, entry: QueueEntry, status: Option<String>) -> u32 {
        self.insert_at(self.entries.len(), entry, status)
    }

    /// Insert where the scheduler puts it: admission routing (`route`) or
    /// priority order alone. The new item's key.
    pub fn insert(&mut self, entry: QueueEntry, status: Option<String>, route: bool) -> u32 {
        let index = if route {
            admission_insert_index(&self.entries, &entry)
        } else {
            priority_insert_index(&self.entries, &entry)
        };
        self.insert_at(index, entry, status)
    }

    /// Remove the item with `key`. Whether it was queued.
    pub fn remove(&mut self, key: u32) -> bool {
        let Some(index) = self.index_of_key(key) else {
            return false;
        };
        self.entries.remove(index);
        self.slots.remove(index);
        true
    }

    /// Move the item at `from` to `to` (clamped to the end), as a splice out
    /// and back in. Whether `from` was in range.
    pub fn move_item(&mut self, from: usize, to: usize) -> bool {
        if from >= self.entries.len() {
            return false;
        }
        let entry = self.entries.remove(from);
        let slot = self.slots.remove(from);
        let to = to.min(self.entries.len());
        self.entries.insert(to, entry);
        self.slots.insert(to, slot);
        true
    }

    /// `moveUp`: the first queued task with `id` swaps with the item before
    /// it (a marker counts). Its key, when it moved.
    pub fn move_up(&mut self, id: &str) -> Option<u32> {
        let index = self.find(id, ItemKind::Task).filter(|&index| index > 0)?;
        self.move_item(index, index - 1);
        self.key_at(index - 1)
    }

    /// `moveDown`: the first queued task with `id` swaps with the item after
    /// it. Its key, when it moved.
    pub fn move_down(&mut self, id: &str) -> Option<u32> {
        let len = self.len();
        let index = self.find(id, ItemKind::Task).filter(|&index| index + 1 < len)?;
        self.move_item(index, index + 1);
        self.key_at(index + 1)
    }

    /// `moveToTop`: the first queued task with `id` goes to the head. Its key
    /// and, when it moved, the key of the item that headed the queue (the
    /// manager ranks the task just ahead of that item).
    pub fn move_to_top(&mut self, id: &str) -> Option<(u32, Option<u32>)> {
        let index = self.find(id, ItemKind::Task)?;
        let key = self.key_at(index)?;
        if index == 0 {
            return Some((key, None));
        }
        let head = self.key_at(0);
        self.move_item(index, 0);
        Some((key, head))
    }

    /// `moveToPosition`: the first queued task with `id` goes to `target`,
    /// clamped to the queue as `Math.max(0, Math.min(target, length - 1))`.
    /// It moves unless that equals its index (a fraction or `NaN` never
    /// does, and moves to the truncated index, `NaN` to the head).
    pub fn move_to_position(&mut self, id: &str, target: f64) -> Option<QueueMove> {
        let index = self.find(id, ItemKind::Task)?;
        let key = self.key_at(index)?;
        let clamped = js_max(0.0, js_min(target, self.len() as f64 - 1.0));
        if index as f64 == clamped {
            return Some(QueueMove { key, moved: false });
        }
        self.move_item(index, splice_index(clamped));
        Some(QueueMove { key, moved: true })
    }

    /// `insertPauseMarker`: insert at `index` (the caller's `afterIndex + 1`),
    /// clamped as `Math.max(0, Math.min(index, length))` and truncated
    /// (`NaN` is the head); the new item's key.
    pub fn insert_clamped(&mut self, index: f64, entry: QueueEntry, status: Option<String>) -> u32 {
        let at = js_max(0.0, js_min(index, self.len() as f64));
        self.insert_at(splice_index(at), entry, status)
    }

    /// `getPosition`: the 1-based place of the first queued item with `id`
    /// (task or marker), or -1.
    pub fn position(&self, id: &str) -> i64 {
        self.find(id, ItemKind::Any).map_or(-1, |index| index as i64 + 1)
    }

    /// Replace the fields and status of the item with `key`, which keeps its
    /// place. Whether it was queued.
    pub fn sync(&mut self, key: u32, entry: QueueEntry, status: Option<String>) -> bool {
        let Some(index) = self.index_of_key(key) else {
            return false;
        };
        self.entries[index] = entry;
        self.slots[index].1 = status;
        true
    }

    /// Empty the queue; the keys it held, in order.
    pub fn clear(&mut self) -> Vec<u32> {
        self.entries.clear();
        self.slots.drain(..).map(|(key, _)| key).collect()
    }

    /// Every queued task loses its admission, as resuming autopilot does.
    pub fn clear_admissions(&mut self) {
        for entry in self.entries.iter_mut().filter(|e| !e.marker) {
            entry.admitted = false;
        }
    }

    /// The running tasks, in start order, with their statuses.
    pub fn running(&self) -> &[(QueueEntry, Option<String>)] {
        &self.running
    }

    /// Running entries only, as the admission plan reads them.
    pub fn running_entries(&self) -> Vec<QueueEntry> {
        self.running.iter().map(|(entry, _)| entry.clone()).collect()
    }

    /// Set a running task by id: one that runs already is replaced in place.
    pub fn set_running(&mut self, entry: QueueEntry, status: Option<String>) {
        match self.running.iter_mut().find(|(e, _)| e.id == entry.id) {
            Some(slot) => *slot = (entry, status),
            None => self.running.push((entry, status)),
        }
    }

    /// Whether a task with `id` was running.
    pub fn delete_running(&mut self, id: &str) -> bool {
        let before = self.running.len();
        self.running.retain(|(e, _)| e.id != id);
        self.running.len() != before
    }

    pub fn history(&self) -> &QueueHistory {
        &self.history
    }

    pub fn history_mut(&mut self) -> &mut QueueHistory {
        &mut self.history
    }

    /// The status a lookup of task `id` finds: queued first, then running,
    /// then history.
    fn status_of(&self, id: &str) -> Option<String> {
        if let Some(index) = self.find(id, ItemKind::Task) {
            return self.slots[index].1.clone();
        }
        if let Some((_, status)) = self.running.iter().find(|(e, _)| e.id == id) {
            return status.clone();
        }
        self.history.reachable_status(id).map(str::to_owned)
    }

    /// Fill each queued task's `predecessor_status` from the order, as the
    /// manager's per-call lookup did.
    pub(super) fn resolve_predecessors(&mut self) {
        let statuses: Vec<Option<String>> = self
            .entries
            .iter()
            .map(|e| match e.predecessor_id.as_deref() {
                Some(id) if !e.marker && !id.is_empty() => self.status_of(id),
                _ => None,
            })
            .collect();
        for (entry, status) in self.entries.iter_mut().zip(statuses) {
            entry.predecessor_status = status;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn task(id: &str) -> QueueEntry {
        QueueEntry { id: id.into(), priority: Some("normal".into()), ..Default::default() }
    }

    fn marker(id: &str) -> QueueEntry {
        QueueEntry { marker: true, id: id.into(), ..Default::default() }
    }

    fn ids(order: &QueueOrder) -> Vec<&str> {
        order.entries().iter().map(|e| e.id.as_str()).collect()
    }

    #[test]
    fn keys_tell_apart_items_sharing_an_id() {
        let mut order = QueueOrder::default();
        let m = order.push(marker("x"), None);
        let a = order.push(task("x"), Some("queued".into()));
        let b = order.push(task("x"), Some("queued".into()));
        assert_eq!(order.find("x", ItemKind::Any), Some(0));
        assert_eq!(order.find("x", ItemKind::Task), Some(1));
        assert_eq!(order.find("x", ItemKind::Marker), Some(0));
        assert_eq!(order.keys(), [m, a, b]);
        assert!(order.remove(a));
        assert!(!order.remove(a));
        assert_eq!(order.index_of_key(b), Some(1));
        assert_eq!(order.task_count(), 1);
    }

    #[test]
    fn moves_and_inserts_clamp_to_the_end() {
        let mut order = QueueOrder::default();
        for id in ["a", "b", "c"] {
            order.push(task(id), None);
        }
        assert!(order.move_item(0, 99));
        assert_eq!(ids(&order), ["b", "c", "a"]);
        assert!(order.move_item(2, 0));
        assert_eq!(ids(&order), ["a", "b", "c"]);
        assert!(!order.move_item(3, 0));
        order.insert_at(99, marker("m"), None);
        assert_eq!(ids(&order), ["a", "b", "c", "m"]);
        let keys = order.keys();
        assert_eq!(order.clear(), keys);
        assert!(order.is_empty());
    }

    #[test]
    fn running_is_keyed_by_id_and_keeps_start_order() {
        let mut order = QueueOrder::default();
        order.set_running(task("a"), Some("running".into()));
        order.set_running(task("b"), Some("running".into()));
        order.set_running(QueueEntry { process_id: Some("p".into()), ..task("a") }, None);
        let running: Vec<_> =
            order.running().iter().map(|(e, s)| (e.id.as_str(), s.clone())).collect();
        assert_eq!(running, [("a", None), ("b", Some("running".into()))]);
        assert!(order.delete_running("a"));
        assert!(!order.delete_running("a"));
    }

    #[test]
    fn predecessor_status_is_queued_then_running_then_history() {
        let waiting = |pred: &str| QueueEntry { predecessor_id: Some(pred.into()), ..task("w") };
        let mut order = QueueOrder::default();
        order.push(waiting("p"), None);
        order.resolve_predecessors();
        assert_eq!(order.entries()[0].predecessor_status, None);
        order.history_mut().add("p", Some("queued".into()));
        order.resolve_predecessors();
        assert_eq!(order.entries()[0].predecessor_status.as_deref(), Some("queued"));
        order.set_running(task("p"), Some("cancelled".into()));
        order.resolve_predecessors();
        assert_eq!(order.entries()[0].predecessor_status.as_deref(), Some("cancelled"));
        order.push(marker("p"), None);
        order.push(task("p"), Some("completed".into()));
        order.resolve_predecessors();
        assert_eq!(order.entries()[0].predecessor_status.as_deref(), Some("completed"));
        order.push(waiting(""), None);
        order.resolve_predecessors();
        assert_eq!(order.entries()[3].predecessor_status, None);
    }

    #[test]
    fn edits_by_id_skip_markers_and_clamp_as_javascript_does() {
        let mut order = QueueOrder::default();
        let m = order.push(marker("a"), None);
        let a = order.push(task("a"), None);
        order.push(task("b"), None);
        // A marker sharing the id is not the task.
        assert_eq!(order.position("a"), 1);
        assert_eq!(order.move_up("a"), Some(a));
        assert_eq!(ids(&order), ["a", "a", "b"]);
        assert_eq!(order.move_up("a"), None);
        assert_eq!(order.move_down("b"), None);
        assert_eq!(order.move_to_top("a"), Some((a, None)));
        let b = order.key_at(2).unwrap();
        assert_eq!(order.move_to_top("b"), Some((b, Some(a))));
        assert_eq!(order.index_of_key(m), Some(2));
        assert_eq!(order.move_to_position("missing", 0.0), None);
        assert_eq!(order.move_to_position("b", f64::NAN), Some(QueueMove { key: b, moved: true }));
        assert_eq!(order.move_to_position("b", -3.0), Some(QueueMove { key: b, moved: false }));
        assert_eq!(order.move_to_position("b", 1.5), Some(QueueMove { key: b, moved: true }));
        assert_eq!(order.index_of_key(b), Some(1));
        assert_eq!(
            order.move_to_position("b", f64::INFINITY),
            Some(QueueMove { key: b, moved: true })
        );
        assert_eq!(order.index_of_key(b), Some(2));
        let n = order.insert_clamped(f64::NAN, marker("n"), None);
        assert_eq!(order.index_of_key(n), Some(0));
        let e = order.insert_clamped(9.0, marker("e"), None);
        assert_eq!(order.index_of_key(e), Some(order.len() - 1));
        let f = order.insert_clamped(1.9, marker("f"), None);
        assert_eq!(order.index_of_key(f), Some(1));
        assert_eq!(order.position("missing"), -1);
    }
}
