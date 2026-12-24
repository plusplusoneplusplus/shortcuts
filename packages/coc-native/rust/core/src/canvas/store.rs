//! The canvas and artifact record store.
//!
//! Layout, per workspace, under `<dataDir>/repos/<workspaceId>/`:
//! `canvases/` (Kusto and extension runtimes) and `artifacts/` (static
//! types), each holding `<id>/canvas.json` (descriptor), `artifact.md`
//! (content), `versions/<rev>.json` (snapshots) and `comments.json`; locks
//! live in `canvases/.locks/` for both roots. A project can keep its
//! `artifacts/` in another folder ([`super::location`]).
//!
//! A revision commits as one staged unit: snapshot, then artifact, then
//! descriptor (which carries the revision number) are renamed into place.
//! Reads are forgiving: an unreadable artifact falls back to its revision's
//! snapshot. Every skipped file is recorded as a [`Report`] (workspace, id,
//! file role, bare file name, error class and code; never content or paths)
//! for the caller to log.
//!
//! Records cross as JSON values with the TypeScript store's key order.

use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use super::fsx::{self, join, Failure, StagedCommit};
use super::ids::{
    generate_canvas_id, IMAGE_ARTIFACT_MIME_TYPES, MAX_CANVAS_VERSIONS, MAX_IMAGE_VERSIONS,
};
use super::ids::{
    is_artifact_canvas_type, is_canvas_type, is_valid_canvas_id, normalize_canvas_language,
};
use super::js;
use super::location::{self, copy_tree, move_dir, record_ids, Place};
use super::lock::WriteQueue;
use crate::transcripts::json::Json;
use crate::transcripts::turns::{is_js_space, js_trim};

pub const CANVASES_DIR_NAME: &str = "canvases";
pub const ARTIFACTS_DIR_NAME: &str = "artifacts";
pub const DESCRIPTOR_FILE: &str = "canvas.json";
pub const ARTIFACT_FILE: &str = "artifact.md";
pub const VERSIONS_DIR: &str = "versions";
pub const COMMENTS_FILE: &str = "comments.json";
pub const LOCKS_DIR_NAME: &str = ".locks";

/// Bytes read from the start of a snapshot to find its metadata.
const VERSION_HEAD_BYTES: usize = 16 * 1024;
/// Snapshots are written with `content` as the last key, at two-space indent.
const CONTENT_KEY: &str = "\n  \"content\":";

/// One file the store skipped (`reportCanvasCorruption`'s fields).
#[derive(Clone, Debug, PartialEq)]
pub struct Report {
    pub workspace_id: String,
    pub canvas_id: Option<String>,
    pub role: &'static str,
    pub file: Option<String>,
    pub error_class: &'static str,
    pub error_code: Option<String>,
}

/// The outcome of `updateCanvas`.
#[derive(Clone, Debug, PartialEq)]
pub enum UpdateResult {
    Ok(Json),
    NotFound,
    RevisionConflict(Json),
    EditMismatch(String),
}

