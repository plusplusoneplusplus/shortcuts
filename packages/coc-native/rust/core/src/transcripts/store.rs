//! File-backed transcript stores (Claude Code, Codex): store walk, a
//! stat-keyed metadata cache, conversation reads and substring snippets.
//!
//! Ports `JsonlFileNativeSessionProvider`'s file work and
//! `NativeTranscriptIndex`. Workspace scoping, filters, dedupe, sorting and
//! paging stay in TypeScript.

use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use rayon::prelude::*;

use super::claude::{ClaudeMetadataCollector, ClaudeParser};
use super::codex::{CodexMetadataCollector, CodexParser};
use super::for_each_json_line;
use super::json::{as_record, field_str, non_empty};
use super::turns::{is_js_space, js_trim, Conversation};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TranscriptFormat {
    Claude,
    Codex,
}

/// List metadata for one transcript file that carries a usable session.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TranscriptMetadata {
    pub id: String,
    pub cwd: String,
    /// Every distinct `cwd` the transcript recorded, in order (Claude only).
    pub recorded_cwds: Vec<String>,
    pub branch: Option<String>,
    pub summary: String,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    pub turn_count: usize,
}

#[derive(Clone, Debug)]
pub struct TranscriptEntry {
    pub file_path: PathBuf,
    pub metadata: Arc<TranscriptMetadata>,
}

struct CacheEntry {
    modified: Option<SystemTime>,
    len: u64,
    metadata: Option<Arc<TranscriptMetadata>>,
    used: u64,
}

#[derive(Default)]
struct Cache {
    entries: HashMap<PathBuf, CacheEntry>,
    clock: u64,
}

/// One CLI store's metadata cache. Entries are reused only while a file's
/// modification time and size are unchanged, and are evicted least recently
/// used first beyond `capacity`.
pub struct TranscriptStore {
    format: TranscriptFormat,
    capacity: usize,
    cache: Mutex<Cache>,
    parses: AtomicU64,
}

impl TranscriptStore {
    pub fn new(format: TranscriptFormat, capacity: usize) -> Self {
        Self {
            format,
            capacity: capacity.max(1),
            cache: Mutex::new(Cache::default()),
            parses: AtomicU64::new(0),
        }
    }

    /// Metadata for every usable `.jsonl` transcript under `roots`, in walk
    /// order. Unchanged files come from the cache; the rest parse in parallel.
    pub fn list(&self, roots: &[PathBuf], file_name_prefix: Option<&str>) -> Vec<TranscriptEntry> {
        let mut files = Vec::new();
        for root in roots {
            walk_jsonl_files(root, file_name_prefix.unwrap_or(""), &mut files);
        }
        let stats: Vec<Option<(SystemTime, Option<SystemTime>, u64)>> = files
            .iter()
            .map(|file| {
                fs::metadata(file)
                    .ok()
                    .filter(fs::Metadata::is_file)
                    .map(|m| (m.modified().unwrap_or(UNIX_EPOCH), m.modified().ok(), m.len()))
            })
            .collect();

        let mut found: Vec<Option<Option<Arc<TranscriptMetadata>>>> = vec![None; files.len()];
        let mut misses = Vec::new();
        {
            let mut cache = self.cache.lock();
            for (index, (file, stat)) in files.iter().zip(&stats).enumerate() {
                let Some((_, modified, len)) = stat else {
                    found[index] = Some(None);
                    continue;
                };
                cache.clock += 1;
                let clock = cache.clock;
                match cache.entries.get_mut(file) {
                    Some(entry) if entry.modified == *modified && entry.len == *len => {
                        entry.used = clock;
                        found[index] = Some(entry.metadata.clone());
                    }
                    _ => misses.push(index),
                }
            }
        }

        let parsed: Vec<(usize, Option<Arc<TranscriptMetadata>>)> = misses
            .par_iter()
            .map(|&index| {
                let (mtime, _, _) = stats[index].expect("misses have a stat");
                self.parses.fetch_add(1, Ordering::Relaxed);
                let metadata = parse_metadata(self.format, &files[index], mtime).ok().flatten();
                (index, metadata.map(Arc::new))
            })
            .collect();

        {
            let mut cache = self.cache.lock();
            for (index, metadata) in parsed {
                let (_, modified, len) = stats[index].expect("misses have a stat");
                cache.clock += 1;
                let used = cache.clock;
                cache.entries.insert(
                    files[index].clone(),
                    CacheEntry { modified, len, metadata: metadata.clone(), used },
                );
                found[index] = Some(metadata);
            }
            while cache.entries.len() > self.capacity {
                let oldest = cache
                    .entries
                    .iter()
                    .min_by_key(|(_, entry)| entry.used)
                    .map(|(path, _)| path.clone())
                    .expect("over capacity means non-empty");
                cache.entries.remove(&oldest);
            }
        }

        files
            .into_iter()
            .zip(found)
            .filter_map(|(file_path, metadata)| {
                metadata.flatten().map(|metadata| TranscriptEntry { file_path, metadata })
            })
            .collect()
    }

