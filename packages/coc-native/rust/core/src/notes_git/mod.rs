//! The git repository inside one workspace's managed notes folder
//! (`~/.coc/repos/<wsId>/notes/`): a standalone repo, separate from the
//! workspace's source repo, that tracks the notes files.
//!
//! Replaces `NotesGitService` (`packages/coc/src/server/notes/git/
//! notes-git-service.ts`) and the request checks of `notesGitOps`
//! (`notes-git-ops.ts`): paths must stay inside the notes folder, revisions
//! are 4–40 lowercase hex characters, a missing revision is a 404, and an
//! uninitialized repo is a 409. Every git command is the one the TypeScript
//! ran, through a [`NotesGitRunner`] ([`with_notes_git`]'s is `execGitAsync`'s
//! route: the repository's `safe.directory` entry, 30 s and 50 MiB per
//! command, 120 s for `fetch`/`push`, no deadline for `clone`).
//!
//! What touches preferences and timers is its callers' (`server/src/notes_sync.rs`
//! and coc's `server/notes/git/`): the configured origin, pausing the
//! auto-commit timer around sync and reset, and that timer itself.

mod parse;

use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex, PoisonError};
use std::time::UNIX_EPOCH;

use coc_base::js_text::utf16_len;
use coc_base::workspace::{node_path_resolve_from, Host};

use crate::forge_git::repo::{ExecOptions, RepoGit};
use crate::forge_git::{check_git_argument, check_transport, safe_directory};
use crate::forge_skills::node_fs::{node_error, remove_all};
use crate::forge_skills::node_path::{dirname, join};
use crate::git::commit::file_bytes_at_commit;
use crate::notes_fs::{lock_note_paths, move_revision_past, note_temp_path, NOTE_TEMP_SUFFIX};
use crate::store::task_group_domain::now_iso;
use crate::transcripts::turns::js_trim;

/// Git on `execGitAsync`'s route.
struct RepoRunner<'a> {
    notes: RepoGit<'a>,
    parent: RepoGit<'a>,
}

impl NotesGitRunner for RepoRunner<'_> {
    fn run(&mut self, at: GitAt, args: &[String], budget: Budget) -> Result<String, String> {
        let repo = match at {
            GitAt::Notes => &self.notes,
            GitAt::Parent => &self.parent,
        };
        let timeout_ms = match budget {
            Budget::Default => ExecOptions::exec().timeout_ms,
            Budget::Network => NETWORK_GIT_TIMEOUT_MS,
            Budget::Clone => 0,
        };
        repo.exec(args, &ExecOptions { timeout_ms, ..ExecOptions::exec() })
            .map_err(|error| error.to_string())
    }
}

/// One lock per notes folder. Its jobs run git with the index (`add -A`,
/// `commit`, `checkout`, `pull`), and two at once in one folder fail on
/// `.git/index.lock` ("File exists"): the auto-commit timer and a sync, a
/// status read and a commit. Jobs on the same folder therefore run one after
/// another; jobs on different folders still run side by side.
fn folder_lock(notes_dir: &str) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: LazyLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
        LazyLock::new(Mutex::default);
    let mut locks = LOCKS.lock().unwrap_or_else(PoisonError::into_inner);
    locks.entry(notes_dir.to_owned()).or_default().clone()
}

/// Run `job` against the notes repository at `notes_dir`, on a blocking worker,
/// after every earlier job on the same folder has finished ([`folder_lock`]).
/// The outer error: the worker stopped.
pub async fn with_notes_git<T: Send + 'static>(
    notes_dir: String,
    job: impl FnOnce(&mut NotesGit) -> NotesGitResult<T> + Send + 'static,
) -> Result<NotesGitResult<T>, String> {
    // Held by the worker, so a caller that stops waiting doesn't free the
    // folder while git still runs in it.
    let turn = folder_lock(&notes_dir).lock_owned().await;
    let parent_dir = dirname(&notes_dir);
    let notes_safe = safe_directory::entry_for(&notes_dir).await;
    let parent_safe = safe_directory::entry_for(&parent_dir).await;
    let run = move || {
        let _turn = turn;
        let notes = RepoGit::open(notes_dir.clone(), notes_safe);
        let parent = RepoGit::open(parent_dir, parent_safe);
        let mut runner = RepoRunner { notes, parent };
        job(&mut NotesGit::new(notes_dir, &mut runner))
    };
    tokio::task::spawn_blocking(run).await.map_err(|error| error.to_string())
}

