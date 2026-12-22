//! A registered repo's git summary (was `RepoTreeService.toRepoInfo` and its
//! `readRepoGitInfo` cache in coc's `server/repos/tree-service.ts`).
//!
//! Two short git reads per root: `rev-parse --short HEAD` and
//! `remote get-url origin`, each trimmed, `''` when it fails (not a repo, no
//! commit, no origin, no git). PR reads resolve the repo on every call, so a
//! root's reads are shared by concurrent callers and reused for
//! [`REPO_GIT_INFO_TTL_MS`] from when they started.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use crate::schedules::{iso_from_ms, js_trim};
use crate::transcripts::json::Json;

/// How long a repo's head sha and origin URL from git are reused.
pub const REPO_GIT_INFO_TTL_MS: f64 = 15_000.0;

/// Timeout of each git read.
pub const REPO_GIT_INFO_TIMEOUT_MS: u64 = 5_000;

/// `git rev-parse --short HEAD`.
pub const HEAD_SHA_ARGS: [&str; 3] = ["rev-parse", "--short", "HEAD"];

/// `git remote get-url origin`.
pub const ORIGIN_URL_ARGS: [&str; 3] = ["remote", "get-url", "origin"];

/// A repo's head sha and origin URL (`''` when git could not say).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RepoGitInfo {
    pub head_sha: String,
    pub remote_url: String,
}

/// Run both reads at once. `run` answers a git command's stdout, or `None`
/// when it failed.
pub fn read_repo_git_info(run: impl Fn(&[&str]) -> Option<String> + Sync) -> RepoGitInfo {
    let output = |args: &[&str]| run(args).map(|out| js_trim(&out).to_owned()).unwrap_or_default();
    std::thread::scope(|scope| {
        let head = scope.spawn(|| output(&HEAD_SHA_ARGS));
        let remote_url = output(&ORIGIN_URL_ARGS);
        let head_sha = head.join().unwrap_or_default();
        RepoGitInfo { head_sha, remote_url }
    })
}

/// One root's reads, started at `at` (epoch ms) and done once `info` is set.
#[derive(Debug)]
pub struct CachedRepoGitInfo {
    at: f64,
    info: OnceLock<RepoGitInfo>,
}

impl CachedRepoGitInfo {
    /// The reads' result when they have finished.
    pub fn get(&self) -> Option<&RepoGitInfo> {
        self.info.get()
    }

    /// The result, running `read` unless another caller already did (a
    /// concurrent caller waits for that read instead of starting its own).
    pub fn get_or_read(&self, read: impl FnOnce() -> RepoGitInfo) -> RepoGitInfo {
        self.info.get_or_init(read).clone()
    }
}

/// Per-root reads, keyed by the root path as given.
#[derive(Debug, Default)]
pub struct RepoGitInfoCache {
    entries: Mutex<HashMap<String, Arc<CachedRepoGitInfo>>>,
}

impl RepoGitInfoCache {
    pub fn new() -> Self {
        Self::default()
    }

    /// The root's entry while younger than [`REPO_GIT_INFO_TTL_MS`] at
    /// `now_ms`; otherwise a fresh one, started now, replaces it.
    pub fn entry(&self, root: &str, now_ms: f64) -> Arc<CachedRepoGitInfo> {
        let mut entries = self.entries.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(hit) = entries.get(root) {
            if now_ms - hit.at < REPO_GIT_INFO_TTL_MS {
                return hit.clone();
            }
        }
        let fresh = Arc::new(CachedRepoGitInfo { at: now_ms, info: OnceLock::new() });
        entries.insert(root.to_owned(), fresh.clone());
        fresh
    }

    /// Forget every root (tests).
    pub fn clear(&self) {
        self.entries.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clear();
    }
}

/// The process-wide cache the server uses.
pub fn shared_cache() -> &'static RepoGitInfoCache {
    static CACHE: OnceLock<RepoGitInfoCache> = OnceLock::new();
    CACHE.get_or_init(RepoGitInfoCache::new)
}

/// The workspace fields a `RepoInfo` is built from.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RepoWorkspace {
    pub id: String,
    /// `None` when the registry record lacks it (carried through as absent).
    pub name: Option<String>,
    pub root_path: String,
    pub remote_url: Option<String>,
}

