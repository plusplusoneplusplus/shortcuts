//! `queue-ops`' history merge. In-memory rows come first (they hold tasks
//! cancelled before they ever ran); a persisted summary joins only when no
//! earlier row has its id. Then the type and status filters, newest first
//! (`completedAt ?? createdAt ?? 0`, a stable sort), and the limit (at most
//! [`HISTORY_LIMIT`]).

use std::collections::HashSet;

/// The most rows a history read returns, and asks the store for.
pub const HISTORY_LIMIT: f64 = 200.0;

/// What the merge reads of one row.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct HistoryRowKey {
    /// `None` is `undefined`.
    pub id: Option<String>,
    /// `None` for a missing or non-string type.
    pub r#type: Option<String>,
    /// `String(row.status)`.
    pub status: String,
    /// `Number(row.completedAt)`, `None` for null or undefined.
    pub completed_at: Option<f64>,
    /// `Number(row.createdAt)`, `None` for null or undefined.
    pub created_at: Option<f64>,
}

impl HistoryRowKey {
    fn time(&self) -> f64 {
        self.completed_at.or(self.created_at).unwrap_or(0.0)
    }
}

/// The history query after `checkType`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct HistoryQuery {
    pub r#type: Option<String>,
    pub status: Option<Vec<String>>,
    pub limit: Option<f64>,
}

/// The rows to answer, as indices into `memory` followed by `persisted`.
pub fn merge_history(
    memory: &[HistoryRowKey],
    persisted: &[HistoryRowKey],
    query: &HistoryQuery,
) -> Vec<usize> {
    let mut seen: HashSet<Option<&str>> = memory.iter().map(|r| r.id.as_deref()).collect();
    let mut rows: Vec<usize> = (0..memory.len()).collect();
    for (i, row) in persisted.iter().enumerate() {
        if seen.insert(row.id.as_deref()) {
            rows.push(memory.len() + i);
        }
    }
    let key = |i: usize| if i < memory.len() { &memory[i] } else { &persisted[i - memory.len()] };
    if let Some(t) = query.r#type.as_deref().filter(|t| !t.is_empty()) {
        rows.retain(|&i| key(i).r#type.as_deref() == Some(t));
    }
    if let Some(statuses) = query.status.as_ref().filter(|s| !s.is_empty()) {
        rows.retain(|&i| statuses.contains(&key(i).status));
    }
    // `time(b) - time(a)`; NaN compares equal, as V8 reads a NaN comparator answer.
    crate::canvas::js::stable_sort(&mut rows, &|&a, &b| {
        let d = key(b).time() - key(a).time();
        d.partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal)
    });
    if let Some(limit) = query.limit.filter(|l| *l > 0.0) {
        // `rows.slice(0, Math.min(limit, 200))`.
        let end = limit.min(HISTORY_LIMIT).trunc() as usize;
        rows.truncate(end);
    }
    rows
}
