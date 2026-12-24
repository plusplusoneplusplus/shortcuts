//! Publishing, replacing, recovering and deleting an owner's generated canvas
//! packages: the package files, the `pending.json` journal and the saved
//! instance records change together here. coc runs the extension between
//! [`Publication::begin`] and [`Publication::commit`], and calls
//! [`Publication::rollback`] when anything in between fails.
//!
//! A journal names the candidate, the committed publication it replaces and
//! the records as they were, so [`reconcile`] can finish or undo an
//! interrupted publication at the next start without running extension code.
//! Every caller holds the owner's operation queue.

use std::collections::HashSet;
use std::sync::Arc;

use super::generated::{
    generated_extension_key, generated_owner_root, generated_package_root, is_generated_id,
    list_generated_packages, read_generated_package, stage_generated_package,
    write_generated_publication, SourceContext, JSON_SYNTAX_CODE,
};
use super::instances::{list_instances, read_instance, Record, EXTENSION_CANVAS_TYPE};
use super::paths::{self, Flavor};
use super::session_workspace::session_workspace_path;
use super::{Failure, Owner};
use crate::canvas::fsx::{self, assert_managed_path, remove_managed_path};
use crate::canvas::{js, CanvasStore, UpdateResult};
use crate::store::task_group_domain::now_iso;
use crate::transcripts::json::Json;
use crate::transcripts::turns::js_trim;

/// The code of a publication refused because the canvas changed meanwhile.
pub const REVISION_CONFLICT_CODE: &str = "REVISION_CONFLICT";

const ARGUMENTS: [&str; 6] =
    ["sourcePath", "canvasId", "expectedRevision", "declaredCanvasId", "input", "assets"];
const PUBLICATION_FIELDS: [&str; 6] = ["id", "revision", "contentHash", "cwd", "assets", "status"];

fn uuid() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn s(value: &str) -> Json {
    Json::Str(value.to_owned())
}

fn text<'a>(value: &'a Json, key: &str) -> &'a str {
    js::str_of(value.get(key)).unwrap_or_default()
}

fn join(parts: &[&str]) -> String {
    paths::join(Flavor::host(), parts)
}

fn package_root(store: &CanvasStore, owner: &Owner, id: &str) -> Result<String, Failure> {
    generated_package_root(Flavor::host(), &paths::process_cwd(), store.data_dir(), owner, id)
}

fn journal_path(store: &CanvasStore, owner: &Owner, id: &str) -> Result<String, Failure> {
    Ok(join(&[&package_root(store, owner, id)?, "pending.json"]))
}

/// The six stored fields of a package.
fn publication(package: &Json) -> Json {
    Json::Obj(
        PUBLICATION_FIELDS
            .iter()
            .filter_map(|key| package.get(key).map(|v| ((*key).to_owned(), v.clone())))
            .collect(),
    )
}

fn write_status(
    store: &CanvasStore,
    owner: &Owner,
    package: &Json,
    status: &str,
) -> Result<(), Failure> {
    let mut record = publication(package);
    js::set(&mut record, "status", s(status));
    write_generated_publication(store.data_dir(), owner, &record)
}

fn extension_key(package: &Json) -> &str {
    package.get("extension").map(|e| text(e, "extensionKey")).unwrap_or_default()
}

fn find_package(store: &CanvasStore, owner: &Owner, key: &str) -> Result<Option<Json>, Failure> {
    Ok(list_generated_packages(store.data_dir(), owner)?
        .into_iter()
        .find(|package| extension_key(package) == key))
}

/// Remove a package and the state its extension kept.
fn remove_package(store: &CanvasStore, owner: &Owner, id: &str) -> Result<(), Failure> {
    let state =
        session_workspace_path(Flavor::host(), &paths::process_cwd(), store.data_dir(), owner)?;
    remove_managed_path(store.data_dir(), &join(&[&state, "generated", id]))?;
    remove_managed_path(store.data_dir(), &package_root(store, owner, id)?)
}