    /// The full conversation as the JSON text of
    /// `ReconstructedConversationTurn[]`, or `null` when it has no usable turns.
    pub fn read_conversation(&self, path: &Path) -> io::Result<String> {
        let conversation = parse_file(self.format, path, |_| {})?;
        Ok(conversation.map_or_else(|| "null".to_owned(), |c| c.to_json()))
    }

    /// For each file, the snippet around the first case-insensitive match of
    /// `query`, or `None` when it does not match or cannot be read.
    pub fn snippets(&self, paths: &[PathBuf], query: &str) -> Vec<Option<String>> {
        paths
            .par_iter()
            .map(|path| {
                let bytes = fs::read(path).ok()?;
                snippet_for_query(&String::from_utf8_lossy(&bytes), query)
            })
            .collect()
    }

    /// How many files this store has parsed for metadata (cache misses).
    pub fn parse_count(&self) -> u64 {
        self.parses.load(Ordering::Relaxed)
    }

    /// How many files the metadata cache holds.
    pub fn cached_count(&self) -> usize {
        self.cache.lock().entries.len()
    }
}

/// Depth-first walk matching the TypeScript `walkJsonlFiles`: symlinks are
/// neither followed nor listed, and entries visit in byte order of their names
/// (libuv sorts `readdir` on Unix).
fn walk_jsonl_files(root: &Path, prefix: &str, found: &mut Vec<PathBuf>) {
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(read) = fs::read_dir(&dir) else { continue };
        let mut entries: Vec<fs::DirEntry> = read.filter_map(Result::ok).collect();
        entries.sort_by_key(fs::DirEntry::file_name);
        for entry in entries {
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() {
                stack.push(entry.path());
                continue;
            }
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if kind.is_file() && name.ends_with(".jsonl") && name.starts_with(prefix) {
                found.push(entry.path());
            }
        }
    }
}

/// Stream one file through the format's parser; `observe` sees every record.
fn parse_file(
    format: TranscriptFormat,
    path: &Path,
    mut observe: impl FnMut(&super::json::Json),
) -> io::Result<Option<Conversation>> {
    match format {
        TranscriptFormat::Claude => {
            let mut parser = ClaudeParser::default();
            for_each_json_line(path, |record| {
                if record.is_object() {
                    observe(record);
                    parser.push(record);
                }
            })?;
            Ok(parser.finish())
        }
        TranscriptFormat::Codex => {
            let mut parser = CodexParser::default();
            for_each_json_line(path, |record| {
                if record.is_object() {
                    observe(record);
                    parser.push(record);
                }
            })?;
            Ok(parser.finish())
        }
    }
}

