//! N-API bindings for the Codex rollout reader
//! (`coc_native_core::codex::rollout`): thin `Blocking` wrappers, so every
//! directory walk and file read runs on a libuv worker. None of them rejects:
//! a missing or unreadable rollout is `null` or an empty scan.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use coc_native_core::codex::compaction_watch::CompactionWatch;
use coc_native_core::codex::rollout;
use napi::bindgen_prelude::AsyncTask;
use napi_derive::napi;

use crate::task::Blocking;

/// The newest `token_count` of a thread's rollout.
#[napi(object)]
pub struct CodexRolloutContextUsage {
    /// `last_token_usage.total_tokens`: codex's canonical occupancy.
    pub current_tokens: f64,
    /// `model_context_window`; absent when upstream reports null.
    pub token_limit: Option<f64>,
    /// The rollout file it was read from (for the caller's cache).
    pub rollout_path: String,
}

/// One `compacted` record.
#[napi(object)]
pub struct CodexRolloutCompaction {
    /// Byte offset of the `compacted` line: stable, so it doubles as an id.
    pub offset: f64,
    pub tokens_before: Option<f64>,
    pub tokens_after: Option<f64>,
}

/// What one forward scan found.
#[napi(object)]
pub struct CodexRolloutCompactionScan {
    pub compactions: Vec<CodexRolloutCompaction>,
    /// Byte offset just past the last whole line read.
    pub end_offset: f64,
    /// Occupancy of the first `token_count` in the scanned range.
    pub first_tokens: Option<f64>,
    /// Occupancy of the last `token_count` in the scanned range.
    pub last_tokens: Option<f64>,
}

fn path_string(path: PathBuf) -> String {
    path.to_string_lossy().into_owned()
}

/// Find `rollout-*-<threadId>.jsonl` under `sessionsRoot` (`YYYY/MM/DD`,
/// newest first). `cachedPath` is used as is while it still exists.
#[napi(ts_return_type = "Promise<string | null>")]
pub fn locate_codex_rollout(
    thread_id: String,
    sessions_root: String,
    cached_path: Option<String>,
) -> AsyncTask<Blocking<Option<String>>> {
    AsyncTask::new(Blocking::new(move || {
        Ok(rollout::locate(
            &thread_id,
            Path::new(&sessions_root),
            cached_path.as_deref().map(Path::new),
        )
        .map(path_string))
    }))
}

/// The latest context usage of `threadId`, with the rollout path it came from.
#[napi(ts_return_type = "Promise<CodexRolloutContextUsage | null>")]
pub fn read_codex_rollout_context_usage(
    thread_id: String,
    sessions_root: String,
    cached_path: Option<String>,
) -> AsyncTask<Blocking<Option<CodexRolloutContextUsage>>> {
    AsyncTask::new(Blocking::new(move || {
        Ok(rollout::read_context_usage(
            &thread_id,
            Path::new(&sessions_root),
            cached_path.as_deref().map(Path::new),
        )
        .map(|(usage, path)| CodexRolloutContextUsage {
            current_tokens: usage.current_tokens,
            token_limit: usage.token_limit,
            rollout_path: path_string(path),
        }))
    }))
}

/// The newest `token_count` occupancy within the last 64 KB of a rollout.
#[napi(ts_return_type = "Promise<number | null>")]
pub fn read_codex_rollout_tail_tokens(rollout_path: String) -> AsyncTask<Blocking<Option<f64>>> {
    AsyncTask::new(Blocking::new(move || {
        Ok(rollout::read_tail_usage(Path::new(&rollout_path)).map(|usage| usage.current_tokens))
    }))
}

/// The model of the newest `turn_context` record (tail first, then head).
#[napi(ts_return_type = "Promise<string | null>")]
pub fn read_codex_rollout_model(rollout_path: String) -> AsyncTask<Blocking<Option<String>>> {
    AsyncTask::new(Blocking::new(move || Ok(rollout::read_model(Path::new(&rollout_path)))))
}

/// `compacted` records in whole lines from `fromOffset` on.
#[napi(ts_return_type = "Promise<CodexRolloutCompactionScan>")]
pub fn scan_codex_rollout_compactions(
    rollout_path: String,
    from_offset: f64,
) -> AsyncTask<Blocking<CodexRolloutCompactionScan>> {
    AsyncTask::new(Blocking::new(move || {
        let from =
            if from_offset.is_finite() && from_offset > 0.0 { from_offset as u64 } else { 0 };
        let scan = rollout::scan_compactions(Path::new(&rollout_path), from);
        Ok(CodexRolloutCompactionScan {
            compactions: scan
                .compactions
                .into_iter()
                .map(|compaction| CodexRolloutCompaction {
                    offset: compaction.offset as f64,
                    tokens_before: compaction.tokens_before,
                    tokens_after: compaction.tokens_after,
                })
                .collect(),
            end_offset: scan.end_offset as f64,
            first_tokens: scan.first_tokens,
            last_tokens: scan.last_tokens,
        })
    }))
}

/// A file's size in bytes, or `null` when it cannot be read.
#[napi(ts_return_type = "Promise<number | null>")]
pub fn codex_rollout_size(rollout_path: String) -> AsyncTask<Blocking<Option<f64>>> {
    AsyncTask::new(Blocking::new(move || {
        Ok(rollout::size(Path::new(&rollout_path)).map(|size| size as f64))
    }))
}

/// One turn's auto-compactions (`coc_native_core::codex::compaction_watch`).
/// Calls must not overlap.
#[napi]
pub struct NativeCodexCompactionWatch {
    inner: Arc<Mutex<CompactionWatch>>,
}

fn locked(watch: &Mutex<CompactionWatch>) -> MutexGuard<'_, CompactionWatch> {
    watch.lock().unwrap_or_else(PoisonError::into_inner)
}

#[napi]
impl NativeCodexCompactionWatch {
    #[napi(constructor)]
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        Self { inner: Arc::default() }
    }

    /// Note where the rollout ends before the turn starts. A resumed thread
    /// without one is not watched.
    #[napi(ts_return_type = "Promise<void>")]
    pub fn begin(&self, rollout_path: Option<String>, resumed: bool) -> AsyncTask<Blocking<()>> {
        let inner = self.inner.clone();
        AsyncTask::new(Blocking::new(move || {
            locked(&inner).begin(rollout_path.as_deref().map(Path::new), resumed);
            Ok(())
        }))
    }

    /// Whether the next `scan` needs the rollout's path.
    #[napi(getter)]
    pub fn needs_rollout(&self) -> bool {
        locked(&self.inner).needs_rollout()
    }

    /// Compactions written since the last scan. One without `tokensAfter` may
    /// come again, with it, from a later scan.
    #[napi(ts_return_type = "Promise<CodexRolloutCompaction[]>")]
    pub fn scan(
        &self,
        rollout_path: Option<String>,
    ) -> AsyncTask<Blocking<Vec<CodexRolloutCompaction>>> {
        let inner = self.inner.clone();
        AsyncTask::new(Blocking::new(move || {
            let found = locked(&inner).scan(rollout_path.as_deref().map(Path::new));
            Ok(found
                .into_iter()
                .map(|compaction| CodexRolloutCompaction {
                    offset: compaction.offset as f64,
                    tokens_before: compaction.tokens_before,
                    tokens_after: compaction.tokens_after,
                })
                .collect())
        }))
    }
}
