//! The keys of forge's `RepoQueueRegistry`: which repository path (as
//! Node's `path.resolve` gives it) names which queue, in the order a `Map`
//! keeps them. The queues themselves are JavaScript objects the wrapper
//! holds by the slot number given here.

use crate::forge_skills::node_path;

/// One registered repository: its resolved path and its queue's slot.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RepoKey {
    pub path: String,
    pub slot: u32,
}

/// A queue moved to a new path.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Relocation {
    pub slot: u32,
    pub previous: String,
    pub next: String,
}

pub const RELOCATE_ONTO_QUEUE: &str = "Cannot relocate a queue onto another queue";

#[derive(Debug, Default)]
pub struct RepoQueueKeys {
    entries: Vec<RepoKey>,
    next_slot: u32,
}

/// The registry's key for `repo_path`, with `cwd` as `process.cwd()`.
pub fn normalize_repo_path(cwd: &str, repo_path: &str) -> String {
    node_path::resolve(cwd, &[repo_path])
}

impl RepoQueueKeys {
    pub fn new() -> Self {
        Self::default()
    }

    fn position(&self, path: &str) -> Option<usize> {
        self.entries.iter().position(|e| e.path == path)
    }

    /// The queue slot for a path, and whether it was added now.
    pub fn get_or_insert(&mut self, cwd: &str, repo_path: &str) -> (RepoKey, bool) {
        let path = normalize_repo_path(cwd, repo_path);
        if let Some(i) = self.position(&path) {
            return (self.entries[i].clone(), false);
        }
        self.next_slot = self.next_slot.wrapping_add(1);
        let key = RepoKey { path, slot: self.next_slot };
        self.entries.push(key.clone());
        (key, true)
    }

    pub fn find(&self, cwd: &str, repo_path: &str) -> Option<RepoKey> {
        let path = normalize_repo_path(cwd, repo_path);
        self.position(&path).map(|i| self.entries[i].clone())
    }

    /// Moves a queue to a new path, last in order (as `Map` delete and set
    /// do). Nothing when the paths are the same or nothing is at the old one.
    pub fn relocate(
        &mut self,
        cwd: &str,
        previous: &str,
        next: &str,
    ) -> Result<Option<Relocation>, &'static str> {
        let previous = normalize_repo_path(cwd, previous);
        let next = normalize_repo_path(cwd, next);
        if previous == next {
            return Ok(None);
        }
        let Some(i) = self.position(&previous) else { return Ok(None) };
        if self.position(&next).is_some() {
            return Err(RELOCATE_ONTO_QUEUE);
        }
        let RepoKey { slot, .. } = self.entries.remove(i);
        self.entries.push(RepoKey { path: next.clone(), slot });
        Ok(Some(Relocation { slot, previous, next }))
    }

    pub fn remove(&mut self, cwd: &str, repo_path: &str) -> Option<RepoKey> {
        let path = normalize_repo_path(cwd, repo_path);
        self.position(&path).map(|i| self.entries.remove(i))
    }

    /// Every repository in insertion order.
    pub fn entries(&self) -> &[RepoKey] {
        &self.entries
    }

    /// Removes every repository and answers what was there.
    pub fn clear(&mut self) -> Vec<RepoKey> {
        std::mem::take(&mut self.entries)
    }
}

/// Queue counts summed over the registry, as `getStats().totals`.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct QueueTotals {
    pub queued: f64,
    pub running: f64,
    pub completed: f64,
    pub failed: f64,
    pub cancelled: f64,
    pub total: f64,
}

impl QueueTotals {
    pub fn add(&mut self, other: &QueueTotals) {
        self.queued += other.queued;
        self.running += other.running;
        self.completed += other.completed;
        self.failed += other.failed;
        self.cancelled += other.cancelled;
        self.total += other.total;
    }
}
