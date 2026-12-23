//! Unified diffs for the files a Codex turn changes.
//!
//! Codex reports which files a patch touched, not what changed.
//! [`FileDiffTracker`] notes the dirty files when the turn starts, then
//! compares each reported file with its last known content: the previous
//! diff's, the turn start's for a file that was already dirty, or `HEAD`'s.
//!
//! Display metadata only: outside a repository, and after any failure, there
//! is no diff and never an error.
//!
//! Ported from `CodexFileChangeDiffTracker` (coc's agent
//! `codex-sdk-service.ts`), pinned by `tests/fixtures/codex_service`.

use std::collections::HashMap;
use std::fs;
use std::path::Path;

use coc_base::paths::{parse_wsl_unc_path, to_wsl_unc_path};
use coc_base::workspace::{node_path_resolve, node_path_resolve_from};

use super::options::display_path;
use crate::forge_skills::node_path::{is_absolute, posix_normalize, SEP};
use crate::git::commit::file_content_at_commit;
use crate::git::diff::diff_no_index;
use crate::git::repo::discover_workdir;
use crate::git::{run_git, GitCommandOptions, GitError};
use crate::schedules::js_trim;

const WIN32: bool = cfg!(windows);
const GIT_TIMEOUT_MS: u64 = 5000;

/// A file's content; `None` when there is no such file.
type Snapshot = Option<String>;

/// One turn's file baselines.
#[derive(Debug, Default)]
pub struct FileDiffTracker {
    cwd: Option<String>,
    /// The repository, once [`Self::start`] found one.
    repo: Option<Repo>,
    dirty_start: HashMap<String, Snapshot>,
    last: HashMap<String, Snapshot>,
}

#[derive(Debug)]
struct Repo {
    /// The root with symlinks resolved.
    root: String,
    /// Every spelling of the root an absolute path may use.
    aliases: Vec<String>,
}

impl FileDiffTracker {
    pub fn new(cwd: Option<String>) -> Self {
        Self { cwd: cwd.filter(|cwd| !cwd.is_empty()), ..Self::default() }
    }

    /// Finds the repository and notes the files that are dirty before the turn.
    pub fn start(&mut self) {
        let Some(cwd) = &self.cwd else { return };
        let Ok(Some(found)) = discover_workdir(Path::new(&node_path_resolve(WIN32, cwd))) else {
            return;
        };
        let root = fs::canonicalize(&found).map_or_else(|_| found.clone(), |p| display_path(&p));
        let repo = Repo::new(root, &found);
        let Ok(dirty) = repo.dirty_paths() else { return };
        self.dirty_start =
            dirty.into_iter().map(|path| (path.clone(), repo.worktree(&path))).collect();
        self.repo = Some(repo);
    }

    /// The diffs of the changed files since they were last seen, one after
    /// the other; `None` when nothing in the repository changed.
    pub fn diff(&mut self, changed: &[String]) -> Option<String> {
        let repo = self.repo.as_ref()?;
        // Codex in WSL reports Linux paths.
        let wsl = self.cwd.as_deref().and_then(parse_wsl_unc_path);
        let mut parts = Vec::new();
        for path in changed {
            let host_path = match &wsl {
                Some(wsl) if path.starts_with('/') => to_wsl_unc_path(path, Some(&wsl.distro)),
                _ => path.clone(),
            };
            let Some(path) = repo.relative(&host_path) else { continue };
            let known = self.last.get(&path).or_else(|| self.dirty_start.get(&path));
            let before = known.cloned().unwrap_or_else(|| repo.head(&path));
            let after = repo.worktree(&path);
            let diff = diff_snapshots(&path, &before, &after).ok()?;
            let diff = diff.trim_end_matches(is_js_space);
            if !diff.is_empty() {
                parts.push(diff.to_owned());
            }
            self.last.insert(path, after);
        }
        (!parts.is_empty()).then(|| format!("{}\n", parts.join("\n")))
    }
}

