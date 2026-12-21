//! Codex rollout reader: the context meter and auto-compactions of a Codex
//! thread, read from its session rollout JSONL under `~/.codex/sessions`.
//!
//! The Codex exec stream reports per-turn token counts only. Codex core also
//! persists an `event_msg` / `token_count` record after every model request
//! (`info.last_token_usage.total_tokens` is the occupancy its TUI meter shows,
//! `info.model_context_window` the real window) and a `compacted` record each
//! time it replaces the history. These functions find a thread's rollout and
//! read those records.
//!
//! Everything here is display metadata: every failure (missing root, missing
//! file, unreadable bytes, malformed JSON, upstream format drift) yields
//! `None` or an empty scan, never an error.
//!
//! Ported from `coc-agent-sdk`'s `codex-rollout-usage.ts`; its tests now run
//! against this through `coc-native`.

use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde_json::Value;

/// Bounded window for the tail and head reads: `token_count` fires every
/// request, so the newest one always sits within a few KB of EOF.
const WINDOW_BYTES: u64 = 64 * 1024;
/// Chunk size for the forward compaction scan; `compacted` lines can be
/// megabytes long.
const SCAN_CHUNK_BYTES: usize = 256 * 1024;
/// Lines longer than this keep only their head while scanning.
const LONG_LINE_BYTES: usize = 64 * 1024;
/// How much of a line is enough to tell its record type.
const LINE_HEAD_CHARS: usize = 200;

/// Occupancy and window from one `token_count` record.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RolloutTokenUsage {
    /// `last_token_usage.total_tokens`.
    pub current_tokens: f64,
    /// `model_context_window`; `None` when upstream reports null.
    pub token_limit: Option<f64>,
}

/// One `compacted` record found by [`scan_compactions`].
#[derive(Debug, Clone, PartialEq)]
pub struct RolloutCompaction {
    /// Byte offset of the `compacted` line: stable, so it doubles as an id.
    pub offset: u64,
    /// Occupancy of the last `token_count` before it in the scanned range.
    pub tokens_before: Option<f64>,
    /// Occupancy of the first `token_count` after it in the scanned range.
    pub tokens_after: Option<f64>,
}

/// What one forward scan found.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct RolloutCompactionScan {
    pub compactions: Vec<RolloutCompaction>,
    /// Byte offset just past the last whole line read.
    pub end_offset: u64,
    /// Occupancy of the first `token_count` in the scanned range.
    pub first_tokens: Option<f64>,
    /// Occupancy of the last `token_count` in the scanned range.
    pub last_tokens: Option<f64>,
}

/// Find `rollout-*-<thread_id>.jsonl` under `sessions_root`.
///
/// `cached_path` is used as is while it still exists. Otherwise the date
/// directories (`YYYY/MM/DD`) are walked newest first, stopping at the first
/// directory with a match; when one directory holds several matches the
/// newest by mtime wins (the first listed on a tie).
pub fn locate(
    thread_id: &str,
    sessions_root: &Path,
    cached_path: Option<&Path>,
) -> Option<PathBuf> {
    if thread_id.is_empty() || sessions_root.as_os_str().is_empty() {
        return None;
    }
    if let Some(cached) = cached_path {
        if !cached.as_os_str().is_empty() && cached.exists() {
            return Some(cached.to_path_buf());
        }
    }
    let suffix = format!("-{thread_id}.jsonl");
    for year in sorted_subdirs_desc(sessions_root) {
        let year_dir = sessions_root.join(&year);
        for month in sorted_subdirs_desc(&year_dir) {
            let month_dir = year_dir.join(&month);
            for day in sorted_subdirs_desc(&month_dir) {
                if let Some(found) = find_match_in_dir(&month_dir.join(&day), &suffix) {
                    return Some(found);
                }
            }
        }
    }
    None
}

/// Directory names (not following links) sorted descending. For zero-padded
/// `YYYY/MM/DD` names, lexical descending is newest first.
fn sorted_subdirs_desc(dir: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .filter_map(|entry| entry.ok())
        .filter(|entry| entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false))
        .filter_map(|entry| entry.file_name().into_string().ok())
        .collect();
    // JavaScript compares UTF-16 code units; date names are ASCII, where that
    // is byte order.
    names.sort_by(|a, b| b.encode_utf16().cmp(a.encode_utf16()));
    names
}

