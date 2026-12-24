//! coc's `importData` (`server/storage/data-importer.ts`): an export put back
//! into a data directory and its chat database.
//!
//! A replace import comes after a wipe (`wipe_plan`), which is the caller's to
//! run; a merge import adds what is missing and keeps what is there. What
//! can't be put back is reported and the rest carried on.

use std::collections::HashSet;

use crate::preferences::{
    apply_repo_preferences_patch, update_repo_preferences, validate_per_repo_preferences,
    ToolPolicy, Val,
};
use crate::repo_groups::values::date_parse;
use crate::schedules::{iso_from_ms, yaml_store};
use crate::settings_files;
use crate::sqlite::process_reads::ProcessFilter;
use crate::sqlite::{self, Database, Parameters, Value};
use crate::store::{process, process_ops, schedule_run, workspace};
use crate::transcripts::json::Json;
use base64::{engine::general_purpose::STANDARD, Engine};

use super::export::{read_schedule, schedule_files};
use super::fs::{read_json, ReadJson};
use super::json::{JsJson, ObjectBuilder};
use super::layout::PREFERENCES_FILE_NAME;
use super::restore::{self, repo_path, Restored};
use super::{Message, Thrown};
use crate::forge_skills::node_path::join;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    /// Put everything back, over what is there.
    Replace,
    /// Add only what is missing.
    Merge,
}

/// What an import put back.
#[derive(Debug, Default)]
pub struct Imported {
    processes: u32,
    workspaces: u32,
    queue_files: u32,
    blob_files: u32,
    schedule_files: u32,
    repo_preference_files: u32,
    dropped_canvas_records: usize,
    pub errors: Vec<String>,
    /// The chats that were added.
    pub chat_ids: Vec<String>,
    /// The repos whose preferences were written.
    pub preference_repo_ids: Vec<String>,
}

impl Imported {
    /// coc's `ImportResult` as JSON text.
    pub fn json(&self) -> String {
        let number = |n: u32| Some(JsJson::Num(f64::from(n)));
        let dropped = self.dropped_canvas_records;
        ObjectBuilder::new()
            .set("importedProcesses", number(self.processes))
            .set("importedWorkspaces", number(self.workspaces))
            .set("importedQueueFiles", number(self.queue_files))
            .set("importedBlobFiles", number(self.blob_files))
            .set("importedScheduleFiles", number(self.schedule_files))
            .set("importedRepoPreferenceFiles", number(self.repo_preference_files))
            .set(
                "errors",
                Some(JsJson::Arr(self.errors.iter().map(|e| JsJson::string(e)).collect())),
            )
            .set("droppedCanvasRecords", (dropped > 0).then_some(JsJson::Num(dropped as f64)))
            .build()
            .stringify()
    }

    fn restored(&mut self, restored: Restored) -> u32 {
        self.errors.extend(restored.errors.into_iter().map(Message::into_text));
        restored.written
    }
}

/// Put `payload`, which `validate_export_payload` accepted, into `data_dir`
/// and its chat `database`. `saved_at` (an ISO time) stamps the queue files.
pub fn restore(
    database: &Database,
    data_dir: &str,
    payload: &JsJson,
    mode: Mode,
    saved_at: &str,
    imported: &mut Imported,
) -> Result<(), String> {
    let thrown = |thrown: Thrown| thrown.message;
    add_processes(database, items(payload, "processes"), mode, imported)?;
    add_attachment_files(database, items(payload, "attachmentFiles"), imported);
    add_workspaces(database, items(payload, "workspaces"), mode, imported)?;
    let (queues, blobs) = (items(payload, "queueHistory"), items(payload, "imageBlobs"));
    let (queues, blobs) = match mode {
        Mode::Replace => (
            restore::write_queues(data_dir, queues, saved_at).map_err(thrown)?,
            restore::write_blobs(data_dir, blobs),
        ),
        Mode::Merge => (
            restore::merge_queues(data_dir, queues, saved_at).map_err(thrown)?,
            restore::merge_blobs(data_dir, blobs),
        ),
    };
    imported.queue_files = imported.restored(queues);
    imported.blob_files = imported.restored(blobs.map_err(thrown)?);
    write_repo_preferences(data_dir, items(payload, "repoPreferences"), mode, imported);
    write_global_preferences(data_dir, payload, mode, imported);
    write_schedules(database, data_dir, items(payload, "scheduleHistory"), mode, imported);
    // Canvas records of retired kinds are dropped, never brought back.
    let retired = |record: &&JsJson| {
        let kind = record.get("type").map(JsJson::to_js_string);
        matches!(kind.as_deref(), Some("extension" | "copilot-extension"))
    };
    imported.dropped_canvas_records = items(payload, "canvases").iter().filter(retired).count();
    Ok(())
}