pub use parse::{parse_diff_output, parse_file_log, parse_log_output, parse_status};

/// Where a git command runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GitAt {
    /// The notes folder.
    Notes,
    /// The notes folder's parent (`clone` creates the folder).
    Parent,
}

/// A command's time budget.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Budget {
    /// `execGitAsync`'s defaults: 30 s, 50 MiB.
    Default,
    /// `fetch` and `push`: 120 s.
    Network,
    /// `clone`: no deadline (`cloneRepository`'s `timeout: 0`).
    Clone,
}

/// Milliseconds a `fetch` or `push` gets.
pub const NETWORK_GIT_TIMEOUT_MS: u64 = 120_000;

/// Runs git for the notes folder.
pub trait NotesGitRunner {
    /// `git <args>` at `at`: stdout with one trailing line ending removed, or
    /// the failure's message (`git <args> failed: <stderr>`).
    fn run(&mut self, at: GitAt, args: &[String], budget: Budget) -> Result<String, String>;
}

/// A refused or failed request. `status` is set for the refusals the routes
/// answer with a specific code (400 bad input, 403 outside the notes folder,
/// 404 unknown revision, 409 not initialized); `None` is any other failure,
/// whose message passes through.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotesGitError {
    pub status: Option<u16>,
    pub message: String,
}

impl NotesGitError {
    fn refused(status: u16, message: impl Into<String>) -> Self {
        NotesGitError { status: Some(status), message: message.into() }
    }

    fn other(message: impl Into<String>) -> Self {
        NotesGitError { status: None, message: message.into() }
    }
}

impl From<String> for NotesGitError {
    fn from(message: String) -> Self {
        NotesGitError::other(message)
    }
}

pub type NotesGitResult<T> = Result<T, NotesGitError>;

const NOT_INITIALIZED: &str = "Notes git repository is not initialized";

/// Empty tree hash used for diffing the initial (parentless) commit.
const EMPTY_TREE_HASH: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const GITIGNORE_CONTENT: &str =
    "# Auto-generated by CoC notes git tracking\n.DS_Store\nThumbs.db\n";

/// Prints non-ASCII names as they are in a patch's header.
const NO_QUOTE_PATH: &[&str] = &["-c", "core.quotePath=false"];

const DISABLED_HOOKS_PATH: &str = ".git/hooks-disabled";

/// Working-tree status (`NotesGitStatus`).
#[derive(Debug, Clone, PartialEq)]
pub struct NotesStatus {
    pub initialized: bool,
    pub branch: String,
    pub clean: bool,
    pub staged: Vec<String>,
    pub unstaged: Vec<String>,
    pub untracked: Vec<String>,
    pub total_changes: usize,
    pub has_upstream: bool,
    pub ahead: Option<f64>,
    pub behind: Option<f64>,
}

impl NotesStatus {
    fn uninitialized() -> Self {
        NotesStatus {
            initialized: false,
            branch: String::new(),
            clean: true,
            staged: Vec::new(),
            unstaged: Vec::new(),
            untracked: Vec::new(),
            total_changes: 0,
            has_upstream: false,
            ahead: None,
            behind: None,
        }
    }
}

/// One commit of the log (`NotesGitLogEntry`).
#[derive(Debug, Clone, PartialEq)]
pub struct LogEntry {
    pub hash: String,
    pub short_hash: String,
    pub message: String,
    pub date: String,
    pub files_changed: f64,
}

/// One commit that touched a file (`NoteFileVersion`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileVersion {
    pub hash: String,
    pub short_hash: String,
    pub message: String,
    pub date: String,
    pub is_named_checkpoint: bool,
}