impl Repo {
    fn new(root: String, found: &str) -> Self {
        let mut aliases = vec![node_path_resolve(WIN32, &root)];
        let found = node_path_resolve(WIN32, found);
        if comparable(&found) != comparable(&aliases[0]) {
            aliases.push(found);
        }
        Self { root, aliases }
    }

    /// Paths `git status` lists, relative to the root. NUL-separated output
    /// keeps names git would otherwise quote.
    fn dirty_paths(&self) -> Result<Vec<String>, GitError> {
        let args = ["status", "--porcelain=v1", "-z", "--untracked-files=all"].map(str::to_owned);
        let output = run_git(Path::new(&self.root), &args, &git_options())?;
        let mut entries = output.split('\0').filter(|entry| !entry.is_empty());
        let mut paths = Vec::new();
        while let Some(entry) = entries.next() {
            let Some(path) = entry.get(3..).and_then(|path| self.relative(path)) else { continue };
            paths.push(path);
            if entry.starts_with(['R', 'C']) {
                entries.next(); // the old name
            }
        }
        Ok(paths)
    }

    fn head(&self, path: &str) -> Snapshot {
        file_content_at_commit(Path::new(&self.root), "HEAD", path).ok().flatten()
    }

    fn worktree(&self, path: &str) -> Snapshot {
        let full = node_path_resolve_from(WIN32, &self.root, path);
        strip_root(&full, &self.root)?;
        fs::read(full).ok().map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
    }

    /// A reported path relative to the root, with forward slashes; `None`
    /// for one outside it.
    fn relative(&self, path: &str) -> Option<String> {
        let raw = js_trim(path).replace('\\', "/");
        if raw.is_empty() {
            return None;
        }
        let drive =
            matches!(raw.as_bytes(), [letter, b':', b'/', ..] if letter.is_ascii_alphabetic());
        if drive && !WIN32 {
            return None;
        }
        if drive || is_absolute(&raw) {
            let full = node_path_resolve(WIN32, &raw);
            let inside = self.aliases.iter().find_map(|alias| strip_root(&full, alias))?;
            return self.relative(&inside);
        }
        let normalized = posix_normalize(&raw);
        let outside = normalized == "." || normalized == ".." || normalized.starts_with("../");
        (!outside).then_some(normalized)
    }
}

/// `path` below `root` (both resolved); empty for the root itself. Windows
/// ignores case.
fn strip_root(path: &str, root: &str) -> Option<String> {
    let bare = root.strip_suffix(SEP).unwrap_or(root);
    let length = bare.chars().count();
    let head: String = path.chars().take(length).collect();
    if comparable(&head) != comparable(bare) {
        return None;
    }
    let rest: String = path.chars().skip(length).collect();
    if rest.is_empty() {
        return Some(rest);
    }
    rest.strip_prefix(SEP).map(str::to_owned)
}

fn comparable(path: &str) -> String {
    if WIN32 {
        path.to_lowercase()
    } else {
        path.to_owned()
    }
}

fn diff_snapshots(path: &str, before: &Snapshot, after: &Snapshot) -> Result<String, GitError> {
    if before == after {
        return Ok(String::new());
    }
    let label = |side: &str, snapshot: &Snapshot| match snapshot {
        Some(_) => format!("{side}/{path}"),
        None => "/dev/null".to_owned(),
    };
    diff_no_index(
        before.as_deref().unwrap_or_default(),
        after.as_deref().unwrap_or_default(),
        &label("a", before),
        &label("b", after),
        &git_options(),
    )
}

fn git_options() -> GitCommandOptions {
    GitCommandOptions { timeout_ms: GIT_TIMEOUT_MS, ..Default::default() }
}

/// What JavaScript's `trim` removes.
fn is_js_space(c: char) -> bool {
    js_trim(c.encode_utf8(&mut [0; 4])).is_empty()
}
