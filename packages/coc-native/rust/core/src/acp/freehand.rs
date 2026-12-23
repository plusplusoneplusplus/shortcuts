//! What CoC asks Freehand outside ACP: its model list, and token usage and
//! compactions, read from Freehand's own session journal.
//!
//! Models come from `freehand models`, one `slug` or `slug  (Display name)`
//! per line ([`list_models`]).
//!
//! Freehand sends no ACP `usage_update`, but it appends one `model_call`
//! record per model request to `<home>/sessions/<sessionId>/log/journal.jsonl`
//! (`home` is `$FREEHAND_HOME` or `~/.freehand`, resolved by the caller).
//! Each record carries `input_tokens` (cached and cache-write tokens are
//! subsets of it), `cached_tokens`, `cache_write_tokens`, `output_tokens` and
//! `cost_usd` (null when Freehand cannot price the model). Freehand also
//! journals `compaction` (`tokens_before`, `estimated_tokens_after`,
//! `reason`) and `compaction_failed` (`error`) records.
//!
//! Ported from coc's agent `acp/freehand-usage.ts`. Display metadata
//! only: a missing journal, a changed format or an unreadable line is `None`
//! or skipped, never an error. Only whole lines count, so a record still
//! being written is left for the next read.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::Duration;

use super::AcpSpawnOptions;
use crate::child_process::run_stdout;
use crate::transcripts::json::Json;
use crate::transcripts::turns::{is_js_space, js_trim};

/// How long `freehand models` may take.
pub const MODELS_TIMEOUT: Duration = Duration::from_secs(20);

/// One line of `freehand models`.
#[derive(Debug, Clone, PartialEq)]
pub struct FreehandModel {
    pub id: String,
    /// The display name, else the id.
    pub name: String,
}

/// Runs `<command> <args>` (`freehand models`) and reads its output; fails
/// with why it could not be asked.
pub fn list_models(launch: &AcpSpawnOptions) -> Result<Vec<FreehandModel>, String> {
    let AcpSpawnOptions { command, args, cwd, env } = launch;
    run_stdout(command, args, cwd.as_deref(), env.as_deref(), MODELS_TIMEOUT)
        .map(|stdout| parse_models(&stdout))
}

/// The models in `freehand models` output; other lines are skipped.
pub fn parse_models(stdout: &str) -> Vec<FreehandModel> {
    stdout
        .split('\n')
        .filter_map(|line| {
            let line = js_trim(line);
            let (id, rest) = line.split_at(line.find(is_js_space).unwrap_or(line.len()));
            let name = match js_trim(rest) {
                "" => id,
                rest => {
                    rest.strip_prefix('(')?.strip_suffix(')').filter(|name| !name.is_empty())?
                }
            };
            (!id.is_empty()).then(|| FreehandModel { id: id.to_owned(), name: name.to_owned() })
        })
        .collect()
}

/// The journal of `session_id` under `home`, or `None` for an id that cannot
/// be a session folder name (`[A-Za-z0-9][A-Za-z0-9._-]*`, no `..`).
pub fn journal_path(home: &Path, session_id: &str) -> Option<PathBuf> {
    let mut chars = session_id.chars();
    let first_ok = chars.next().is_some_and(|c| c.is_ascii_alphanumeric());
    let rest_ok = chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
    if !first_ok || !rest_ok || session_id.contains("..") {
        return None;
    }
    Some(home.join("sessions").join(session_id).join("log").join("journal.jsonl"))
}

/// The journal's size in bytes; 0 when it can't be read.
pub fn journal_size(path: &Path) -> u64 {
    std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0)
}

/// The journal text appended after byte `start` (lossy UTF-8), or `None`
/// when the journal is missing or has nothing new.
pub fn read_since(path: &Path, start: u64) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    if size <= start {
        return None;
    }
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::with_capacity(usize::try_from(size - start).unwrap_or(0));
    file.take(size - start).read_to_end(&mut bytes).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// A finite positive number, else 0.
fn count(value: Option<&Json>) -> f64 {
    match value {
        Some(Json::Num(n)) if n.is_finite() && *n > 0.0 => *n,
        _ => 0.0,
    }
}