fn parse_metadata(
    format: TranscriptFormat,
    path: &Path,
    mtime: SystemTime,
) -> io::Result<Option<TranscriptMetadata>> {
    match format {
        TranscriptFormat::Claude => {
            let mut collector = ClaudeMetadataCollector::default();
            let conversation = parse_file(format, path, |record| collector.push(record))?;
            let id = collector.session_id.clone().unwrap_or_else(|| basename_without_jsonl(path));
            let Some(cwd) = collector.recorded_cwds.first().cloned() else { return Ok(None) };
            if id.is_empty() {
                return Ok(None);
            }
            Ok(Some(TranscriptMetadata {
                id,
                cwd,
                branch: collector.branch,
                summary: conversation.as_ref().map(Conversation::summary).unwrap_or_default(),
                created_at: collector.first_timestamp,
                updated_at: Some(collector.last_timestamp.unwrap_or_else(|| iso_time(mtime))),
                turn_count: conversation.map_or(0, |c| c.turns.len()),
                recorded_cwds: collector.recorded_cwds,
            }))
        }
        TranscriptFormat::Codex => {
            let mut collector = CodexMetadataCollector::default();
            let conversation = parse_file(format, path, |record| collector.push(record))?;
            let meta = collector.meta.as_ref();
            let payload = as_record(meta.and_then(|m| m.get("payload")));
            let (Some(id), Some(cwd)) =
                (non_empty(field_str(payload, "id")), non_empty(field_str(payload, "cwd")))
            else {
                return Ok(None);
            };
            let git = as_record(payload.and_then(|p| p.get("git")));
            Ok(Some(TranscriptMetadata {
                id: id.to_owned(),
                cwd: cwd.to_owned(),
                recorded_cwds: Vec::new(),
                branch: field_str(git, "branch")
                    .or_else(|| field_str(payload, "branch"))
                    .map(str::to_owned),
                summary: conversation.as_ref().map(Conversation::summary).unwrap_or_default(),
                created_at: field_str(payload, "timestamp")
                    .or_else(|| field_str(meta, "timestamp"))
                    .map(str::to_owned),
                updated_at: Some(iso_time(mtime)),
                turn_count: conversation.map_or(0, |c| c.turns.len()),
            }))
        }
    }
}

/// `path.basename(file, '.jsonl')`.
fn basename_without_jsonl(path: &Path) -> String {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    match name.strip_suffix(".jsonl") {
        Some(stem) if !stem.is_empty() => stem.to_owned(),
        _ => name,
    }
}

/// `new Date(mtimeMs).toISOString()`.
pub fn iso_time(time: SystemTime) -> String {
    let millis = time.duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
    let days = millis.div_euclid(86_400_000);
    let ms_of_day = millis.rem_euclid(86_400_000);
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        ms_of_day / 3_600_000,
        ms_of_day / 60_000 % 60,
        ms_of_day / 1000 % 60,
        ms_of_day % 1000
    )
}

/// `snippetForQuery`: up to 60 UTF-16 code units either side of the first
/// match of `query` in `raw.toLowerCase()`, whitespace runs collapsed.
pub fn snippet_for_query(raw: &str, query: &str) -> Option<String> {
    if js_trim(query).is_empty() {
        return None;
    }
    let slice = if raw.is_ascii() && query.is_ascii() {
        let lower = raw.to_ascii_lowercase();
        let index = find(lower.as_bytes(), query.to_ascii_lowercase().as_bytes())?;
        let start = index.saturating_sub(60);
        let end = (index + query.len() + 60).min(raw.len());
        raw[start..end].to_owned()
    } else {
        let lower: Vec<u16> = raw.to_lowercase().encode_utf16().collect();
        let needle: Vec<u16> = query.to_lowercase().encode_utf16().collect();
        let index = find(&lower, &needle)?;
        let units: Vec<u16> = raw.encode_utf16().collect();
        let query_len = query.encode_utf16().count();
        let start = index.saturating_sub(60);
        let end = (index + query_len + 60).min(units.len());
        String::from_utf16_lossy(&units[start.min(end)..end])
    };
    let mut collapsed = String::with_capacity(slice.len());
    let mut in_space = false;
    for ch in slice.chars() {
        if is_js_space(ch) {
            if !in_space {
                collapsed.push(' ');
            }
            in_space = true;
        } else {
            collapsed.push(ch);
            in_space = false;
        }
    }
    Some(js_trim(&collapsed).to_owned())
}

fn find<T: PartialEq>(haystack: &[T], needle: &[T]) -> Option<usize> {
    if needle.is_empty() {
        return Some(0);
    }
    haystack.windows(needle.len()).position(|window| window == needle)
}
