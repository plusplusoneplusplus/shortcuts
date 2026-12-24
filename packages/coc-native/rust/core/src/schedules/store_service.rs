//! The changes to schedule files, by name with JSON arguments, for whichever
//! process owns the `schedules` store: the Node server through the addon, or
//! `coc-server` over its internal channel and in its own RPC handlers.
//!
//! Each operation reads the files, applies one change and writes them back in
//! one locked step, so a change never overwrites one the other process asked
//! for with what that process last saw. The Node server keeps the schedules
//! in memory for its timers; it takes over what an operation answers.
//!
//! Arguments: `repoId`, `rootPath` (the repo's folder, when known) and the
//! fields each arm of [`call`] reads. `Err` is the message to show.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use super::files::{load_repo, load_user, load_user_entry, overrides_file, repo_dir, user_dir};
use super::repo_on::repo_on_block_error;
use super::repo_overrides::{load_overrides, patch_override, remove_override, OverrideField};
use super::request::{normalize_chat_mode, Field};
use super::yaml_store::{delete_repo_files, delete_schedule, save_schedule, write_repo_schedule};
use super::{iso_from_ms, set_key, truthy};
use crate::cron::CronClock;
use crate::shared_helpers;
use crate::transcripts::json::Json;

/// The operations [`call`] answers.
pub const OPS: [&str; 6] = ["save", "create", "update", "setApi", "remove", "move"];

/// What a repo schedule's id starts with; the file's stem follows.
const REPO_PREFIX: &str = "repo:";
/// The fields a repo schedule keeps when it moves to the user's schedules.
const MOVED_FIELDS: [&str; 13] = [
    "name",
    "target",
    "cron",
    "events",
    "params",
    "onFailure",
    "status",
    "targetType",
    "outputFolder",
    "model",
    "mode",
    "provider",
    "chatPolicy",
];

static LOCK: Mutex<()> = Mutex::new(());

/// One repo's schedules: the user's, and those in the repo when its folder is
/// known.
#[derive(Clone, Debug)]
pub struct RepoSchedules {
    data_dir: PathBuf,
    repo_id: String,
    root: Option<PathBuf>,
    /// The IANA zone the schedules' crons run in; the machine's when `None`.
    time_zone: Option<String>,
}

/// Where a schedule moves.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Destination {
    User,
    Repo,
}

/// Run `op` on the store under `data_dir`.
pub fn call(data_dir: &str, op: &str, args: &Json) -> Result<Json, String> {
    let text = |key: &str| {
        args.get(key)
            .and_then(Json::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| format!("schedules: {key} must be a string"))
    };
    let store = RepoSchedules::new(
        Path::new(data_dir),
        text("repoId")?,
        args.get("rootPath").and_then(Json::as_str).filter(|root| !root.is_empty()),
    )
    .in_time_zone(args.get("timeZone").and_then(Json::as_str));
    let now = || match args.get("nowMs") {
        Some(Json::Num(now)) => *now,
        _ => f64::NAN,
    };
    let entry = || args.get("entry").unwrap_or(&Json::Null);
    let or_null = |entry: Option<Json>| entry.unwrap_or(Json::Null);
    match op {
        "save" => store.save(entry()).map(|()| Json::Null),
        "create" => store.create(entry(), now()),
        "update" => store.update(text("id")?, &fields(args.get("updates"))?, now()).map(or_null),
        "setApi" => store.set_api(text("id")?, args.get("api"), now()).map(or_null),
        "remove" => store.remove(text("id")?).map(Json::Bool),
        "move" => {
            let to = match text("destination")? {
                "repo" => Destination::Repo,
                "user" => Destination::User,
                other => return Err(format!("schedules: unknown destination {other}")),
            };
            store.move_to(text("id")?, to, now())
        }
        _ => Err(format!("schedules: unknown operation {op}")),
    }
}

/// [`call`] with JSON text in and out: `{ "answer": … }`, or
/// `{ "error": message }`.
pub fn call_json(data_dir: &str, op: &str, args: &str) -> String {
    let answer = match Json::parse(args) {
        Some(args) => call(data_dir, op, &args),
        None => Err("schedules: args must be JSON".to_owned()),
    };
    let (key, value) = match answer {
        Ok(answer) => ("answer", answer),
        Err(message) => ("error", Json::Str(message)),
    };
    Json::Obj(vec![(key.to_owned(), value)]).stringify()
}

