//! N-API binding for Freehand's model list and session journal
//! (`coc_native_core::acp::freehand`).
//! File reads run on a libuv worker and never reject: a missing journal reads
//! as size 0 and nothing new.

use std::path::{Path, PathBuf};

use coc_native_core::acp::freehand;
use napi::bindgen_prelude::AsyncTask;
use napi::{Error, Result, Status};
use napi_derive::napi;

use crate::acp::{spawn_options, AcpAgentLaunch};
use crate::task::Blocking;

/// A model Freehand offers.
#[napi(object)]
pub struct FreehandModel {
    pub id: String,
    pub name: String,
}

/// Run `freehand models` (`launch`) and read its list. Rejects with why it
/// could not be asked.
#[napi]
pub async fn list_freehand_models(launch: AcpAgentLaunch) -> Result<Vec<FreehandModel>> {
    let launch = spawn_options(launch);
    let failed = |reason: String| Error::new(Status::GenericFailure, reason);
    let models = napi::tokio::task::spawn_blocking(move || freehand::list_models(&launch))
        .await
        .map_err(|error| failed(error.to_string()))?
        .map_err(failed)?;
    Ok(models.into_iter().map(|m| FreehandModel { id: m.id, name: m.name }).collect())
}

/// The summed `model_call` records of one journal slice.
#[napi(object)]
pub struct FreehandJournalUsage {
    pub input_tokens: f64,
    pub output_tokens: f64,
    pub cache_read_tokens: f64,
    pub cache_write_tokens: f64,
    pub total_tokens: f64,
    pub turn_count: f64,
    /// With `currentTokens`, only when the window was given and the latest
    /// non-compaction call had input.
    pub token_limit: Option<f64>,
    pub current_tokens: Option<f64>,
    /// Summed `cost_usd`; absent when no call was priced.
    pub cost_usd: Option<f64>,
}

/// One `compaction` / `compaction_failed` record.
#[napi(object)]
pub struct FreehandJournalCompaction {
    /// UTF-8 byte offset of the record in the slice.
    pub offset: f64,
    pub completed: bool,
    #[napi(ts_type = "'overflow' | 'threshold' | 'other'")]
    pub trigger: String,
    pub tokens_before: Option<f64>,
    pub tokens_after: Option<f64>,
    pub error: Option<String>,
}

fn usage(usage: freehand::JournalUsage) -> FreehandJournalUsage {
    FreehandJournalUsage {
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        cache_read_tokens: usage.cache_read_tokens,
        cache_write_tokens: usage.cache_write_tokens,
        total_tokens: usage.total_tokens,
        turn_count: usage.turn_count,
        token_limit: usage.token_limit,
        current_tokens: usage.current_tokens,
        cost_usd: usage.cost_usd,
    }
}

fn compactions(text: &str) -> Vec<FreehandJournalCompaction> {
    freehand::parse_compactions(text)
        .into_iter()
        .map(|event| FreehandJournalCompaction {
            offset: event.offset as f64,
            completed: event.completed,
            trigger: event.trigger.to_owned(),
            tokens_before: event.tokens_before,
            tokens_after: event.tokens_after,
            error: event.error,
        })
        .collect()
}

/// The journal of `sessionId` under Freehand's `home`, or `null` for an id
/// that cannot be a session folder name.
#[napi]
pub fn freehand_journal_path(home: String, session_id: String) -> Option<String> {
    freehand::journal_path(Path::new(&home), &session_id)
        .map(|path| path.to_string_lossy().into_owned())
}

/// The journal's size in bytes (0 when unreadable).
#[napi(ts_return_type = "Promise<number>")]
pub fn freehand_journal_size(path: String) -> AsyncTask<Blocking<f64>> {
    AsyncTask::new(Blocking::new(move || Ok(freehand::journal_size(Path::new(&path)) as f64)))
}

/// Usage in a journal slice (text); `null` without a model call.
#[napi]
pub fn parse_freehand_journal_usage(
    text: String,
    token_limit: Option<f64>,
) -> Option<FreehandJournalUsage> {
    freehand::parse_usage(&text, token_limit).map(usage)
}

/// Compactions in a journal slice (text).
#[napi]
pub fn parse_freehand_journal_compactions(text: String) -> Vec<FreehandJournalCompaction> {
    compactions(&text)
}

/// Usage in what the journal gained after byte `start`; `null` when nothing
/// new or no model call.
#[napi(ts_return_type = "Promise<FreehandJournalUsage | null>")]
pub fn read_freehand_journal_usage(
    path: String,
    start: f64,
    token_limit: Option<f64>,
) -> AsyncTask<Blocking<Option<FreehandJournalUsage>>> {
    AsyncTask::new(Blocking::new(move || {
        let path = PathBuf::from(path);
        Ok(freehand::read_since(&path, start as u64)
            .and_then(|text| freehand::parse_usage(&text, token_limit))
            .map(usage))
    }))
}

/// Compactions in what the journal gained after byte `start`.
#[napi(ts_return_type = "Promise<FreehandJournalCompaction[]>")]
pub fn read_freehand_journal_compactions(
    path: String,
    start: f64,
) -> AsyncTask<Blocking<Vec<FreehandJournalCompaction>>> {
    AsyncTask::new(Blocking::new(move || {
        let path = PathBuf::from(path);
        Ok(freehand::read_since(&path, start as u64)
            .map(|text| compactions(&text))
            .unwrap_or_default())
    }))
}