fn find_match_in_dir(dir: &Path, suffix: &str) -> Option<PathBuf> {
    let entries = fs::read_dir(dir).ok()?;
    let matches: Vec<PathBuf> = entries
        .filter_map(|entry| entry.ok())
        .filter(|entry| entry.file_type().map(|kind| kind.is_file()).unwrap_or(false))
        .filter(|entry| {
            entry
                .file_name()
                .to_str()
                .is_some_and(|name| name.starts_with("rollout-") && name.ends_with(suffix))
        })
        .map(|entry| entry.path())
        .collect();
    if matches.len() <= 1 {
        return matches.into_iter().next();
    }
    let mut best: Option<(PathBuf, std::time::SystemTime)> = None;
    for candidate in matches {
        let Ok(modified) = fs::metadata(&candidate).and_then(|meta| meta.modified()) else {
            continue;
        };
        if best.as_ref().is_none_or(|(_, newest)| modified > *newest) {
            best = Some((candidate, modified));
        }
    }
    best.map(|(path, _)| path)
}

/// Which end of the file a window read starts from.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Window {
    /// The last 64 KB, newest record first.
    Tail,
    /// The first 64 KB, newest record within it first.
    Head,
}

/// Read a 64 KB window and return the first line, scanning backwards, that
/// `parse` accepts. Lines cut by the window's edges are dropped.
fn scan_window<T>(path: &Path, from: Window, parse: impl Fn(&str) -> Option<T>) -> Option<T> {
    let mut file = File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    if size == 0 {
        return None;
    }
    let read_size = size.min(WINDOW_BYTES);
    let start = if from == Window::Tail { size - read_size } else { 0 };
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = vec![0u8; read_size as usize];
    let mut filled = 0;
    while filled < bytes.len() {
        match file.read(&mut bytes[filled..]) {
            Ok(0) => break,
            Ok(read) => filled += read,
            Err(_) => return None,
        }
    }
    // Node reads into a zeroed buffer of the full size; a short read leaves
    // NULs, which only ever make the last line unparseable.
    let decoded = String::from_utf8_lossy(&bytes);
    let mut text: &str = &decoded;
    if start > 0 {
        text = match text.find('\n') {
            Some(index) => &text[index + 1..],
            None => "",
        };
    }
    if start + read_size < size {
        text = match text.rfind('\n') {
            Some(index) => &text[..index],
            None => "",
        };
    }
    text.split('\n').rev().map(js_trim).filter(|line| !line.is_empty()).find_map(parse)
}

/// `String.prototype.trim`: JavaScript's whitespace and line terminators.
fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// The newest `token_count` usage within the last 64 KB of the rollout.
pub fn read_tail_usage(path: &Path) -> Option<RolloutTokenUsage> {
    scan_window(path, Window::Tail, parse_token_count_line)
}

/// The latest `token_count` context usage of `thread_id`, with the rollout
/// path it was read from.
pub fn read_context_usage(
    thread_id: &str,
    sessions_root: &Path,
    cached_path: Option<&Path>,
) -> Option<(RolloutTokenUsage, PathBuf)> {
    let path = locate(thread_id, sessions_root, cached_path)?;
    let usage = read_tail_usage(&path)?;
    Some((usage, path))
}

/// The model codex ran the thread's latest turn with, from the newest
/// `turn_context` record: the tail first, then the head (a long turn can push
/// its `turn_context` out of the tail window).
pub fn read_model(path: &Path) -> Option<String> {
    scan_window(path, Window::Tail, parse_turn_context_model)
        .or_else(|| scan_window(path, Window::Head, parse_turn_context_model))
}

fn parse_turn_context_model(line: &str) -> Option<String> {
    if !line.contains("turn_context") {
        return None;
    }
    let record: Value = serde_json::from_str(line).ok()?;
    if record.get("type")?.as_str()? != "turn_context" {
        return None;
    }
    let model = js_trim(record.get("payload")?.as_object()?.get("model")?.as_str()?);
    (!model.is_empty()).then(|| model.to_string())
}

/// One JSONL line as a `token_count` usage, or `None` when it is not a
/// well-formed `token_count` record.
pub fn parse_token_count_line(line: &str) -> Option<RolloutTokenUsage> {
    let record: Value = serde_json::from_str(line).ok()?;
    let payload = record.as_object()?.get("payload")?.as_object()?;
    if payload.get("type")?.as_str()? != "token_count" {
        return None;
    }
    let info = payload.get("info")?.as_object()?;
    let total = info.get("last_token_usage")?.as_object()?.get("total_tokens")?.as_f64()?;
    let token_limit = info.get("model_context_window").and_then(Value::as_f64);
    Some(RolloutTokenUsage { current_tokens: total, token_limit })
}

