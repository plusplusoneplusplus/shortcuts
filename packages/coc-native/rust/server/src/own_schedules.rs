//! Schedules when no Node server runs (`own_answers`): which repos and projects
//! [`ScheduleRuns`] keeps the clocks of, the schedule files in those repos,
//! which people and Git change, and what the automation calls ask for
//! (`schedule-context`). Coc's `schedule/schedule-manager.ts`,
//! `repo-schedule-watcher.ts` and `schedule-context.ts`.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};

use coc_api::v1::Repo;
use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::store_service::RepoSchedules;
use coc_native_core::store::schedule_run::load_runs;
use coc_native_core::watch::{WatchBatch, WatchFilter, WatchService, WatchSubscription};
use serde_json::{json, Map, Value};
use tokio::runtime::Handle;

use crate::chat_database::ChatDatabase;
use crate::file_store::FileStore;
use crate::own_changes::OwnChanges;
use crate::own_skills::members;
use crate::schedule_runs::{blocking, js, run_json, ScheduleRuns};
use crate::services::pull_request_cache::now_ms;
use crate::stores::Stores;

const DEBOUNCE_MS: u32 = 300;

pub struct OwnSchedules {
    chats: ChatDatabase,
    files: FileStore,
    /// `None` while the schedules' clocks are left to Node.
    runs: Option<ScheduleRuns>,
    watcher: Arc<WatchService>,
    /// Whose folder each watch is.
    watches: Arc<Mutex<HashMap<u32, String>>>,
    /// The folder and the watch of each workspace.
    followed: tokio::sync::Mutex<HashMap<String, (String, Option<u32>)>>,
}

impl OwnSchedules {
    /// `None` unless this process owns the schedules.
    pub fn new(stores: &Stores, changes: Arc<OwnChanges>) -> Option<Self> {
        let (chats, files) = (stores.chats.clone()?, stores.schedules.clone()?);
        let runs = stores.schedule_runs.clone();
        let watches: Arc<Mutex<HashMap<u32, String>>> = Arc::default();
        let (of, told, runtime) = (watches.clone(), runs.clone(), Handle::current());
        let watcher = WatchService::new(move |batch: WatchBatch| {
            let known = of.lock().unwrap_or_else(PoisonError::into_inner);
            let Some(workspace) = known.get(&batch.subscription_id).cloned() else { return };
            if !batch.rescan && batch.paths.is_empty() {
                return;
            }
            let (runs, changes) = (told.clone(), changes.clone());
            runtime.spawn(async move {
                if let Some(runs) = runs {
                    runs.read_again(&workspace).await;
                }
                changes.tell("schedule-changed", &json!({ "workspaceId": workspace }));
            });
        });
        Some(Self {
            chats,
            files,
            runs,
            watcher: Arc::new(watcher),
            watches,
            followed: Default::default(),
        })
    }

    /// Keep the clocks and watch the schedule files of `repos`, and of no
    /// others.
    pub async fn follow(&self, repos: &[Repo], time_zone: &str) {
        // Over the clocks too: an older list must not follow a newer one.
        let mut followed = self.followed.lock().await;
        let folders: HashMap<&str, &str> =
            repos.iter().map(|repo| (&*repo.id, &*repo.root_path)).collect();
        let old: Vec<u32> = followed
            .extract_if(|id, (root, _)| folders.get(&**id) != Some(&&**root))
            .filter_map(|(_, (_, watch))| watch)
            .collect();
        let new: Vec<(String, String)> = folders
            .iter()
            .filter(|(id, _)| !followed.contains_key(**id))
            .map(|(id, root)| (id.to_string(), root.to_string()))
            .collect();
        let (watcher, watches) = (self.watcher.clone(), self.watches.clone());
        // It walks the folders, so not on a thread that serves requests.
        let added = tokio::task::spawn_blocking(move || {
            for watch in old {
                watches.lock().unwrap_or_else(PoisonError::into_inner).remove(&watch);
                if let Err(error) = watcher.unsubscribe(watch) {
                    eprintln!("[Schedule] cannot stop watching a folder: {error}");
                }
            }
            let watch = |(id, root): (String, String)| {
                let watch = watch(&watcher, &watches, &id, &root);
                (id, (root, watch))
            };
            new.into_iter().map(watch).collect::<Vec<_>>()
        });
        followed.extend(added.await.unwrap_or_default());
        if let Some(runs) = &self.runs {
            let all = repos.iter().map(|repo| (repo.id.clone(), repo.root_path.clone()));
            runs.follow(all.collect(), time_zone).await;
        }
    }

