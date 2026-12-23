//! Text search in notes roots for `file_notes`: an index per root that a
//! search opened, kept fresh by a watch on its folder. Was coc's
//! `server/notes/notes-search-service.ts`; which scopes exist and what each
//! change refreshes are `coc_native_core::notes_files::search_scopes`, the
//! rules Node uses too.
//!
//! This process does not hear when a workspace or root goes away, so an index
//! no search used for [`IDLE`] is dropped instead.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::time::{Duration, Instant};

use coc_native_core::notes_files::search_scopes::{Refresh, Scope, SearchScopes};
use coc_native_core::notes_index::{NotesIndex, NotesIndexOptions, NotesSearchResponse};
use coc_native_core::watch::{WatchBatch, WatchFilter, WatchService, WatchSubscription};

const IDLE: Duration = Duration::from_secs(30 * 60);
const DEBOUNCE_MS: u32 = 300;

/// The index and subscription of one open scope.
struct Entry {
    root: PathBuf,
    skip_symlinks: bool,
    subscription: u32,
    used: Instant,
    /// Held across the first build, so searches meanwhile share it.
    index: Arc<Mutex<Option<NotesIndex>>>,
}

#[derive(Default)]
struct Scopes {
    rules: SearchScopes,
    /// By scope id.
    entries: HashMap<u32, Entry>,
}

#[derive(Default)]
struct Shared {
    scopes: Mutex<Scopes>,
}

/// The search indexes of this process. Its calls block.
#[derive(Clone, Default)]
pub struct NotesSearch {
    shared: Arc<Shared>,
    /// Started by the first search.
    watch: Arc<Mutex<Option<Arc<WatchService>>>>,
}

fn held<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl NotesSearch {
    /// Searches one already authorized root.
    pub fn search(&self, scope: Scope, query: &str) -> Result<NotesSearchResponse, String> {
        let watch = self.watch();
        let id = self.open(&watch, scope)?;
        // One that is dropped meanwhile still answers this search.
        let index = self.shared.index(id).ok_or("Notes search scope closed")??;
        Ok(index.search(query))
    }

    fn watch(&self) -> Arc<WatchService> {
        let mut watch = held(&self.watch);
        let shared: Weak<Shared> = Arc::downgrade(&self.shared);
        let start = || {
            Arc::new(WatchService::new(move |batch| {
                if let Some(shared) = shared.upgrade() {
                    shared.changed(batch);
                }
            }))
        };
        Arc::clone(watch.get_or_insert_with(start))
    }

    fn open(&self, watch: &WatchService, scope: Scope) -> Result<u32, String> {
        let mut scopes = held(&self.shared.scopes);
        let mut closed: Vec<Entry> = Vec::new();
        let idle: Vec<u32> = scopes
            .entries
            .iter()
            .filter(|(_, entry)| entry.used.elapsed() >= IDLE)
            .map(|(id, _)| *id)
            .collect();
        for id in idle {
            scopes.rules.close(id);
            closed.extend(scopes.entries.remove(&id));
        }
        let (workspace_id, skip_symlinks) = (scope.workspace_id.clone(), !scope.is_default);
        let opened = scopes.rules.open(scope)?;
        closed.extend(opened.closed.and_then(|id| scopes.entries.remove(&id)));
        for entry in closed {
            if let Err(error) = watch.unsubscribe(entry.subscription) {
                eprintln!("[coc-server] a notes watch did not end: {error}");
            }
        }
        if !opened.created {
            if let Some(entry) = scopes.entries.get_mut(&opened.scope) {
                entry.used = Instant::now();
            }
            return Ok(opened.scope);
        }
        let root = PathBuf::from(&opened.absolute_path);
        let subscribed = watch.subscribe(WatchSubscription {
            workspace_id,
            root: root.clone(),
            recursive: true,
            filter: WatchFilter::default(),
            debounce_ms: DEBOUNCE_MS,
        });
        let subscription = subscribed.map_err(|error| {
            scopes.rules.close(opened.scope);
            error.to_string()
        })?;
        let (used, index) = (Instant::now(), Arc::default());
        let entry = Entry { root, skip_symlinks, subscription, used, index };
        scopes.entries.insert(opened.scope, entry);
        Ok(opened.scope)
    }
}

impl Shared {
    /// The scope's index, built on first use; `None` once it is closed.
    fn index(&self, id: u32) -> Option<Result<NotesIndex, String>> {
        let (root, skip_symlinks, slot) = {
            let scopes = held(&self.scopes);
            let entry = scopes.entries.get(&id)?;
            (entry.root.clone(), entry.skip_symlinks, Arc::clone(&entry.index))
        };
        let mut slot = held(&slot);
        if let Some(index) = slot.as_ref() {
            return Some(Ok(index.clone()));
        }
        let built = NotesIndex::build(root.clone(), NotesIndexOptions { skip_symlinks });
        Some(match built {
            Ok(index) => Ok(slot.insert(index).clone()),
            Err(error) => {
                Err(format!("failed to build Notes index for {}: {error}", root.display()))
            }
        })
    }

    /// Files changed under a watched root.
    fn changed(self: Arc<Self>, batch: WatchBatch) {
        let mut scopes = held(&self.scopes);
        let of = |(id, entry): (&u32, &Entry)| {
            (entry.subscription == batch.subscription_id).then_some(*id)
        };
        let Some(id) = scopes.entries.iter().find_map(of) else { return };
        let next = scopes.rules.changed(id, &batch.paths, batch.rescan);
        drop(scopes);
        if let Some(next) = next {
            // Not on the watch's own thread: it delivers every root's changes.
            std::thread::spawn(move || self.refresh(id, next));
        }
    }

    /// Runs a scope's refreshes one after another until none is due.
    fn refresh(&self, id: u32, first: Refresh) {
        let mut next = Some(first);
        while let Some(due) = next {
            let Some(index) = self.index(id) else { return };
            let done = index.and_then(|index| {
                let done = match &due {
                    Refresh::Full => index.refresh(),
                    Refresh::Files(files) => index.refresh_changed(files),
                };
                done.map_err(|error| error.to_string())
            });
            if let Err(error) = &done {
                // The index keeps its last snapshot; the next change rebuilds it.
                eprintln!("[coc-server] a notes search index was not refreshed: {error}");
            }
            next = held(&self.scopes).rules.refreshed(id, done.is_err());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn a_search_sees_later_changes_and_follows_a_moved_root() {
        let folder = tempfile::tempdir().unwrap();
        let (one, two) = (folder.path().join("one"), folder.path().join("two"));
        for root in [&one, &two] {
            fs::create_dir(root).unwrap();
        }
        fs::write(one.join("a.md"), "needle").unwrap();
        let scope = |root: &PathBuf| Scope {
            workspace_id: "ws".into(),
            root_id: "default".into(),
            absolute_path: root.to_string_lossy().into_owned(),
            is_default: true,
            is_task_derived: false,
        };
        let search = NotesSearch::default();
        let paths = |root| -> Vec<String> {
            let found = search.search(scope(root), "needle").unwrap();
            found.results.into_iter().map(|result| result.path).collect()
        };
        assert_eq!(paths(&one), ["a.md"]);
        fs::write(one.join("b.md"), "a needle").unwrap();
        let until = Instant::now() + Duration::from_secs(20);
        while paths(&one).len() < 2 {
            assert!(Instant::now() < until, "the new note was never found");
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(paths(&two).is_empty());
        assert_eq!(held(&search.shared.scopes).entries.len(), 1);
    }
}
