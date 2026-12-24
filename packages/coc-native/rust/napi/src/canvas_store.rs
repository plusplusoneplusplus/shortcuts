//! N-API bindings for the canvas and artifact record store
//! (`coc_native_core::canvas`).
//!
//! Records, inputs and comments cross as JSON text so the TypeScript key
//! order survives. The store is synchronous, as its TypeScript callers are
//! (each call is a handful of small file operations under a per-record
//! lock); only the hot artifact listing runs on a libuv worker. Thrown
//! errors carry their JavaScript class and Node `code` in a
//! `[canvas:<Class>:<code>] ` prefix that `src/canvas-store.ts` turns back
//! into the error the TypeScript threw. Corruption reports are drained with
//! `takeCorruptionReports` for coc to log.

use std::collections::HashSet;
use std::sync::Arc;

use coc_native_core::canvas::edits::{self, CommentError, SaveOutcome};
use coc_native_core::canvas::excalidraw;
use coc_native_core::canvas::fsx::Failure;
use coc_native_core::canvas::{
    folder_moves, ids, js, kusto, location, read_version_meta, CanvasStore,
};
use coc_native_core::transcripts::json::Json;
use napi::bindgen_prelude::{AsyncTask, Function};
use napi::{Env, Error, Result, Status, Task};
use napi_derive::napi;

fn thrown(failure: Failure) -> Error {
    let code = failure.code.map(|c| format!(":{c}")).unwrap_or_default();
    Error::new(
        Status::GenericFailure,
        format!("[canvas:{}{code}] {}", failure.class, failure.message),
    )
}

fn parse(text: &str) -> Result<Json> {
    js::parse(text).ok_or_else(|| Error::new(Status::InvalidArg, "invalid JSON"))
}

fn array_text(items: Vec<Json>) -> String {
    Json::Arr(items).stringify()
}

/// One file the store skipped (`reportCanvasCorruption`'s fields).
#[napi(object)]
pub struct CanvasCorruptionReport {
    pub workspace_id: String,
    pub canvas_id: Option<String>,
    pub role: String,
    pub file: Option<String>,
    pub error_class: String,
    pub error_code: Option<String>,
}

/// `normaliseExcalidrawScene`: the pretty-printed scene, or an error.
#[napi(object)]
pub struct ExcalidrawSceneResult {
    pub ok: bool,
    pub content: Option<String>,
    pub error: Option<String>,
}

/// The added comment as JSON text, or why it was refused.
#[napi(object)]
pub struct AddCanvasCommentResult {
    pub comment: Option<String>,
    pub error: Option<String>,
    pub not_found: bool,
}

enum CommentsError {
    Js(Error),
    Store(Failure),
}

impl From<Failure> for CommentsError {
    fn from(failure: Failure) -> Self {
        CommentsError::Store(failure)
    }
}

/// The canvas and artifact record store over one data directory.
#[napi]
pub struct NativeCanvasStore {
    pub(crate) inner: Arc<CanvasStore>,
}

#[napi]
impl NativeCanvasStore {
    #[napi(constructor)]
    pub fn new(data_dir: String) -> Self {
        NativeCanvasStore { inner: Arc::new(CanvasStore::new(&data_dir)) }
    }

    /// The new record as JSON text; `now` is `new Date().toISOString()`.
    #[napi]
    pub fn create_canvas(&self, input_json: String, now: String) -> Result<String> {
        self.inner.create_canvas(&parse(&input_json)?, &now).map(|r| r.stringify()).map_err(thrown)
    }

    /// `{ ok, ... }` as JSON text; `now` is `new Date().toISOString()`.
    #[napi]
    pub fn update_canvas(
        &self,
        workspace_id: String,
        canvas_id: String,
        input_json: String,
        now: String,
    ) -> Result<String> {
        let input = parse(&input_json)?;
        self.inner
            .update_canvas(&workspace_id, &canvas_id, &input, &now)
            .map(|r| r.to_json().stringify())
            .map_err(thrown)
    }