/// Remove every revision but the committed one, and leftover staging files.
fn prune_revisions(store: &CanvasStore, owner: &Owner, committed: &Json) -> Result<(), Failure> {
    let root = package_root(store, owner, text(committed, "id"))?;
    let revisions = join(&[&root, "revisions"]);
    for name in fsx::read_dir(&revisions)? {
        if name != text(committed, "revision") {
            remove_managed_path(store.data_dir(), &join(&[&revisions, &name]))?;
        }
    }
    for name in fsx::read_dir(&root)? {
        if name.starts_with(".tmp-") {
            remove_managed_path(store.data_dir(), &join(&[&root, &name]))?;
        }
    }
    Ok(())
}

/// Save `instance` over the record `existing`, at the revision it was read.
pub fn update_record(
    store: &CanvasStore,
    owner: &Owner,
    existing: &Json,
    instance: &Json,
) -> Result<Json, Failure> {
    let mut input = Json::Obj(vec![
        ("title".into(), instance.get("title").cloned().unwrap_or(Json::Null)),
        ("content".into(), Json::Str(instance.stringify())),
        ("editor".into(), s("ai")),
    ]);
    if let Some(revision) = existing.get("revision") {
        js::set(&mut input, "expectedRevision", revision.clone());
    }
    let reason =
        match store.update_canvas(&owner.workspace_id, text(existing, "id"), &input, &now_iso())? {
            UpdateResult::Ok(canvas) => return Ok(canvas),
            UpdateResult::NotFound => "not-found",
            UpdateResult::RevisionConflict(_) => "revision-conflict",
            UpdateResult::EditMismatch(_) => "edit-mismatch",
        };
    Err(Failure::error(format!("Canvas persistence failed: {reason}")))
}

/// Mark a record as needing an explicit reload of the committed source.
fn mark_reload(
    store: &CanvasStore,
    owner: &Owner,
    current: &Json,
    instance: &Json,
    error: &str,
) -> Result<Json, Failure> {
    let mut instance = instance.clone();
    let reload = Json::Obj(vec![("id".into(), Json::Str(uuid())), ("error".into(), s(error))]);
    js::set(&mut instance, "runtimeReload", reload);
    update_record(store, owner, current, &instance)
}

fn delete_records(store: &CanvasStore, owner: &Owner, key: &str) -> Result<Vec<Json>, Failure> {
    let records: Vec<Json> = list_instances(store, owner)?
        .into_iter()
        .filter(|record| record.extension_key() == key)
        .map(|record| record.canvas)
        .collect();
    for canvas in &records {
        store.delete_canvas(&owner.workspace_id, text(canvas, "id"))?;
    }
    Ok(records)
}

fn parse_journal(path: &str) -> Result<Json, Failure> {
    let content = fsx::read_text(path)?;
    js::parse(&content).ok_or_else(|| Failure {
        class: "SyntaxError",
        code: Some(JSON_SYNTAX_CODE.into()),
        message: content,
    })
}

/// Undo or finish what a stopped server left behind. Never starts extension code.
pub fn reconcile(store: &CanvasStore, owner: &Owner) -> Result<(), Failure> {
    let data_dir = store.data_dir();
    let root = generated_owner_root(Flavor::host(), &paths::process_cwd(), data_dir, owner)?;
    assert_managed_path(data_dir, &root)?;
    if !fsx::exists(&root) {
        return Ok(());
    }
    let referenced: HashSet<String> = list_instances(store, owner)?
        .iter()
        .map(|record| record.extension_key().to_owned())
        .collect();
    for id in fsx::read_dir(&root)?.iter().filter(|id| is_generated_id(id)) {
        let pending = journal_path(store, owner, id)?;
        assert_managed_path(data_dir, &pending)?;
        if fsx::exists(&pending) && !recover(store, owner, id, &pending)? {
            continue;
        }
        match read_generated_package(data_dir, owner, id)? {
            Some(package)
                if text(&package, "status") != "deleting"
                    && referenced.contains(extension_key(&package)) =>
            {
                prune_revisions(store, owner, &package)?;
            }
            package => {
                if let Some(package) = package {
                    delete_records(store, owner, extension_key(&package))?;
                }
                remove_package(store, owner, id)?;
            }
        }
    }
    Ok(())
}

