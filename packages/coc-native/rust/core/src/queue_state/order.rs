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
//! the running one, else the history statuses the manager reports (only
//! `queued` or `running` ones can hold anything back). Pinned to the
//! TypeScript it replaced by `tests/fixtures/queue_order/golden.json`.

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

/// The queued items in order, the running tasks in start order, and the
/// history statuses that can hold a successor back. See the module docs.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct QueueOrder {
    entries: Vec<QueueEntry>,
    /// Parallel to `entries`: each item's key and status.
    slots: Vec<(u32, Option<String>)>,
    running: Vec<(QueueEntry, Option<String>)>,
    /// `(taskId, status)` for history tasks whose newest entry is `queued`
    /// or `running`.
    history: Vec<(String, String)>,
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

    pub fn history_statuses(&self) -> &[(String, String)] {
        &self.history
    }

    /// The history statuses that can hold a successor back.
    pub fn set_history_statuses(&mut self, statuses: Vec<(String, String)>) {
        self.history = statuses;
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
        self.history.iter().find(|(h, _)| h == id).map(|(_, status)| status.clone())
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
        order.set_history_statuses(vec![("p".into(), "queued".into())]);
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
}