    /// A schedule of `workspace` was added, changed or deleted.
    pub async fn changed(&self, workspace: &str) {
        if let Some(runs) = &self.runs {
            runs.read_again(workspace).await;
        }
    }

    /// `schedule-context`: the workspaces a request covers, among `repos`, with
    /// what runs there and the latest runs.
    pub async fn context(
        &self,
        body: &Value,
        repos: Vec<Repo>,
        data_dir: &str,
        time_zone: String,
    ) -> Result<Value, String> {
        let database = self.chats.get().ok_or("the chat database is not open")?;
        let files = self.files.data_dir().ok_or("the schedules store is not open")?.to_owned();
        let given = |key: &str| body[key].as_str().unwrap_or_default().to_owned();
        let (project, repo) = (given("projectId"), given("repoId"));
        let (alone, no_runs) = (body["projectOnly"] == true, body["skipLastRun"] == true);
        let (runs, data_dir) = (self.runs.clone(), data_dir.to_owned());
        blocking(move || {
            let ids = scope(&data_dir, &repos, project, repo, alone);
            let workspace = |id: String| {
                let root = repos.iter().find(|repo| repo.id == id);
                let root = root.map(|repo| repo.root_path.as_str()).filter(|root| !root.is_empty());
                let mut last_runs = Map::new();
                if !no_runs {
                    let schedules = RepoSchedules::new(Path::new(&files), &id, root);
                    let mut entries = schedules.user_entries()?;
                    entries.extend(schedules.repo_entries(now_ms())?);
                    for entry in entries {
                        let schedule = js(&entry).prop("id").js_string();
                        let runs = load_runs(&database, &id, &schedule);
                        let runs = runs.map_err(|error| error.to_string())?;
                        if let Some(run) = runs.first() {
                            last_runs.insert(schedule, run_json(run));
                        }
                    }
                }
                let running = runs.as_ref().map(|runs| runs.running(&id)).unwrap_or_default();
                Ok(json!({ "id": id, "rootPath": root, "running": running, "lastRuns": last_runs }))
            };
            let workspaces = ids.into_iter().map(workspace).collect::<Result<Vec<_>, String>>()?;
            Ok(json!({ "timeZone": time_zone, "workspaces": workspaces }))
        })
        .await
    }
}

/// A project and its repos, one repo, or all.
fn scope(
    data_dir: &str,
    repos: &[Repo],
    project: String,
    repo: String,
    alone: bool,
) -> Vec<String> {
    if !project.is_empty() {
        let known = |repo: &Repo| {
            Js::obj(vec![
                ("id", Js::str(&*repo.id)),
                ("name", Js::str(&*repo.name)),
                ("rootPath", Js::str(&*repo.root_path)),
            ])
        };
        let mut ids = vec![project];
        if !alone {
            let known = Js::Arr(repos.iter().map(known).collect());
            for member in members(data_dir, &ids[0], known) {
                let id = member["workspaceId"].as_str().unwrap_or_default().to_owned();
                if !ids.contains(&id) {
                    ids.push(id);
                }
            }
        }
        return ids;
    }
    match repo.is_empty() {
        true => repos.iter().map(|repo| repo.id.clone()).collect(),
        false => vec![repo],
    }
}

fn watch(
    watcher: &WatchService,
    watches: &Mutex<HashMap<u32, String>>,
    workspace: &str,
    root: &str,
) -> Option<u32> {
    if root.is_empty() {
        return None;
    }
    let subscription = WatchSubscription {
        workspace_id: workspace.to_owned(),
        root: Path::new(root).join(".github").join("schedules"),
        recursive: false,
        filter: WatchFilter { ignore_dirs: vec![], extensions: vec![], respect_gitignore: false },
        debounce_ms: DEBOUNCE_MS,
    };
    match watcher.subscribe(subscription) {
        Ok(id) => {
            let mut watches = watches.lock().unwrap_or_else(PoisonError::into_inner);
            watches.insert(id, workspace.to_owned());
            Some(id)
        }
        Err(error) => {
            eprintln!("[Schedule] cannot watch the schedule files of {workspace}: {error}");
            None
        }
    }
}