/// The whole lines of `text` (everything before its last `\n`), parsed, with
/// each line's UTF-8 byte offset; lines without `needle` or that don't parse
/// are skipped.
fn records<'a>(text: &'a str, needle: &'a str) -> impl Iterator<Item = (usize, Json)> + 'a {
    let whole = text.rfind('\n').map_or("", |end| &text[..end]);
    let mut offset = 0;
    whole.split('\n').filter_map(move |line| {
        let line_offset = offset;
        offset += line.len() + 1;
        if !line.contains(needle) {
            return None;
        }
        Json::parse(line).map(|record| (line_offset, record))
    })
}

/// The summed `model_call` records of one slice.
#[derive(Debug, Clone, PartialEq)]
pub struct JournalUsage {
    pub input_tokens: f64,
    pub output_tokens: f64,
    pub cache_read_tokens: f64,
    pub cache_write_tokens: f64,
    pub total_tokens: f64,
    /// Model calls in the slice.
    pub turn_count: f64,
    /// Set with `current_tokens` only when the caller knows the model's
    /// window and the latest non-compaction call had input.
    pub token_limit: Option<f64>,
    /// The latest non-compaction call's input plus its reply.
    pub current_tokens: Option<f64>,
    /// Summed finite `cost_usd`; `None` when no call had one.
    pub cost_usd: Option<f64>,
}

/// Sums the `model_call` records in a slice; `None` without one.
/// `token_limit` is the model's context window, when the caller knows it.
pub fn parse_usage(text: &str, token_limit: Option<f64>) -> Option<JournalUsage> {
    let mut usage = JournalUsage {
        input_tokens: 0.0,
        output_tokens: 0.0,
        cache_read_tokens: 0.0,
        cache_write_tokens: 0.0,
        total_tokens: 0.0,
        turn_count: 0.0,
        token_limit: None,
        current_tokens: None,
        cost_usd: None,
    };
    let (mut last_input, mut last_output) = (0.0, 0.0);
    for (_, record) in records(text, "\"model_call\"") {
        if record.get("kind").and_then(Json::as_str) != Some("model_call") {
            continue;
        }
        usage.turn_count += 1.0;
        let input = count(record.get("input_tokens"));
        let output = count(record.get("output_tokens"));
        usage.input_tokens += input;
        usage.output_tokens += output;
        // A compaction request summarises the old context; it is not the context.
        if record.get("purpose").and_then(Json::as_str) != Some("compaction") {
            last_input = input;
            last_output = output;
        }
        usage.cache_read_tokens += count(record.get("cached_tokens"));
        usage.cache_write_tokens += count(record.get("cache_write_tokens"));
        if let Some(Json::Num(cost)) = record.get("cost_usd") {
            if cost.is_finite() {
                usage.cost_usd = Some(usage.cost_usd.unwrap_or(0.0) + cost);
            }
        }
    }
    if usage.turn_count == 0.0 {
        return None;
    }
    usage.total_tokens = usage.input_tokens + usage.output_tokens;
    if let Some(limit) = token_limit.filter(|_| last_input > 0.0) {
        usage.token_limit = Some(limit);
        usage.current_tokens = Some(last_input + last_output);
    }
    Some(usage)
}

/// One `compaction` or `compaction_failed` record.
#[derive(Debug, Clone, PartialEq)]
pub struct JournalCompaction {
    /// The record's UTF-8 byte offset in the slice: stable as the journal grows.
    pub offset: usize,
    /// `compaction` (else `compaction_failed`).
    pub completed: bool,
    /// `overflow`, `threshold`, else `other`.
    pub trigger: &'static str,
    /// Positive numbers only.
    pub tokens_before: Option<f64>,
    pub tokens_after: Option<f64>,
    /// A non-empty `error` string.
    pub error: Option<String>,
}

/// The compactions in a slice, in order.
pub fn parse_compactions(text: &str) -> Vec<JournalCompaction> {
    records(text, "\"compaction")
        .filter_map(|(offset, record)| {
            let completed = match record.get("kind").and_then(Json::as_str) {
                Some("compaction") => true,
                Some("compaction_failed") => false,
                _ => return None,
            };
            let trigger = match record.get("reason").and_then(Json::as_str) {
                Some("overflow") => "overflow",
                Some("threshold") => "threshold",
                _ => "other",
            };
            let positive = |key| Some(count(record.get(key))).filter(|n| *n > 0.0);
            Some(JournalCompaction {
                offset,
                completed,
                trigger,
                tokens_before: positive("tokens_before"),
                tokens_after: positive("estimated_tokens_after"),
                error: record
                    .get("error")
                    .and_then(Json::as_str)
                    .filter(|error| !error.is_empty())
                    .map(str::to_owned),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests;