    /// A user's save as JSON text: `{ kind, ... }` (`CanvasSaveOutcome`).
    #[napi]
    pub fn save_canvas(
        &self,
        workspace_id: String,
        canvas_id: String,
        input_json: String,
        now: String,
    ) -> Result<String> {
        let input = parse(&input_json)?;
        let outcome = edits::save(&self.inner, &workspace_id, &canvas_id, &input, &now);
        let (kind, fields) = match outcome.map_err(thrown)? {
            SaveOutcome::Ok(canvas) => ("ok", vec![("canvas", canvas)]),
            SaveOutcome::NotFound => ("not-found", vec![]),
            SaveOutcome::RevisionConflict(revision, canvas) => (
                "revision-conflict",
                vec![("currentRevision", revision), ("canvas", canvas.unwrap_or(Json::Null))],
            ),
            SaveOutcome::Invalid(error) => ("invalid", vec![("error", Json::Str(error))]),
        };
        let mut entries = vec![("kind".to_owned(), Json::Str(kind.into()))];
        entries.extend(fields.into_iter().map(|(key, value)| (key.to_owned(), value)));
        Ok(Json::Obj(entries).stringify())
    }

    /// Add a comment from `{ selectedText?, comment }`.
    #[napi]
    pub fn add_comment(
        &self,
        workspace_id: String,
        canvas_id: String,
        body_json: String,
        now: String,
    ) -> Result<AddCanvasCommentResult> {
        let body = parse(&body_json)?;
        let (comment, error, not_found) =
            match edits::add_comment(&self.inner, &workspace_id, &canvas_id, &body, &now) {
                Ok(comment) => (Some(comment.stringify()), None, false),
                Err(CommentError::Invalid(error)) => (None, Some(error.to_owned()), false),
                Err(CommentError::NotFound) => (None, None, true),
                Err(CommentError::Store(failure)) => return Err(thrown(failure)),
            };
        Ok(AddCanvasCommentResult { comment, error, not_found })
    }

    #[napi]
    pub fn get_canvas(&self, workspace_id: String, canvas_id: String) -> Result<Option<String>> {
        let record = self.inner.get_canvas(&workspace_id, &canvas_id).map_err(thrown)?;
        Ok(record.map(|r| r.stringify()))
    }

    #[napi]
    pub fn retire_unsupported_canvas(&self, workspace_id: String, canvas_id: String) -> Result<()> {
        self.inner.retire_unsupported_canvas(&workspace_id, &canvas_id).map_err(thrown)
    }

    #[napi]
    pub fn list_canvases(
        &self,
        workspace_id: String,
        process_id: Option<String>,
    ) -> Result<String> {
        let found = self.inner.list_canvases(&workspace_id, process_id.as_deref());
        found.map(array_text).map_err(thrown)
    }

    #[napi]
    pub fn list_artifacts(
        &self,
        workspace_id: String,
        process_id: Option<String>,
    ) -> Result<String> {
        let found = self.inner.list_artifacts(&workspace_id, process_id.as_deref());
        found.map(array_text).map_err(thrown)
    }

    /// Artifact descriptors off the Node thread, without the legacy repairs.
    #[napi(ts_return_type = "Promise<string>")]
    pub fn list_artifacts_async(
        &self,
        workspace_id: String,
        process_id: Option<String>,
    ) -> AsyncTask<ListArtifactsTask> {
        AsyncTask::new(ListArtifactsTask { store: self.inner.clone(), workspace_id, process_id })
    }

    #[napi]
    pub fn find_workspace_ids(&self, canvas_id: String) -> Result<Vec<String>> {
        self.inner.find_workspace_ids(&canvas_id).map_err(thrown)
    }

    #[napi]
    pub fn move_process_records(
        &self,
        from_workspace_id: String,
        to_workspace_id: String,
        process_ids: Vec<String>,
    ) -> Result<u32> {
        let ids: HashSet<String> = process_ids.into_iter().collect();
        self.inner.move_process_records(&from_workspace_id, &to_workspace_id, &ids).map_err(thrown)
    }