/// One file of a diff (`NotesGitDiffFile`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiffFile {
    pub path: String,
    pub status: String,
    pub diff: String,
}

/// What a sync did (`NotesGitSyncResult`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncResult {
    pub branch: String,
    pub committed: bool,
    pub pulled: bool,
    pub pushed: bool,
}

/// What a commit did; `hash` and `message` only when it committed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitResult {
    pub committed: bool,
    pub hash: Option<String>,
    pub message: Option<String>,
}

fn strings(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_owned()).collect()
}

/// `Math.max(a, b)` (NaN wins, `-0 < 0`).
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a == b {
        if a.is_sign_negative() {
            b
        } else {
            a
        }
    } else {
        a.max(b)
    }
}

/// `Math.min(a, b)` (NaN wins, `-0 < 0`).
fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a == b {
        if a.is_sign_negative() {
            a
        } else {
            b
        }
    } else {
        a.min(b)
    }
}

/// `${n}` for a number.
fn js_number(n: f64) -> String {
    crate::sandbox_manager::js_number(n)
}

/// `/^[a-f0-9]{4,40}$/`.
pub fn is_valid_hash(value: &str) -> bool {
    (4..=40).contains(&value.len()) && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Whether git's failure reads as "that revision or path does not exist".
pub fn is_missing_revision(raw: &str) -> bool {
    let message = raw.to_lowercase();
    [
        "does not exist",
        "bad object",
        "unknown revision",
        "not a valid object",
        "bad file",
        "path",
        "not in '",
    ]
    .iter()
    .any(|needle| message.contains(needle))
}

/// Node's `stat.mtimeMs`.
fn mtime_ms(path: &str) -> Result<f64, String> {
    let meta = fs::metadata(path).map_err(|e| node_error(&e, "stat", Some(path), None))?;
    let modified = meta.modified().map_err(|e| node_error(&e, "stat", Some(path), None))?;
    Ok(match modified.duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_secs() as f64 * 1000.0 + f64::from(d.subsec_nanos()) / 1e6,
        Err(e) => {
            let d = e.duration();
            -(d.as_secs() as f64 * 1000.0 + f64::from(d.subsec_nanos()) / 1e6)
        }
    })
}

/// The pathspec that leaves note writers' temporary files out of staging,
/// the status and the working-tree changes. An untracked folder holding only
/// such files is left out too.
fn leave_out_temporary_files() -> String {
    format!(":(exclude)*{NOTE_TEMP_SUFFIX}")
}

fn mkdir_p(path: &str) -> Result<(), String> {
    fs::create_dir_all(path).map_err(|e| node_error(&e, "mkdir", Some(path), None))
}

/// The notes folder's git repository.
pub struct NotesGit<'a> {
    notes_dir: String,
    runner: &'a mut dyn NotesGitRunner,
}

/// Refuse a remote or branch that git would read as an option.
fn check_origin(url: &str, branch: &str) -> NotesGitResult<()> {
    check_git_argument("The notes remote URL", url)
        .and_then(|()| check_transport("The notes remote URL", url))
        .and_then(|()| check_git_argument("The notes branch", branch))
        .map_err(|message| NotesGitError::refused(400, message))
}

impl<'a> NotesGit<'a> {
    pub fn new(notes_dir: impl Into<String>, runner: &'a mut dyn NotesGitRunner) -> Self {
        NotesGit { notes_dir: notes_dir.into(), runner }
    }

    fn git(&mut self, args: &[&str]) -> Result<String, String> {
        self.runner.run(GitAt::Notes, &strings(args), Budget::Default)
    }

    fn git_owned(&mut self, args: Vec<String>, budget: Budget) -> Result<String, String> {
        self.runner.run(GitAt::Notes, &args, budget)
    }

    fn path_in(&self, rel: &str) -> String {
        join(&[&self.notes_dir, rel])
    }

    // ── Request checks (notesGitOps) ────────────────────────────────────────

