//! The settings `SettingService` reads and saves: the config file (SERVER),
//! the preference files (USER, WORKSPACE, PROJECT) and a repo's task folders.
//!
//! Both processes read the files. This one writes them while it owns the
//! `settings` store, and then tells Node (`config-saved`,
//! `repo-settings-saved`, `task-settings-saved`), which applies them. SERVER
//! answers show the config file as it is now: an edit made by hand shows
//! before Node takes it up, which is at the next save or start.

use std::collections::HashMap;

use coc_api::json::{Entry, Kind, ListValue, Struct, Value};
use coc_api::v1::{
    GetSettingsResponse, SettingScope, SettingScopeKind, SettingSource, UpdateSettingsResponse,
};
use coc_native_core::config_file::{self, Source};
use coc_native_core::forge_skills::node_fs::{exists, read_text};
use coc_native_core::preferences::{
    apply_global_preferences_patch, apply_repo_preferences_patch, read_global_preferences,
    read_repo_preferences, update_global_preferences, update_repo_preferences, ToolPolicy, Val,
    PREFERENCES_FILE_NAME,
};
use coc_native_core::ralph::json::Js;
use coc_native_core::settings_files;
use coc_native_core::storage_snapshot::layout::repo_data_path;
use coc_native_core::notes_files::Failure;
use coc_native_core::task_files::TaskRepo;
use serde::Deserialize;
use serde_json::json;

use super::{failed, node_query_failed, Answer, Code, ConnectError};
use crate::rpc::{self, Upstream};

/// Settings by key, as the messages hold them.
pub type Values = HashMap<String, Value>;

const FOLDER_PATHS: &str = "tasks.folderPaths";
/// WORKSPACE keys of the repo's task settings, answered only when named.
const TASK_KEYS: [&str; 3] = [FOLDER_PATHS, "tasks.hasDefaultFolderPaths", "tasks.rootPath"];

pub fn invalid(message: impl Into<String>) -> Answer {
    ConnectError::new(Code::InvalidArgument, message).into()
}

// ── What Node knows ─────────────────────────────────────────────────────────

/// Node's `settings-context` answer (coc's `server/preferences/front-registration.ts`).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Context {
    pub data_dir: String,
    config_path: String,
    revision: i64,
    /// The bound address, until the config is next saved.
    address: Option<Address>,
    /// The folder of the repo asked for; `None` for one Node doesn't have.
    pub repo_root: Option<String>,
    /// Folders outside a repo that its tasks may be in.
    trusted_dirs: Vec<String>,
}

#[derive(Deserialize)]
struct Address {
    host: String,
    port: f64,
}

impl Context {
    /// `repo_id`: the repo whose folder is needed, or empty.
    pub async fn ask(node: &Upstream, repo_id: &str) -> Result<Self, Answer> {
        rpc::query_as(node, "settings-context", &json!({ "repoId": repo_id }))
            .await
            .map_err(|error| node_query_failed("asking Node for the live settings", error))
    }

    fn preferences_file(&self, scope: &Prefs) -> String {
        match scope {
            Prefs::User => {
                let path = std::path::Path::new(&self.data_dir).join(PREFERENCES_FILE_NAME);
                path.to_string_lossy().into_owned()
            }
            Prefs::Repo(id) => repo_data_path(&self.data_dir, id, PREFERENCES_FILE_NAME),
        }
    }

    fn preferences(&self, scope: &Prefs) -> Js {
        let file = self.preferences_file(scope);
        js_of_val(&match scope {
            Prefs::User => read_global_preferences(&file),
            Prefs::Repo(_) => read_repo_preferences(&file, &ToolPolicy::current()),
        })
    }

    fn task_repo(&self, scope: &Prefs) -> Result<TaskRepo, Answer> {
        let Prefs::Repo(id) = scope else {
            return Err(invalid("tasks.* settings are WORKSPACE settings"));
        };
        self.tasks_of(id)
            .ok_or_else(|| ConnectError::new(Code::NotFound, "Workspace not found").into())
    }

    /// The task folders of repo `id`, the one asked for; `None` for one Node doesn't have.
    pub fn tasks_of(&self, id: &str) -> Option<TaskRepo> {
        let (data_dir, trusted) = (self.data_dir.clone(), self.trusted_dirs.clone());
        Some(TaskRepo::new(data_dir, id.to_owned(), self.repo_root.clone()?, trusted))
    }
}

// ── Values ──────────────────────────────────────────────────────────────────