    #[napi]
    pub fn delete_canvas(&self, workspace_id: String, canvas_id: String) -> Result<()> {
        self.inner.delete_canvas(&workspace_id, &canvas_id).map_err(thrown)
    }

    #[napi]
    pub fn list_versions(&self, workspace_id: String, canvas_id: String) -> Result<String> {
        self.inner.list_versions(&workspace_id, &canvas_id).map(array_text).map_err(thrown)
    }

    #[napi]
    pub fn get_version(
        &self,
        workspace_id: String,
        canvas_id: String,
        revision: f64,
    ) -> Result<Option<String>> {
        let version = self.inner.get_version(&workspace_id, &canvas_id, revision);
        Ok(version.map_err(thrown)?.map(|v| v.stringify()))
    }

    #[napi]
    pub fn read_comments(&self, workspace_id: String, canvas_id: String) -> Result<Option<String>> {
        let comments = self.inner.read_comments(&workspace_id, &canvas_id).map_err(thrown)?;
        Ok(comments.map(array_text))
    }

    /// Under the record's lock: `change` gets the comments as JSON text and
    /// answers the next ones as JSON text, or null for "no change".
    #[napi]
    pub fn update_comments(
        &self,
        workspace_id: String,
        canvas_id: String,
        change: Function<'_, String, Option<String>>,
    ) -> Result<bool> {
        let result = self.inner.update_comments(&workspace_id, &canvas_id, |comments| {
            let next = change.call(array_text(comments)).map_err(CommentsError::Js)?;
            match next {
                None => Ok(None),
                Some(text) => js::parse(&text).map(Some).ok_or_else(|| {
                    CommentsError::Js(Error::new(Status::InvalidArg, "invalid JSON"))
                }),
            }
        });
        match result {
            Ok(done) => Ok(done),
            Err(CommentsError::Js(error)) => Err(error),
            Err(CommentsError::Store(failure)) => Err(thrown(failure)),
        }
    }

    /// True while this store is inside a record's critical section.
    #[napi]
    pub fn is_held(&self, workspace_id: String, canvas_id: String) -> bool {
        self.inner.is_held(&workspace_id, &canvas_id)
    }

    /// Reports recorded since the last call, oldest first.
    #[napi]
    pub fn take_corruption_reports(&self) -> Vec<CanvasCorruptionReport> {
        self.inner
            .take_reports()
            .into_iter()
            .map(|r| CanvasCorruptionReport {
                workspace_id: r.workspace_id,
                canvas_id: r.canvas_id,
                role: r.role.to_owned(),
                file: r.file,
                error_class: r.error_class.to_owned(),
                error_code: r.error_code,
            })
            .collect()
    }
}

pub struct ListArtifactsTask {
    store: Arc<CanvasStore>,
    workspace_id: String,
    process_id: Option<String>,
}

impl Task for ListArtifactsTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<String> {
        let found =
            self.store.list_artifacts_unrepaired(&self.workspace_id, self.process_id.as_deref());
        found.map(array_text).map_err(thrown)
    }

    fn resolve(&mut self, _env: Env, output: String) -> Result<String> {
        Ok(output)
    }
}

/// A project's artifacts folder as JSON text (`FolderSettings`); with
/// `folder`, after starting to move the artifacts there.
pub struct ArtifactsFolderTask {
    data_dir: String,
    project_id: String,
    sandboxes: Vec<String>,
    folder: Option<String>,
    leave_missing: bool,
}

impl Task for ArtifactsFolderTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<String> {
        let (data_dir, project, sandboxes) = (&self.data_dir, &self.project_id, &self.sandboxes);
        if let Some(folder) = &self.folder {
            folder_moves::start(data_dir, project, sandboxes, folder, self.leave_missing)
                .map_err(thrown)?;
        }
        let settings = folder_moves::settings(data_dir, project, sandboxes).map_err(thrown)?;
        serde_json::to_string(&settings).map_err(|e| Error::from_reason(e.to_string()))
    }

    fn resolve(&mut self, _env: Env, output: String) -> Result<String> {
        Ok(output)
    }
}