    /// The absolute path of `rel_path`, refusing a blank path (400) or one
    /// outside the notes folder (403).
    fn inside(&self, rel_path: &str) -> NotesGitResult<String> {
        if rel_path.is_empty() || js_trim(rel_path).is_empty() {
            return Err(NotesGitError::refused(400, "path is required"));
        }
        let resolved = node_path_resolve_from(cfg!(windows), &self.notes_dir, rel_path);
        if !Host::current().is_within_directory(&resolved, &self.notes_dir) {
            return Err(NotesGitError::refused(
                403,
                "Access denied: path is outside notes directory",
            ));
        }
        Ok(resolved)
    }

    fn check_hash(value: &str) -> NotesGitResult<()> {
        if is_valid_hash(value) {
            Ok(())
        } else {
            Err(NotesGitError::refused(400, "Invalid commit hash: must be 4-40 hex characters"))
        }
    }

    fn require_initialized(&self) -> NotesGitResult<()> {
        if self.is_initialized() {
            Ok(())
        } else {
            Err(NotesGitError::refused(409, NOT_INITIALIZED))
        }
    }

    /// A failure whose message mentions "not initialized" is the 409.
    fn map_not_initialized<T>(result: NotesGitResult<T>) -> NotesGitResult<T> {
        result.map_err(|e| {
            if e.message.contains("not initialized") {
                NotesGitError::refused(409, NOT_INITIALIZED)
            } else {
                e
            }
        })
    }

    // ── The repository (NotesGitService) ────────────────────────────────────

    /// `.git` exists inside the notes folder and is a directory.
    pub fn is_initialized(&self) -> bool {
        fs::metadata(self.path_in(".git")).is_ok_and(|m| m.is_dir())
    }

    fn disable_inherited_git_hooks(&mut self) -> Result<(), String> {
        mkdir_p(&self.path_in(DISABLED_HOOKS_PATH))?;
        self.git(&["config", "core.hooksPath", DISABLED_HOOKS_PATH])?;
        Ok(())
    }

    /// Create the folder and initialize the repo: `git init`, inherited hooks
    /// off, `.gitignore`, and an initial commit of everything. An existing
    /// repo only gets its hook configuration repaired.
    pub fn init(&mut self) -> NotesGitResult<()> {
        mkdir_p(&self.notes_dir)?;
        if self.is_initialized() {
            self.disable_inherited_git_hooks()?;
            return Ok(());
        }
        mkdir_p(&self.notes_dir)?;
        self.git(&["init"])?;
        self.disable_inherited_git_hooks()?;
        let gitignore = self.path_in(".gitignore");
        fs::write(&gitignore, GITIGNORE_CONTENT)
            .map_err(|e| node_error(&e, "open", Some(&gitignore), None))?;
        self.stage_all()?;
        self.git(&["commit", "--allow-empty", "-m", "Initial notes commit"])?;
        Ok(())
    }

    /// Remove `.git`; the notes themselves stay. Idempotent.
    pub fn deinit(&mut self) -> NotesGitResult<()> {
        remove_all(&self.path_in(".git"))?;
        Ok(())
    }

    /// Wipe the notes folder (history included) and clone `remote_url` at
    /// `branch` (blank: `main`) into it. Answers the branch cloned.
    pub fn reset_from_origin(
        &mut self,
        remote_url: &str,
        branch: Option<&str>,
    ) -> NotesGitResult<String> {
        let url = js_trim(remote_url);
        if url.is_empty() {
            return Err(NotesGitError::other(
                "Cannot reset notes from origin: no remote URL configured",
            ));
        }
        let target = branch.map(js_trim).filter(|b| !b.is_empty()).unwrap_or("main").to_owned();
        check_origin(url, &target)?;
        remove_all(&self.notes_dir)?;
        mkdir_p(&dirname(&self.notes_dir))?;
        let args = vec![
            "clone".to_owned(),
            "--branch".to_owned(),
            target.clone(),
            url.to_owned(),
            self.notes_dir.clone(),
        ];
        self.runner.run(GitAt::Parent, &args, Budget::Clone)?;
        self.disable_inherited_git_hooks()?;
        Ok(target)
    }

