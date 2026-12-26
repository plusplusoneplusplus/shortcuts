//! A note's comments file (`<note>.comments.json`).
//!
//! Notes in the workspace's data folder (`<dataDir>/repos/<id>/`) or in
//! `~/.copilot` keep the file beside the note. Every other note (a repo
//! folder root, or a repo file opened by absolute path) gets it under
//! `<dataDir>/repos/<id>/notes-comments/<bucket>/`, so the repo stays clean.
//! Access is decided on the note's path, not on the sidecar's.
//!
//! Version 2 stores `{ version, comments }` in the shared comment shape.
//! Version 1 stored threads of messages; it is converted on read (the first
//! message becomes the comment, the rest its replies) and written as version 2
//! on the next change.

use std::path::Path;

use super::{is_within, with_host_path, Failure, Refusal, RootRequest};
use crate::comments::{is_str, str_of, trim_units, JsJson};
use crate::forge_skills::node_fs::node_error;
use crate::notes_fs::{
    lock_note_paths, resolve_safe_notes_path, spelled_notes_path, SafePathOptions,
};
use crate::notes_roots::encode_root_path;
use crate::repo_files::locale_compare;
use crate::storage_snapshot::fs::{atomic_write_text, lock_file};
use crate::storage_snapshot::json::ObjectBuilder;

pub const COMMENTS_SUFFIX: &str = ".comments.json";

/// Folder of the workspace data folder that holds the managed sidecars.
const SIDECAR_DIR: &str = "notes-comments";

/// Bucket of repo files opened through the default root. `.` is refused as a
/// configured root, so no root's bucket can be the same.
const WORKSPACE_BUCKET: &str = ".";

/// Author of the human replies converted from version 1.
const REPLY_AUTHOR: &str = "You";

fn managed_sidecar(ws_data_dir: &str, bucket: &str, relative: &str) -> Result<String, Refusal> {
    let requested = with_host_path(|np| {
        np.join(&[SIDECAR_DIR, &encode_root_path(bucket), &format!("{relative}{COMMENTS_SUFFIX}")])
    });
    let options = SafePathOptions { reject_symlinks: true, ..SafePathOptions::default() };
    let safe = resolve_safe_notes_path(Path::new(ws_data_dir), &requested, options)?;
    Ok(safe.absolute_path.to_string_lossy().into_owned())
}

/// Where the note's comments file is, or a refusal when the root or the note
/// is not this workspace's. `note_path` is relative to the root, or absolute
/// on the default root.
pub fn comments_file(
    request: &RootRequest,
    home: &str,
    note_path: &str,
) -> Result<String, Refusal> {
    let root = request.resolve()?;
    let (ws_data_dir, copilot_dir, note) = with_host_path(|np| {
        (
            np.join(&[&request.data_dir, "repos", &request.workspace_id]),
            np.join(&[home, ".copilot"]),
            np.resolve(&[&root.absolute_path, note_path]),
        )
    });

    if !root.is_default {
        let notes_root = Path::new(&root.absolute_path);
        // The check follows the note's links, so it runs under the note's
        // lock: a save renaming the note's text over it meanwhile would make
        // Windows name the replaced file outside the collection.
        let spelled = spelled_notes_path(notes_root, note_path)?;
        let _lock = lock_note_paths(&[spelled.as_path()]);
        let safe = resolve_safe_notes_path(notes_root, note_path, SafePathOptions::default())?;
        return managed_sidecar(&ws_data_dir, &root.root_id, &safe.relative_path);
    }
    if is_within(&note, &ws_data_dir) || is_within(&note, &copilot_dir) {
        return Ok(note + COMMENTS_SUFFIX);
    }
    match request.workspace_root.as_deref().filter(|r| !r.is_empty()) {
        Some(repo) if is_within(&note, repo) => {
            let relative = with_host_path(|np| np.relative(repo, &note));
            managed_sidecar(&ws_data_dir, WORKSPACE_BUCKET, &relative)
        }
        _ => Err(Refusal::new(403, "Access denied: path is outside workspace data directory")),
    }
}

