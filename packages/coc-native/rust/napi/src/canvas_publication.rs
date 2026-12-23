//! N-API bindings for the saved instances and generated packages of a canvas
//! store (`coc_native_core::canvas_extensions::{instances, publication}`).
//!
//! Records and packages cross as JSON text. Errors use the
//! `[canvasext:<Class>:<code>] ` prefix of `canvas_extensions`.

use coc_native_core::canvas_extensions::generated::SourceContext;
use coc_native_core::canvas_extensions::instances::{
    delete_generated_records, list_instances, resolve_instance, Record,
};
use coc_native_core::canvas_extensions::publication::{
    begin_deletion, confirm_package, finish_deletion, reconcile, Publication,
};
use coc_native_core::canvas_extensions::Failure;
use coc_native_core::transcripts::json::Json;
use napi::Result;
use napi_derive::napi;

use crate::canvas_extensions::{owner, parse, thrown};
use crate::canvas_store::NativeCanvasStore;

fn texts(items: Vec<Json>) -> Vec<String> {
    items.iter().map(Json::stringify).collect()
}

fn message(failure: Option<Failure>) -> Option<String> {
    failure.map(|f| f.message)
}

/// Canvas records written, as JSON text, and why the cleanup after them stopped.
#[napi(object)]
pub struct CanvasPublicationWrites {
    pub canvases: Vec<String>,
    pub cleanup_error: Option<String>,
}

/// An instance to open on a candidate package. `input` is JSON text.
#[napi(object)]
pub struct CanvasPublicationOpening {
    pub canvas_id: String,
    pub instance_id: String,
    pub input: Option<String>,
    pub title: Option<String>,
}

/// What coc runs between staging a candidate and committing it.
/// `candidate` and `previous` are packages as JSON text.
#[napi(object)]
pub struct CanvasPublicationPlan {
    pub candidate: String,
    pub previous: Option<String>,
    pub declared_canvas_id: String,
    pub required_canvas_ids: Vec<String>,
    pub openings: Vec<CanvasPublicationOpening>,
}

/// A staged and journalled candidate package.
#[napi]
pub struct NativeCanvasPublication {
    inner: Publication,
}

#[napi]
impl NativeCanvasPublication {
    /// Recover the owner's packages, stage the candidate and journal it.
    /// `args` is the tool's arguments as JSON text.
    #[napi(factory)]
    pub fn begin(
        store: &NativeCanvasStore,
        workspace_id: String,
        process_id: String,
        cwd: String,
        roots: Vec<String>,
        args: String,
    ) -> Result<Self> {
        let context = SourceContext { cwd, roots };
        let owner = owner(workspace_id, process_id);
        Publication::begin(store.inner.clone(), owner, &context, &parse(&args)?)
            .map(|inner| NativeCanvasPublication { inner })
            .map_err(thrown)
    }

    #[napi]
    pub fn plan(&self) -> CanvasPublicationPlan {
        CanvasPublicationPlan {
            candidate: self.inner.candidate().stringify(),
            previous: self.inner.previous().map(Json::stringify),
            declared_canvas_id: self.inner.declared_canvas_id().to_owned(),
            required_canvas_ids: self.inner.required_canvas_ids(),
            openings: self
                .inner
                .openings()
                .iter()
                .map(|o| CanvasPublicationOpening {
                    canvas_id: o.canvas_id.clone(),
                    instance_id: o.instance_id.clone(),
                    input: o.input.as_ref().map(Json::stringify),
                    title: o.title.clone(),
                })
                .collect(),
        }
    }

    /// Save the opened instances (`titles` in plan order) and commit. The
    /// published record comes first.
    #[napi]
    pub fn commit(&self, titles: Vec<String>) -> Result<CanvasPublicationWrites> {
        let done = self.inner.commit(&titles).map_err(thrown)?;
        Ok(CanvasPublicationWrites {
            canvases: texts(done.canvases),
            cleanup_error: message(done.cleanup_error),
        })
    }

    /// Remove the candidate; the records returned now ask for a reload.
    #[napi]
    pub fn rollback(&self, retired: bool, active: bool, refresh: bool) -> CanvasPublicationWrites {
        let done = self.inner.rollback(retired, active, refresh);
        CanvasPublicationWrites {
            canvases: texts(done.canvases),
            cleanup_error: message(done.cleanup_error),
        }
    }
}

/// Every saved instance of a conversation, newest first: a JSON array of
/// `{ canvas, instance }`.
#[napi]
pub fn canvas_ext_list_instances(
    store: &NativeCanvasStore,
    workspace_id: String,
    process_id: String,
) -> Result<String> {
    list_instances(&store.inner, &owner(workspace_id, process_id))
        .map(|records| Json::Arr(records.into_iter().map(Record::into_json).collect()).stringify())
        .map_err(thrown)
}

/// The saved `{ canvas, instance }` an open request means, as JSON text.
#[napi]
pub fn canvas_ext_resolve_instance(
    store: &NativeCanvasStore,
    workspace_id: String,
    process_id: String,
    extension_key: String,
    canvas_id: String,
    instance_id: Option<String>,
) -> Result<Option<String>> {
    let owner = owner(workspace_id, process_id);
    resolve_instance(&store.inner, &owner, &extension_key, &canvas_id, instance_id.as_deref())
        .map(|record| record.map(|r| r.into_json().stringify()))
        .map_err(thrown)
}

/// Remove the records of every package generated for the owner; their ids.
#[napi]
pub fn canvas_ext_delete_generated_records(
    store: &NativeCanvasStore,
    workspace_id: String,
    process_id: String,
) -> Result<Vec<String>> {
    delete_generated_records(&store.inner, &owner(workspace_id, process_id)).map_err(thrown)
}

/// Undo or finish the publications and deletions a stopped server left.
#[napi]
pub fn canvas_ext_reconcile_publications(
    store: &NativeCanvasStore,
    workspace_id: String,
    process_id: String,
) -> Result<()> {
    reconcile(&store.inner, &owner(workspace_id, process_id)).map_err(thrown)
}

/// Mark a generated package as being deleted; the package as JSON text.
#[napi]
pub fn canvas_ext_begin_deletion(
    store: &NativeCanvasStore,
    workspace_id: String,
    process_id: String,
    extension_key: String,
) -> Result<String> {
    begin_deletion(&store.inner, &owner(workspace_id, process_id), &extension_key)
        .map(|package| package.stringify())
        .map_err(thrown)
}

/// Remove a marked package with its state and records; the records as JSON text.
#[napi]
pub fn canvas_ext_finish_deletion(
    store: &NativeCanvasStore,
    workspace_id: String,
    process_id: String,
    id: String,
) -> Result<Vec<String>> {
    finish_deletion(&store.inner, &owner(workspace_id, process_id), &id).map(texts).map_err(thrown)
}

/// A successful open clears a generated package's failed replacement.
#[napi]
pub fn canvas_ext_confirm_package(
    store: &NativeCanvasStore,
    workspace_id: String,
    process_id: String,
    extension_key: String,
) -> Result<()> {
    confirm_package(&store.inner, &owner(workspace_id, process_id), &extension_key).map_err(thrown)
}