/// Undo one journalled publication. `false` when it was a new package, which
/// is now gone.
fn recover(store: &CanvasStore, owner: &Owner, id: &str, pending: &str) -> Result<bool, Failure> {
    let journal = parse_journal(pending)?;
    let invalid = || Failure::error("Invalid publication journal");
    let key = generated_extension_key(owner, id)?;
    let ws = &owner.workspace_id;
    let previous = journal.get("previous").filter(|p| js::truthy(Some(p)));
    let names_id = |package: Option<&Json>| package.is_some_and(|p| text(p, "id") == id);
    let records = journal.get("records").and_then(Json::as_array).ok_or_else(invalid)?;
    if !names_id(journal.get("candidate")) || (previous.is_some() && !names_id(previous)) {
        return Err(invalid());
    }
    let owned = |canvas: &Json| text(canvas, "processId") == owner.process_id;
    let mut saved = Vec::new();
    for canvas in records {
        if text(canvas, "workspaceId") != ws || !owned(canvas) {
            return Err(invalid());
        }
        let instance = read_instance(canvas)?;
        if text(&instance, "extensionKey") != key {
            return Err(invalid());
        }
        saved.push((text(canvas, "id"), instance));
    }
    if let Some(previous) = previous {
        for (canvas_id, instance) in saved {
            let Some(current) = store.get_canvas(ws, canvas_id)? else { continue };
            if owned(&current)
                && text(&current, "type") == EXTENSION_CANVAS_TYPE
                && text(&read_instance(&current)?, "extensionKey") == key
            {
                mark_reload(
                    store,
                    owner,
                    &current,
                    &instance,
                    "Publication interrupted. Reload to retry committed source.",
                )?;
            }
        }
        write_status(store, owner, previous, "failed")?;
        fsx::unlink(pending)?;
        return Ok(true);
    }
    if let Some(created) = js::str_of(journal.get("createdCanvasId")) {
        if let Some(canvas) = store.get_canvas(ws, created)?.filter(owned) {
            if text(&read_instance(&canvas)?, "extensionKey") == key {
                store.delete_canvas(ws, created)?;
            }
        }
    }
    remove_package(store, owner, id)?;
    Ok(false)
}

/// Mark the package behind `key` as being deleted, so a crash finishes the
/// job at the next start. Returns the package.
pub fn begin_deletion(store: &CanvasStore, owner: &Owner, key: &str) -> Result<Json, Failure> {
    let package = find_package(store, owner, key)?.ok_or_else(|| {
        Failure::error("Permanent deletion is only available for generated canvases")
    })?;
    write_status(store, owner, &package, "deleting")?;
    Ok(package)
}

/// Remove a package marked by [`begin_deletion`] once its extension has
/// stopped. Returns the records removed with it.
pub fn finish_deletion(store: &CanvasStore, owner: &Owner, id: &str) -> Result<Vec<Json>, Failure> {
    let records = delete_records(store, owner, &generated_extension_key(owner, id)?)?;
    remove_package(store, owner, id)?;
    Ok(records)
}

/// A successful open or reload clears a failed replacement. Installed
/// extensions have no package and are left alone.
pub fn confirm_package(store: &CanvasStore, owner: &Owner, key: &str) -> Result<(), Failure> {
    match find_package(store, owner, key)? {
        Some(package) if text(&package, "status") == "failed" => {
            write_status(store, owner, &package, "committed")
        }
        _ => Ok(()),
    }
}

