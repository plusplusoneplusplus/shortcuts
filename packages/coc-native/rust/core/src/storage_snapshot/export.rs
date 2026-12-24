//! coc's `exportAllData` (`server/storage/data-exporter.ts`): everything CoC
//! keeps that can move to another machine, as one JSON text.
//!
//! Files that do not parse are left out with a warning. A warning about bad
//! JSON says so in this module's own words, not in `JSON.parse`'s.

use std::collections::HashSet;

use crate::canvas::store::CanvasStore;
use crate::canvas_extensions::paths::Flavor;
use crate::canvas_extensions::session_workspace::list_session_workspace_owners;
use crate::forge_skills::node_path::join;
use crate::js_yaml_load;
use crate::preferences::{validate_per_repo_preferences, ToolPolicy, Val};
use crate::sqlite::{Database, Parameters, Value};
use crate::store::{process_ops, schedule_run};
use crate::transcripts::json::{write_js_string, Json};
use base64::{engine::general_purpose::STANDARD, Engine};

use super::fs::{exists, is_directory, read_dir_sorted, read_json, read_text, ReadJson};
use super::json::JsJson;
use super::layout::{
    list_repo_dirs, read_repo_root_path_from_queue_file, repo_data_path, PREFERENCES_FILE_NAME,
};
use super::restore::{collect_blobs, collect_queues, Collected};
use super::Message;

/// A list of JSON texts and what was left out of it.
#[derive(Default)]
struct Items {
    items: Vec<String>,
    warnings: Vec<String>,
}

impl From<Collected> for Items {
    fn from(collected: Collected) -> Self {
        Items {
            items: collected.items.iter().map(JsJson::stringify).collect(),
            warnings: collected.warnings.into_iter().map(Message::into_text).collect(),
        }
    }
}

fn quoted(text: &str) -> String {
    let mut out = String::new();
    write_js_string(&mut out, text);
    out
}

fn array(items: &[String]) -> String {
    format!("[{}]", items.join(","))
}

/// The export of `data_dir` and its chat `database`. `server_config`: the
/// settings of its `config.yaml` as JSON text, when it has any; `exported_at`
/// an ISO time.
pub fn export_json(
    database: &Database,
    data_dir: &str,
    server_config: Option<&str>,
    exported_at: &str,
) -> Result<String, String> {
    let stored = |error: crate::sqlite::Error| error.to_string();
    let (processes, process_count) =
        process_ops::export_processes_json(database).map_err(stored)?;
    let (workspaces, workspace_ids) = read_workspaces(database)?;
    let queues = Items::from(collect_queues(data_dir).map_err(|thrown| thrown.message)?);
    let blobs = Items::from(collect_blobs(data_dir).map_err(|thrown| thrown.message)?);
    let (preferences, global_warning) = global_preferences(data_dir);
    let repo_preferences = repo_preferences(data_dir)?;
    let schedules = schedules(database, data_dir)?;

    let mut warnings = [&queues.warnings[..], &blobs.warnings].concat();
    warnings.extend(global_warning);
    warnings.extend(repo_preferences.warnings);
    warnings.extend(schedules.warnings);
    warnings.extend(omitted_canvases(data_dir, workspace_ids)?);
    let warnings: Vec<String> = warnings.iter().map(|warning| quoted(warning)).collect();

    let mut out = String::with_capacity(processes.len() + workspaces.len() + 4096);
    out.push_str(&format!(
        "{{\"version\":{},\"exportedAt\":{},\"metadata\":{{\"processCount\":{process_count},\
         \"workspaceCount\":{workspace_count},\"queueFileCount\":{},\"blobFileCount\":{},\
         \"repoPreferenceCount\":{},\"scheduleFileCount\":{}",
        super::validate::EXPORT_SCHEMA_VERSION,
        quoted(exported_at),
        queues.items.len(),
        blobs.items.len(),
        repo_preferences.items.len(),
        schedules.items.len(),
        workspace_count = workspaces.len(),
    ));
    if !warnings.is_empty() {
        out.push_str(&format!(",\"warnings\":{}", array(&warnings)));
    }
    out.push('}');
    let mut field = |name: &str, json: &str| {
        out.push_str(&format!(",\"{name}\":"));
        out.push_str(json);
    };
    field("processes", &processes);
    drop(processes);
    field("workspaces", &array(&workspaces));
    field("queueHistory", &array(&queues.items));
    field("preferences", &preferences);
    if let Some(config) = server_config {
        field("serverConfig", config);
    }
    field("imageBlobs", &array(&blobs.items));
    let files = attachment_files(database)?;
    if !files.is_empty() {
        field("attachmentFiles", &array(&files));
    }
    field("repoPreferences", &array(&repo_preferences.items));
    field("scheduleHistory", &array(&schedules.items));
    out.push('}');
    Ok(out)
}

