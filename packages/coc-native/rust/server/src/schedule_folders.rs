//! The schedule files in the followed repos (`.github/schedules`), which people
//! and Git change: [`ScheduleRuns`] hears of each change.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};

use coc_api::v1::Repo;
use coc_native_core::watch::{WatchBatch, WatchFilter, WatchService, WatchSubscription};
use tokio::runtime::Handle;

use crate::schedule_runs::ScheduleRuns;

const DEBOUNCE_MS: u32 = 300;

pub struct ScheduleFolders {
    watcher: Arc<WatchService>,
    /// Whose folder each watch is.
    watches: Arc<Mutex<HashMap<u32, String>>>,
    /// The folder and the watch of each workspace.
    followed: HashMap<String, (String, Option<u32>)>,
}

impl ScheduleFolders {
    /// `runs` answers `None` once the server is gone, which owns this.
    pub fn new(runs: impl Fn() -> Option<ScheduleRuns> + Send + Sync + 'static) -> Self {
        let watches: Arc<Mutex<HashMap<u32, String>>> = Arc::default();
        let (of, runtime) = (watches.clone(), Handle::current());
        let watcher = WatchService::new(move |batch: WatchBatch| {
            let known = of.lock().unwrap_or_else(PoisonError::into_inner);
            let Some(workspace) = known.get(&batch.subscription_id).cloned() else { return };
            if !batch.rescan && batch.paths.is_empty() {
                return;
            }
            if let Some(runs) = runs() {
                runtime.spawn(async move { runs.changed(&workspace, "").await });
            }
        });
        Self { watcher: Arc::new(watcher), watches, followed: HashMap::new() }
    }

    /// Watch the schedule files of `repos`, and of no others.
    pub async fn follow(&mut self, repos: &[Repo]) {
        let folders: HashMap<&str, &str> =
            repos.iter().map(|repo| (&*repo.id, &*repo.root_path)).collect();
        let old: Vec<u32> = self
            .followed
            .extract_if(|id, (root, _)| folders.get(&**id) != Some(&&**root))
            .filter_map(|(_, (_, watch))| watch)
            .collect();
        let new: Vec<(String, String)> = folders
            .iter()
            .filter(|(id, _)| !self.followed.contains_key(**id))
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
        self.followed.extend(added.await.unwrap_or_default());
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