/// One instance the caller opens on the candidate before it commits.
#[derive(Clone, Debug, PartialEq)]
pub struct Opening {
    pub canvas_id: String,
    pub instance_id: String,
    pub input: Option<Json>,
    /// The saved title; `None` for a new canvas.
    pub title: Option<String>,
    record: Option<usize>,
}

/// What [`Publication::commit`] wrote.
#[derive(Debug)]
pub struct Committed {
    /// The records written, the published one first.
    pub canvases: Vec<Json>,
    /// Old revisions that could not be removed; the next start retries.
    pub cleanup_error: Option<Failure>,
}

/// What [`Publication::rollback`] did.
#[derive(Debug, Default)]
pub struct RolledBack {
    /// Records that now ask for a reload.
    pub canvases: Vec<Json>,
    /// Why the cleanup stopped; the journal stays for the next start.
    pub cleanup_error: Option<Failure>,
}

/// A staged and journalled candidate package.
pub struct Publication {
    store: Arc<CanvasStore>,
    owner: Owner,
    candidate: Json,
    previous: Option<Json>,
    /// Every saved instance of the package being replaced.
    related: Vec<Record>,
    created_canvas_id: Option<String>,
    declared_canvas_id: String,
    openings: Vec<Opening>,
}

fn non_blank<'a>(args: &'a Json, key: &str) -> Option<&'a str> {
    js::str_of(args.get(key)).filter(|v| !js_trim(v).is_empty())
}

impl Publication {
    /// Check the tool's arguments, recover the owner's packages, stage the
    /// candidate and write its journal.
    pub fn begin(
        store: Arc<CanvasStore>,
        owner: Owner,
        context: &SourceContext,
        args: &Json,
    ) -> Result<Self, Failure> {
        let known = matches!(args, Json::Obj(entries)
            if entries.iter().all(|(key, _)| ARGUMENTS.contains(&key.as_str())));
        if !known {
            return Err(Failure::error("Invalid extension_canvas arguments"));
        }
        let canvas_id = non_blank(args, "canvasId");
        if canvas_id.is_none() && args.get("canvasId").is_some() {
            return Err(Failure::error("canvasId must be a non-empty string"));
        }
        let input = args.get("input");
        if input.is_some_and(|value| !value.is_object()) {
            return Err(Failure::error("input must be an object"));
        }
        reconcile(&store, &owner)?;
        let mut related = list_instances(&store, &owner)?;
        let mut previous = None;
        let mut target = None;
        let declared_canvas_id = match canvas_id {
            Some(canvas_id) => {
                let record = related
                    .iter()
                    .find(|record| record.id() == canvas_id)
                    .ok_or_else(|| {
                        Failure::error("Generated canvas is unavailable in this conversation")
                    })?
                    .clone();
                let declared = text(&record.instance, "canvasId").to_owned();
                if args.get("declaredCanvasId").is_some_and(|d| *d != s(&declared)) {
                    return Err(Failure::error("declaredCanvasId cannot replace saved identity"));
                }
                previous = find_package(&store, &owner, record.extension_key())?;
                if previous.is_none() {
                    return Err(Failure::error("Only generated canvases can be replaced"));
                }
                let current = match (args.get("expectedRevision"), record.canvas.get("revision")) {
                    (Some(expected @ Json::Num(_)), Some(revision)) => {
                        js::strict_eq(expected, revision)
                    }
                    _ => false,
                };
                if !current {
                    return Err(Failure {
                        class: "Error",
                        code: Some(REVISION_CONFLICT_CODE.into()),
                        message: "Publication revision conflict".into(),
                    });
                }
                related.retain(|other| other.extension_key() == record.extension_key());
                target = Some(record);
                declared
            }
            None => {
                related.clear();
                non_blank(args, "declaredCanvasId")
                    .ok_or_else(|| Failure::error("declaredCanvasId is required on create"))?
                    .to_owned()
            }
        };

        let id = previous.as_ref().map(|p| text(p, "id").to_owned()).unwrap_or_else(uuid);
        let candidate =
            stage_generated_package(store.data_dir(), &owner, context, args, &id, &uuid())?;
        let openings = match &target {
            Some(target) => related
                .iter()
                .enumerate()
                .filter(|(_, record)| !record.closed() || record.id() == target.id())
                .map(|(index, record)| {
                    let replaced = input.filter(|_| record.id() == target.id());
                    Opening {
                        canvas_id: text(&record.instance, "canvasId").to_owned(),
                        instance_id: text(&record.instance, "instanceId").to_owned(),
                        input: replaced.or_else(|| record.instance.get("input")).cloned(),
                        title: Some(text(&record.instance, "title").to_owned()),
                        record: Some(index),
                    }
                })
                .collect(),
            None => vec![Opening {
                canvas_id: declared_canvas_id.clone(),
                instance_id: uuid(),
                input: input.cloned(),
                title: None,
                record: None,
            }],
        };
        let mut this = Publication {
            created_canvas_id: target.is_none().then(|| format!("generated-{id}")),
            store,
            owner,
            candidate,
            previous,
            related,
            declared_canvas_id,
            openings,
        };
        // The published canvas opens first, so it is the first record committed.
        if let Some(target) = &target {
            let related = &this.related;
            this.openings.sort_by_key(|o| o.record.map(|i| related[i].id()) != Some(target.id()));
        }
        if let Err(error) = this.write_journal() {
            this.rollback(false, true, true);
            return Err(error);
        }
        Ok(this)
    }