/// `[[key, value] | [key]]`, a key alone being one set to `undefined`.
fn fields(updates: Option<&Json>) -> Result<Vec<Field>, String> {
    let malformed = || "schedules: updates must be a list of entries".to_owned();
    let pairs = updates.and_then(Json::as_array).ok_or_else(malformed)?;
    pairs
        .iter()
        .map(|pair| match pair.as_array() {
            Some([Json::Str(key)]) => Ok((key.clone(), None)),
            Some([Json::Str(key), value]) => Ok((key.clone(), Some(value.clone()))),
            _ => Err(malformed()),
        })
        .collect()
}

fn text_of<'a>(entry: &'a Json, key: &str) -> Option<&'a str> {
    entry.get(key).and_then(Json::as_str).filter(|value| !value.is_empty())
}

/// Apply an update's fields. `cron: null` and `events: null` remove those
/// triggers; any other field set to `undefined` is cleared.
fn apply(entry: &mut Json, updates: &[Field]) {
    let Json::Obj(fields) = entry else { return };
    for (key, value) in updates {
        let trigger = matches!(key.as_str(), "cron" | "events");
        match value {
            None if trigger => {}
            Some(Json::Null) if trigger => fields.retain(|(k, _)| k != key),
            None => fields.retain(|(k, _)| k != key),
            Some(value) if key == "mode" => match normalize_chat_mode(Some(value)) {
                Some(mode) => set_key(fields, key, Json::Str(mode.to_owned())),
                None => fields.retain(|(k, _)| k != key),
            },
            Some(value) => set_key(fields, key, value.clone()),
        }
    }
}

fn new_schedule_id() -> String {
    let id = uuid::Uuid::new_v4().simple().to_string();
    // The first 12 digits of a v4 UUID are all random.
    format!("sch_{}", &id[..12])
}