pub fn js_of(value: &Value) -> Js {
    match &value.kind {
        None | Some(Kind::Null(_)) => Js::Null,
        Some(Kind::Bool(value)) => Js::Bool(*value),
        Some(Kind::Number(value)) => Js::Num(*value),
        Some(Kind::Text(value)) => Js::str(value),
        Some(Kind::List(list)) => Js::Arr(list.values.iter().map(js_of).collect()),
        Some(Kind::Struct(object)) => {
            let value = |entry: &Entry| entry.value.as_ref().map_or(Js::Null, js_of);
            Js::Obj(object.fields.iter().map(|entry| (entry.key.clone(), value(entry))).collect())
        }
    }
}

pub fn value_of(value: &Js) -> Value {
    let kind = match value {
        Js::Undef | Js::Null => Kind::Null(0),
        Js::Bool(value) => Kind::Bool(*value),
        Js::Num(value) => Kind::Number(*value),
        Js::Str(value) => Kind::Text(value.clone()),
        Js::Arr(items) => Kind::List(ListValue { values: items.iter().map(value_of).collect() }),
        Js::Obj(_) => {
            let entries = value.spread_entries().into_iter();
            let set = entries.filter(|(_, value)| !matches!(value, Js::Undef));
            let entry = |(key, value): (String, Js)| Entry { key, value: Some(value_of(&value)) };
            Kind::Struct(Struct { fields: set.map(entry).collect() })
        }
    };
    Value { kind: Some(kind) }
}

fn js_of_val(value: &Val) -> Js {
    value.stringify().and_then(|text| Js::parse(&text)).unwrap_or(Js::Obj(Vec::new()))
}

fn val_of_js(value: &Js) -> Val {
    value.stringify().and_then(|text| Val::parse(&text)).unwrap_or(Val::empty_obj())
}

/// The top-level fields that are set; with `keys`, only those, by `find`.
fn values_of(from: &Js, keys: &[String], find: impl Fn(&Js, &str) -> Option<Js>) -> Values {
    if keys.is_empty() {
        let entries = from.spread_entries().into_iter();
        let set = entries.filter(|(_, value)| !matches!(value, Js::Undef));
        return set.map(|(key, value)| (key, value_of(&value))).collect();
    }
    keys.iter().filter_map(|key| Some((key.clone(), value_of(&find(from, key)?)))).collect()
}

// ── Scopes ──────────────────────────────────────────────────────────────────

/// A preferences file.
enum Prefs {
    User,
    Repo(String),
}

pub fn is_server(scope: Option<&SettingScope>) -> bool {
    scope.is_some_and(|scope| scope.kind() == SettingScopeKind::Server)
}

fn prefs_scope(scope: Option<&SettingScope>) -> Result<Prefs, Answer> {
    let Some(scope) = scope else { return Err(invalid("scope.kind is required")) };
    match scope.kind() {
        SettingScopeKind::User => Ok(Prefs::User),
        SettingScopeKind::Workspace | SettingScopeKind::Project if scope.id.is_empty() => {
            Err(invalid("scope.id is required"))
        }
        SettingScopeKind::Workspace | SettingScopeKind::Project => {
            Ok(Prefs::Repo(scope.id.clone()))
        }
        SettingScopeKind::Chat => {
            Err(ConnectError::new(Code::Unimplemented, "no chat-scoped settings yet").into())
        }
        _ => Err(invalid("scope.kind is required")),
    }
}

/// Whether a key is one of the repo's task settings.
pub fn is_task_key(key: &str) -> bool {
    TASK_KEYS.contains(&key)
}

// ── Reading ─────────────────────────────────────────────────────────────────

/// GetSettings over the config file (SERVER) or a preferences file.
/// `typed_only`: only keys kept elsewhere were named, so naming none here
/// doesn't mean all.
pub fn read(
    context: &Context,
    scope: Option<&SettingScope>,
    keys: &[String],
    typed_only: bool,
) -> Result<GetSettingsResponse, Answer> {
    let nothing_here = typed_only && keys.is_empty();
    if is_server(scope) {
        let text = read_config(&context.config_path)?;
        let config = parse_config(text.as_deref(), &context.config_path)
            .map_err(|error| failed("reading the config file", error))?;
        let mut answer = server_answer(context, config.as_ref(), keys);
        if nothing_here {
            answer.values.clear();
        }
        return Ok(answer);
    }
    let scope = prefs_scope(scope)?;
    let (task_keys, keys): (Vec<String>, Vec<String>) =
        keys.iter().cloned().partition(|key| is_task_key(key));
    let mut values = HashMap::new();
    if !nothing_here {
        values = values_of(&context.preferences(&scope), &keys, own_field);
    }
    if !task_keys.is_empty() {
        values.extend(task_values(context, &scope, &task_keys)?);
    }
    Ok(GetSettingsResponse { values, ..Default::default() })
}