    fn id(&self) -> &str {
        text(&self.candidate, "id")
    }

    fn write_journal(&self) -> Result<(), Failure> {
        let mut journal = Json::Obj(vec![("candidate".into(), publication(&self.candidate))]);
        if let Some(previous) = &self.previous {
            js::set(&mut journal, "previous", publication(previous));
        }
        let records = self.related.iter().map(|record| record.canvas.clone()).collect();
        js::set(&mut journal, "records", Json::Arr(records));
        if let Some(created) = &self.created_canvas_id {
            js::set(&mut journal, "createdCanvasId", s(created));
        }
        let path = journal_path(&self.store, &self.owner, self.id())?;
        fsx::write_file_atomic(&path, journal.stringify().as_bytes())
    }

    /// The staged package.
    pub fn candidate(&self) -> &Json {
        &self.candidate
    }

    /// The committed package being replaced.
    pub fn previous(&self) -> Option<&Json> {
        self.previous.as_ref()
    }

    /// The canvas the published record shows.
    pub fn declared_canvas_id(&self) -> &str {
        &self.declared_canvas_id
    }

    /// Every canvas the candidate has to declare: the published one and
    /// those the saved instances use.
    pub fn required_canvas_ids(&self) -> Vec<String> {
        let mut ids = vec![self.declared_canvas_id.clone()];
        for record in &self.related {
            let id = text(&record.instance, "canvasId");
            if !ids.iter().any(|known| known == id) {
                ids.push(id.to_owned());
            }
        }
        ids
    }

    /// The instances to open on the candidate, the published one first.
    pub fn openings(&self) -> &[Opening] {
        &self.openings
    }