    /// Commit pending edits, point `origin` at `remote_url`, rebase onto the
    /// fetched branch when it exists (a conflict aborts the rebase and
    /// fails), then push.
    pub fn sync(&mut self, remote_url: &str, branch: Option<&str>) -> NotesGitResult<SyncResult> {
        Self::map_not_initialized(self.sync_inner(remote_url, branch))
    }

    fn sync_inner(&mut self, remote_url: &str, branch: Option<&str>) -> NotesGitResult<SyncResult> {
        if !self.is_initialized() {
            return Err(NotesGitError::other(NOT_INITIALIZED));
        }
        let url = js_trim(remote_url);
        if url.is_empty() {
            return Err(NotesGitError::other("Cannot sync notes: no remote URL configured"));
        }
        let target = branch.map(js_trim).filter(|b| !b.is_empty()).unwrap_or("main").to_owned();

        check_origin(url, &target)?;

        let committed = self.commit_all(None)?.committed;
        self.ensure_origin_remote(url)?;

        let fetch = vec!["fetch".to_owned(), "origin".to_owned(), target.clone()];
        let remote_branch_exists = self.git_owned(fetch, Budget::Network).is_ok();

        let mut pulled = false;
        if remote_branch_exists {
            match self.git(&["rebase", "FETCH_HEAD"]) {
                Ok(_) => pulled = true,
                Err(err) => {
                    let _ = self.git(&["rebase", "--abort"]);
                    return Err(NotesGitError::other(format!(
                        "Failed to sync notes: local and origin history conflict. Resolve the \
                         conflict manually, or use \"Reset from origin\" to discard local changes. {err}"
                    )));
                }
            }
        }

        let push = vec!["push".to_owned(), "origin".to_owned(), format!("HEAD:{target}")];
        self.git_owned(push, Budget::Network)?;
        Ok(SyncResult { branch: target, committed, pulled, pushed: true })
    }

    fn ensure_origin_remote(&mut self, url: &str) -> Result<(), String> {
        let remotes = self.git(&["remote"])?;
        let has_origin = remotes.split('\n').any(|r| js_trim(r) == "origin");
        let verb = if has_origin { "set-url" } else { "add" };
        self.git(&["remote", verb, "origin", url])?;
        Ok(())
    }

    /// Working-tree status, with ahead/behind against the locally known
    /// `origin/<branch>` (no network). A missing folder or repo is
    /// `initialized: false`.
    pub fn status(&mut self) -> NotesGitResult<NotesStatus> {
        if fs::metadata(&self.notes_dir).is_err() || !self.is_initialized() {
            return Ok(NotesStatus::uninitialized());
        }
        let branch = self.git(&["rev-parse", "--abbrev-ref", "HEAD"]).unwrap_or_default();

        let mut has_upstream = false;
        let mut ahead = None;
        let mut behind = None;
        if !branch.is_empty() {
            let upstream = format!("origin/{branch}");
            if self.git(&["rev-parse", "--verify", &upstream]).is_ok() {
                has_upstream = true;
                let range = format!("origin/{branch}...HEAD");
                if let Ok(counts) = self.git(&["rev-list", "--left-right", "--count", &range]) {
                    let (b, a) = parse::parse_left_right(&counts);
                    behind = Some(b);
                    ahead = Some(a);
                }
            }
        }

        let leave_out = leave_out_temporary_files();
        let output = self.git(&["status", "--porcelain=v1", "-z", "--", ".", &leave_out])?;
        let (staged, unstaged, untracked) = parse_status(&output);
        let total_changes = staged.len() + unstaged.len() + untracked.len();
        Ok(NotesStatus {
            initialized: true,
            branch,
            clean: total_changes == 0,
            staged,
            unstaged,
            untracked,
            total_changes,
            has_upstream,
            ahead,
            behind,
        })
    }