// ── File format ─────────────────────────────────────────────────────────────

fn text(value: Option<&JsJson>) -> String {
    str_of(value).map(String::from_utf16_lossy).unwrap_or_default()
}

fn truthy(value: Option<&JsJson>) -> Option<JsJson> {
    value.filter(|v| v.truthy()).cloned()
}

/// `value ?? fallback`: JSON `null` counts as missing.
fn present(value: Option<&JsJson>) -> Option<&JsJson> {
    value.filter(|v| **v != JsJson::Null)
}

fn from_v1_thread(thread: &JsJson) -> JsJson {
    let mut messages: Vec<&JsJson> =
        thread.get("comments").and_then(JsJson::as_array).unwrap_or(&[]).iter().collect();
    messages.sort_by(|a, b| locale_compare(&text(a.get("createdAt")), &text(b.get("createdAt"))));
    let first = messages.first().copied();
    let rest = messages.get(1..).unwrap_or(&[]);

    let replies: Vec<JsJson> = rest
        .iter()
        .map(|m| {
            ObjectBuilder::new()
                .set("id", m.get("id").cloned())
                .set("author", Some(JsJson::string(REPLY_AUTHOR)))
                .set("text", m.get("content").cloned())
                .set("createdAt", m.get("createdAt").cloned())
                .set("updatedAt", truthy(m.get("updatedAt")))
                .build()
        })
        .collect();
    let created = thread.get("createdAt");
    let updated = [created, first.and_then(|m| m.get("updatedAt"))]
        .into_iter()
        .chain(rest.iter().map(|m| present(m.get("updatedAt")).or(m.get("createdAt"))))
        .flatten()
        .filter(|v| v.truthy())
        .max_by(|a, b| str_of(Some(a)).cmp(&str_of(Some(b))));

    let empty = JsJson::string("");
    let anchor = thread.get("anchor");
    let quoted = present(anchor.and_then(|a| a.get("quotedText"))).unwrap_or(&empty);
    let comment = present(first.and_then(|m| m.get("content"))).unwrap_or(&empty);
    let status = if is_str(thread.get("status"), "resolved") { "resolved" } else { "open" };
    ObjectBuilder::new()
        .set("id", thread.get("id").cloned())
        .set("selectedText", Some(quoted.clone()))
        .set("comment", Some(comment.clone()))
        .set("status", Some(JsJson::string(status)))
        .set("anchor", anchor.cloned())
        .set("createdAt", created.cloned())
        .set("updatedAt", updated.or(created).cloned())
        .set("resolvedAt", truthy(thread.get("resolvedAt")))
        .set("replies", (!replies.is_empty()).then_some(JsJson::Arr(replies)))
        .build()
}

/// A parsed comments file of either version as version 2 comments, oldest
/// first. Anything else has none.
pub fn comments_from_file(file: &JsJson) -> Vec<JsJson> {
    if file.get("version") == Some(&JsJson::Num(2.0)) {
        return file.get("comments").and_then(JsJson::as_array).unwrap_or(&[]).to_vec();
    }
    let threads: Vec<&JsJson> = match file.get("threads") {
        Some(JsJson::Obj(entries)) => entries.iter().map(|(_, v)| v).collect(),
        Some(JsJson::Arr(items)) => items.iter().collect(),
        _ => Vec::new(),
    };
    let mut comments: Vec<JsJson> =
        threads.into_iter().filter(|t| str_of(t.get("id")).is_some()).map(from_v1_thread).collect();
    comments.sort_by(|a, b| locale_compare(&text(a.get("createdAt")), &text(b.get("createdAt"))));
    comments
}

/// What a comments file holds.
#[derive(Clone, Debug, PartialEq)]
pub enum CommentsText {
    Comments(Vec<JsJson>),
    /// The text is not JSON; the caller parses it again for V8's error.
    Invalid(String),
}