/// `sandboxes`: the workspaces of the project's sandboxes on this computer.
#[napi(ts_return_type = "Promise<string>")]
pub fn artifacts_folder_settings(
    data_dir: String,
    project_id: String,
    sandboxes: Vec<String>,
) -> AsyncTask<ArtifactsFolderTask> {
    let (folder, leave_missing) = (None, false);
    AsyncTask::new(ArtifactsFolderTask { data_dir, project_id, sandboxes, folder, leave_missing })
}

/// Starts the move and answers the settings; an empty `folder` is the default.
#[napi(ts_return_type = "Promise<string>")]
pub fn move_artifacts_folder(
    data_dir: String,
    project_id: String,
    sandboxes: Vec<String>,
    folder: String,
    leave_missing: bool,
) -> AsyncTask<ArtifactsFolderTask> {
    let folder = Some(folder);
    AsyncTask::new(ArtifactsFolderTask { data_dir, project_id, sandboxes, folder, leave_missing })
}

#[napi]
pub fn cancel_artifacts_move(data_dir: String, project_id: String) {
    folder_moves::cancel(&data_dir, &project_id);
}

/// Makes a sandbox's workspace save its artifacts where its project does.
#[napi]
pub fn follow_project_artifacts(
    data_dir: String,
    workspace_id: String,
    project_id: String,
) -> Result<()> {
    location::follow_project(&data_dir, &workspace_id, &project_id).map_err(thrown)
}

/// Deletes the artifacts of a workspace that is being deleted.
#[napi]
pub fn delete_workspace_artifacts(data_dir: String, workspace_id: String) -> Result<()> {
    location::delete_all(&data_dir, &workspace_id).map_err(thrown)
}

/// `isValidCanvasId` for a string.
#[napi]
pub fn is_valid_canvas_id(id: String) -> bool {
    ids::is_valid_canvas_id(&id)
}

/// `normalizeCanvasLanguage`.
#[napi]
pub fn normalize_canvas_language(raw: String) -> Option<String> {
    ids::normalize_canvas_language(&raw)
}

/// `generateCanvasId`: the title's slug plus a random suffix.
#[napi]
pub fn generate_canvas_id(title: String) -> String {
    ids::generate_canvas_id(&title)
}

/// `hasEncodedPathEscape`.
#[napi]
pub fn has_encoded_path_escape(raw_path: String) -> bool {
    ids::has_encoded_path_escape(&raw_path)
}

/// `isSafeCanvasFilePath` for a string.
#[napi]
pub fn is_safe_canvas_file_path(relative_path: String) -> bool {
    ids::is_safe_canvas_file_path(&relative_path)
}

/// `normaliseExcalidrawScene` of JSON text (`isText`: the raw string the
/// tool received) or of a parsed value serialized to JSON.
#[napi]
pub fn normalise_excalidraw_scene(raw: String, is_text: bool) -> ExcalidrawSceneResult {
    match excalidraw::normalise_excalidraw_scene(&raw, is_text) {
        Ok(content) => ExcalidrawSceneResult { ok: true, content: Some(content), error: None },
        Err(error) => {
            ExcalidrawSceneResult { ok: false, content: None, error: Some(error.to_owned()) }
        }
    }
}

/// `parseKustoState`: the validated state as JSON text.
#[napi]
pub fn parse_kusto_state(content: Option<String>) -> String {
    kusto::parse_kusto_state(content.as_deref()).stringify()
}

/// `createEmptyKustoState`: the blank state as JSON text.
#[napi]
pub fn create_empty_kusto_state(seed_json: Option<String>) -> Result<String> {
    let seed = match seed_json {
        Some(text) => parse(&text)?,
        None => Json::Null,
    };
    Ok(kusto::create_empty_kusto_state(&seed).stringify())
}

/// `readVersionMeta`: a snapshot's metadata as JSON text.
#[napi]
pub fn read_canvas_version_meta(file: String) -> Result<String> {
    read_version_meta(&file).map(|v| v.stringify()).map_err(thrown)
}