fn add_attachment_files(database: &Database, files: &[JsJson], imported: &mut Imported) {
    let added: HashSet<&str> = imported.chat_ids.iter().map(String::as_str).collect();
    for file in files {
        let process = file.get("processId").map(JsJson::to_js_string).unwrap_or_default();
        if !added.contains(process.as_str()) {
            continue;
        }
        let number = |name| match file.get(name) {
            Some(JsJson::Num(n))
                if n.is_finite() && *n >= 0.0 && *n <= i32::MAX as f64 && n.fract() == 0.0 =>
            {
                Some(*n as i64)
            }
            _ => None,
        };
        let data = match file.get("data") {
            Some(JsJson::Str(data))
                if data.len() <= (crate::attachments::MAX_ATTACHMENT_BYTES + 2) / 3 * 4 =>
            {
                STANDARD
                    .decode(String::from_utf16_lossy(data))
                    .ok()
                    .filter(|data| data.len() <= crate::attachments::MAX_ATTACHMENT_BYTES)
            }
            _ => None,
        };
        let result = match (number("turnIndex"), number("fileIndex"), data) {
            (Some(turn), Some(index), Some(data)) => database.prepare(
                "INSERT INTO conversation_file_data (process_id, turn_index, file_index, data) VALUES (?, ?, ?, ?)",
            ).run(&Parameters::Positional(vec![
                Value::Text(process.clone()), Value::Integer(turn), Value::Integer(index), Value::Blob(data),
            ])).map(|_| ()).map_err(|error| describe(&error)),
            _ => Err("invalid attachment record".to_owned()),
        };
        if let Err(error) = result {
            imported.errors.push(format!("Failed to restore attachment for {process}: {error}"));
        }
    }
}

fn items<'a>(payload: &'a JsJson, key: &str) -> &'a [JsJson] {
    payload.get(key).and_then(JsJson::as_array).unwrap_or_default()
}

/// `` `${value.id}` ``.
fn id_text(value: &JsJson) -> String {
    value.get("id").map_or_else(|| "undefined".to_owned(), JsJson::to_js_string)
}

/// A database error as Node reports it.
fn describe(error: &sqlite::Error) -> String {
    match error.extended_code() {
        Some(code) => format!("[sqlite:{code}] {error}"),
        None => error.to_string(),
    }
}

fn add_processes(
    database: &Database,
    processes: &[JsJson],
    mode: Mode,
    imported: &mut Imported,
) -> Result<(), String> {
    let known: HashSet<String> = match mode {
        Mode::Replace => HashSet::new(),
        Mode::Merge => process::get_process_ids(database, &ProcessFilter::default())
            .map_err(|error| error.to_string())?
            .into_iter()
            .collect(),
    };
    for process in processes {
        let id = id_text(process);
        if known.contains(&id) {
            continue;
        }
        match add_process(database, process) {
            Ok(()) => {
                imported.processes += 1;
                imported.chat_ids.push(id);
            }
            Err(why) => imported.errors.push(format!("Failed to add process {id}: {why}")),
        }
    }
    Ok(())
}

fn add_process(database: &Database, process: &JsJson) -> Result<(), String> {
    let turns = match process.get("conversationTurns") {
        None | Some(JsJson::Null) => "[]".to_owned(),
        Some(turns @ JsJson::Arr(_)) => turns.stringify(),
        Some(_) => return Err("conversationTurns is not a list".to_owned()),
    };
    let JsJson::Obj(fields) = process else {
        return Err("it is not an object".to_owned());
    };
    let is = |key: &[u16], name: &str| key.iter().copied().eq(name.encode_utf16());
    let fields = fields.iter().filter(|(key, _)| !is(key, "conversationTurns"));
    let fields = fields.map(|(key, value)| {
        let time = is(key, "startTime") || is(key, "endTime");
        (key.clone(), if time { as_time(value) } else { value.clone() })
    });
    let row = JsJson::Obj(fields.collect()).stringify();
    process_ops::insert_process_json(database, &row, &turns).map_err(|error| describe(&error))
}

/// `new Date(text)` as JSON; anything but a text stays as it is.
fn as_time(value: &JsJson) -> JsJson {
    match value {
        JsJson::Str(text) => iso_from_ms(date_parse(&String::from_utf16_lossy(text)))
            .map_or(JsJson::Null, |iso| JsJson::string(&iso)),
        other => other.clone(),
    }
}

fn add_workspaces(
    database: &Database,
    workspaces: &[JsJson],
    mode: Mode,
    imported: &mut Imported,
) -> Result<(), String> {
    let known: HashSet<String> = match mode {
        Mode::Replace => HashSet::new(),
        Mode::Merge => workspace::get_workspace_rows(database)
            .map_err(|error| error.to_string())?
            .iter()
            .filter_map(|row| match row.get("id") {
                Some(sqlite::Value::Text(id)) => Some(id.clone()),
                _ => None,
            })
            .collect(),
    };
    for workspace in workspaces {
        let id = id_text(workspace);
        if known.contains(&id) {
            continue;
        }
        match process_ops::register_workspace_json(database, &workspace.stringify()) {
            Ok(()) => imported.workspaces += 1,
            Err(error) => {
                imported.errors.push(format!("Failed to add workspace {id}: {}", describe(&error)))
            }
        }
    }
    Ok(())
}