/// True for the head of a `{"timestamp":"...","type":"compacted",...}` or
/// `{"type":"compacted",...}` line.
fn is_compacted_head(head: &str) -> bool {
    let rest = skip_ws(head);
    let Some(rest) = rest.strip_prefix('{') else {
        return false;
    };
    let rest = skip_ws(rest);
    if let Some(after) = expect_key(rest, "type") {
        return value_is_compacted(after);
    }
    let Some(after) = expect_key(rest, "timestamp") else {
        return false;
    };
    // `"[^"]*"`: a string without escapes or quotes.
    let Some(after) = after.strip_prefix('"') else {
        return false;
    };
    let Some(close) = after.find('"') else {
        return false;
    };
    let rest = skip_ws(&after[close + 1..]);
    let Some(rest) = rest.strip_prefix(',') else {
        return false;
    };
    expect_key(skip_ws(rest), "type").is_some_and(value_is_compacted)
}

/// `\s*` as JavaScript regexes match it.
fn skip_ws(text: &str) -> &str {
    text.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// `"key"\s*:\s*` at the start of `text`; returns what follows.
fn expect_key<'a>(text: &'a str, key: &str) -> Option<&'a str> {
    let rest = text.strip_prefix('"')?.strip_prefix(key)?.strip_prefix('"')?;
    let rest = skip_ws(rest).strip_prefix(':')?;
    Some(skip_ws(rest))
}

fn value_is_compacted(text: &str) -> bool {
    text.starts_with("\"compacted\"")
}

/// Scan a rollout forward from `from_offset` for `compacted` records. Only
/// whole lines count, so a record still being written is left for the next
/// scan. A `compacted` line is told from its head and never parsed (it holds
/// the whole replacement history). A missing or unreadable file finds nothing.
pub fn scan_compactions(path: &Path, from_offset: u64) -> RolloutCompactionScan {
    let mut scan = RolloutCompactionScan { end_offset: from_offset, ..Default::default() };
    let Ok(mut file) = File::open(path) else {
        return scan;
    };
    let Ok(size) = file.metadata().map(|meta| meta.len()) else {
        return scan;
    };
    if file.seek(SeekFrom::Start(from_offset)).is_err() {
        return scan;
    }
    // Index into `scan.compactions` of the one awaiting its `tokens_after`.
    let mut awaiting_after: Option<usize> = None;
    let mut pending: Vec<u8> = Vec::new();
    let mut line_is_long = false;
    let mut line_start = from_offset;
    let mut read_at = from_offset;
    let mut buffer = vec![0u8; SCAN_CHUNK_BYTES];
    while read_at < size {
        let want = buffer.len().min((size - read_at) as usize);
        let read = match file.read(&mut buffer[..want]) {
            Ok(0) | Err(_) => break,
            Ok(read) => read,
        };
        let chunk = &buffer[..read];
        let mut cursor = 0;
        while cursor < read {
            let newline = chunk[cursor..].iter().position(|&b| b == b'\n').map(|i| cursor + i);
            let end = newline.unwrap_or(read);
            if !line_is_long {
                pending.extend_from_slice(&chunk[cursor..end]);
                if pending.len() > LONG_LINE_BYTES {
                    pending.truncate(LINE_HEAD_CHARS);
                    line_is_long = true;
                }
            }
            let Some(newline) = newline else {
                break;
            };
            let text = String::from_utf8_lossy(&pending);
            // `String.prototype.slice` counts UTF-16 units.
            let head_units: Vec<u16> = text.encode_utf16().take(LINE_HEAD_CHARS).collect();
            let head = String::from_utf16_lossy(&head_units);
            if is_compacted_head(&head) {
                scan.compactions.push(RolloutCompaction {
                    offset: line_start,
                    tokens_before: scan.last_tokens,
                    tokens_after: None,
                });
                awaiting_after = Some(scan.compactions.len() - 1);
            } else if !line_is_long && head.contains("\"token_count\"") {
                if let Some(usage) = parse_token_count_line(js_trim(&text)) {
                    scan.first_tokens.get_or_insert(usage.current_tokens);
                    scan.last_tokens = Some(usage.current_tokens);
                    if let Some(index) = awaiting_after.take() {
                        scan.compactions[index].tokens_after = Some(usage.current_tokens);
                    }
                }
            }
            scan.end_offset = read_at + newline as u64 + 1;
            line_start = scan.end_offset;
            pending.clear();
            line_is_long = false;
            cursor = newline + 1;
        }
        read_at += read as u64;
    }
    scan
}

/// Current size of a file, or `None` when it cannot be read.
pub fn size(path: &Path) -> Option<u64> {
    fs::metadata(path).ok().map(|meta| meta.len())
}

#[cfg(test)]
mod tests;
