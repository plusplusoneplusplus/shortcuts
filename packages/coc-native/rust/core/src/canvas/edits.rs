//! What a user may change on a record: saves from the canvas panel and new
//! comments.

use super::fsx::Failure;
use super::js;
use super::{CanvasStore, UpdateResult};
use crate::transcripts::json::Json;
use crate::transcripts::turns::js_trim;

pub const MAX_COMMENT_ANCHOR_LENGTH: usize = 500;
pub const MAX_COMMENT_BODY_LENGTH: usize = 4000;

/// The outcome of a user's save.
#[derive(Clone, Debug, PartialEq)]
pub enum SaveOutcome {
    Ok(Json),
    NotFound,
    /// The record's revision and the record as it is now.
    RevisionConflict(Json, Option<Json>),
    Invalid(String),
}

/// A refused comment.
#[derive(Debug, PartialEq)]
pub enum CommentError {
    Invalid(&'static str),
    NotFound,
    Store(Failure),
}

impl From<Failure> for CommentError {
    fn from(failure: Failure) -> Self {
        CommentError::Store(failure)
    }
}

/// A revision-checked user save: `{ content?, edits?, expectedRevision?, title? }`.
/// Extension canvases are read-only and an image can only be renamed.
pub fn save(
    store: &CanvasStore,
    ws: &str,
    id: &str,
    input: &Json,
    now: &str,
) -> Result<SaveOutcome, Failure> {
    let current = store.get_canvas(ws, id)?;
    let refused = match js::str_of(current.as_ref().and_then(|c| c.get("type"))) {
        Some("copilot-extension") => Some("Runtime canvas identity is read-only"),
        Some("image") if input.get("content").is_some() || input.get("edits").is_some() => {
            Some("Image content is read-only; only the title can change")
        }
        _ => None,
    };
    if let Some(error) = refused {
        return Ok(SaveOutcome::Invalid(error.into()));
    }
    let mut update = input.clone();
    js::set(&mut update, "editor", Json::Str("user".into()));
    Ok(match store.update_canvas(ws, id, &update, now)? {
        UpdateResult::Ok(canvas) => SaveOutcome::Ok(canvas),
        UpdateResult::NotFound => SaveOutcome::NotFound,
        UpdateResult::RevisionConflict(revision) => {
            SaveOutcome::RevisionConflict(revision, store.get_canvas(ws, id)?)
        }
        UpdateResult::EditMismatch(error) => SaveOutcome::Invalid(error),
    })
}

/// Add an open comment from `{ selectedText?, comment }`. An empty
/// `selectedText` is about the whole record. Returns the comment.
pub fn add_comment(
    store: &CanvasStore,
    ws: &str,
    id: &str,
    body: &Json,
    now: &str,
) -> Result<Json, CommentError> {
    let selected = match body.get("selectedText") {
        None => "",
        Some(Json::Str(text)) => js_trim(text),
        Some(_) => return Err(CommentError::Invalid("selectedText must be a string")),
    };
    let text = js_trim(js::str_of(body.get("comment")).unwrap_or_default());
    if text.is_empty() {
        return Err(CommentError::Invalid("Missing required field: comment"));
    }
    let s = |value: &str| Json::Str(value.to_owned());
    let comment = Json::Obj(vec![
        ("id".into(), Json::Str(uuid::Uuid::new_v4().to_string())),
        ("selectedText".into(), Json::Str(js::utf16_prefix(selected, MAX_COMMENT_ANCHOR_LENGTH))),
        ("comment".into(), Json::Str(js::utf16_prefix(text, MAX_COMMENT_BODY_LENGTH))),
        ("status".into(), s("open")),
        ("createdAt".into(), s(now)),
        ("updatedAt".into(), s(now)),
    ]);
    let added = store.update_comments(ws, id, |mut comments| {
        comments.push(comment.clone());
        Ok::<_, CommentError>(Some(Json::Arr(comments)))
    })?;
    if added {
        Ok(comment)
    } else {
        Err(CommentError::NotFound)
    }
}