/// The shared REST `RepoInfo`, in its key order.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RepoInfo {
    pub id: String,
    pub name: Option<String>,
    pub local_path: String,
    pub head_sha: String,
    pub cloned_at: String,
    /// The workspace's own remote when it has one, else git's origin; absent
    /// when neither is known.
    pub remote_url: Option<String>,
}

/// `toRepoInfo`: `clonedAt` is the time of the call (`now_ms`), and a
/// workspace's stored remote wins over the origin git reports.
pub fn repo_info(workspace: &RepoWorkspace, git: &RepoGitInfo, now_ms: f64) -> RepoInfo {
    let stored = workspace.remote_url.as_deref().filter(|url| !url.is_empty());
    let from_git = Some(git.remote_url.as_str()).filter(|url| !url.is_empty());
    RepoInfo {
        id: workspace.id.clone(),
        name: workspace.name.clone(),
        local_path: workspace.root_path.clone(),
        head_sha: git.head_sha.clone(),
        cloned_at: iso_from_ms(now_ms).unwrap_or_else(|_| iso_from_ms(0.0).unwrap_or_default()),
        remote_url: stored.or(from_git).map(str::to_owned),
    }
}

impl RepoInfo {
    /// `JSON.stringify` of the TypeScript object.
    pub fn to_json(&self) -> Json {
        let mut entries = vec![("id".to_owned(), Json::Str(self.id.clone()))];
        if let Some(name) = &self.name {
            entries.push(("name".to_owned(), Json::Str(name.clone())));
        }
        entries.extend([
            ("localPath".to_owned(), Json::Str(self.local_path.clone())),
            ("headSha".to_owned(), Json::Str(self.head_sha.clone())),
            ("clonedAt".to_owned(), Json::Str(self.cloned_at.clone())),
        ]);
        if let Some(url) = &self.remote_url {
            entries.push(("remoteUrl".to_owned(), Json::Str(url.clone())));
        }
        Json::Obj(entries)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn reads_trim_and_fall_back_to_empty() {
        let info = read_repo_git_info(|args| match args[0] {
            "rev-parse" => Some(" abc1234 \n".to_owned()),
            _ => None,
        });
        assert_eq!(info, RepoGitInfo { head_sha: "abc1234".into(), remote_url: String::new() });
    }

    #[test]
    fn entries_are_shared_until_the_ttl_passes() {
        let cache = RepoGitInfoCache::new();
        let reads = AtomicUsize::new(0);
        let read = || {
            reads.fetch_add(1, Ordering::SeqCst);
            RepoGitInfo { head_sha: "a".into(), remote_url: "u".into() }
        };
        cache.entry("/r", 1000.0).get_or_read(read);
        cache.entry("/r", 1000.0 + REPO_GIT_INFO_TTL_MS - 1.0).get_or_read(read);
        assert_eq!(reads.load(Ordering::SeqCst), 1);
        // The entry's age counts from when its read started, not from its last use.
        cache.entry("/r", 1000.0 + REPO_GIT_INFO_TTL_MS).get_or_read(read);
        assert_eq!(reads.load(Ordering::SeqCst), 2);
        cache.clear();
        assert!(cache.entry("/r", 1000.0 + REPO_GIT_INFO_TTL_MS).get().is_none());
    }

    #[test]
    fn repo_info_prefers_the_stored_remote() {
        let ws = RepoWorkspace {
            id: "w".into(),
            name: Some("n".into()),
            root_path: "/r".into(),
            remote_url: None,
        };
        let git = RepoGitInfo { head_sha: "abc".into(), remote_url: "https://o/git".into() };
        let info = repo_info(&ws, &git, 0.0);
        assert_eq!(info.remote_url.as_deref(), Some("https://o/git"));
        assert_eq!(
            info.to_json().stringify(),
            r#"{"id":"w","name":"n","localPath":"/r","headSha":"abc","clonedAt":"1970-01-01T00:00:00.000Z","remoteUrl":"https://o/git"}"#
        );
        let stored = RepoWorkspace { remote_url: Some("https://w".into()), ..ws.clone() };
        assert_eq!(repo_info(&stored, &git, 0.0).remote_url.as_deref(), Some("https://w"));
        let empty = RepoWorkspace { remote_url: Some(String::new()), ..ws };
        let none = repo_info(&empty, &RepoGitInfo::default(), 0.0);
        assert_eq!(none.remote_url, None);
        assert!(!none.to_json().stringify().contains("remoteUrl"));
    }
}