fn attachment_files(database: &Database) -> Result<Vec<String>, String> {
    let rows = database.prepare(
        "SELECT process_id, turn_index, file_index, data FROM conversation_file_data ORDER BY process_id, turn_index, file_index",
    ).all(&Parameters::None).map_err(|error| error.to_string())?;
    rows.into_iter()
        .map(|mut row| {
            match (
                row.remove("process_id"),
                row.remove("turn_index"),
                row.remove("file_index"),
                row.remove("data"),
            ) {
                (
                    Some(Value::Text(process)),
                    Some(Value::Integer(turn)),
                    Some(Value::Integer(file)),
                    Some(Value::Blob(data)),
                ) => Ok(format!(
                    "{{\"processId\":{},\"turnIndex\":{turn},\"fileIndex\":{file},\"data\":{}}}",
                    quoted(&process),
                    quoted(&STANDARD.encode(data))
                )),
                _ => Err("invalid stored attachment".to_owned()),
            }
        })
        .collect()
}

/// Each workspace as JSON text, and their ids.
fn read_workspaces(database: &Database) -> Result<(Vec<String>, Vec<String>), String> {
    let json = process_ops::get_workspaces_json(database).map_err(|error| error.to_string())?;
    let Ok(JsJson::Arr(workspaces)) = JsJson::parse(&json) else {
        return Err("the stored workspaces are not a list".to_owned());
    };
    let ids = workspaces.iter().filter_map(|w| w.get("id")).map(JsJson::to_js_string).collect();
    Ok((workspaces.iter().map(JsJson::stringify).collect(), ids))
}

/// `Skipped <label> <path>: <why>`.
fn skipped(label: &str, path: &str, why: &str) -> String {
    format!("Skipped {label} {path}: {why}")
}

fn read_or_warn(label: &str, path: &str) -> Result<JsJson, String> {
    match read_json(path) {
        ReadJson::Value(value) => Ok(value),
        ReadJson::ReadError(why) => Err(skipped(label, path, &why)),
        ReadJson::BadJson(_) => Err(skipped(label, path, super::NOT_JSON)),
    }
}

/// `{ global? }` as the file has it, and why the file was left out.
fn global_preferences(data_dir: &str) -> (String, Option<String>) {
    let nothing = || "{}".to_owned();
    let file = join(&[data_dir, PREFERENCES_FILE_NAME]);
    if !exists(&file) {
        return (nothing(), None);
    }
    match read_or_warn("global preferences file", &file) {
        Ok(value) => {
            let global = value.get("global").map(|g| format!("{{\"global\":{}}}", g.stringify()));
            (global.unwrap_or_else(nothing), None)
        }
        Err(warning) => (nothing(), Some(warning)),
    }
}

/// `{ repoId, repoRootPath, preferences }` of every repo with a preferences file.
fn repo_preferences(data_dir: &str) -> Result<Items, String> {
    let policy = ToolPolicy::current();
    let mut found = Items::default();
    for repo in list_repo_dirs(data_dir)? {
        let file = join(&[&repo.dir, PREFERENCES_FILE_NAME]);
        if !exists(&file) {
            continue;
        }
        let value = match read_or_warn("repo preferences file", &file) {
            Ok(value) => value,
            Err(warning) => {
                found.warnings.push(warning);
                continue;
            }
        };
        let raw = Val::parse(&value.stringify()).unwrap_or(Val::Null);
        let preferences = validate_per_repo_preferences(&raw, &policy).stringify();
        found.items.push(format!(
            "{{\"repoId\":{},\"repoRootPath\":{},\"preferences\":{}}}",
            quoted(&repo.repo_id),
            quoted(&read_repo_root_path_from_queue_file(&repo.dir)),
            preferences.unwrap_or_else(|| "{}".to_owned()),
        ));
    }
    Ok(found)
}