fn own_field(preferences: &Js, key: &str) -> Option<Js> {
    preferences.get(key).filter(|value| !matches!(value, Js::Undef)).cloned()
}

fn read_config(path: &str) -> Result<Option<String>, Answer> {
    exists(path)
        .then(|| read_text(path))
        .transpose()
        .map_err(|error| failed("reading the config file", error))
}

/// The settings of the config file, with the defaults for what it leaves out.
pub async fn live_config(node: &Upstream) -> Result<Js, Answer> {
    let path = Context::ask(node, "").await?.config_path;
    let read = tokio::task::spawn_blocking(move || {
        let file = parse_config(read_config(&path)?.as_deref(), &path)
            .map_err(|error| failed("reading the config file", error))?;
        Ok(config_file::merge(config_file::default_config(), file.as_ref()))
    });
    read.await.map_err(|error| failed("reading the config file", error))?
}

fn parse_config(text: Option<&str>, path: &str) -> Result<Option<Js>, String> {
    Ok(text.map(|text| config_file::parse(text, path)).transpose()?.and_then(|file| file.config))
}

fn server_answer(context: &Context, file: Option<&Js>, keys: &[String]) -> GetSettingsResponse {
    let mut config = config_file::merge(config_file::default_config(), file);
    let sources = config_file::sources(file).into_iter().map(|(key, source)| {
        let source = match source {
            Source::Default => SettingSource::Default,
            Source::File => SettingSource::File,
        };
        (key.to_owned(), source.into())
    });
    let mut sources: HashMap<String, i32> = sources.collect();
    if let Some(address) = &context.address {
        let mut serve = config.prop("serve");
        serve.set("host", Js::str(&address.host));
        serve.set("port", Js::Num(address.port));
        config.set("serve", serve);
        for key in ["serve.host", "serve.port"] {
            sources.insert(key.to_owned(), SettingSource::Runtime.into());
        }
    }
    GetSettingsResponse {
        values: values_of(&config, keys, config_file::value_at),
        defaults: config_file::default_values()
            .into_iter()
            .map(|(key, value)| (key.to_owned(), value_of(&value)))
            .collect(),
        sources,
        revision: context.revision,
    }
}

fn task_values(context: &Context, scope: &Prefs, keys: &[String]) -> Result<Values, Answer> {
    let settings = context.task_repo(scope)?.settings();
    let value = |key: &str| match key {
        FOLDER_PATHS => Js::Arr(settings.folder_paths.iter().map(Js::str).collect()),
        "tasks.rootPath" => Js::str(&settings.task_root_path),
        _ => Js::Bool(settings.is_default),
    };
    Ok(keys.iter().map(|key| (key.clone(), value_of(&value(key)))).collect())
}

// ── Saving ──────────────────────────────────────────────────────────────────

/// The answer of an update that left these as they are.
pub fn unchanged(answer: GetSettingsResponse) -> UpdateSettingsResponse {
    let GetSettingsResponse { values, defaults, sources, revision } = answer;
    UpdateSettingsResponse { values, defaults, sources, revision, restart_required: false }
}

/// UpdateSettings on the config file or a preferences file, and Node told.
pub async fn update(
    node: &Upstream,
    context: &Context,
    scope: Option<&SettingScope>,
    written: Vec<(String, Js)>,
    removed: Vec<String>,
) -> Result<UpdateSettingsResponse, Answer> {
    if is_server(scope) {
        return update_config(node, context, &written, &removed).await;
    }
    let scope = prefs_scope(scope)?;
    let (task_writes, written): (Vec<_>, Vec<_>) =
        written.into_iter().partition(|(key, _)| is_task_key(key));
    let (task_removes, removed): (Vec<_>, Vec<_>) =
        removed.into_iter().partition(|key| is_task_key(key));
    if !task_writes.is_empty() || !task_removes.is_empty() {
        save_task_folders(node, context, &scope, &task_writes, &task_removes).await?;
        if written.is_empty() && removed.is_empty() {
            let mut values = values_of(&context.preferences(&scope), &[], own_field);
            values.extend(task_values(context, &scope, &TASK_KEYS.map(str::to_owned))?);
            return Ok(UpdateSettingsResponse { values, ..Default::default() });
        }
    }
    let preferences = save_preferences(node, context, &scope, written, &removed).await?;
    let values = values_of(&js_of_val(&preferences), &[], own_field);
    Ok(UpdateSettingsResponse { values, ..Default::default() })
}