    /// One page of history: `limit` clamped to 1–100 (0 or NaN: 20),
    /// `offset` at least 0. Any failure is an empty page.
    pub fn log(&mut self, limit: f64, offset: f64) -> Vec<LogEntry> {
        let max = js_max(limit, 0.0);
        let limit = js_min(if max == 0.0 || max.is_nan() { 20.0 } else { max }, 100.0);
        let offset = js_max(offset, 0.0);
        if !self.is_initialized() {
            return Vec::new();
        }
        let args = vec![
            "log".to_owned(),
            "--format=%H%x00%h%x00%s%x00%aI".to_owned(),
            format!("--skip={}", js_number(offset)),
            "-n".to_owned(),
            js_number(limit),
            "--shortstat".to_owned(),
        ];
        match self.git_owned(args, Budget::Default) {
            Ok(output) if !js_trim(&output).is_empty() => parse_log_output(&output),
            _ => Vec::new(),
        }
    }

    /// Commits that touched `rel_path` (renames followed), newest first;
    /// `limit` clamped to 1–200.
    pub fn file_log(&mut self, rel_path: &str, limit: f64) -> NotesGitResult<Vec<FileVersion>> {
        self.inside(rel_path)?;
        let limit = js_min(js_max(limit, 1.0), 200.0);
        if !self.is_initialized() {
            return Ok(Vec::new());
        }
        let safe_limit = js_min(js_max(1.0, limit), 200.0);
        let args = vec![
            "log".to_owned(),
            "--follow".to_owned(),
            "--format=%H%x00%h%x00%s%x00%aI".to_owned(),
            "-n".to_owned(),
            js_number(safe_limit),
            "--".to_owned(),
            rel_path.to_owned(),
        ];
        Ok(match self.git_owned(args, Budget::Default) {
            Ok(output) if !js_trim(&output).is_empty() => parse_file_log(&output),
            _ => Vec::new(),
        })
    }

    /// The working tree's staged and unstaged changes (no hash), or what one
    /// commit changed. An unknown commit is a 404.
    pub fn diff(&mut self, hash: Option<&str>) -> NotesGitResult<Vec<DiffFile>> {
        let hash = hash.filter(|h| !h.is_empty());
        if let Some(sha) = hash {
            Self::check_hash(sha)?;
        }
        if !self.is_initialized() {
            return Ok(Vec::new());
        }
        let Some(sha) = hash else {
            return Ok(self.working_tree_diff());
        };
        self.commit_diff(sha).map_err(|message| {
            if is_missing_revision(&message) {
                NotesGitError::refused(404, format!("Commit not found: {sha}"))
            } else {
                NotesGitError::other(message)
            }
        })
    }

    fn working_tree_diff(&mut self) -> Vec<DiffFile> {
        let leave_out = leave_out_temporary_files();
        let only_notes: &[&str] = &["--", ".", &leave_out];
        let read_pair = |this: &mut Self, cached: bool| -> (String, String) {
            let (diff_args, status_args): (&[&str], &[&str]) = if cached {
                (&["diff", "--cached"], &["diff", "--cached", "--name-status", "-z"])
            } else {
                (&["diff"], &["diff", "--name-status", "-z"])
            };
            let mut diff = String::new();
            let mut status = String::new();
            if let Ok(d) = this.git(&[NO_QUOTE_PATH, diff_args, only_notes].concat()) {
                diff = d;
                if let Ok(s) = this.git(&[status_args, only_notes].concat()) {
                    status = s;
                }
            }
            (diff, status)
        };
        let (unstaged_diff, unstaged_status) = read_pair(self, false);
        let (staged_diff, staged_status) = read_pair(self, true);
        let join_nonempty = |a: String, b: String| {
            [a, b].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n")
        };
        let name_status = staged_status + &unstaged_status;
        let combined = join_nonempty(staged_diff, unstaged_diff);
        parse_diff_output(&combined, &name_status)
    }