    /// Save the opened instances (`titles` in [`Self::openings`] order) and
    /// commit the candidate. A failure leaves the journal; the caller rolls back.
    pub fn commit(&self, titles: &[String]) -> Result<Committed, Failure> {
        if titles.len() != self.openings.len() {
            return Err(Failure::error("A title is needed for every opened canvas"));
        }
        let mut canvases = Vec::new();
        let reload = Json::Obj(vec![("id".into(), Json::Str(uuid()))]);
        for (opening, title) in self.openings.iter().zip(titles) {
            canvases.push(match opening.record.map(|index| &self.related[index]) {
                Some(record) => {
                    let mut instance = record.instance.clone();
                    js::remove(&mut instance, "closed");
                    if let Some(input) = &opening.input {
                        js::set(&mut instance, "input", input.clone());
                    }
                    js::set(&mut instance, "title", s(title));
                    js::set(&mut instance, "runtimeReload", reload.clone());
                    update_record(&self.store, &self.owner, &record.canvas, &instance)?
                }
                None => self.create_record(opening, title)?,
            });
        }
        // Closed siblings stay closed, but advance their revision to
        // invalidate stale authoring reads.
        for (index, record) in self.related.iter().enumerate() {
            if !self.openings.iter().any(|opening| opening.record == Some(index)) {
                let canvas =
                    update_record(&self.store, &self.owner, &record.canvas, &record.instance)?;
                canvases.push(canvas);
            }
        }
        write_status(&self.store, &self.owner, &self.candidate, "committed")?;
        fsx::unlink(&journal_path(&self.store, &self.owner, self.id())?)?;
        let cleanup_error = prune_revisions(&self.store, &self.owner, &self.candidate).err();
        Ok(Committed { canvases, cleanup_error })
    }

    fn create_record(&self, opening: &Opening, title: &str) -> Result<Json, Failure> {
        let mut instance = Json::Obj(vec![
            ("extensionKey".into(), s(extension_key(&self.candidate))),
            ("canvasId".into(), s(&opening.canvas_id)),
            ("instanceId".into(), s(&opening.instance_id)),
        ]);
        if let Some(input) = &opening.input {
            js::set(&mut instance, "input", input.clone());
        }
        js::set(&mut instance, "title", s(title));
        let mut input = Json::Obj(vec![
            ("workspaceId".into(), s(&self.owner.workspace_id)),
            ("processId".into(), s(&self.owner.process_id)),
            ("title".into(), s(title)),
            ("content".into(), Json::Str(instance.stringify())),
            ("type".into(), s(EXTENSION_CANVAS_TYPE)),
            ("editor".into(), s("ai")),
        ]);
        if let Some(id) = &self.created_canvas_id {
            js::set(&mut input, "id", s(id));
        }
        self.store.create_canvas(&input, &now_iso())
    }

    /// Remove the candidate and go back to the committed package.
    ///
    /// `retired`: the committed extension was already stopped, so its
    /// instances need a reload. `active`: the owner still allows the
    /// publication. `refresh`: and its caller has not cancelled it.
    pub fn rollback(&self, retired: bool, active: bool, refresh: bool) -> RolledBack {
        let mut result = RolledBack::default();
        result.cleanup_error = self.undo(retired, active, refresh, &mut result.canvases).err();
        result
    }

    fn undo(
        &self,
        retired: bool,
        active: bool,
        refresh: bool,
        canvases: &mut Vec<Json>,
    ) -> Result<(), Failure> {
        let (store, owner) = (&self.store, &self.owner);
        let ws = &owner.workspace_id;
        if let Some(created) = &self.created_canvas_id {
            if store.get_canvas(ws, created)?.is_some() {
                store.delete_canvas(ws, created)?;
            }
        }
        let Some(previous) = &self.previous else {
            return remove_package(store, owner, self.id());
        };
        if retired && active && refresh {
            for record in &self.related {
                if let Some(current) = store.get_canvas(ws, record.id())? {
                    canvases.push(mark_reload(
                        store,
                        owner,
                        &current,
                        &record.instance,
                        "Replacement failed. Reload to retry committed source.",
                    )?);
                }
            }
        }
        if active {
            let status = if retired { "failed" } else { text(previous, "status") };
            write_status(store, owner, previous, status)?;
        }
        let root = package_root(store, owner, self.id())?;
        let revision = join(&[&root, "revisions", text(&self.candidate, "revision")]);
        remove_managed_path(store.data_dir(), &revision)?;
        remove_managed_path(store.data_dir(), &join(&[&root, "pending.json"]))
    }
}