impl UpdateResult {
    /// `{ ok, ... }` as the TypeScript returned it.
    pub fn to_json(&self) -> Json {
        let s = |v: &str| Json::Str(v.to_owned());
        match self {
            UpdateResult::Ok(canvas) => {
                Json::Obj(vec![("ok".into(), Json::Bool(true)), ("canvas".into(), canvas.clone())])
            }
            UpdateResult::NotFound => {
                Json::Obj(vec![("ok".into(), Json::Bool(false)), ("reason".into(), s("not-found"))])
            }
            UpdateResult::RevisionConflict(current) => Json::Obj(vec![
                ("ok".into(), Json::Bool(false)),
                ("reason".into(), s("revision-conflict")),
                ("currentRevision".into(), current.clone()),
            ]),
            UpdateResult::EditMismatch(error) => Json::Obj(vec![
                ("ok".into(), Json::Bool(false)),
                ("reason".into(), s("edit-mismatch")),
                ("error".into(), s(error)),
            ]),
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Shelf {
    Runtime,
    Artifacts,
}

const SHELVES: [(Shelf, &str); 2] =
    [(Shelf::Runtime, CANVASES_DIR_NAME), (Shelf::Artifacts, ARTIFACTS_DIR_NAME)];

pub struct CanvasStore {
    data_dir: String,
    seq: AtomicU64,
    queue: WriteQueue,
    reports: Mutex<Vec<Report>>,
}

fn is_absent_io(error: &Failure) -> bool {
    error.is_absent()
}

fn type_of(value: &Json) -> Option<&str> {
    js::str_of(js::get(value, "type"))
}

/// `a.updatedAt < b.updatedAt ? 1 : -1`, ties by `seq` descending.
fn compare_newest_first(a: &Json, b: &Json) -> std::cmp::Ordering {
    use std::cmp::Ordering::*;
    let (ua, ub) = (js::get(a, "updatedAt"), js::get(b, "updatedAt"));
    let same = match (ua, ub) {
        (Some(x), Some(y)) => js::strict_eq(x, y),
        (None, None) => true,
        _ => false,
    };
    if !same {
        let less = match (ua, ub) {
            (Some(Json::Str(x)), Some(Json::Str(y))) => {
                x.encode_utf16().collect::<Vec<_>>() < y.encode_utf16().collect::<Vec<_>>()
            }
            (x, y) => js::to_number(x) < js::to_number(y),
        };
        return if less { Greater } else { Less };
    }
    let seq = |v: &Json| match js::get(v, "seq") {
        None | Some(Json::Null) => 0.0,
        other => js::to_number(other),
    };
    let diff = seq(b) - seq(a);
    if diff > 0.0 {
        Greater
    } else if diff < 0.0 {
        Less
    } else {
        Equal
    }
}

/// `${revision}.json` for a revision value.
fn version_file_name(revision: &Json) -> String {
    format!("{}.json", js::to_js_string(revision))
}

/// `/^(\d+)\.json$/`'s number, for a snapshot file name.
fn version_number(name: &str) -> Option<f64> {
    let digits = name.strip_suffix(".json")?;
    (!digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()))
        .then(|| js::string_to_number(digits))
}

fn preview(text: &str) -> String {
    let mut flat = String::new();
    let mut space = false;
    for ch in text.chars() {
        if is_js_space(ch) {
            space = true;
        } else {
            if space {
                flat.push(' ');
                space = false;
            }
            flat.push(ch);
        }
    }
    if space {
        flat.push(' ');
    }
    let flat = js_trim(&flat);
    if js::utf16_len(flat) > 60 {
        format!("\"{}…\"", js::utf16_prefix(flat, 60))
    } else {
        format!("\"{flat}\"")
    }
}

/// `readVersionMeta`: a snapshot's metadata from the head of the file, or a
/// full parse when the file has another shape. Fails like `JSON.parse`.
pub fn read_version_meta(file: &str) -> Result<Json, Failure> {
    let head = fsx::read_head(file, VERSION_HEAD_BYTES)?;
    if let Some(end) = head.find(CONTENT_KEY) {
        // `.replace(/,\s*$/, '')`: a trailing comma and the space after it.
        let meta = &head[..end];
        let trimmed = meta.trim_end_matches(is_js_space);
        let meta = trimmed.strip_suffix(',').unwrap_or(meta);
        if let Some(value) = js::parse(&format!("{meta}\n}}")) {
            return Ok(value);
        }
    }
    let text = fsx::read_text(file)?;
    js::parse(&text).ok_or_else(|| Failure::class("SyntaxError", "Unexpected token in JSON"))
}

impl CanvasStore {
    pub fn new(data_dir: &str) -> Self {
        CanvasStore {
            data_dir: data_dir.to_owned(),
            seq: AtomicU64::new(0),
            queue: WriteQueue::default(),
            reports: Mutex::new(Vec::new()),
        }
    }

    pub fn data_dir(&self) -> &str {
        &self.data_dir
    }

    /// Reports recorded since the last call, oldest first.
    pub fn take_reports(&self) -> Vec<Report> {
        std::mem::take(&mut *self.reports.lock().unwrap_or_else(|e| e.into_inner()))
    }

    fn report(
        &self,
        workspace_id: &str,
        canvas_id: Option<&str>,
        role: &'static str,
        file: Option<&str>,
        error: &Failure,
    ) {
        if is_absent_io(error) {
            return;
        }
        self.reports.lock().unwrap_or_else(|e| e.into_inner()).push(Report {
            workspace_id: workspace_id.to_owned(),
            canvas_id: canvas_id.filter(|c| !c.is_empty()).map(str::to_owned),
            role,
            file: file.map(str::to_owned),
            error_class: error.class,
            error_code: error.code.clone(),
        });
    }

    fn next_seq(&self) -> f64 {
        (self.seq.fetch_add(1, Ordering::SeqCst) + 1) as f64
    }

    // ── Layout ────────────────────────────────────────────────────────────

    fn workspace_root(&self, shelf: Shelf, at: &Place) -> String {
        match shelf {
            Shelf::Runtime => join(&[&self.data_dir, "repos", &at.ws, CANVASES_DIR_NAME]),
            Shelf::Artifacts => at.records.clone(),
        }
    }

    fn locks_dir(&self, ws: &str) -> String {
        join(&[&self.data_dir, "repos", ws, CANVASES_DIR_NAME, LOCKS_DIR_NAME])
    }

    fn canvas_dir(&self, shelf: Shelf, at: &Place, id: &str) -> String {
        join(&[&self.workspace_root(shelf, at), id])
    }

    fn file_path(&self, shelf: Shelf, at: &Place, id: &str, file: &str) -> String {
        join(&[&self.canvas_dir(shelf, at, id), file])
    }

    fn versions_dir(&self, shelf: Shelf, at: &Place, id: &str) -> String {
        self.file_path(shelf, at, id, VERSIONS_DIR)
    }

    /// Where a workspace's records are, for one use of them.
    fn open(&self, ws: &str) -> Result<Place, Failure> {
        location::open(&self.data_dir, ws)
    }

    fn exclusive<T>(&self, ws: &str, id: &str, f: impl FnOnce() -> T) -> T {
        self.queue.run_exclusive(&self.locks_dir(ws), ws, id, f)
    }

    /// True while this store is inside a record's critical section.
    pub fn is_held(&self, ws: &str, id: &str) -> bool {
        self.queue.is_held(ws, id)
    }

    // ── Record repository ─────────────────────────────────────────────────

    fn read_descriptor(&self, shelf: Shelf, at: &Place, id: &str) -> Option<Json> {
        if !is_valid_canvas_id(id) {
            return None;
        }
        let result =
            fsx::read_text(&self.file_path(shelf, at, id, DESCRIPTOR_FILE)).and_then(|raw| {
                let value = js::parse(&raw)
                    .ok_or_else(|| Failure::class("SyntaxError", "Unexpected token in JSON"))?;
                match &value {
                    Json::Null => Err(Failure::class(
                        "TypeError",
                        "Cannot read properties of null (reading 'type')",
                    )),
                    v if type_of(v).is_some_and(is_canvas_type) => Ok(value),
                    _ => Err(Failure::error("Unsupported canvas descriptor type")),
                }
            });
        match result {
            Ok(value) => Some(value),
            Err(error) => {
                self.report(&at.ws, Some(id), "descriptor", Some(DESCRIPTOR_FILE), &error);
                None
            }
        }
    }

    fn read_record(&self, shelf: Shelf, at: &Place, id: &str) -> Option<Json> {
        let mut descriptor = self.read_descriptor(shelf, at, id)?;
        let revision = js::get(&descriptor, "revision").cloned();
        let content = self.read_content(shelf, at, id, revision.as_ref());
        js::set(&mut descriptor, "content", content);
        Some(descriptor)
    }

    fn read_content(&self, shelf: Shelf, at: &Place, id: &str, revision: Option<&Json>) -> Json {
        match fsx::read_text(&self.file_path(shelf, at, id, ARTIFACT_FILE)) {
            Ok(text) => Json::Str(text),
            Err(error) => {
                self.report(&at.ws, Some(id), "artifact", Some(ARTIFACT_FILE), &error);
                let snapshot = match revision {
                    Some(Json::Num(n)) => self.shelf_version(shelf, at, id, *n),
                    _ => None,
                };
                match snapshot.as_ref().and_then(|s| js::get(s, "content")) {
                    None | Some(Json::Null) => Json::Str(String::new()),
                    Some(content) => content.clone(),
                }
            }
        }
    }

    fn list_descriptors(&self, shelf: Shelf, at: &Place, process_id: Option<&str>) -> Vec<Json> {
        let entries = match fsx::read_dir(&self.workspace_root(shelf, at)) {
            Ok(entries) => entries,
            Err(error) => {
                self.report(&at.ws, None, "listing", None, &error);
                return Vec::new();
            }
        };
        let filter = process_id.filter(|p| !p.is_empty());
        let mut descriptors: Vec<Json> = entries
            .iter()
            .filter(|entry| is_valid_canvas_id(entry))
            .filter_map(|entry| self.read_descriptor(shelf, at, entry))
            .filter(|d| filter.is_none_or(|p| js::str_of(js::get(d, "processId")) == Some(p)))
            .collect();
        js::stable_sort(&mut descriptors, &compare_newest_first);
        descriptors
    }

    fn stage_commit(
        &self,
        shelf: Shelf,
        at: &Place,
        record: &Json,
    ) -> Result<StagedCommit, Failure> {
        if shelf == Shelf::Artifacts {
            at.check()?;
        }
        let id = js::str_of(js::get(record, "id")).unwrap_or("");
        let mut descriptor = record.clone();
        let content = js::remove(&mut descriptor, "content").unwrap_or(Json::Null);
        let mut snapshot = Json::Obj(vec![]);
        for (key, value) in [
            ("revision", js::get(record, "revision")),
            ("title", js::get(record, "title")),
            ("editor", js::get(record, "lastEditor")),
            ("updatedAt", js::get(record, "updatedAt")),
            ("content", Some(&content)),
        ] {
            if let Some(value) = value {
                js::set(&mut snapshot, key, value.clone());
            }
        }
        let revision = js::get(record, "revision").cloned().unwrap_or(Json::Null);
        let text = match &content {
            Json::Str(text) => text.clone(),
            _ => {
                return Err(Failure::class(
                    "TypeError",
                    "The \"data\" argument must be of type string or an instance of Buffer, TypedArray, or DataView.",
                ))
            }
        };
        // A staging failure leaves its temps behind, inert, as the TypeScript did.
        let mut staged = StagedCommit::default();
        let versions = self.versions_dir(shelf, at, id);
        staged.stage(
            &join(&[&versions, &version_file_name(&revision)]),
            js::pretty(&snapshot).as_bytes(),
        )?;
        staged.stage(&self.file_path(shelf, at, id, ARTIFACT_FILE), text.as_bytes())?;
        staged.stage(
            &self.file_path(shelf, at, id, DESCRIPTOR_FILE),
            js::pretty(&descriptor).as_bytes(),
        )?;
        Ok(staged)
    }

    fn commit(&self, shelf: Shelf, at: &Place, record: &Json) -> Result<(), Failure> {
        self.stage_commit(shelf, at, record)?.commit_or_rollback()?;
        let id = js::str_of(js::get(record, "id")).unwrap_or("");
        let keep =
            if type_of(record) == Some("image") { MAX_IMAGE_VERSIONS } else { MAX_CANVAS_VERSIONS };
        self.prune_versions(shelf, at, id, js::to_number(js::get(record, "revision")), keep as f64);
        fsx::cleanup_stale_temps(&self.canvas_dir(shelf, at, id), |file, error| {
            self.report(&at.ws, Some(id), "temp-cleanup", Some(file), &error)
        });
        Ok(())
    }

    fn prune_versions(&self, shelf: Shelf, at: &Place, id: &str, revision: f64, keep: f64) {
        let cutoff = revision - keep;
        if cutoff < 1.0 {
            return;
        }
        let dir = self.versions_dir(shelf, at, id);
        let entries = match fsx::read_dir(&dir) {
            Ok(entries) => entries,
            Err(error) => {
                self.report(&at.ws, Some(id), "version-prune", None, &error);
                return;
            }
        };
        for entry in entries {
            // `Number(match[1]) > cutoff` keeps the entry; NaN keeps nothing.
            match version_number(&entry) {
                Some(n) if n > cutoff => continue,
                None => continue,
                Some(_) => {}
            }
            if let Err(error) = fsx::unlink(&join(&[&dir, &entry])) {
                self.report(&at.ws, Some(id), "version-prune", Some(&entry), &error);
            }
        }
    }

    fn shelf_list_versions(&self, shelf: Shelf, at: &Place, id: &str) -> Vec<Json> {
        if !is_valid_canvas_id(id) {
            return Vec::new();
        }
        let dir = self.versions_dir(shelf, at, id);
        let entries = match fsx::read_dir(&dir) {
            Ok(entries) => entries,
            Err(error) => {
                self.report(&at.ws, Some(id), "version", None, &error);
                return Vec::new();
            }
        };
        let mut versions = Vec::new();
        for entry in entries {
            if fsx::is_canvas_temp_name(&entry) || version_number(&entry).is_none() {
                continue;
            }
            match read_version_meta(&join(&[&dir, &entry])) {
                Ok(Json::Null) => self.report(
                    &at.ws,
                    Some(id),
                    "version",
                    Some(&entry),
                    &Failure::class(
                        "TypeError",
                        "Cannot read properties of null (reading 'revision')",
                    ),
                ),
                Ok(raw) => {
                    let mut meta = Json::Obj(vec![]);
                    for key in ["revision", "title", "editor", "updatedAt"] {
                        if let Some(value) = js::get(&raw, key) {
                            js::set(&mut meta, key, value.clone());
                        }
                    }
                    versions.push(meta);
                }
                Err(error) => self.report(&at.ws, Some(id), "version", Some(&entry), &error),
            }
        }
        js::stable_sort(&mut versions, &|a: &Json, b: &Json| {
            let diff =
                js::to_number(js::get(b, "revision")) - js::to_number(js::get(a, "revision"));
            diff.partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal)
        });
        versions
    }

    fn shelf_version(&self, shelf: Shelf, at: &Place, id: &str, revision: f64) -> Option<Json> {
        if !is_valid_canvas_id(id)
            || revision.fract() != 0.0
            || !revision.is_finite()
            || revision < 1.0
        {
            return None;
        }
        let name = version_file_name(&Json::Num(revision));
        let result =
            fsx::read_text(&join(&[&self.versions_dir(shelf, at, id), &name])).and_then(|raw| {
                js::parse(&raw)
                    .ok_or_else(|| Failure::class("SyntaxError", "Unexpected token in JSON"))
            });
        match result {
            Ok(value) => Some(value),
            Err(error) => {
                self.report(&at.ws, Some(id), "version", Some(&name), &error);
                None
            }
        }
    }

    // ── Comments repository ───────────────────────────────────────────────

    fn read_comments_file(&self, shelf: Shelf, at: &Place, id: &str) -> Vec<Json> {
        if !is_valid_canvas_id(id) {
            return Vec::new();
        }
        let parsed =
            fsx::read_text(&self.file_path(shelf, at, id, COMMENTS_FILE)).and_then(|raw| {
                js::parse(&raw)
                    .ok_or_else(|| Failure::class("SyntaxError", "Unexpected token in JSON"))
            });
        let parsed = match parsed {
            Ok(value) => value,
            Err(error) => {
                self.report(&at.ws, Some(id), "comments", Some(COMMENTS_FILE), &error);
                return Vec::new();
            }
        };
        let Json::Arr(entries) = parsed else {
            self.report(
                &at.ws,
                Some(id),
                "comments",
                Some(COMMENTS_FILE),
                &Failure::class("TypeError", "comments.json is not an array"),
            );
            return Vec::new();
        };
        let comments: Vec<Json> =
            entries.iter().filter_map(|entry| to_canvas_comment(id, entry)).collect();
        if comments.len() != entries.len() {
            self.report(
                &at.ws,
                Some(id),
                "comments",
                Some(COMMENTS_FILE),
                &Failure::class("TypeError", "comments.json contains malformed entries"),
            );
        }
        comments
    }

    fn write_comments_file(
        &self,
        shelf: Shelf,
        at: &Place,
        id: &str,
        comments: &Json,
    ) -> Result<(), Failure> {
        let mut staged = StagedCommit::default();
        staged.stage(
            &self.file_path(shelf, at, id, COMMENTS_FILE),
            js::pretty(comments).as_bytes(),
        )?;
        staged.commit_or_rollback()
    }

    // ── Store ─────────────────────────────────────────────────────────────

    /// The root an existing record lives in; `canvases/` when neither has it.
    /// Fails when it may be in an artifacts folder that is not there now.
    fn shelf_of(&self, at: &Place, id: &str) -> Result<Shelf, Failure> {
        self.move_legacy_artifact(at, id);
        if !is_valid_canvas_id(id) {
            return Ok(Shelf::Runtime);
        }
        let holds = |shelf| fsx::exists(&self.file_path(shelf, at, id, DESCRIPTOR_FILE));
        if at.missing.is_none() && holds(Shelf::Artifacts) {
            return Ok(Shelf::Artifacts);
        }
        if !holds(Shelf::Runtime) {
            at.check()?;
        }
        Ok(Shelf::Runtime)
    }

    /// Move a static record written under `canvases/` before the split into
    /// `artifacts/`. Best-effort; a failed move is retried on the next access.
    fn move_legacy_artifact(&self, at: &Place, id: &str) {
        if !is_valid_canvas_id(id) {
            return;
        }
        let legacy = self.file_path(Shelf::Runtime, at, id, DESCRIPTOR_FILE);
        if !fsx::exists(&legacy) {
            return;
        }
        self.exclusive(&at.ws, id, || {
            let result = (|| {
                let raw = fsx::read_text(&legacy)?;
                let value = js::parse(&raw)
                    .ok_or_else(|| Failure::class("SyntaxError", "Unexpected token in JSON"))?;
                if !type_of(&value).is_some_and(is_artifact_canvas_type) {
                    return Ok(());
                }
                at.check()?;
                let target = self.canvas_dir(Shelf::Artifacts, at, id);
                if fsx::exists(&target) {
                    return Err(Failure::error("An artifact with this id already exists"));
                }
                fsx::mkdir_p(&self.workspace_root(Shelf::Artifacts, at))?;
                move_dir(&self.canvas_dir(Shelf::Runtime, at, id), &target)
            })();
            if let Err(error) = result {
                self.report(&at.ws, Some(id), "artifact-move", None, &error);
            }
        });
    }

    /// `createCanvas`: the new record, or the error the TypeScript threw.
    /// `now` is the caller's `new Date().toISOString()`.
    pub fn create_canvas(&self, input: &Json, now: &str) -> Result<Json, Failure> {
        let id = match js::get(input, "id") {
            None | Some(Json::Null) => match js::get(input, "title") {
                Some(Json::Str(title)) => generate_canvas_id(title),
                _ => {
                    return Err(Failure::class("TypeError", "title.toLowerCase is not a function"))
                }
            },
            Some(Json::Str(id)) => id.clone(),
            Some(_) => return Err(Failure::error("Invalid canvas ID")),
        };
        if !is_valid_canvas_id(&id) {
            return Err(Failure::error("Invalid canvas ID"));
        }
        let now = now.to_owned();
        let kind = match js::get(input, "type") {
            Some(Json::Str(t)) if is_canvas_type(t) => t.clone(),
            _ => "markdown".to_owned(),
        };
        let language = if kind == "code" {
            js::str_of(js::get(input, "language")).and_then(normalize_canvas_language)
        } else {
            None
        };
        let mime_type = if kind == "image" { js::get(input, "mimeType").cloned() } else { None };
        if kind == "image" {
            let accepted = match &mime_type {
                Some(Json::Str(m)) => IMAGE_ARTIFACT_MIME_TYPES.iter().any(|(_, v)| v == m),
                _ => false,
            };
            if !accepted {
                return Err(Failure::error("Unsupported image type"));
            }
        }
        let ws = js::get(input, "workspaceId").cloned().unwrap_or(Json::Null);
        let mut record = Json::Obj(vec![
            ("id".into(), Json::Str(id.clone())),
            ("workspaceId".into(), ws.clone()),
            ("title".into(), js::get(input, "title").cloned().unwrap_or(Json::Null)),
            ("type".into(), Json::Str(kind.clone())),
        ]);
        if let Some(language) = language {
            js::set(&mut record, "language", Json::Str(language));
        }
        if let Some(mime) = mime_type.filter(|m| js::truthy(Some(m))) {
            js::set(&mut record, "mimeType", mime);
        }
        if let Some(Json::Str(purpose)) = js::get(input, "purpose") {
            let trimmed = js_trim(purpose);
            if !trimmed.is_empty() {
                js::set(&mut record, "purpose", Json::Str(trimmed.to_owned()));
            }
        }
        js::set(&mut record, "revision", Json::Num(1.0));
        js::set(&mut record, "createdAt", Json::Str(now.clone()));
        js::set(&mut record, "updatedAt", Json::Str(now));
        js::set(&mut record, "seq", Json::Num(self.next_seq()));
        if let Some(process) = js::get(input, "processId").filter(|p| js::truthy(Some(p))) {
            js::set(&mut record, "processId", process.clone());
        }
        let editor = match js::get(input, "editor") {
            None | Some(Json::Null) => Json::Str("ai".into()),
            Some(editor) => editor.clone(),
        };
        js::set(&mut record, "lastEditor", editor);
        js::set(&mut record, "content", js::get(input, "content").cloned().unwrap_or(Json::Null));

        let ws = js::to_js_string(&ws);
        let at = self.open(&ws)?;
        self.exclusive(&ws, &id, || {
            if self.read_descriptor(Shelf::Runtime, &at, &id).is_some()
                || self.read_descriptor(Shelf::Artifacts, &at, &id).is_some()
            {
                return Err(Failure::error("Canvas already exists"));
            }
            let shelf =
                if is_artifact_canvas_type(&kind) { Shelf::Artifacts } else { Shelf::Runtime };
            self.commit(shelf, &at, &record)
        })?;
        Ok(record)
    }

    /// Remove a raw `extension` record (a retired type); failures are
    /// reported and retried on the next read.
    pub fn retire_unsupported_canvas(&self, ws: &str, id: &str) -> Result<(), Failure> {
        self.retire(&self.open(ws)?, id);
        Ok(())
    }

    fn retire(&self, at: &Place, id: &str) {
        if !is_valid_canvas_id(id) {
            return;
        }
        self.exclusive(&at.ws, id, || {
            let descriptor = self.file_path(Shelf::Runtime, at, id, DESCRIPTOR_FILE);
            let result = (|| {
                fsx::assert_managed_path(&self.data_dir, &descriptor)?;
                let raw = fsx::read_text(&descriptor)?;
                let value = js::parse(&raw)
                    .ok_or_else(|| Failure::class("SyntaxError", "Unexpected token in JSON"))?;
                if type_of(&value) == Some("extension") {
                    fsx::remove_managed_path(
                        &self.data_dir,
                        &self.canvas_dir(Shelf::Runtime, at, id),
                    )?;
                }
                Ok(())
            })();
            if let Err(error) = result {
                self.report(&at.ws, Some(id), "retirement", None, &error);
            }
        });
    }

    pub fn get_canvas(&self, ws: &str, id: &str) -> Result<Option<Json>, Failure> {
        self.read(&self.open(ws)?, id)
    }

    fn read(&self, at: &Place, id: &str) -> Result<Option<Json>, Failure> {
        self.retire(at, id);
        let shelf = self.shelf_of(at, id)?;
        Ok(self.read_record(shelf, at, id))
    }

    fn repair(&self, at: &Place) {
        match fsx::read_dir(&self.workspace_root(Shelf::Runtime, at)) {
            Ok(entries) => {
                for id in entries {
                    self.retire(at, &id);
                    self.move_legacy_artifact(at, &id);
                }
            }
            Err(error) => self.report(&at.ws, None, "listing", None, &error),
        }
    }

    /// Canvas and artifact descriptors (no content), newest first.
    pub fn list_canvases(&self, ws: &str, process_id: Option<&str>) -> Result<Vec<Json>, Failure> {
        let at = self.open(ws)?;
        self.repair(&at);
        self.merged(&at, process_id)
    }

    /// Descriptors of the canvases that run something (Kusto, extensions),
    /// newest first. They never leave the data directory.
    pub fn list_runtimes(&self, ws: &str, process_id: Option<&str>) -> Result<Vec<Json>, Failure> {
        let at = self.open(ws)?;
        self.repair(&at);
        Ok(self.list_descriptors(Shelf::Runtime, &at, process_id))
    }

    fn merged(&self, at: &Place, process_id: Option<&str>) -> Result<Vec<Json>, Failure> {
        at.check()?;
        let mut all = self.list_descriptors(Shelf::Runtime, at, process_id);
        all.extend(self.list_descriptors(Shelf::Artifacts, at, process_id));
        js::stable_sort(&mut all, &compare_newest_first);
        Ok(all)
    }

    /// Artifact descriptors only, newest first, after the legacy repairs.
    pub fn list_artifacts(&self, ws: &str, process_id: Option<&str>) -> Result<Vec<Json>, Failure> {
        let mut found = self.list_canvases(ws, process_id)?;
        found.retain(|d| type_of(d).is_some_and(is_artifact_canvas_type));
        Ok(found)
    }

    /// Artifact descriptors without the legacy repairs (the async listing).
    pub fn list_artifacts_unrepaired(
        &self,
        ws: &str,
        process_id: Option<&str>,
    ) -> Result<Vec<Json>, Failure> {
        let mut found = self.merged(&self.open(ws)?, process_id)?;
        found.retain(|d| type_of(d).is_some_and(is_artifact_canvas_type));
        Ok(found)
    }

    /// The workspaces holding a record with this id. When none has it but it
    /// may be in an artifacts folder that is not there now, fails.
    pub fn find_workspace_ids(&self, id: &str) -> Result<Vec<String>, Failure> {
        if !is_valid_canvas_id(id) {
            return Ok(Vec::new());
        }
        let Ok(workspaces) = fsx::read_dir(&join(&[&self.data_dir, "repos"])) else {
            return Ok(Vec::new());
        };
        let (mut found, mut unread) = (Vec::new(), None);
        for ws in workspaces {
            let at = match self.open(&ws) {
                Ok(at) => at,
                Err(error) => {
                    unread.get_or_insert(error);
                    continue;
                }
            };
            let holds = |shelf| fsx::exists(&self.file_path(shelf, &at, id, DESCRIPTOR_FILE));
            if (at.missing.is_none() && holds(Shelf::Artifacts)) || holds(Shelf::Runtime) {
                found.push(ws);
            } else if let Some(error) = at.missing {
                unread.get_or_insert(error);
            }
        }
        match unread {
            Some(error) if found.is_empty() => Err(error),
            _ => Ok(found),
        }
    }

    /// Move every record the given chats own to another workspace.
    pub fn move_process_records(
        &self,
        from: &str,
        to: &str,
        process_ids: &HashSet<String>,
    ) -> Result<u32, Failure> {
        if process_ids.is_empty() || from == to {
            return Ok(0);
        }
        let (source, dest) = (self.open(from)?, self.open(to)?);
        source.check()?;
        dest.check()?;
        let mut moved = 0;
        for shelf in [Shelf::Runtime, Shelf::Artifacts] {
            for descriptor in self.list_descriptors(shelf, &source, None) {
                match js::get(&descriptor, "processId") {
                    Some(Json::Str(p)) if !p.is_empty() && process_ids.contains(p) => {}
                    _ => continue,
                }
                let id = js::str_of(js::get(&descriptor, "id")).unwrap_or("").to_owned();
                let target = self.canvas_dir(shelf, &dest, &id);
                self.exclusive(from, &id, || {
                    if fsx::exists(&target) {
                        return Ok(());
                    }
                    fsx::mkdir_p(&self.workspace_root(shelf, &dest))?;
                    move_dir(&self.canvas_dir(shelf, &source, &id), &target)?;
                    let mut moved_descriptor = descriptor.clone();
                    js::set(&mut moved_descriptor, "workspaceId", Json::Str(to.to_owned()));
                    fsx::write_file_atomic(
                        &self.file_path(shelf, &dest, &id, DESCRIPTOR_FILE),
                        js::pretty(&moved_descriptor).as_bytes(),
                    )?;
                    moved += 1;
                    Ok(())
                })?;
            }
        }
        Ok(moved)
    }

    /// Copies every record of a workspace to the new folder `into`, for
    /// [`CanvasStore::unpack_records`] on another computer.
    pub fn pack_records(&self, ws: &str, into: &str) -> Result<(), Failure> {
        let at = self.open(ws)?;
        at.check()?;
        for (shelf, name) in SHELVES {
            for id in record_ids(&self.workspace_root(shelf, &at))? {
                let (from, to) = (self.canvas_dir(shelf, &at, &id), join(&[into, name, &id]));
                self.exclusive(ws, &id, || copy_tree(&from, &to))?;
            }
        }
        Ok(())
    }

    /// Fails when records could not be put in the workspace now.
    pub fn check_place(&self, ws: &str) -> Result<(), Failure> {
        self.open(ws)?.check()
    }

    /// Moves the records that [`CanvasStore::pack_records`] copied to `from`
    /// into a workspace. Can be repeated. A copy that their chats left in
    /// another sandbox here, when they moved away earlier, goes.
    pub fn unpack_records(&self, from: &str, ws: &str) -> Result<(), Failure> {
        let at = self.open(ws)?;
        at.check()?;
        for (shelf, name) in SHELVES {
            let packed = join(&[from, name]);
            for id in record_ids(&packed)? {
                let source = join(&[&packed, &id]);
                let descriptor = join(&[&source, DESCRIPTOR_FILE]);
                if let Some(mut value) = js::parse(&fsx::read_text(&descriptor)?) {
                    let chat = js::get(&value, "processId").cloned();
                    self.delete_left_behind(&id, ws, chat.as_ref())?;
                    js::set(&mut value, "workspaceId", Json::Str(ws.to_owned()));
                    fsx::write_file_atomic(&descriptor, js::pretty(&value).as_bytes())?;
                }
                let target = self.canvas_dir(shelf, &at, &id);
                fsx::mkdir_p(&self.workspace_root(shelf, &at))?;
                self.exclusive(ws, &id, || {
                    let root = if shelf == Shelf::Artifacts { &at.root } else { &self.data_dir };
                    fsx::remove_managed_path(root, &target)?;
                    move_dir(&source, &target)
                })?;
            }
        }
        Ok(())
    }

    /// Deletes the record in the other sandboxes where the same chat has it.
    fn delete_left_behind(&self, id: &str, ws: &str, chat: Option<&Json>) -> Result<(), Failure> {
        // An error says that a folder is away: what is in it stays.
        for other in self.find_workspace_ids(id).unwrap_or_default() {
            if other == ws || !other.starts_with("sandbox-") {
                continue;
            }
            let at = self.open(&other)?;
            let same = |shelf| {
                self.read_descriptor(shelf, &at, id)
                    .is_some_and(|known| chat.is_some() && js::get(&known, "processId") == chat)
            };
            if SHELVES.iter().any(|(shelf, _)| same(*shelf)) {
                drop(at);
                self.delete_canvas(&other, id)?;
            }
        }
        Ok(())
    }

    /// Remove a record with its versions, comments and files.
    pub fn delete_canvas(&self, ws: &str, id: &str) -> Result<(), Failure> {
        if !is_valid_canvas_id(id) {
            return Err(Failure::error("Invalid canvas ID"));
        }
        let at = self.open(ws)?;
        let shelf = self.shelf_of(&at, id)?;
        let dir = self.canvas_dir(shelf, &at, id);
        let root = if shelf == Shelf::Artifacts { &at.root } else { &self.data_dir };
        self.exclusive(ws, id, || fsx::remove_managed_path(root, &dir))
    }

    /// Apply an update; the revision check and the write share one section.
    /// `now` is the caller's `new Date().toISOString()`.
    pub fn update_canvas(
        &self,
        ws: &str,
        id: &str,
        input: &Json,
        now: &str,
    ) -> Result<UpdateResult, Failure> {
        if !is_valid_canvas_id(id) {
            return Ok(UpdateResult::NotFound);
        }
        let at = self.open(ws)?;
        let shelf = self.shelf_of(&at, id)?;
        self.exclusive(ws, id, || {
            let Some(existing) = self.read_record(shelf, &at, id) else {
                return Ok(UpdateResult::NotFound);
            };
            let current = js::get(&existing, "revision").cloned().unwrap_or(Json::Null);
            if let Some(expected) = js::get(input, "expectedRevision") {
                let equal =
                    js::get(&existing, "revision").is_some_and(|r| js::strict_eq(expected, r));
                if !equal {
                    return Ok(UpdateResult::RevisionConflict(current));
                }
            }
            let mut content = js::get(&existing, "content").cloned().unwrap_or(Json::Null);
            let edits = js::get(input, "edits").and_then(Json::as_array).filter(|e| !e.is_empty());
            if let Some(edits) = edits {
                let mut text = match &content {
                    Json::Str(text) => text.clone(),
                    other => js::to_js_string(other),
                };
                for edit in edits {
                    let (Some(Json::Str(old)), Some(Json::Str(new))) =
                        (js::get(edit, "oldText"), js::get(edit, "newText"))
                    else {
                        return Ok(UpdateResult::EditMismatch(
                            "Each edit needs a non-empty oldText and a newText string".into(),
                        ));
                    };
                    if old.is_empty() {
                        return Ok(UpdateResult::EditMismatch(
                            "Each edit needs a non-empty oldText and a newText string".into(),
                        ));
                    }
                    let Some(first) = text.find(old.as_str()) else {
                        return Ok(UpdateResult::EditMismatch(format!(
                            "oldText not found in canvas: {}",
                            preview(old)
                        )));
                    };
                    let step = text[first..].chars().next().map_or(1, char::len_utf8);
                    if text[first + step..].contains(old.as_str()) {
                        return Ok(UpdateResult::EditMismatch(format!(
                            "oldText matches more than once — include more surrounding context: {}",
                            preview(old)
                        )));
                    }
                    text = format!("{}{}{}", &text[..first], new, &text[first + old.len()..]);
                }
                content = Json::Str(text);
            } else if let Some(replacement) = js::get(input, "content") {
                content = replacement.clone();
            } else if js::get(input, "title").is_none() {
                return Ok(UpdateResult::EditMismatch(
                    "Provide edits, content, or a title to update".into(),
                ));
            }
            let mut updated = existing.clone();
            let title = match js::get(input, "title") {
                None | Some(Json::Null) => {
                    js::get(&existing, "title").cloned().unwrap_or(Json::Null)
                }
                Some(title) => title.clone(),
            };
            js::set(&mut updated, "title", title);
            js::set(&mut updated, "content", content);
            js::set(&mut updated, "revision", js::plus_one(js::get(&existing, "revision")));
            js::set(&mut updated, "updatedAt", Json::Str(now.to_owned()));
            js::set(&mut updated, "seq", Json::Num(self.next_seq()));
            js::set(
                &mut updated,
                "lastEditor",
                js::get(input, "editor").cloned().unwrap_or(Json::Null),
            );
            self.commit(shelf, &at, &updated)?;
            Ok(UpdateResult::Ok(updated))
        })
    }

    /// Snapshot metadata, newest first (none for an extension runtime).
    pub fn list_versions(&self, ws: &str, id: &str) -> Result<Vec<Json>, Failure> {
        let at = self.open(ws)?;
        if self.read(&at, id)?.as_ref().and_then(type_of) == Some("copilot-extension") {
            return Ok(Vec::new());
        }
        Ok(self.shelf_list_versions(self.shelf_of(&at, id)?, &at, id))
    }

    /// One full snapshot, or `None`.
    pub fn get_version(&self, ws: &str, id: &str, revision: f64) -> Result<Option<Json>, Failure> {
        let at = self.open(ws)?;
        if self.read(&at, id)?.as_ref().and_then(type_of) == Some("copilot-extension") {
            return Ok(None);
        }
        Ok(self.shelf_version(self.shelf_of(&at, id)?, &at, id, revision))
    }

    /// Comments on a record, or `None` when the record does not exist.
    pub fn read_comments(&self, ws: &str, id: &str) -> Result<Option<Vec<Json>>, Failure> {
        if !is_valid_canvas_id(id) {
            return Ok(None);
        }
        let at = self.open(ws)?;
        let shelf = self.shelf_of(&at, id)?;
        let known = self.read_descriptor(shelf, &at, id).is_some();
        Ok(known.then(|| self.read_comments_file(shelf, &at, id)))
    }

    /// Read, change and write a record's comments under its lock. `change`
    /// answers `None` for "no change". `Ok(false)` when the record is missing.
    pub fn update_comments<E: From<Failure>>(
        &self,
        ws: &str,
        id: &str,
        change: impl FnOnce(Vec<Json>) -> Result<Option<Json>, E>,
    ) -> Result<bool, E> {
        if !is_valid_canvas_id(id) {
            return Ok(false);
        }
        let at = self.open(ws)?;
        let shelf = self.shelf_of(&at, id)?;
        self.exclusive(ws, id, || {
            if self.read_descriptor(shelf, &at, id).is_none() {
                return Ok(false);
            }
            if let Some(next) = change(self.read_comments_file(shelf, &at, id))? {
                self.write_comments_file(shelf, &at, id, &next)?;
            }
            Ok(true)
        })
    }
}

const COMMENT_STATUSES: [&str; 3] = ["open", "sent", "resolved"];

fn is_uuid(id: &str) -> bool {
    let b = id.as_bytes();
    b.len() == 36
        && b.iter().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => *c == b'-',
            _ => c.is_ascii_digit() || (b'a'..=b'f').contains(c),
        })
}