async fn update_config(
    node: &Upstream,
    context: &Context,
    written: &[(String, Js)],
    removed: &[String],
) -> Result<UpdateSettingsResponse, Answer> {
    let named = written.iter().map(|(key, _)| key).chain(removed);
    let unknown: Vec<&str> =
        named.map(String::as_str).filter(|key| !config_file::is_editable_key(key)).collect();
    if !unknown.is_empty() {
        return Err(invalid(format!("not editable settings: {}", unknown.join(", "))));
    }
    let path = &context.config_path;
    let mut restart_required = false;
    let mut saved = None;
    settings_files::try_change(path, |text| {
        let (config, effects) =
            config_file::update(parse_config(text, path)?, written, removed)?;
        restart_required = effects.iter().any(|effect| effect.runtime == "restartRequired");
        let text = config_file::dump(&config);
        saved = Some(config);
        Ok(text)
    })
    .map_err(|error| failed("saving the config file", error))?
    .map_err(|refused: String| invalid(refused))?;
    rpc::send_event(node, "config-saved", &json!({})).await;
    let context = Context::ask(node, "").await?;
    let answer = unchanged(server_answer(&context, saved.as_ref(), &[]));
    Ok(UpdateSettingsResponse { restart_required, ..answer })
}

async fn save_task_folders(
    node: &Upstream,
    context: &Context,
    scope: &Prefs,
    written: &[(String, Js)],
    removed: &[String],
) -> Result<(), Answer> {
    let named = written.iter().map(|(key, _)| key).chain(removed);
    let read_only: Vec<&str> =
        named.map(String::as_str).filter(|key| *key != FOLDER_PATHS).collect();
    if !read_only.is_empty() {
        return Err(invalid(format!("read-only settings: {}", read_only.join(", "))));
    }
    let list = || invalid("tasks.folderPaths must be a list of strings");
    let folders: Vec<String> = match written.first() {
        None => Vec::new(),
        Some((_, Js::Arr(items))) => items
            .iter()
            .map(|item| match item {
                Js::Str(folder) => Ok(folder.clone()),
                _ => Err(list()),
            })
            .collect::<Result<_, _>>()?,
        Some(_) => return Err(list()),
    };
    context.task_repo(scope)?.save_folder_paths(&folders).map_err(|failure| match failure {
        Failure::Refused(refusal) => {
            let code = match refusal.status_code {
                403 => Code::PermissionDenied,
                _ => Code::InvalidArgument,
            };
            ConnectError::new(code, refusal.error).into()
        }
        Failure::Io(error) => failed("saving the task folders", error),
    })?;
    if let Prefs::Repo(id) = scope {
        rpc::send_event(node, "task-settings-saved", &json!({ "workspaceId": id })).await;
    }
    Ok(())
}

async fn save_preferences(
    node: &Upstream,
    context: &Context,
    scope: &Prefs,
    written: Vec<(String, Js)>,
    removed: &[String],
) -> Result<Val, Answer> {
    let file = context.preferences_file(scope);
    let values = val_of_js(&Js::Obj(written));
    let without = |current: &Val| {
        let mut current = current.clone();
        removed.iter().for_each(|key| current.remove(key));
        current
    };
    let mut saved = Val::empty_obj();
    let not_saved = |error: String| failed("saving the preferences", error);
    let Prefs::Repo(id) = scope else {
        update_global_preferences(&file, |current| {
            saved = apply_global_preferences_patch(Some(&without(current)), &values).preferences;
            saved.clone()
        })
        .map_err(not_saved)?;
        return Ok(saved);
    };
    let policy = ToolPolicy::current();
    let mut patched_sync = false;
    update_repo_preferences(&file, &policy, |current| {
        let result = apply_repo_preferences_patch(Some(&without(current)), &values, &policy);
        patched_sync = result.patch.get("sync").is_some_and(|sync| !matches!(sync, Val::Undef));
        *current = result.preferences;
        saved = current.clone();
    })
    .map_err(not_saved)?;
    // Removing a setting applies every live setting again.
    let sync = patched_sync || !removed.is_empty();
    let event = json!({ "workspaceId": id, "sync": if sync { "changed" } else { "same" } });
    rpc::send_event(node, "repo-settings-saved", &event).await;
    Ok(saved)
}
