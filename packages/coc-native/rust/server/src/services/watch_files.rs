//! The `files` target of `EventService.Watch`: what changed in the folders of
//! a repo, for as long as someone looks at them. The Node implementation is
//! `watchRepoFiles` in coc's `server/repos/explorer-watcher.ts`.
//!
//! A repo is watched once however many subscriptions it has, and for
//! [`KEEP_ALIVE`] after its last one: adding a watch walks the whole tree, and
//! a page drops its subscription and makes it again whenever its stream
//! reopens. The folder of a repo comes from Node's workspace list.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::time::Duration;

use coc_api::v1::FilesChanged;
use coc_native_core::repos::rules::changed_dirs;
use coc_native_core::watch::{WatchBatch, WatchFilter, WatchService, WatchSubscription};
use tokio::runtime::Handle;
use tokio::sync::broadcast::{self, error::RecvError};
use tokio::sync::OnceCell;

use super::{Code, ConnectError};
use crate::rpc::registered_repo_root;

const KEEP_ALIVE: Duration = Duration::from_secs(30);
const DEBOUNCE_MS: u32 = 150;
/// Folders the tree never shows, or that change all the time. `.git` is always
/// left out.
const IGNORED_DIRS: [&str; 1] = ["node_modules"];
/// Changes a slow client may fall behind before it is told to read all again.
const WAITING_CHANGES: usize = 256;

type Changes = broadcast::Sender<FilesChanged>;

/// The repos watched now.
#[derive(Clone, Default)]
pub struct FileWatches(Arc<Mutex<HashMap<String, Weak<RepoWatch>>>>);

impl FileWatches {
    /// Watches a repo's files; once this answers, every change is reported.
    pub async fn open(&self, node: SocketAddr, repo: String) -> Result<WatchedFiles, ConnectError> {
        if repo.is_empty() {
            return Err(ConnectError::new(Code::InvalidArgument, "repo_id is required"));
        }
        let (watch, changes) = {
            let mut watches = locked(&self.0);
            watches.retain(|_, watch| watch.strong_count() > 0);
            let known = watches.get(&repo).and_then(Weak::upgrade);
            let watch = known.unwrap_or_default();
            watches.insert(repo.clone(), Arc::downgrade(&watch));
            let changes = watch.changes.subscribe();
            (watch, changes)
        };
        // On a task of its own: when the client leaves meanwhile, the watch is
        // still kept track of, and ends with `RepoWatch`.
        let (starting, id) = (watch.clone(), repo.clone());
        let started = tokio::spawn(async move { starting.start(node, id).await }).await;
        if let Err(error) = started.unwrap_or_else(|error| Err(error.to_string())) {
            eprintln!("[coc-server] watching the files of {repo} failed: {error}");
            let message = format!("cannot watch the files of {repo}");
            return Err(ConnectError::new(Code::Unavailable, message));
        }
        Ok(WatchedFiles { watch, changes })
    }
}

/// One subscription to a watched repo.
pub struct WatchedFiles {
    watch: Arc<RepoWatch>,
    changes: broadcast::Receiver<FilesChanged>,
}

impl WatchedFiles {
    pub async fn next(&mut self) -> FilesChanged {
        match self.changes.recv().await {
            Ok(changed) => changed,
            // `Closed` can't be: `watch` holds the sender.
            Err(RecvError::Lagged(_) | RecvError::Closed) => {
                self.changes = self.watch.changes.subscribe();
                FilesChanged { dirs: vec![], rescan: true }
            }
        }
    }
}

impl Drop for WatchedFiles {
    fn drop(&mut self) {
        let watch = self.watch.clone();
        // Without a runtime this process is stopping.
        if let Ok(runtime) = Handle::try_current() {
            runtime.spawn(async move {
                tokio::time::sleep(KEEP_ALIVE).await;
                drop(watch);
            });
        }
    }
}

/// The watch of one repo, which ends with the last holder of it.
struct RepoWatch {
    changes: Changes,
    started: OnceCell<Started>,
}

impl Default for RepoWatch {
    fn default() -> Self {
        Self { changes: broadcast::Sender::new(WAITING_CHANGES), started: OnceCell::new() }
    }
}

