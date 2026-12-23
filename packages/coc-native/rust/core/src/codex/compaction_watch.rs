//! One turn's auto-compactions, from the rollout lines written after it began.
//!
//! A new thread's rollout only appears during the turn, so it is read from
//! the start. A resumed thread whose rollout cannot be found up front is not
//! watched, so older compactions are never reported as new.
//!
//! Ported from coc's agent `codex-rollout-usage.ts`
//! (`createCodexCompactionWatcher`).

use std::path::{Path, PathBuf};

use super::rollout::{read_tail_usage, scan_compactions, size};

/// A finished compaction. Occupancy after it may only be known at the next
/// scan, which then reports it again under the same `offset`.
#[derive(Debug, Clone, PartialEq)]
pub struct WatchedCompaction {
    /// Byte offset of its record: its id.
    pub offset: u64,
    pub tokens_before: Option<f64>,
    pub tokens_after: Option<f64>,
}

#[derive(Debug, Default)]
pub struct CompactionWatch {
    disabled: bool,
    rollout: Option<PathBuf>,
    offset: u64,
    last_tokens: Option<f64>,
    awaiting_after: Option<WatchedCompaction>,
}

impl CompactionWatch {
    /// Notes where the rollout ends before the turn starts.
    pub fn begin(&mut self, rollout: Option<&Path>, resumed: bool) {
        let Some(path) = rollout else {
            self.disabled = resumed;
            return;
        };
        match size(path) {
            Some(size) => {
                self.offset = size;
                // Occupancy before the turn, for a compaction early in it.
                self.last_tokens = read_tail_usage(path).map(|usage| usage.current_tokens);
                self.rollout = Some(path.to_path_buf());
            }
            None => self.disabled = true,
        }
    }

    /// Whether the next [`Self::scan`] needs to be told the rollout's path.
    pub fn needs_rollout(&self) -> bool {
        !self.disabled && self.rollout.is_none()
    }

    /// Compactions written since the last scan. `rollout` is its path once
    /// found; the first one given is kept.
    pub fn scan(&mut self, rollout: Option<&Path>) -> Vec<WatchedCompaction> {
        if self.disabled {
            return Vec::new();
        }
        if self.rollout.is_none() {
            self.rollout = rollout.map(Path::to_path_buf);
        }
        let Some(path) = &self.rollout else { return Vec::new() };
        let scan = scan_compactions(path, self.offset);
        self.offset = scan.end_offset;
        let mut found = Vec::new();
        if scan.first_tokens.is_some() {
            if let Some(waiting) = self.awaiting_after.take() {
                found.push(WatchedCompaction { tokens_after: scan.first_tokens, ..waiting });
            }
        }
        for compaction in scan.compactions {
            let event = WatchedCompaction {
                offset: compaction.offset,
                tokens_before: compaction.tokens_before.or(self.last_tokens),
                tokens_after: compaction.tokens_after,
            };
            self.awaiting_after = event.tokens_after.is_none().then(|| event.clone());
            found.push(event);
        }
        self.last_tokens = scan.last_tokens.or(self.last_tokens);
        found
    }
}
