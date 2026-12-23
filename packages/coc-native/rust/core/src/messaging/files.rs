//! Reading and replacing the bridges' JSON files.

use std::fs;

use crate::forge_skills::node_fs::{exists, node_error, read_text};
use crate::forge_skills::node_path::dirname;
use crate::preferences::Val;

/// What a state file held.
pub(super) enum Saved {
    Missing,
    /// Not JSON.
    Malformed,
    Value(Val),
}

/// Reads `file`. An unreadable file is the error, worded as Node words it.
pub(super) fn read_json(file: &str) -> Result<Saved, String> {
    if !exists(file) {
        return Ok(Saved::Missing);
    }
    let text = read_text(file).map_err(|e| node_error(&e, "open", Some(file), None))?;
    Ok(Val::parse(&text).map_or(Saved::Malformed, Saved::Value))
}

/// Replaces `file` with `text` through a temp file of its own, so concurrent
/// writers never share one and a failed write leaves the old file whole.
pub fn replace_file(file: &str, text: &str) -> Result<(), String> {
    let dir = dirname(file);
    fs::create_dir_all(&dir).map_err(|e| node_error(&e, "mkdir", Some(&dir), None))?;
    let tmp = format!("{file}.{}.tmp", uuid::Uuid::new_v4());
    let written = fs::write(&tmp, text)
        .map_err(|e| node_error(&e, "open", Some(&tmp), None))
        .and_then(|()| {
            fs::rename(&tmp, file).map_err(|e| node_error(&e, "rename", Some(&tmp), Some(file)))
        });
    if written.is_err() {
        // The write's own error matters more than a leftover temp file.
        let _ = fs::remove_file(&tmp);
    }
    written
}

pub(super) fn json(value: &Val) -> String {
    value.stringify().unwrap_or_default()
}

/// The entries of an array of strings; `None` for anything else.
pub(super) fn strings(value: Option<&Val>) -> Option<Vec<&str>> {
    match value {
        Some(Val::Arr(items)) => items.iter().map(Val::as_str).collect(),
        _ => None,
    }
}

/// `typeof value === 'string' && !!value`.
pub(super) fn filled(value: Option<&Val>) -> bool {
    value.and_then(Val::as_str).is_some_and(|text| !text.is_empty())
}

/// `Number.isSafeInteger(value) && value >= 0`.
pub(super) fn count(value: Option<&Val>) -> Option<u64> {
    safe_integer(value).and_then(|n| u64::try_from(n).ok())
}

/// `Number.isSafeInteger(value)`.
pub(super) fn safe_integer(value: Option<&Val>) -> Option<i64> {
    const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
    match value {
        Some(Val::Num(n)) if n.fract() == 0.0 && n.abs() <= MAX_SAFE_INTEGER => Some(*n as i64),
        _ => None,
    }
}

/// An optional field that may only be `true`.
pub(super) fn flag_or_absent(value: Option<&Val>) -> bool {
    matches!(value, None | Some(Val::Bool(true)))
}