/// A stable UUID for a comment id from before the shared comment model.
fn uuid_for(canvas_id: &str, legacy: &str) -> String {
    use sha2::{Digest, Sha256};
    let h = format!("{:x}", Sha256::digest(format!("{canvas_id}:{legacy}").as_bytes()));
    format!("{}-{}-4{}-8{}-{}", &h[..8], &h[8..12], &h[13..16], &h[17..20], &h[20..32])
}

/// A stored comment in the shared shape, or `None` when malformed.
fn to_canvas_comment(canvas_id: &str, value: &Json) -> Option<Json> {
    if !value.is_object() {
        return None;
    }
    let pick = |a: &str, b: &str| match js::get(value, a) {
        None | Some(Json::Null) => js::get(value, b),
        some => some,
    };
    let Some(Json::Str(id)) = js::get(value, "id") else { return None };
    let Some(Json::Str(selected)) = pick("selectedText", "anchorText") else { return None };
    let Some(Json::Str(body)) = pick("comment", "body") else { return None };
    match js::get(value, "status") {
        Some(Json::Str(status)) if COMMENT_STATUSES.contains(&status.as_str()) => {}
        _ => return None,
    }
    let mut out = value.clone();
    js::remove(&mut out, "anchorText");
    js::remove(&mut out, "body");
    let id = if is_uuid(id) { id.clone() } else { uuid_for(canvas_id, id) };
    js::set(&mut out, "id", Json::Str(id));
    js::set(&mut out, "selectedText", Json::Str(selected.clone()));
    js::set(&mut out, "comment", Json::Str(body.clone()));
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn previews_flatten_whitespace_and_cut_at_sixty_units() {
        assert_eq!(preview("  a \n\t b  "), "\"a b\"");
        assert_eq!(preview(&"x".repeat(61)), format!("\"{}…\"", "x".repeat(60)));
    }

    #[test]
    fn legacy_comment_ids_map_to_stable_uuids() {
        let id = uuid_for("doc", "abcdef012345");
        assert!(is_uuid(&id));
        assert_eq!(id, uuid_for("doc", "abcdef012345"));
    }
}