    fn commit_diff(&mut self, hash: &str) -> Result<Vec<DiffFile>, String> {
        self.git(&["cat-file", "-t", hash])?;
        let parent = format!("{hash}^");
        let has_parent = self.git(&["rev-parse", &parent]).is_ok();
        let range = if has_parent {
            format!("{hash}^..{hash}")
        } else {
            format!("{EMPTY_TREE_HASH}..{hash}")
        };
        let mut diff = String::new();
        let mut name_status = String::new();
        if let Ok(d) = self.git(&[NO_QUOTE_PATH, &["diff", &range]].concat()) {
            diff = d;
            if let Ok(s) = self.git(&["diff", "--name-status", "-z", &range]) {
                name_status = s;
            }
        }
        Ok(parse_diff_output(&diff, &name_status))
    }

    /// `rel_path`'s text at `hash` (`git show`, one trailing newline
    /// removed). A missing revision or path is a 404.
    pub fn read_revision(&mut self, hash: &str, rel_path: &str) -> NotesGitResult<String> {
        Self::check_hash(hash)?;
        self.inside(rel_path)?;
        let spec = format!("{hash}:{rel_path}");
        self.git(&["show", &spec]).map_err(|message| {
            if is_missing_revision(&message) {
                NotesGitError::refused(404, format!("File not found at revision {hash}"))
            } else {
                NotesGitError::other(message)
            }
        })
    }

    /// `git add -A`, but never a note writer's temporary file: one still being
    /// written, or one a crash left behind.
    fn stage_all(&mut self) -> Result<String, String> {
        let leave_out = leave_out_temporary_files();
        self.git(&["add", "-A", "--", ".", &leave_out])
    }

    /// Stage everything and commit (`message` trimmed; blank: a timestamped
    /// snapshot message). Nothing to commit is `committed: false`.
    fn commit_all(&mut self, message: Option<&str>) -> NotesGitResult<CommitResult> {
        if !self.is_initialized() {
            return Err(NotesGitError::other(NOT_INITIALIZED));
        }
        self.disable_inherited_git_hooks()?;
        self.stage_all()?;
        // Untracked now is only what `stage_all` leaves out.
        let status = self.git(&["status", "--porcelain=v1", "--untracked-files=no"])?;
        if js_trim(&status).is_empty() {
            return Ok(CommitResult { committed: false, hash: None, message: None });
        }
        let trimmed = message.map(js_trim).unwrap_or("");
        let commit_msg = if trimmed.is_empty() {
            format!("Notes snapshot {}", now_iso())
        } else {
            trimmed.to_owned()
        };
        self.git(&["commit", "-m", &commit_msg])?;
        let hash = self.git(&["rev-parse", "HEAD"])?;
        Ok(CommitResult { committed: true, hash: Some(hash), message: Some(commit_msg) })
    }

    /// Commit everything, or — with `paths` — only those files as a named
    /// checkpoint (`message` required).
    pub fn commit(
        &mut self,
        message: Option<&str>,
        paths: Option<&[String]>,
    ) -> NotesGitResult<CommitResult> {
        if message.is_some_and(|m| utf16_len(m) > 500) {
            return Err(NotesGitError::refused(
                400,
                "Commit message must be at most 500 characters",
            ));
        }
        let paths = match paths {
            Some(p) if !p.is_empty() => p,
            _ => return Self::map_not_initialized(self.commit_all(message)),
        };
        let message = match message {
            Some(m) if !m.is_empty() => m,
            _ => {
                return Err(NotesGitError::refused(
                    400,
                    "message is required when committing paths",
                ))
            }
        };
        for p in paths {
            self.inside(p)?;
        }
        self.require_initialized()?;
        let with_paths = |head: &[&str]| -> Vec<String> {
            let mut args = strings(head);
            args.push("--".to_owned());
            args.extend(paths.iter().cloned());
            args
        };
        self.git_owned(with_paths(&["add"]), Budget::Default)?;
        let staged =
            self.git_owned(with_paths(&["diff", "--cached", "--name-only"]), Budget::Default)?;
        if js_trim(&staged).is_empty() {
            return Err(NotesGitError::refused(400, "No changes to commit for these files"));
        }
        self.git_owned(with_paths(&["commit", "-m", message]), Budget::Default)?;
        let sha = js_trim(&self.git(&["rev-parse", "HEAD"])?).to_owned();
        Ok(CommitResult { committed: true, hash: Some(sha), message: Some(message.to_owned()) })
    }