/// `{ repoId, repoRootPath, schedules, scheduleRuns }` of every repo with
/// schedule files or runs, by repo id.
fn schedules(database: &Database, data_dir: &str) -> Result<Items, String> {
    let mut found = Items::default();
    let mut runs =
        schedule_run::snapshot_runs_by_repo(database).map_err(|error| error.to_string())?;
    let mut repo_ids: Vec<String> =
        list_repo_dirs(data_dir)?.into_iter().map(|repo| repo.repo_id).collect();
    repo_ids.extend(runs.iter().map(|(repo_id, _)| repo_id.clone()));
    repo_ids.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    repo_ids.dedup();
    for repo_id in repo_ids {
        let of_repo = runs.iter().position(|(id, _)| *id == repo_id);
        let runs = of_repo.map(|at| runs.swap_remove(at).1).unwrap_or_default();
        let dir = repo_data_path(data_dir, &repo_id, "schedules");
        let mut schedules = Vec::new();
        for file in schedule_files(&dir)? {
            match read_schedule(&file) {
                Ok(Some(schedule)) => schedules.push(schedule.stringify()),
                Ok(None) => {}
                Err(why) => found.warnings.push(skipped("schedule file", &file, &why)),
            }
        }
        if schedules.is_empty() && runs.is_empty() {
            continue;
        }
        let repo_dir = join(&[data_dir, "repos", &repo_id]);
        found.items.push(format!(
            "{{\"repoId\":{},\"repoRootPath\":{},\"schedules\":{},\"scheduleRuns\":{}}}",
            quoted(&repo_id),
            quoted(&read_repo_root_path_from_queue_file(&repo_dir)),
            array(&schedules),
            Json::Arr(runs).stringify(),
        ));
    }
    Ok(found)
}

/// The sorted `*.yaml` paths in `dir`; none when it is not a directory.
pub(super) fn schedule_files(dir: &str) -> Result<Vec<String>, String> {
    if !is_directory(dir) {
        return Ok(Vec::new());
    }
    let names = read_dir_sorted(dir)?.into_iter().filter(|name| name.ends_with(".yaml"));
    Ok(names.map(|name| join(&[dir, &name])).collect())
}

/// A schedule file's object or list; `None` for any other value.
pub(super) fn read_schedule(file: &str) -> Result<Option<Json>, String> {
    let text = read_text(file)?;
    let Some(document) = js_yaml_load::load(&text).map_err(|error| error.to_string())? else {
        return Ok(None);
    };
    let value = document.to_json().ok_or("it holds a value that JSON has no form for")?;
    Ok(Some(value).filter(|value| matches!(value, Json::Obj(_) | Json::Arr(_))))
}

/// The warning that extension canvases, which are this machine's, stay behind.
fn omitted_canvases(data_dir: &str, workspace_ids: Vec<String>) -> Result<Option<String>, String> {
    let cwd = std::env::current_dir().unwrap_or_default().to_string_lossy().into_owned();
    let owners = list_session_workspace_owners(Flavor::host(), &cwd, data_dir)
        .map_err(|error| error.message)?;
    let ids: HashSet<String> =
        workspace_ids.into_iter().chain(owners.into_iter().map(|o| o.workspace_id)).collect();
    let store = CanvasStore::new(data_dir);
    let is_extension =
        |canvas: &Json| canvas.get("type").and_then(Json::as_str) == Some("copilot-extension");
    let omitted: usize = ids
        .iter()
        .map(|id| {
            store.list_canvases(id, None).iter().filter(|canvas| is_extension(canvas)).count()
        })
        .sum();
    Ok((omitted > 0).then(|| {
        format!(
            "Omitted {omitted} machine-local extension canvas records; \
             generated source and application state are not exported."
        )
    }))
}
