//! Warm provider clients between turns: the bookkeeping, sans IO.
//!
//! coc's agent code keeps a provider's client process (Copilot CLI, Codex
//! app-server) alive after a turn, per `(provider, scope)` key, so the next
//! turn in that scope skips the cold start. This is the state behind it (layer
//! 5 step 8 slice 5b): per key, whether a client is parked or being started,
//! how many turns hold it, its idle deadline, pins (no idle deadline, at most
//! `max_pinned` keys, least recently pinned unpinned first) and the status
//! observers see, reported only when it changes.
//!
//! The caller owns the clients, their start promises and the one timer: each
//! operation answers what to do (cold-start, attach to the start in flight,
//! park, evict) and which statuses changed. Starts carry the key's
//! generation; a result for an older generation (the key was evicted and
//! re-created meanwhile) is stale and its client must be stopped.

/// What an observer sees for a key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WarmStatus {
    /// No client for the key.
    Cold,
    /// A client is starting and no turn holds the key.
    Warming,
    /// A client is parked, ready for the next turn.
    Warm,
    /// One or more turns hold the key.
    Active,
}

impl WarmStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Cold => "cold",
            Self::Warming => "warming",
            Self::Warm => "warm",
            Self::Active => "active",
        }
    }
}

/// A status change to report, in order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StatusChange {
    pub key: String,
    pub status: WarmStatus,
}

/// How an acquire gets its client.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AcquirePath {
    /// Reuse the parked client.
    Hit,
    /// Wait for the start already in flight.
    Attach,
    /// Start a client now (the caller runs the factory).
    Cold,
}

/// What a release asks the caller to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReleaseAction {
    /// Other turns still hold the key, or it is gone.
    None,
    /// The client is parked; its idle deadline (if any) runs.
    Park,
    /// Tear the key down now ([`WarmScopes::evict`]).
    Evict,
}

/// What a prewarm asks the caller to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrewarmAction {
    /// Warming is off, a turn holds the key, or a client is parked.
    Skip,
    /// A start is already in flight: wait for it.
    Await,
    /// Start a client now under the returned generation.
    Start,
}

#[derive(Debug, Clone)]
struct Entry {
    key: String,
    generation: u64,
    /// Turns holding the key.
    active: u32,
    /// A started client is parked or in use.
    has_client: bool,
    /// A start is in flight.
    warming: bool,
    /// Pin recency; set while pinned (no idle deadline).
    pinned_at: Option<u64>,
    /// When the parked client is torn down (epoch ms).
    idle_deadline: Option<f64>,
}

impl Entry {
    fn status(&self) -> WarmStatus {
        if self.active > 0 {
            WarmStatus::Active
        } else if self.has_client {
            WarmStatus::Warm
        } else if self.warming {
            WarmStatus::Warming
        } else {
            WarmStatus::Cold
        }
    }
}

/// Every warm key of one registry, in insertion order.
#[derive(Debug, Clone)]
pub struct WarmScopes {
    ttl_ms: f64,
    max_pinned: f64,
    entries: Vec<Entry>,
    /// Last reported status per key (absent: cold).
    reported: Vec<(String, WarmStatus)>,
    pin_seq: u64,
    next_generation: u64,
}

impl WarmScopes {
    /// `ttl_ms` above zero turns warming on; `max_pinned` at or below zero
    /// turns pinning off (a NaN cap pins without a cap, as the TypeScript did).
    pub fn new(ttl_ms: f64, max_pinned: f64) -> Self {
        Self {
            ttl_ms,
            max_pinned,
            entries: Vec::new(),
            reported: Vec::new(),
            pin_seq: 0,
            next_generation: 0,
        }
    }

    pub fn warming_enabled(&self) -> bool {
        self.ttl_ms > 0.0
    }

    pub fn ttl_ms(&self) -> f64 {
        self.ttl_ms
    }

    fn index(&self, key: &str) -> Option<usize> {
        self.entries.iter().position(|entry| entry.key == key)
    }

    fn entry(&self, key: &str) -> Option<&Entry> {
        self.entries.iter().find(|entry| entry.key == key)
    }

    fn entry_mut(&mut self, key: &str) -> Option<&mut Entry> {
        self.entries.iter_mut().find(|entry| entry.key == key)
    }

    /// The key's entry, created (with a new generation) when absent.
    fn ensure(&mut self, key: &str) -> usize {
        if let Some(index) = self.index(key) {
            return index;
        }
        self.next_generation += 1;
        self.entries.push(Entry {
            key: key.to_owned(),
            generation: self.next_generation,
            active: 0,
            has_client: false,
            warming: false,
            pinned_at: None,
            idle_deadline: None,
        });
        self.entries.len() - 1
    }

    fn remove(&mut self, key: &str) -> Option<Entry> {
        self.index(key).map(|index| self.entries.remove(index))
    }

