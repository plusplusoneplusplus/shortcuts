//! Which notes roots have a search index, and when each index refreshes.
//!
//! One scope per workspace and root id, never shared by path: two workspaces
//! may see the same folder under different rules. Dropping a workspace or a
//! root also bars it until it is registered again, so a late search cannot
//! bring it back.
//!
//! No I/O here. coc builds the indexes, holds the watch subscriptions and
//! reports what happened; a [`Refresh`] says what to do next, and at most one
//! runs per scope.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;

use super::with_host_path;
use crate::notes_roots::DEFAULT_ROOT_ID;

/// More changed files than this refresh the whole index.
const MAX_INCREMENTAL_PATHS: usize = 1_024;

/// One root to search, already authorized.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Scope {
    pub workspace_id: String,
    pub root_id: String,
    pub absolute_path: String,
    pub is_default: bool,
    pub is_task_derived: bool,
}

/// An index refresh to run: the whole index, or these files.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Refresh {
    Full,
    Files(Vec<String>),
}

/// The scope a search uses.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Opened {
    pub scope: u32,
    /// The scope is new: subscribe to `absolute_path`, or [`SearchScopes::close`]
    /// it when that fails.
    pub created: bool,
    pub absolute_path: String,
    /// The scope this one replaces, when the root moved.
    pub closed: Option<u32>,
}

#[derive(Debug)]
struct Entry {
    scope: Scope,
    pending: Vec<String>,
    /// A full refresh is due.
    recover: bool,
    changes: u64,
    /// `changes` when the running refresh started.
    refreshing: Option<u64>,
}

/// Every search scope of the server.
#[derive(Debug, Default)]
pub struct SearchScopes {
    next: u32,
    entries: HashMap<u32, Entry>,
    barred_workspaces: HashSet<String>,
    barred_roots: HashMap<String, HashSet<String>>,
    disposed: bool,
}

/// The key two spellings of one path share.
fn comparison_path(path: &str) -> String {
    let normalized = with_host_path(|np| np.resolve(&[path]));
    if cfg!(windows) {
        normalized.to_lowercase()
    } else {
        normalized
    }
}

/// A watched path as the index names it: relative, forward slashes. `None`
/// when it is not a Markdown file inside the root, e.g. a renamed folder.
pub fn index_path(raw: &str) -> Option<String> {
    static DRIVE: LazyLock<Regex> = LazyLock::new(|| Regex::new("^[A-Za-z]:").unwrap());
    let forward = raw.replace('\\', "/");
    if raw.contains('\0') || forward.starts_with('/') || DRIVE.is_match(raw) {
        return None;
    }
    let segments: Vec<&str> = forward.split('/').filter(|s| !s.is_empty() && *s != ".").collect();
    if segments.contains(&"..") {
        return None;
    }
    Some(segments.join("/")).filter(|p| p.ends_with(".md"))
}

impl Entry {
    fn start_refresh(&mut self) -> Option<Refresh> {
        if self.refreshing.is_some() || (!self.recover && self.pending.is_empty()) {
            return None;
        }
        self.refreshing = Some(self.changes);
        let files = std::mem::take(&mut self.pending);
        Some(if std::mem::take(&mut self.recover) { Refresh::Full } else { Refresh::Files(files) })
    }
}

impl SearchScopes {
    pub fn new() -> Self {
        Self::default()
    }

    /// The scope to search, created when this root has none. The error is
    /// why the root cannot be searched.
    pub fn open(&mut self, scope: Scope) -> Result<Opened, String> {
        if self.disposed {
            return Err("Notes search service is disposed".to_owned());
        }
        if self.barred_workspaces.contains(&scope.workspace_id) {
            return Err(format!("Notes search workspace '{}' is unavailable", scope.workspace_id));
        }
        if self.barred_roots.get(&scope.workspace_id).is_some_and(|r| r.contains(&scope.root_id)) {
            return Err(format!("Notes search root '{}' is unavailable", scope.root_id));
        }
        let absolute_path = with_host_path(|np| np.resolve(&[&scope.absolute_path]));
        let scope = Scope { absolute_path: absolute_path.clone(), ..scope };

        let existing = self.find(&scope.workspace_id, &scope.root_id);
        if let Some(id) = existing {
            let held = &self.entries[&id].scope;
            if held.is_default == scope.is_default
                && held.is_task_derived == scope.is_task_derived
                && comparison_path(&held.absolute_path) == comparison_path(&absolute_path)
            {
                return Ok(Opened { scope: id, created: false, absolute_path, closed: None });
            }
            self.entries.remove(&id);
        }
        self.next += 1;
        let entry =
            Entry { scope, pending: Vec::new(), recover: false, changes: 0, refreshing: None };
        self.entries.insert(self.next, entry);
        Ok(Opened { scope: self.next, created: true, absolute_path, closed: existing })
    }

