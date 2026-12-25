//! N-API binding for coc's comment logic (`core::comments`).
//!
//! Values cross as JSON text: the wrapper sends `JSON.stringify` of what the
//! caller passed and `JSON.parse`s what comes back.

use coc_native_core::comments::items::{self, PathFlavour};
use coc_native_core::comments::stored::{self, StoredComments, StoredError, StoredKind};
use coc_native_core::comments::JsJson;
use coc_native_core::dreams::now_millis;
use napi::{Error, Result};
use napi_derive::napi;

use crate::sqlite::{to_napi_error, NativeDatabaseHandle};

fn parse(text: &str) -> Result<JsJson> {
    JsJson::parse(text).map_err(|_| Error::from_reason("comments: invalid JSON from the wrapper"))
}

/// The queue input of a resolve chat; attached files resolve with
/// `path.win32` when `win32`, else `path.posix`, against `cwd` for a
/// relative root.
#[napi]
pub fn comment_resolution_task_input_json(
    run_json: String,
    win32: bool,
    cwd: String,
) -> Result<String> {
    let flavour = if win32 { PathFlavour::Win32 } else { PathFlavour::Posix };
    Ok(items::resolution_task_input(&parse(&run_json)?, flavour, &cwd).stringify())
}

/// Whether a workspace id is letters, digits, `-` and `_` only.
#[napi]
pub fn is_valid_workspace_id(id: String) -> bool {
    stored::is_valid_workspace_id(&id)
}

/// The target key of a diff's comments.
#[napi]
pub fn diff_comment_key(
    repository_id: String,
    old_ref: String,
    new_ref: String,
    file_path: String,
) -> String {
    stored::diff_storage_key(&repository_id, &old_ref, &new_ref, &file_path)
}

fn stored_error(error: StoredError) -> Error {
    match error {
        StoredError::Sqlite(error) => to_napi_error(error),
        invalid => Error::from_reason(invalid.to_string()),
    }
}

/// Task file comments, or diff comments, over one shared
/// `NativeDatabaseHandle`. Synchronous on the writer connection, so calls
/// join an enclosing transaction. The key is the task path or the diff key.
#[napi]
pub struct NativeStoredCommentsHandle {
    store: StoredComments,
}

#[napi]
impl NativeStoredCommentsHandle {
    #[napi(constructor)]
    pub fn new(database: &NativeDatabaseHandle, diff: bool) -> Result<Self> {
        let kind = if diff { StoredKind::Diff } else { StoredKind::Task };
        let store = StoredComments::new(database.database.clone(), kind).map_err(stored_error)?;
        Ok(Self { store })
    }

    /// Every comment on a target.
    #[napi]
    pub fn read(&self, workspace_id: String, key: String) -> Result<String> {
        let comments = self.store.read(&workspace_id, &key).map_err(stored_error)?;
        Ok(JsJson::Arr(comments).stringify())
    }

    /// Add a comment; a diff comment goes to the diff its `context` names.
    #[napi]
    pub fn add(
        &self,
        workspace_id: String,
        key: String,
        fields_json: String,
        id: String,
        now: String,
    ) -> Result<String> {
        self.store
            .add(&workspace_id, &key, parse(&fields_json)?, &id, &now, now_millis())
            .map(|comment| comment.stringify())
            .map_err(stored_error)
    }

    /// Merge fields into a comment; `null` when it is gone.
    #[napi]
    pub fn update(
        &self,
        workspace_id: String,
        key: String,
        id: String,
        updates_json: String,
        now: String,
    ) -> Result<Option<String>> {
        self.store
            .update(&workspace_id, &key, &id, &parse(&updates_json)?, &now, now_millis())
            .map(|comment| comment.map(|c| c.stringify()))
            .map_err(stored_error)
    }
}