/// A repo entry's `repoId`, when it has one.
fn repo_id(snapshot: &JsJson) -> Option<&JsJson> {
    snapshot.get("repoId").filter(|id| id.truthy())
}

fn write_repo_preferences(
    data_dir: &str,
    snapshots: &[JsJson],
    mode: Mode,
    imported: &mut Imported,
) {
    let policy = ToolPolicy::current();
    for snapshot in snapshots {
        let Some(id) = repo_id(snapshot) else { continue };
        let given = snapshot.get("preferences").and_then(|p| Val::parse(&p.stringify()));
        let given = given.unwrap_or(Val::Undef);
        let written = repo_path(data_dir, id, PREFERENCES_FILE_NAME).and_then(|file| {
            update_repo_preferences(&file, &policy, |preferences| {
                *preferences = match mode {
                    Mode::Replace => validate_per_repo_preferences(&given, &policy),
                    Mode::Merge => {
                        apply_repo_preferences_patch(Some(preferences), &given, &policy).preferences
                    }
                };
            })
        });
        let id = id.to_js_string();
        match written {
            Ok(()) => {
                imported.repo_preference_files += 1;
                imported.preference_repo_ids.push(id);
            }
            Err(why) => {
                let verb = if mode == Mode::Replace { "write" } else { "merge" };
                imported.errors.push(format!("Failed to {verb} repo preferences for {id}: {why}"));
            }
        }
    }
}

/// The `global` block goes back as it is, keys this version does not know
/// included.
fn write_global_preferences(data_dir: &str, payload: &JsJson, mode: Mode, imported: &mut Imported) {
    let global = payload.get("preferences").and_then(|p| p.get("global"));
    let global = global.filter(|global| matches!(global, JsJson::Obj(_)));
    let file = join(&[data_dir, PREFERENCES_FILE_NAME]);
    let of = |global: Option<JsJson>| {
        ObjectBuilder::new().set("global", global).build().stringify_pretty()
    };
    let (verb, written) = match (mode, global) {
        (Mode::Replace, global) => {
            ("write", settings_files::change(&file, |_| of(global.cloned())))
        }
        (Mode::Merge, None) => return,
        (Mode::Merge, Some(JsJson::Obj(given))) => {
            let written = settings_files::change(&file, |_| {
                let mut merged = raw_global(&file);
                for (key, value) in given {
                    merged.assign(key, value.clone());
                }
                of(Some(merged))
            });
            ("merge", written)
        }
        (Mode::Merge, Some(_)) => unreachable!("only an object is kept"),
    };
    if let Err(why) = written {
        imported.errors.push(format!("Failed to {verb} preferences: {why}"));
    }
}

/// The global preferences as the file has them; `{}` without any.
fn raw_global(file: &str) -> JsJson {
    let ReadJson::Value(value) = read_json(file) else { return JsJson::Obj(Vec::new()) };
    match value.get("global") {
        Some(global @ JsJson::Obj(_)) => global.clone(),
        _ => JsJson::Obj(Vec::new()),
    }
}

fn write_schedules(
    database: &Database,
    data_dir: &str,
    snapshots: &[JsJson],
    mode: Mode,
    imported: &mut Imported,
) {
    for snapshot in snapshots {
        let Some(id) = repo_id(snapshot) else { continue };
        let written = repo_path(data_dir, id, "schedules").and_then(|dir| {
            let mut existing = match mode {
                Mode::Replace => None,
                Mode::Merge => Some(schedule_ids(&dir)?),
            };
            let schedules = json_list(snapshot, "schedules")?;
            yaml_store::write_snapshot_schedules(dir.as_ref(), &schedules, existing.as_mut())?;
            let runs = json_list(snapshot, "scheduleRuns")?;
            schedule_run::import_snapshot_runs(database, &id.to_js_string(), &runs)
                .map_err(|error| describe(&error))
        });
        match written {
            Ok(()) => imported.schedule_files += 1,
            Err(why) => {
                let verb = if mode == Mode::Replace { "write" } else { "merge" };
                let id = id.to_js_string();
                imported.errors.push(format!("Failed to {verb} schedule files for {id}: {why}"));
            }
        }
    }
}

fn json_list(snapshot: &JsJson, key: &str) -> Result<Vec<Json>, String> {
    match snapshot.get(key).map(|list| Json::parse(&list.stringify())) {
        Some(Some(Json::Arr(items))) => Ok(items),
        _ => Err(format!("{key} is not a list")),
    }
}

/// The ids of the schedules in `dir`. A file that does not parse has none.
fn schedule_ids(dir: &str) -> Result<HashSet<String>, String> {
    let schedules =
        schedule_files(dir)?.into_iter().filter_map(|file| read_schedule(&file).ok()?);
    let id = |schedule: Json| schedule.get("id").and_then(Json::as_str).map(str::to_owned);
    Ok(schedules.filter_map(id).filter(|id| !id.is_empty()).collect())
}