impl RepoWatch {
    async fn start(&self, node: SocketAddr, repo: String) -> Result<(), String> {
        let start = || async {
            let root = registered_repo_root(node, &repo).await.map_err(|error| error.to_string())?;
            let root = root.ok_or("the repo is not registered")?;
            let changes = self.changes.clone();
            let add = move || Started::new(repo, root, changes);
            tokio::task::spawn_blocking(add).await.map_err(|error| error.to_string())?
        };
        self.started.get_or_try_init(start).await.map(|_| ())
    }
}

/// The process's one watcher, and who hears of each of its subscriptions.
struct Watcher {
    service: WatchService,
    listeners: Arc<Mutex<HashMap<u32, Changes>>>,
}

impl Watcher {
    fn get() -> Arc<Self> {
        static WATCHER: Mutex<Option<Arc<Watcher>>> = Mutex::new(None);
        let make = || {
            let listeners = Arc::<Mutex<HashMap<u32, Changes>>>::default();
            let of = listeners.clone();
            let service = WatchService::new(move |batch| {
                if let Some(changes) = locked(&of).get(&batch.subscription_id) {
                    // An error means that nobody looks now.
                    let _ = changes.send(changed(batch));
                }
            });
            Arc::new(Self { service, listeners })
        };
        locked(&WATCHER).get_or_insert_with(make).clone()
    }
}

/// A watch that runs until it is dropped.
struct Started {
    watcher: Arc<Watcher>,
    id: u32,
}

impl Started {
    /// Walks the whole tree, so not for a thread that serves requests.
    fn new(repo: String, root: String, changes: Changes) -> Result<Self, String> {
        let watcher = Watcher::get();
        let filter = WatchFilter {
            ignore_dirs: IGNORED_DIRS.map(str::to_owned).into(),
            extensions: vec![],
            respect_gitignore: true,
        };
        let subscription = WatchSubscription {
            workspace_id: repo,
            root: root.into(),
            recursive: true,
            filter,
            debounce_ms: DEBOUNCE_MS,
        };
        let id = watcher.service.subscribe(subscription).map_err(|error| error.to_string())?;
        locked(&watcher.listeners).insert(id, changes);
        Ok(Self { watcher, id })
    }
}

impl Drop for Started {
    fn drop(&mut self) {
        let (watcher, id) = (self.watcher.clone(), self.id);
        locked(&watcher.listeners).remove(&id);
        // Waits for the watcher's thread.
        std::thread::spawn(move || watcher.service.unsubscribe(id));
    }
}

fn changed(batch: WatchBatch) -> FilesChanged {
    let dirs = if batch.rescan { vec![] } else { changed_dirs(&batch.paths) };
    FilesChanged { dirs, rescan: batch.rescan }
}

fn locked<T>(shared: &Mutex<T>) -> MutexGuard<'_, T> {
    shared.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn a_repo_stays_watched_for_a_while_after_its_last_subscription() {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path().to_string_lossy().into_owned();
        let watch = Arc::new(RepoWatch::default());
        let started = Started::new("w".into(), root, watch.changes.clone()).unwrap();
        let (watcher, id) = (started.watcher.clone(), started.id);
        assert!(watch.started.set(started).is_ok());
        let kept = Arc::downgrade(&watch);
        let changes = watch.changes.subscribe();
        drop(WatchedFiles { watch, changes });

        tokio::time::sleep(KEEP_ALIVE / 2).await;
        // A stream that reopens finds it still running.
        let watch = kept.upgrade().unwrap();
        assert!(locked(&watcher.listeners).contains_key(&id));
        let changes = watch.changes.subscribe();
        drop(WatchedFiles { watch, changes });
        tokio::time::sleep(KEEP_ALIVE * 3 / 4).await;
        assert!(kept.upgrade().is_some());

        tokio::time::sleep(KEEP_ALIVE / 2).await;
        assert!(kept.upgrade().is_none());
        assert!(!locked(&watcher.listeners).contains_key(&id));
    }

    #[tokio::test]
    async fn a_client_that_falls_behind_reads_everything_again() {
        let watch = Arc::new(RepoWatch::default());
        let changes = watch.changes.subscribe();
        let mut watched = WatchedFiles { watch: watch.clone(), changes };
        let one = FilesChanged { dirs: vec!["src".into()], rescan: false };
        for _ in 0..=WAITING_CHANGES {
            watch.changes.send(one.clone()).unwrap();
        }
        assert_eq!(watched.next().await, FilesChanged { dirs: vec![], rescan: true });
        watch.changes.send(one.clone()).unwrap();
        assert_eq!(watched.next().await, one);
    }
}