    fn find(&self, workspace_id: &str, root_id: &str) -> Option<u32> {
        self.entries
            .iter()
            .find(|(_, e)| e.scope.workspace_id == workspace_id && e.scope.root_id == root_id)
            .map(|(id, _)| *id)
    }

    pub fn has(&self, workspace_id: &str, root_id: &str) -> bool {
        self.find(workspace_id, root_id).is_some()
    }

    /// Whether the scope is still in use.
    pub fn is_open(&self, scope: u32) -> bool {
        self.entries.contains_key(&scope)
    }

    /// Forget a scope whose subscription failed.
    pub fn close(&mut self, scope: u32) {
        self.entries.remove(&scope);
    }

    /// Remove the scopes `gone` picks; returns their ids, oldest first.
    fn remove_where(&mut self, gone: impl Fn(&Scope) -> bool) -> Vec<u32> {
        let mut ids: Vec<u32> =
            self.entries.iter().filter(|(_, e)| gone(&e.scope)).map(|(id, _)| *id).collect();
        ids.sort_unstable();
        for id in &ids {
            self.entries.remove(id);
        }
        ids
    }

    /// Drop one root and bar it; returns the closed scopes.
    pub fn evict_root(&mut self, workspace_id: &str, root_id: &str) -> Vec<u32> {
        self.barred_roots.entry(workspace_id.to_owned()).or_default().insert(root_id.to_owned());
        self.remove_where(|s| s.workspace_id == workspace_id && s.root_id == root_id)
    }

    /// Drop a workspace and bar it; returns the closed scopes.
    pub fn evict_workspace(&mut self, workspace_id: &str) -> Vec<u32> {
        self.barred_workspaces.insert(workspace_id.to_owned());
        self.remove_where(|s| s.workspace_id == workspace_id)
    }

    /// Allow a workspace that was registered again.
    pub fn activate_workspace(&mut self, workspace_id: &str) {
        self.barred_workspaces.remove(workspace_id);
        self.barred_roots.remove(workspace_id);
    }

    /// Match the workspace's scopes to the roots it has now: these are
    /// allowed again, the others are evicted. With `configured_only`, the
    /// default root and task-derived roots are left alone.
    pub fn reconcile_roots(
        &mut self,
        workspace_id: &str,
        root_ids: &[String],
        configured_only: bool,
    ) -> Vec<u32> {
        if let Some(barred) = self.barred_roots.get_mut(workspace_id) {
            barred.retain(|id| !root_ids.contains(id));
        }
        let gone: Vec<String> = self
            .entries
            .values()
            .map(|e| &e.scope)
            .filter(|s| s.workspace_id == workspace_id && !root_ids.contains(&s.root_id))
            .filter(|s| !configured_only || (s.root_id != DEFAULT_ROOT_ID && !s.is_task_derived))
            .map(|s| s.root_id.clone())
            .collect();
        let mut closed: Vec<u32> =
            gone.iter().flat_map(|root_id| self.evict_root(workspace_id, root_id)).collect();
        closed.sort_unstable();
        closed
    }

    /// Close everything and refuse later searches.
    pub fn dispose(&mut self) -> Vec<u32> {
        self.disposed = true;
        self.barred_workspaces.clear();
        self.barred_roots.clear();
        self.remove_where(|_| true)
    }

    /// Files changed under the scope's root; returns the refresh to start.
    /// A path that is not a Markdown file may be a renamed or deleted folder,
    /// so it refreshes the whole index.
    pub fn changed(&mut self, scope: u32, paths: &[String], rescan: bool) -> Option<Refresh> {
        let entry = self.entries.get_mut(&scope)?;
        if !rescan && paths.is_empty() {
            return None;
        }
        entry.changes += 1;
        entry.recover |= rescan;
        let mut seen: HashSet<String> = entry.pending.iter().cloned().collect();
        for raw in paths {
            if entry.recover {
                break;
            }
            match index_path(raw) {
                Some(path) if seen.insert(path.clone()) => entry.pending.push(path),
                Some(_) => {}
                None => entry.recover = true,
            }
            entry.recover |= entry.pending.len() > MAX_INCREMENTAL_PATHS;
        }
        if entry.recover {
            entry.pending.clear();
        }
        entry.start_refresh()
    }

    /// The scope's refresh ended; returns the next one to start. After a
    /// failure the index keeps its last snapshot and is rebuilt whole, once
    /// something else changes.
    pub fn refreshed(&mut self, scope: u32, failed: bool) -> Option<Refresh> {
        let entry = self.entries.get_mut(&scope)?;
        let started = entry.refreshing.take()?;
        entry.recover |= failed;
        if failed && entry.changes == started {
            return None;
        }
        entry.start_refresh()
    }
}