    /// Overwrite `rel_path` with its text at `hash` (through a temporary file
    /// of its own and a rename, under the note's write lock so a save at the
    /// same time can't interleave). Answers the file's new `mtimeMs`.
    pub fn restore_file(&mut self, rel_path: &str, hash: &str) -> NotesGitResult<f64> {
        let resolved = self.inside(rel_path)?;
        Self::check_hash(hash)?;
        self.require_initialized()?;
        // Anything but a file (a directory, a missing path) is `git show`'s to answer.
        let content = match file_bytes_at_commit(Path::new(&self.notes_dir), hash, rel_path) {
            Ok(Some(bytes)) => bytes,
            _ => self.read_revision(hash, rel_path)?.into_bytes(),
        };
        let _lock = lock_note_paths(&[Path::new(&resolved)]);
        let previous = fs::metadata(&resolved).and_then(|meta| meta.modified()).ok();
        let tmp = note_temp_path(Path::new(&resolved)).to_string_lossy().into_owned();
        mkdir_p(&dirname(&resolved))?;
        let written = fs::write(&tmp, &content)
            .map_err(|e| node_error(&e, "open", Some(&tmp), None))
            .and_then(|()| {
                fs::rename(&tmp, &resolved)
                    .map_err(|e| node_error(&e, "rename", Some(&tmp), Some(&resolved)))
            });
        if written.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        written?;
        if let Some(previous) = previous {
            move_revision_past(Path::new(&resolved), previous);
        }
        Ok(mtime_ms(&resolved)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Two jobs at once on one folder failed on `.git/index.lock`; on two
    /// folders they still overlap.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn jobs_on_one_notes_folder_run_one_at_a_time() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::time::Duration;

        async fn most_at_once(dirs: [&str; 4]) -> usize {
            let running = Arc::new(AtomicUsize::new(0));
            let most = Arc::new(AtomicUsize::new(0));
            let jobs = dirs.map(|dir| {
                let (running, most) = (running.clone(), most.clone());
                tokio::spawn(with_notes_git(dir.to_owned(), move |_| {
                    let now = running.fetch_add(1, Ordering::SeqCst) + 1;
                    most.fetch_max(now, Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(100));
                    running.fetch_sub(1, Ordering::SeqCst);
                    Ok(())
                }))
            });
            for job in jobs {
                job.await.unwrap().unwrap().unwrap();
            }
            most.load(Ordering::SeqCst)
        }

        let root = std::env::temp_dir().join(format!("notes-lock-{}", std::process::id()));
        let [one, two] =
            ["one", "two"].map(|name| root.join(name).join("notes").to_string_lossy().into_owned());
        assert_eq!(most_at_once([&one, &one, &one, &one]).await, 1);
        assert_eq!(most_at_once([&one, &two, &one, &two]).await, 2);
    }

    #[test]
    fn hash_rule() {
        assert!(is_valid_hash("abcd"));
        assert!(is_valid_hash(&"f".repeat(40)));
        assert!(!is_valid_hash("abc"));
        assert!(!is_valid_hash(&"f".repeat(41)));
        assert!(!is_valid_hash("ABCD"));
        assert!(!is_valid_hash("abcg"));
    }

    #[test]
    fn missing_revision_words() {
        assert!(is_missing_revision("fatal: Path 'x' does not exist in 'abc'"));
        assert!(is_missing_revision("fatal: bad object deadbeef"));
        assert!(is_missing_revision("fatal: invalid object name 'x': not in 'y'"));
        assert!(!is_missing_revision("fatal: not a git repository"));
    }

    #[test]
    fn js_clamps() {
        assert!(js_max(f64::NAN, 0.0).is_nan());
        assert!(js_min(1.0, f64::NAN).is_nan());
        assert_eq!(js_max(-5.0, 0.0), 0.0);
        assert_eq!(js_min(1000.0, 100.0), 100.0);
    }
}
