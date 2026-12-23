//! `MultiRepoQueueRouter`'s repo id <-> root path registry. Paths are keyed
//! as Node's `path.resolve` gives them for the flavour asked (`win32` or
//! posix), against the caller's `process.cwd()`. Both maps keep `Map`
//! insertion order.

use coc_base::workspace::win32_resolve_in;

/// A registration that moved a repo id to another path.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RepoMove {
    pub previous: String,
    pub next: String,
}

#[derive(Clone, Debug, Default)]
pub struct RepoIdPaths {
    /// repo id -> resolved root path.
    id_to_path: Vec<(String, String)>,
    /// resolved root path -> repo id.
    path_to_id: Vec<(String, String)>,
}

/// `path.resolve(p)` for the flavour, `cwd` standing for `process.cwd()`.
pub fn resolve(win32: bool, cwd: &str, p: &str) -> String {
    if win32 {
        return win32_resolve_in(cwd, p, &[]);
    }
    let joined = if p.starts_with('/') {
        p.to_owned()
    } else if p.is_empty() {
        cwd.to_owned()
    } else {
        format!("{cwd}/{p}")
    };
    let normalized = crate::forge_skills::node_path::posix_normalize(&format!(
        "/{}",
        joined.trim_start_matches('/')
    ));
    if normalized.len() > 1 {
        normalized.trim_end_matches('/').to_owned()
    } else {
        normalized
    }
}

fn get<'a>(map: &'a [(String, String)], key: &str) -> Option<&'a String> {
    map.iter().find(|(k, _)| k == key).map(|(_, v)| v)
}

/// `Map.prototype.set`: an existing key keeps its place.
fn set(map: &mut Vec<(String, String)>, key: String, value: String) {
    match map.iter_mut().find(|(k, _)| *k == key) {
        Some(entry) => entry.1 = value,
        None => map.push((key, value)),
    }
}

impl RepoIdPaths {
    pub fn new() -> Self {
        Self::default()
    }

    /// The resolved path registered for `repo_id`.
    pub fn path_for(&self, repo_id: &str) -> Option<String> {
        get(&self.id_to_path, repo_id).cloned()
    }

    /// The repo id registered at exactly `root_path` (resolved).
    pub fn id_at(&self, win32: bool, cwd: &str, root_path: &str) -> Option<String> {
        get(&self.path_to_id, &resolve(win32, cwd, root_path)).cloned()
    }

    /// `getRepoIdForPath`: the exact registration, else the longest
    /// registered path `root_path` lies under, else the resolved path.
    pub fn id_for(&self, win32: bool, cwd: &str, root_path: &str) -> String {
        let resolved = resolve(win32, cwd, root_path);
        if let Some(id) = get(&self.path_to_id, &resolved) {
            return id.clone();
        }
        let sep = if win32 { '\\' } else { '/' };
        let mut best: Option<&String> = None;
        let mut best_len = 0;
        for (path, id) in &self.path_to_id {
            let len = path.encode_utf16().count();
            if len > best_len
                && resolved.len() > path.len()
                && resolved.starts_with(path.as_str())
                && resolved[path.len()..].starts_with(sep)
            {
                best = Some(id);
                best_len = len;
            }
        }
        best.cloned().unwrap_or(resolved)
    }

    /// The move `register` would make: the id is registered at another path.
    pub fn planned_move(
        &self,
        win32: bool,
        cwd: &str,
        repo_id: &str,
        root_path: &str,
    ) -> Option<RepoMove> {
        let next = resolve(win32, cwd, root_path);
        let previous = self.path_for(repo_id)?;
        (!previous.is_empty() && previous != next).then_some(RepoMove { previous, next })
    }

    /// `registerRepoId`'s map changes; answers the move it made.
    pub fn register(
        &mut self,
        win32: bool,
        cwd: &str,
        repo_id: &str,
        root_path: &str,
    ) -> Option<RepoMove> {
        let moved = self.planned_move(win32, cwd, repo_id, root_path);
        if let Some(m) = &moved {
            self.path_to_id.retain(|(k, _)| *k != m.previous);
        }
        let resolved = resolve(win32, cwd, root_path);
        set(&mut self.id_to_path, repo_id.to_owned(), resolved.clone());
        set(&mut self.path_to_id, resolved, repo_id.to_owned());
        moved
    }

    pub fn clear(&mut self) {
        self.id_to_path.clear();
        self.path_to_id.clear();
    }
}