    /// The idle deadline from `now`. Like `setTimeout`, a delay that is not
    /// finite fires at once.
    fn deadline(&self, now: f64) -> f64 {
        if self.ttl_ms.is_finite() {
            now + self.ttl_ms
        } else {
            now
        }
    }

    fn start_idle(&mut self, index: usize, now: f64) {
        let deadline = self.deadline(now);
        let entry = &mut self.entries[index];
        entry.idle_deadline = if entry.pinned_at.is_some() { None } else { Some(deadline) };
    }

    /// Pin (or refresh the pin of) the entry, then unpin the least recently
    /// pinned others past the cap; those go back to the idle deadline.
    fn pin(&mut self, index: usize, now: f64) {
        if self.max_pinned <= 0.0 {
            return;
        }
        self.pin_seq += 1;
        self.entries[index].pinned_at = Some(self.pin_seq);
        self.entries[index].idle_deadline = None;
        let mut pinned: Vec<(u64, usize)> = self
            .entries
            .iter()
            .enumerate()
            .filter_map(|(i, entry)| entry.pinned_at.map(|at| (at, i)))
            .collect();
        pinned.sort_unstable();
        // `slice(0, max(0, len - cap))`: a fractional count truncates, NaN is 0.
        let over = pinned.len() as f64 - self.max_pinned;
        let victims = if over > 0.0 { over.floor() as usize } else { 0 };
        for &(_, victim) in pinned.iter().take(victims) {
            self.entries[victim].pinned_at = None;
            if self.entries[victim].has_client && self.entries[victim].active == 0 {
                self.start_idle(victim, now);
            }
        }
    }

    /// Record the key's status if it changed since the last report.
    fn notify(&mut self, key: &str, changes: &mut Vec<StatusChange>) {
        let status = self.status(key);
        let slot = self.reported.iter().position(|(k, _)| k == key);
        let previous = slot.map_or(WarmStatus::Cold, |i| self.reported[i].1);
        if previous == status {
            return;
        }
        match (slot, status) {
            (Some(i), WarmStatus::Cold) => {
                self.reported.remove(i);
            }
            (Some(i), _) => self.reported[i].1 = status,
            (None, _) => self.reported.push((key.to_owned(), status)),
        }
        changes.push(StatusChange { key: key.to_owned(), status });
    }

    /// A turn takes the key: the parked client, the start in flight, or a new
    /// start (the caller runs the factory and reports [`Self::cold_started`]
    /// or [`Self::cold_failed`]). Every acquire is paired with one release.
    pub fn acquire(
        &mut self,
        key: &str,
        pin: bool,
        now: f64,
    ) -> (u64, AcquirePath, Vec<StatusChange>) {
        let index = self.ensure(key);
        self.entries[index].active += 1;
        self.entries[index].idle_deadline = None;
        if pin {
            self.pin(index, now);
        }
        let mut changes = Vec::new();
        self.notify(key, &mut changes);
        let entry = &mut self.entries[index];
        let path = if entry.has_client {
            AcquirePath::Hit
        } else if entry.warming {
            AcquirePath::Attach
        } else {
            entry.warming = true;
            AcquirePath::Cold
        };
        (entry.generation, path, changes)
    }

    /// The start an acquire attached to failed: drop that turn's hold.
    pub fn attach_failed(&mut self, key: &str, generation: u64) -> Vec<StatusChange> {
        if let Some(entry) = self.entry_mut(key).filter(|entry| entry.generation == generation) {
            entry.active = entry.active.saturating_sub(1);
            if !entry.has_client && !entry.warming && entry.active == 0 {
                self.remove(key);
            }
        }
        let mut changes = Vec::new();
        self.notify(key, &mut changes);
        changes
    }

    /// An acquire's own start succeeded. `false`: the key was evicted
    /// meanwhile (the turn still runs on the client it got).
    pub fn cold_started(&mut self, key: &str, generation: u64) -> bool {
        match self.entry_mut(key).filter(|entry| entry.generation == generation) {
            Some(entry) => {
                entry.has_client = true;
                entry.warming = false;
                true
            }
            None => false,
        }
    }

    /// An acquire's own start failed: drop its hold and the entry if empty.
    pub fn cold_failed(&mut self, key: &str, generation: u64) -> Vec<StatusChange> {
        if let Some(entry) = self.entry_mut(key).filter(|entry| entry.generation == generation) {
            entry.warming = false;
            entry.active = entry.active.saturating_sub(1);
            if !entry.has_client && entry.active == 0 {
                self.remove(key);
            }
        }
        let mut changes = Vec::new();
        self.notify(key, &mut changes);
        changes
    }

    /// A turn lets go. The last one parks the client (`keep`, warming on, a
    /// client started) or asks for an eviction.
    pub fn release(
        &mut self,
        key: &str,
        keep: bool,
        now: f64,
    ) -> (ReleaseAction, Vec<StatusChange>) {
        let mut changes = Vec::new();
        let Some(index) = self.index(key) else { return (ReleaseAction::None, changes) };
        let entry = &mut self.entries[index];
        entry.active = entry.active.saturating_sub(1);
        if entry.active > 0 {
            return (ReleaseAction::None, changes);
        }
        if keep && self.ttl_ms > 0.0 && entry.has_client {
            self.start_idle(index, now);
            self.notify(key, &mut changes);
            return (ReleaseAction::Park, changes);
        }
        (ReleaseAction::Evict, changes)
    }

