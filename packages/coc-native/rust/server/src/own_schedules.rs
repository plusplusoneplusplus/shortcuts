//! Schedules when no Node server runs (`own_answers`): which repos and projects
//! [`ScheduleRuns`] keeps the clocks of, and the schedule files in those repos,
//! which people and Git change. Coc's `schedule/schedule-manager.ts` and
//! `repo-schedule-watcher.ts`.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};

use coc_api::v1::Repo;
use coc_native_core::watch::{WatchBatch, WatchFilter, WatchService, WatchSubscription};
use serde_json::json;
use tokio::runtime::Handle;

use crate::own_changes::OwnChanges;
use crate::schedule_runs::ScheduleRuns;
use crate::stores::Stores;

const DEBOUNCE_MS: u32 = 300;

pub struct OwnSchedules {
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
        stores.chats.as_ref().and(stores.schedules.as_ref())?;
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
        Some(Self { runs, watcher: Arc::new(watcher), watches, followed: Default::default() })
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
