//! N-API bindings for native agent CLI transcripts: thin `Blocking` wrappers
//! around core's `transcripts` module, so every file read and parse runs on a
//! libuv worker.

use std::path::PathBuf;
use std::sync::Arc;

use coc_native_core::transcripts::{
    read_copilot_session_state as core_read_copilot_session_state, TranscriptFormat as CoreFormat,
    TranscriptStore as CoreStore,
};
use napi::bindgen_prelude::{AsyncTask, Error, Result, Status};
use napi_derive::napi;

use crate::task::Blocking;

/// Default number of transcript files a store keeps metadata for.
const DEFAULT_CAPACITY: u32 = 2000;

/// Which CLI store a `TranscriptStore` reads.
#[napi(object)]
pub struct TranscriptStoreOptions {
    /// `"claude"` (Claude Code projects) or `"codex"` (Codex rollouts).
    pub format: String,
    /// Bound on cached transcript files. Defaults to 2000.
    pub capacity: Option<u32>,
}

/// Which files one `list` call walks.
#[napi(object)]
pub struct TranscriptListOptions {
    /// Directories to walk recursively. Missing directories list nothing.
    pub roots: Vec<String>,
    /// Only `.jsonl` files whose name starts with this prefix.
    pub file_name_prefix: Option<String>,
}

/// List metadata for one transcript file that carries a usable session.
#[napi(object)]
pub struct TranscriptMetadataEntry {
    pub file_path: String,
    pub id: String,
    pub cwd: String,
    /// Every distinct `cwd` the transcript recorded, in order (Claude only).
    pub recorded_cwds: Vec<String>,
    pub branch: Option<String>,
    /// The first non-blank turn's content, trimmed.
    pub summary: String,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    pub turn_count: u32,
}

/// Cache counters, for tests and diagnostics.
#[napi(object)]
pub struct TranscriptStoreStats {
    /// Files parsed for metadata so far (cache misses).
    pub parsed_files: u32,
    /// Files the metadata cache holds now.
    pub cached_files: u32,
}

/// A read-only Claude Code or Codex transcript store with a stat-keyed
/// metadata cache. Every method resolves on a libuv worker.
#[napi]
pub struct TranscriptStore {
    inner: Arc<CoreStore>,
}

fn invalid_arg(message: String) -> Error {
    Error::new(Status::InvalidArg, message)
}

#[napi]
impl TranscriptStore {
    #[napi(constructor)]
    pub fn new(options: TranscriptStoreOptions) -> Result<Self> {
        let format = match options.format.as_str() {
            "claude" => CoreFormat::Claude,
            "codex" => CoreFormat::Codex,
            other => return Err(invalid_arg(format!("unknown transcript format: {other}"))),
        };
        let capacity = options.capacity.unwrap_or(DEFAULT_CAPACITY) as usize;
        Ok(Self { inner: Arc::new(CoreStore::new(format, capacity)) })
    }

    /// Metadata for every usable `.jsonl` transcript under `roots`, in walk
    /// order. Unchanged files (same mtime and size) are served from the cache.
    #[napi(ts_return_type = "Promise<Array<TranscriptMetadataEntry>>")]
    pub fn list(
        &self,
        options: TranscriptListOptions,
    ) -> AsyncTask<Blocking<Vec<TranscriptMetadataEntry>>> {
        let store = Arc::clone(&self.inner);
        AsyncTask::new(Blocking::new(move || {
            let roots: Vec<PathBuf> = options.roots.into_iter().map(PathBuf::from).collect();
            Ok(store
                .list(&roots, options.file_name_prefix.as_deref())
                .into_iter()
                .map(|entry| {
                    let m = &entry.metadata;
                    TranscriptMetadataEntry {
                        file_path: entry.file_path.to_string_lossy().into_owned(),
                        id: m.id.clone(),
                        cwd: m.cwd.clone(),
                        recorded_cwds: m.recorded_cwds.clone(),
                        branch: m.branch.clone(),
                        summary: m.summary.clone(),
                        created_at: m.created_at.clone(),
                        updated_at: m.updated_at.clone(),
                        turn_count: m.turn_count as u32,
                    }
                })
                .collect())
        }))
    }

    /// The full conversation as the JSON text of
    /// `ReconstructedConversationTurn[] | null`. Rejects when the file cannot
    /// be read.
    #[napi(ts_return_type = "Promise<string>")]
    pub fn read_conversation(&self, file_path: String) -> AsyncTask<Blocking<String>> {
        let store = Arc::clone(&self.inner);
        AsyncTask::new(Blocking::new(move || {
            store.read_conversation(&PathBuf::from(&file_path)).map_err(|error| {
                Error::new(
                    Status::GenericFailure,
                    format!("failed to read transcript {file_path}: {error}"),
                )
            })
        }))
    }

    /// For each file, the whitespace-collapsed text within 60 UTF-16 code
    /// units of the first case-insensitive match of `query`, or `null` when
    /// the file does not match or cannot be read.
    #[napi(ts_return_type = "Promise<Array<string | null>>")]
    pub fn snippets(
        &self,
        file_paths: Vec<String>,
        query: String,
    ) -> AsyncTask<Blocking<Vec<Option<String>>>> {
        let store = Arc::clone(&self.inner);
        AsyncTask::new(Blocking::new(move || {
            let paths: Vec<PathBuf> = file_paths.into_iter().map(PathBuf::from).collect();
            Ok(store.snippets(&paths, &query))
        }))
    }

    /// Cache counters, for tests and diagnostics.
    #[napi]
    pub fn stats(&self) -> TranscriptStoreStats {
        TranscriptStoreStats {
            parsed_files: self.inner.parse_count() as u32,
            cached_files: self.inner.cached_count() as u32,
        }
    }
}

/// Reconstruct `<sessionStateDir>/<sessionId>/events.jsonl` from the GitHub
/// Copilot CLI as the JSON text of `ReconstructedConversationTurn[]`.
/// Resolves `null` for an unsafe id, a missing or unreadable log, or a log
/// without usable turns.
#[napi(ts_return_type = "Promise<string | null>")]
pub fn read_copilot_session_state(
    session_state_dir: String,
    session_id: String,
) -> AsyncTask<Blocking<Option<String>>> {
    AsyncTask::new(Blocking::new(move || {
        Ok(core_read_copilot_session_state(&PathBuf::from(session_state_dir), &session_id))
    }))
}