/// Delete `<stem>.yaml` and `<stem>.yml`; whether either was there.
fn delete_repo_file(dir: &Path, stem: &str) -> std::io::Result<bool> {
    let mut deleted = false;
    for extension in ["yaml", "yml"] {
        match fs::remove_file(dir.join(format!("{stem}.{extension}"))) {
            Ok(()) => deleted = true,
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
    }
    Ok(deleted)
}

fn slugify(name: &str) -> Result<String, String> {
    let slug = shared_helpers::call("slugifyName", &serde_json::json!([name]))?;
    Ok(slug.as_str().unwrap_or_default().to_owned())
}

impl RepoSchedules {
    pub fn new(data_dir: &Path, repo_id: &str, root: Option<&str>) -> Self {
        Self {
            data_dir: data_dir.to_owned(),
            repo_id: repo_id.to_owned(),
            root: root.map(PathBuf::from),
            time_zone: None,
        }
    }

    /// Judge a created or changed cron in the IANA zone `name`, the zone its
    /// runs are computed in.
    pub fn in_time_zone(mut self, name: Option<&str>) -> Self {
        self.time_zone = name.filter(|name| !name.is_empty()).map(str::to_owned);
        self
    }

    fn check_cron(&self, cron: Option<&Json>) -> Result<(), String> {
        match cron.and_then(Json::as_str).filter(|cron| !cron.is_empty()) {
            Some(cron) => CronClock::in_zone(self.time_zone.as_deref())
                .validate(cron)
                .map_err(|error| error.to_string()),
            None => Ok(()),
        }
    }

    fn user_dir(&self) -> PathBuf {
        user_dir(&self.data_dir, &self.repo_id)
    }

    fn overrides_file(&self) -> PathBuf {
        overrides_file(&self.data_dir, &self.repo_id)
    }

    fn root(&self) -> Result<&Path, String> {
        self.root.as_deref().ok_or_else(|| "Workspace path not available for this repo".to_owned())
    }

    /// The user's schedules, oldest first.
    pub fn user_entries(&self) -> Result<Vec<Json>, String> {
        let mut entries = load_user(&self.user_dir())?.entries;
        entries.sort_by(|a, b| text_of(a, "createdAt").cmp(&text_of(b, "createdAt")));
        Ok(entries)
    }

    /// The repo's schedules, in file name order, one per id: of `x.yaml` and
    /// `x.yml` the last counts.
    pub fn repo_entries(&self, now_ms: f64) -> Result<Vec<Json>, String> {
        let Some(root) = &self.root else { return Ok(Vec::new()) };
        let overrides = load_overrides(&self.overrides_file());
        let mut entries: Vec<Json> = Vec::new();
        for entry in load_repo(&repo_dir(root), &overrides, now_ms)?.entries {
            match entries.iter_mut().find(|other| other.get("id") == entry.get("id")) {
                Some(other) => *other = entry,
                None => entries.push(entry),
            }
        }
        Ok(entries)
    }

    /// One schedule, the user's or the repo's.
    pub fn get(&self, id: &str, now_ms: f64) -> Result<Option<Json>, String> {
        match load_user_entry(&self.user_dir(), id) {
            Some(entry) => Ok(Some(entry)),
            None => self.repo_entry(id, now_ms),
        }
    }

    fn repo_entry(&self, id: &str, now_ms: f64) -> Result<Option<Json>, String> {
        if !id.starts_with(REPO_PREFIX) {
            return Ok(None);
        }
        let entries = self.repo_entries(now_ms)?;
        Ok(entries.into_iter().find(|entry| text_of(entry, "id") == Some(id)))
    }

    /// Write one user schedule as it is.
    pub fn save(&self, entry: &Json) -> Result<(), String> {
        let _step = LOCK.lock().unwrap_or_else(PoisonError::into_inner);
        save_schedule(&self.user_dir(), entry)
    }

    /// Add a user schedule with a new id.
    pub fn create(&self, entry: &Json, now_ms: f64) -> Result<Json, String> {
        let _step = LOCK.lock().unwrap_or_else(PoisonError::into_inner);
        self.create_now(entry, now_ms)
    }

    fn create_now(&self, entry: &Json, now_ms: f64) -> Result<Json, String> {
        self.check_cron(entry.get("cron"))?;
        let Json::Obj(mut fields) = entry.clone() else {
            return Err("schedules: entry must be an object".to_owned());
        };
        match normalize_chat_mode(entry.get("mode")) {
            Some(mode) => set_key(&mut fields, "mode", Json::Str(mode.to_owned())),
            None => fields.retain(|(key, _)| key != "mode"),
        }
        set_key(&mut fields, "id", Json::Str(new_schedule_id()));
        set_key(&mut fields, "createdAt", Json::Str(iso_from_ms(now_ms)?));
        let entry = Json::Obj(fields);
        save_schedule(&self.user_dir(), &entry)?;
        Ok(entry)
    }

    /// Change a schedule's fields; `None` when there is no such schedule. A
    /// repo schedule's status stays on this machine, the rest goes to its file.
    pub fn update(&self, id: &str, updates: &[Field], now_ms: f64) -> Result<Option<Json>, String> {
        let _step = LOCK.lock().unwrap_or_else(PoisonError::into_inner);
        let update =
            |key: &str| updates.iter().find(|(k, _)| k == key).and_then(|(_, v)| v.as_ref());
        if let Some(mut entry) = load_user_entry(&self.user_dir(), id) {
            if update("cron") != entry.get("cron") {
                self.check_cron(update("cron"))?;
            }
            apply(&mut entry, updates);
            save_schedule(&self.user_dir(), &entry)?;
            return Ok(Some(entry));
        }
        let Some(mut entry) = self.repo_entry(id, now_ms)? else { return Ok(None) };
        if update("cron") != entry.get("cron") {
            self.check_cron(update("cron"))?;
        }
        if let Some(events) = update("events") {
            if let Some(error) = repo_on_block_error(events.as_array().unwrap_or(&[])) {
                return Err(error);
            }
        }
        let status = update("status").filter(|status| truthy(Some(status)));
        let changed_status = status.filter(|status| entry.get("status") != Some(status)).cloned();
        let rest: Vec<Field> = updates.iter().filter(|(key, _)| key != "status").cloned().collect();
        if !rest.is_empty() {
            apply(&mut entry, &rest);
            write_repo_schedule(
                &repo_dir(self.root()?),
                &id[REPO_PREFIX.len()..],
                &entry,
                &self.repo_id,
            )?;
        }
        if let Some(status) = changed_status {
            self.patch_override(id, OverrideField::Status, Some(status))?;
        }
        self.repo_entry(id, now_ms)
    }

    fn patch_override(
        &self,
        id: &str,
        field: OverrideField,
        value: Option<Json>,
    ) -> Result<(), String> {
        patch_override(&self.overrides_file(), id, field, value).map_err(|e| e.to_string())
    }

    /// Set or clear a schedule's API trigger; `None` when there is no such
    /// schedule.
    pub fn set_api(
        &self,
        id: &str,
        api: Option<&Json>,
        now_ms: f64,
    ) -> Result<Option<Json>, String> {
        let _step = LOCK.lock().unwrap_or_else(PoisonError::into_inner);
        let api = api.filter(|api| truthy(Some(api))).cloned();
        if let Some(mut entry) = load_user_entry(&self.user_dir(), id) {
            apply(&mut entry, &[("api".to_owned(), api)]);
            save_schedule(&self.user_dir(), &entry)?;
            return Ok(Some(entry));
        }
        if self.repo_entry(id, now_ms)?.is_none() {
            return Ok(None);
        }
        self.patch_override(id, OverrideField::Api, api)?;
        self.repo_entry(id, now_ms)
    }

    /// Delete a schedule. False when the user has none with this id; a repo
    /// schedule that is not there is an error.
    pub fn remove(&self, id: &str) -> Result<bool, String> {
        let _step = LOCK.lock().unwrap_or_else(PoisonError::into_inner);
        if !id.starts_with(REPO_PREFIX) {
            return self.remove_user(id);
        }
        let root = self.root()?;
        if self.repo_entry(id, 0.0)?.is_none() {
            return Err("Repo schedule not found".to_owned());
        }
        let stem = &id[REPO_PREFIX.len()..];
        match delete_repo_file(&repo_dir(root), stem) {
            Ok(true) => {}
            Ok(false) => return Err(format!("Schedule file not found: {stem}.yaml")),
            Err(error) => return Err(format!("Failed to delete schedule file: {error}")),
        }
        remove_override(&self.overrides_file(), id).map_err(|e| e.to_string())?;
        Ok(true)
    }

    /// Delete a user schedule's file, and the folder with the last one.
    fn remove_user(&self, id: &str) -> Result<bool, String> {
        let dir = self.user_dir();
        if load_user_entry(&dir, id).is_none() {
            return Ok(false);
        }
        delete_schedule(&dir, id)?;
        let left = load_user(&dir)?;
        if left.entries.is_empty() && left.skipped.is_empty() {
            delete_repo_files(&dir)?;
        }
        Ok(true)
    }

    /// Move a schedule between the user's and the repo's; answers it under
    /// its new id. The API trigger moves along, outside the repo's file.
    pub fn move_to(&self, id: &str, to: Destination, now_ms: f64) -> Result<Json, String> {
        let _step = LOCK.lock().unwrap_or_else(PoisonError::into_inner);
        let dir = repo_dir(self.root()?);
        let entry = self.get(id, now_ms)?.ok_or("Schedule not found")?;
        let from_repo = text_of(&entry, "source") == Some("repo");
        match to {
            Destination::Repo if from_repo => Err("Schedule is already a repo schedule".to_owned()),
            Destination::User if !from_repo => {
                Err("Schedule is already a user schedule".to_owned())
            }
            Destination::Repo => {
                let slug = slugify(text_of(&entry, "name").unwrap_or_default())?;
                let taken = |stem: &str| {
                    ["yaml", "yml"].iter().any(|ext| dir.join(format!("{stem}.{ext}")).exists())
                };
                let mut stem = slug.clone();
                let mut counter = 1;
                while taken(&stem) {
                    stem = format!("{slug}-{counter}");
                    counter += 1;
                }
                write_repo_schedule(&dir, &stem, &entry, &self.repo_id)?;
                let new_id = format!("{REPO_PREFIX}{stem}");
                if let Some(api) = entry.get("api").filter(|api| truthy(Some(api))) {
                    self.patch_override(&new_id, OverrideField::Api, Some(api.clone()))?;
                }
                let moved = self
                    .repo_entry(&new_id, now_ms)?
                    .ok_or("Failed to load moved schedule from repo")?;
                self.remove_user(id)?;
                Ok(moved)
            }
            Destination::User => {
                let kept = MOVED_FIELDS.iter().chain(&["api"]).filter_map(|key| {
                    entry.get(key).map(|value| ((*key).to_owned(), value.clone()))
                });
                let created = self.create_now(&Json::Obj(kept.collect()), now_ms)?;
                delete_repo_file(&dir, &id[REPO_PREFIX.len()..])
                    .map_err(|e| format!("Failed to delete schedule file: {e}"))?;
                remove_override(&self.overrides_file(), id).map_err(|e| e.to_string())?;
                Ok(created)
            }
        }
    }
}