    /// Start a client ahead of the next turn, unless warming is off, a turn
    /// holds the key, a client is parked or one is starting.
    pub fn prewarm(
        &mut self,
        key: &str,
        pin: bool,
        now: f64,
    ) -> (u64, PrewarmAction, Vec<StatusChange>) {
        let mut changes = Vec::new();
        // `<= 0`, so a NaN TTL still warms, as before.
        if self.ttl_ms <= 0.0 {
            return (0, PrewarmAction::Skip, changes);
        }
        if let Some(index) = self.index(key) {
            if pin {
                self.pin(index, now);
            }
            let entry = &self.entries[index];
            if entry.active > 0 || entry.has_client {
                return (entry.generation, PrewarmAction::Skip, changes);
            }
            if entry.warming {
                return (entry.generation, PrewarmAction::Await, changes);
            }
        }
        let index = self.ensure(key);
        if pin && self.entries[index].pinned_at.is_none() {
            self.pin(index, now);
        }
        self.entries[index].warming = true;
        let generation = self.entries[index].generation;
        self.notify(key, &mut changes);
        (generation, PrewarmAction::Start, changes)
    }

    /// A prewarm's start succeeded. `stale`: the key was evicted meanwhile,
    /// so the caller stops the new client.
    pub fn prewarmed(&mut self, key: &str, generation: u64, now: f64) -> (bool, Vec<StatusChange>) {
        let mut changes = Vec::new();
        let Some(index) = self.index(key).filter(|&i| self.entries[i].generation == generation)
        else {
            return (true, changes);
        };
        self.entries[index].has_client = true;
        self.entries[index].warming = false;
        if self.entries[index].active == 0 {
            self.start_idle(index, now);
        }
        self.notify(key, &mut changes);
        (false, changes)
    }

    /// A prewarm's start failed.
    pub fn prewarm_failed(&mut self, key: &str, generation: u64) -> Vec<StatusChange> {
        if let Some(entry) =
            self.entry_mut(key).filter(|entry| entry.generation == generation && !entry.has_client)
        {
            entry.warming = false;
            if entry.active == 0 {
                self.remove(key);
            }
        }
        let mut changes = Vec::new();
        self.notify(key, &mut changes);
        changes
    }

    /// Drop the key. Answers the generation whose client (parked, or still
    /// starting) the caller must stop, or `None` when there was no entry.
    pub fn evict(&mut self, key: &str) -> (Option<u64>, Vec<StatusChange>) {
        let removed = self.remove(key);
        let mut changes = Vec::new();
        if removed.is_some() {
            self.notify(key, &mut changes);
        }
        (removed.map(|entry| entry.generation), changes)
    }

    /// The earliest idle deadline, if any.
    pub fn next_deadline(&self) -> Option<f64> {
        self.entries.iter().filter_map(|entry| entry.idle_deadline).reduce(f64::min)
    }

    /// Keys whose idle deadline passed, earliest first; their deadlines are
    /// cleared and the caller evicts them.
    pub fn take_due(&mut self, now: f64) -> Vec<String> {
        let mut due: Vec<(f64, usize)> = self
            .entries
            .iter()
            .enumerate()
            .filter_map(|(i, entry)| entry.idle_deadline.filter(|&at| at <= now).map(|at| (at, i)))
            .collect();
        due.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
        due.into_iter()
            .map(|(_, i)| {
                self.entries[i].idle_deadline = None;
                self.entries[i].key.clone()
            })
            .collect()
    }

    pub fn status(&self, key: &str) -> WarmStatus {
        self.entry(key).map_or(WarmStatus::Cold, Entry::status)
    }

    pub fn has(&self, key: &str) -> bool {
        self.entry(key).is_some()
    }

    pub fn is_warm(&self, key: &str) -> bool {
        self.entry(key).is_some_and(|entry| entry.has_client)
    }

    pub fn is_active(&self, key: &str) -> bool {
        self.entry(key).is_some_and(|entry| entry.active > 0)
    }

    pub fn is_pinned(&self, key: &str) -> bool {
        self.entry(key).is_some_and(|entry| entry.pinned_at.is_some())
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Keys in insertion order.
    pub fn keys(&self) -> Vec<String> {
        self.entries.iter().map(|entry| entry.key.clone()).collect()
    }

    /// The first key with a parked client and no turn, for a one-off borrow.
    pub fn idle_key(&self) -> Option<String> {
        self.entries
            .iter()
            .find(|entry| entry.has_client && entry.active == 0)
            .map(|entry| entry.key.clone())
    }
}

#[cfg(test)]
mod tests;