/// Read a comments file; a missing one has no comments.
pub fn read_comments(file: &str) -> Result<CommentsText, String> {
    let raw = match std::fs::read(file) {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(CommentsText::Comments(Vec::new()))
        }
        // Node opens a folder and fails on the read, which names no path.
        Err(e) if e.kind() == std::io::ErrorKind::IsADirectory => {
            return Err(node_error(&e, "read", None, None))
        }
        Err(e) => return Err(node_error(&e, "open", Some(file), None)),
    };
    Ok(match JsJson::parse(&raw) {
        Ok(parsed) => CommentsText::Comments(comments_from_file(&parsed)),
        Err(_) => CommentsText::Invalid(raw),
    })
}

/// Replace a comments file, as version 2. Another process can be reading it.
fn write_comments(file: &str, comments: Vec<JsJson>) -> Result<(), String> {
    let document = ObjectBuilder::new()
        .set("version", Some(JsJson::Num(2.0)))
        .set("comments", Some(JsJson::Arr(comments)))
        .build();
    atomic_write_text(file, &document.stringify_pretty())
}

/// Write a file, creating its folder first.
pub(super) fn write_file(file: &str, data: &[u8]) -> Result<(), String> {
    let dir = with_host_path(|np| np.dirname(file));
    std::fs::create_dir_all(&dir).map_err(|e| node_error(&e, "mkdir", Some(&dir), None))?;
    std::fs::write(file, data).map_err(|e| node_error(&e, "open", Some(file), None))
}

/// A new comment from a request body, or what the body is missing.
pub fn new_comment(body: &JsJson, id: &str, now: &str) -> Result<JsJson, &'static str> {
    let anchor_text =
        |key| body.get("anchor").and_then(|a| a.get(key)).filter(|v| str_of(Some(v)).is_some());
    let (Some(quoted), Some(prefix), Some(suffix)) =
        (anchor_text("quotedText"), anchor_text("prefix"), anchor_text("suffix"))
    else {
        return Err("Missing or invalid required field: anchor");
    };
    let comment = body
        .get("comment")
        .filter(|c| str_of(Some(c)).is_some_and(|units| !trim_units(units).is_empty()))
        .ok_or("Missing required field: comment")?;
    let anchor = ObjectBuilder::new()
        .set("quotedText", Some(quoted.clone()))
        .set("prefix", Some(prefix.clone()))
        .set("suffix", Some(suffix.clone()))
        .build();
    Ok(ObjectBuilder::new()
        .set("id", Some(JsJson::string(id)))
        .set("selectedText", Some(quoted.clone()))
        .set("comment", Some(comment.clone()))
        .set("status", Some(JsJson::string("open")))
        .set("anchor", Some(anchor))
        .set("createdAt", Some(JsJson::string(now)))
        .set("updatedAt", Some(JsJson::string(now)))
        .build())
}

/// The comments file of a request's note, read. See [`comments_file`].
pub fn read_note_comments(
    request: &RootRequest,
    home: &str,
    note_path: &str,
) -> Result<CommentsText, Failure> {
    read_comments(&comments_file(request, home, note_path)?).map_err(Failure::Io)
}

/// Change the comments of a request's note in one step. `change` answers the
/// next comments, or `None` to leave them, and what to answer; it does not run
/// when the file is not JSON, whose text is the error. See [`comments_file`].
pub fn change_note_comments<T>(
    request: &RootRequest,
    home: &str,
    note_path: &str,
    change: impl FnOnce(Vec<JsJson>) -> (Option<Vec<JsJson>>, T),
) -> Result<Result<T, String>, Failure> {
    let file = comments_file(request, home, note_path)?;
    // One lock per workspace, in its data folder: a repo stays clean.
    let lock = with_host_path(|np| {
        np.join(&[&request.data_dir, "repos", &request.workspace_id, "notes-comments.lock"])
    });
    let _changing = lock_file(&lock).map_err(Failure::Io)?;
    let comments = match read_comments(&file).map_err(Failure::Io)? {
        CommentsText::Comments(comments) => comments,
        CommentsText::Invalid(text) => return Ok(Err(text)),
    };
    let (next, answer) = change(comments);
    if let Some(next) = next {
        write_comments(&file, next).map_err(Failure::Io)?;
    }
    Ok(Ok(answer))
}
