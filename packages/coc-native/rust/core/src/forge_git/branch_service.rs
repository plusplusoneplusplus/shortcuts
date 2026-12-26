//! forge's `BranchService`: branch listing, switching, creating, deleting,
//! merging, push/pull/fetch, stash, cherry-pick, patch export and apply,
//! history rewording and repository state — was `git/branch-service.ts`.
//!
//! The read half on the host is `gix` (`crate::git::branch`); every write, and
//! every command of a repository inside a WSL distro, runs the `git` CLI
//! through [`super::transport`], so credential helpers, SSH agents and 2FA
//! keep working. Each operation answers the JSON the TypeScript method
//! resolved with, key order included ([`Json`]), plus the log lines it wrote
//! (`getLogger().error('Git', ...)`), which the wrapper forwards.
//!
//! Pinned to the TypeScript by `tests/fixtures/branch_service/golden.json`.

use std::cell::RefCell;
use std::path::{Path, PathBuf};

use crate::forge_git::safe_directory;
use crate::forge_git::submodules;
use crate::forge_git::transport::{git_invocation, merge_env, shell_invocation, Route, Spawner};
use crate::forge_git::{
    check_commit, check_git_argument, check_ref, check_remote, is_am_conflict,
    is_cherry_pick_conflict, is_valid_commit_hash, parse_behind_ahead, parse_config_values,
};
use crate::forge_utils::js_trim;
use crate::git::branch::{
    branch_status, current_branch_name, list_branches, parse_porcelain_v2_branch_status,
    repository_status, upstream_config, BranchEntry, BranchQuery, RepositoryStatus,
};
use crate::git::repo::resolved_git_dir;
use crate::git::GitError;
use crate::transcripts::json::Json;

/// Timeout for one git command when the caller does not pick one.
const DEFAULT_TIMEOUT_MS: u64 = 30_000;
/// Merge, rebase, `am` and everything that touches the network.
const LONG_OPERATION_TIMEOUT_MS: u64 = 600_000;
/// Every branch, for the callers that do not paginate.
const NO_LIMIT: u32 = 0xffff_ffff;

type Env = Vec<(String, String)>;

fn env(pairs: &[(&str, &str)]) -> Env {
    pairs.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect()
}

// ─────────────────────────────────────────────────────────────────────────────
// JSON helpers
// ─────────────────────────────────────────────────────────────────────────────

fn obj(entries: Vec<(&str, Json)>) -> Json {
    Json::Obj(entries.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
}

fn s(text: impl Into<String>) -> Json {
    Json::Str(text.into())
}

fn n(value: impl Into<f64>) -> Json {
    Json::Num(value.into())
}

fn strs(values: &[String]) -> Json {
    Json::Arr(values.iter().cloned().map(Json::Str).collect())
}

fn ok() -> Json {
    obj(vec![("success", Json::Bool(true))])
}

/// A git failure's text; git's stdout when stderr says nothing.
fn explain(error: GitError) -> String {
    if error.stderr.trim().is_empty() && !error.stdout.trim().is_empty() {
        format!("{}{}", error, error.stdout.trim())
    } else {
        error.to_string()
    }
}

fn fail(error: impl Into<String>) -> Json {
    obj(vec![("success", Json::Bool(false)), ("error", s(error))])
}

/// JavaScript truthiness of an input field.
fn truthy(value: Option<&Json>) -> bool {
    match value {
        None | Some(Json::Null) => false,
        Some(Json::Bool(b)) => *b,
        Some(Json::Num(n)) => *n != 0.0 && !n.is_nan(),
        Some(Json::Str(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

fn field<'a>(input: &'a Json, key: &str) -> Option<&'a Json> {
    match input.get(key) {
        Some(Json::Null) | None => None,
        other => other,
    }
}

fn str_field(input: &Json, key: &str) -> Option<String> {
    field(input, key).and_then(Json::as_str).map(str::to_owned)
}

fn repository_status_json(status: &RepositoryStatus) -> Json {
    let mut entries = vec![
        ("branch", s(status.branch.clone())),
        ("isDetached", Json::Bool(status.is_detached)),
        ("dirty", Json::Bool(status.dirty)),
        ("ahead", n(status.ahead)),
        ("behind", n(status.behind)),
    ];
    if let Some(tracking) = status.tracking_branch.as_ref().filter(|t| !t.is_empty()) {
        entries.push(("trackingBranch", s(tracking.clone())));
    }
    entries.push(("unborn", Json::Bool(status.unborn)));
    obj(entries)
}

/// `parsePorcelainV2BranchStatus`.
pub fn parse_branch_status_json(output: &str) -> Json {
    repository_status_json(&parse_porcelain_v2_branch_status(output))
}

struct Branch {
    name: String,
    is_current: bool,
    is_remote: bool,
    remote_name: Option<String>,
    last_commit_subject: String,
    last_commit_date: String,
}

impl Branch {
    fn json(&self) -> Json {
        let mut entries = vec![
            ("name", s(self.name.clone())),
            ("isCurrent", Json::Bool(self.is_current)),
            ("isRemote", Json::Bool(self.is_remote)),
        ];
        if let Some(remote) = self.remote_name.as_ref().filter(|r| !r.is_empty()) {
            entries.push(("remoteName", s(remote.clone())));
        }
        entries.push(("lastCommitSubject", s(self.last_commit_subject.clone())));
        entries.push(("lastCommitDate", s(self.last_commit_date.clone())));
        obj(entries)
    }
}

impl From<BranchEntry> for Branch {
    fn from(entry: BranchEntry) -> Self {
        Branch {
            name: entry.name,
            is_current: entry.is_current,
            is_remote: entry.is_remote,
            remote_name: entry.remote_name,
            last_commit_subject: entry.last_commit_subject,
            last_commit_date: entry.last_commit_date,
        }
    }
}

struct Page {
    branches: Vec<Branch>,
    total_count: u64,
    has_more: bool,
}

impl Page {
    fn empty() -> Page {
        Page { branches: Vec::new(), total_count: 0, has_more: false }
    }

    fn json(&self) -> Json {
        obj(vec![
            ("branches", self.branches_json()),
            ("totalCount", n(self.total_count as f64)),
            ("hasMore", Json::Bool(self.has_more)),
        ])
    }

    fn branches_json(&self) -> Json {
        Json::Arr(self.branches.iter().map(Branch::json).collect())
    }
}

/// `toUint32` for a paging argument: non-finite or negative is 0.
fn to_u32(value: f64) -> u32 {
    if !value.is_finite() || value < 0.0 {
        0
    } else {
        value.floor().min(u32::MAX as f64) as u32
    }
}

/// `parseInt(text, 10)`, `None` for `NaN`.
fn parse_int(text: &str) -> Option<i64> {
    let text = js_trim(text);
    let (negative, digits) = match text.as_bytes().first() {
        Some(b'-') => (true, &text[1..]),
        Some(b'+') => (false, &text[1..]),
        _ => (false, text),
    };
    let end = digits.bytes().position(|b| !b.is_ascii_digit()).unwrap_or(digits.len());
    let value: i64 = digits[..end].parse().ok()?;
    Some(if negative { -value } else { value })
}

/// `RegExp` escape: `/[.*+?^${}()|[\]\\]/g` → `\$&`.
fn escape_regexp(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        if ".*+?^${}()|[]\\".contains(ch) {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// Node's `path.isAbsolute` on this host.
pub(crate) fn node_is_absolute(path: &str) -> bool {
    if cfg!(windows) {
        let b = path.as_bytes();
        path.starts_with('/')
            || path.starts_with('\\')
            || (b.len() >= 3
                && b[0].is_ascii_alphabetic()
                && b[1] == b':'
                && (b[2] == b'\\' || b[2] == b'/'))
    } else {
        path.starts_with('/')
    }
}

/// A Node `fs` error message: `ENOENT: no such file or directory, mkdtemp '<path>'`.
pub(crate) fn node_fs_error(error: &std::io::Error, syscall: &str, path: &str) -> String {
    let (code, text) = match error.kind() {
        std::io::ErrorKind::NotFound => ("ENOENT", "no such file or directory"),
        std::io::ErrorKind::PermissionDenied => ("EACCES", "permission denied"),
        std::io::ErrorKind::AlreadyExists => ("EEXIST", "file already exists"),
        _ if error.raw_os_error() == Some(20) => ("ENOTDIR", "not a directory"),
        _ => return format!("{error}, {syscall} '{path}'"),
    };
    format!("{code}: {text}, {syscall} '{path}'")
}

/// `fs.mkdtempSync(prefix)`: a new directory named `prefix` + 6 random characters.
pub(crate) fn mkdtemp(dir: &Path, prefix: &str) -> Result<PathBuf, String> {
    tempfile::Builder::new()
        .prefix(prefix)
        .rand_bytes(6)
        .tempdir_in(dir)
        .map(tempfile::TempDir::keep)
        .map_err(|error| {
            node_fs_error(&error, "mkdtemp", &format!("{}XXXXXX", dir.join(prefix).display()))
        })
}

fn write_file(path: &Path, content: &str) -> Result<(), String> {
    std::fs::write(path, content)
        .map_err(|error| node_fs_error(&error, "open", &path.display().to_string()))
}

fn forward(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// Write a script for `GIT_EDITOR`/`GIT_SEQUENCE_EDITOR` and return the
/// command line reaching it everywhere: `sh '<path with forward slashes>'`.
fn write_git_editor_script(dir: &Path, name: &str, body: &str) -> Result<String, String> {
    let script = dir.join(name);
    write_file(&script, &format!("#!/bin/sh\n{body}\n"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755));
    }
    Ok(format!("sh '{}'", forward(&script)))
}

/// Rewrite one `pick <hash>` line through a temp file (GNU and BSD `sed -i`
/// disagree on the backup suffix).
fn todo_rewrite_script(short_hash: &str, verb: &str) -> String {
    format!(
        "sed \"s/^pick {short_hash}/{verb} {short_hash}/\" \"$1\" > \"$1.todo.tmp\" && mv \"$1.todo.tmp\" \"$1\""
    )
}

struct RepoState {
    operation: &'static str,
    git_operation: Option<&'static str>,
    conflict_files: Vec<String>,
}

impl RepoState {
    fn json(&self) -> Json {
        let mut entries = vec![("operation", s(self.operation))];
        if let Some(git_operation) = self.git_operation {
            entries.push(("gitOperation", s(git_operation)));
        }
        entries.push(("conflictFiles", strs(&self.conflict_files)));
        obj(entries)
    }
}

struct Upstream {
    branch_name: String,
    remotes: Vec<String>,
    remote_refs: Vec<String>,
}

struct PatchPayload {
    commit_hash: String,
    subject: String,
    author_name: String,
    author_email: String,
    author_date: String,
    patch: String,
}

impl PatchPayload {
    fn entries(&self) -> Vec<(&'static str, Json)> {
        vec![
            ("commitHash", s(self.commit_hash.clone())),
            ("subject", s(self.subject.clone())),
            ("authorName", s(self.author_name.clone())),
            ("authorEmail", s(self.author_email.clone())),
            ("authorDate", s(self.author_date.clone())),
            ("patch", s(self.patch.clone())),
        ]
    }
}

/// One logged line: `getLogger().error('Git', message, error)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LogLine {
    pub message: String,
    pub error: Option<String>,
}

/// One repository's branch operations.
pub struct BranchService<'a> {
    repo_root: String,
    route: Route,
    spawner: &'a dyn Spawner,
    safe_directory: Option<String>,
    network_env: Env,
    now: i64,
    logs: RefCell<Vec<LogLine>>,
}

impl<'a> BranchService<'a> {
    /// `safe_directory` is the entry [`safe_directory::resolve_entry`] gave;
    /// `network_env` the registered credentials for network commands; `now`
    /// the epoch seconds relative dates are rendered against.
    pub fn new(
        repo_root: impl Into<String>,
        route: Route,
        spawner: &'a dyn Spawner,
        safe_directory: Option<String>,
        network_env: Env,
        now: i64,
    ) -> Self {
        Self {
            repo_root: repo_root.into(),
            route,
            spawner,
            safe_directory,
            network_env,
            now,
            logs: RefCell::new(Vec::new()),
        }
    }

    /// The log lines written so far.
    pub fn take_logs(&self) -> Vec<LogLine> {
        std::mem::take(&mut self.logs.borrow_mut())
    }

    fn log(&self, message: impl Into<String>, error: Option<&str>) {
        self.logs
            .borrow_mut()
            .push(LogLine { message: message.into(), error: error.map(str::to_owned) });
    }

    fn wsl(&self) -> bool {
        self.route.is_wsl()
    }

    fn path(&self) -> PathBuf {
        PathBuf::from(&self.repo_root)
    }

    fn ensure_safe_directory(&self) -> Result<(), String> {
        safe_directory::ensure(self.safe_directory.as_deref()).map_err(|e| e.to_string())
    }

    // ── command runners ─────────────────────────────────────────────────────

    /// `runGit`: `GIT_TERMINAL_PROMPT=0` plus `extra`, after the safe-directory check.
    fn git_with(
        &self,
        args: &[&str],
        timeout_ms: u64,
        extra: &[(String, String)],
    ) -> Result<String, String> {
        self.ensure_safe_directory()?;
        let args: Vec<String> = args.iter().map(|a| (*a).to_owned()).collect();
        let full_env = merge_env(&env(&[("GIT_TERMINAL_PROMPT", "0")]), extra);
        let invocation = git_invocation(&self.route, &self.repo_root, &args, timeout_ms, full_env)
            .map_err(|e| e.to_string())?;
        self.spawner.run(&invocation).map_err(|e| e.to_string())
    }

    fn git(&self, args: &[&str]) -> Result<String, String> {
        self.git_with(args, DEFAULT_TIMEOUT_MS, &[])
    }

    /// Like `git_long`, but a failure that printed only to stdout (a merge or
    /// stash conflict) carries that text as its reason.
    fn git_explained(&self, args: &[&str]) -> Result<String, String> {
        self.ensure_safe_directory()?;
        let args: Vec<String> = args.iter().map(|a| (*a).to_owned()).collect();
        let full_env = merge_env(&env(&[("GIT_TERMINAL_PROMPT", "0")]), &[]);
        let invocation = git_invocation(
            &self.route,
            &self.repo_root,
            &args,
            LONG_OPERATION_TIMEOUT_MS,
            full_env,
        )
        .map_err(|e| e.to_string())?;
        self.spawner.run(&invocation).map_err(explain)
    }

    /// A read that must not take `index.lock`. `git status` and `git diff`
    /// otherwise refresh the index while only reading, so a poll of the repo
    /// could make the user's own checkout or commit fail with "index.lock:
    /// File exists".
    fn read_git(&self, args: &[&str]) -> Result<String, String> {
        self.git_with(args, DEFAULT_TIMEOUT_MS, &env(&[("GIT_OPTIONAL_LOCKS", "0")]))
    }

    fn git_long(&self, args: &[&str], extra: &[(String, String)]) -> Result<String, String> {
        self.git_with(args, LONG_OPERATION_TIMEOUT_MS, extra)
    }

    fn git_continue(&self, operation: &str) -> Result<String, String> {
        self.ensure_safe_directory()?;
        let args = [operation.to_owned(), "--continue".to_owned()];
        let extra = env(&[("GIT_TERMINAL_PROMPT", "0"), ("GIT_EDITOR", "true")]);
        let invocation =
            git_invocation(&self.route, &self.repo_root, &args, LONG_OPERATION_TIMEOUT_MS, extra)
                .map_err(|error| error.to_string())?;
        self.spawner.run(&invocation).map_err(explain)
    }

    /// `runNetworkGit`: adds the registered network credentials.
    fn network_git(&self, args: &[&str]) -> Result<String, String> {
        let extra = self.network_env.clone();
        self.git_with(args, LONG_OPERATION_TIMEOUT_MS, &extra)
    }

    fn shell_via_wsl(&self, command: &str) -> Result<String, String> {
        let invocation = shell_invocation(&self.route, command, DEFAULT_TIMEOUT_MS)
            .map_err(|e| e.to_string())?;
        self.spawner.run(&invocation).map_err(|e| e.to_string())
    }

    fn resolved_git_dir(&self) -> Result<String, String> {
        if !self.wsl() {
            self.ensure_safe_directory()?;
            return match resolved_git_dir(&self.path()) {
                Ok(Some(dir)) => Ok(dir),
                Ok(None) => Err(format!("{} is not a git repository", self.repo_root)),
                Err(error) => Err(error.to_string()),
            };
        }
        let git_dir = js_trim(&self.git(&["rev-parse", "--git-dir"])?).to_owned();
        Ok(if node_is_absolute(&git_dir) {
            git_dir
        } else {
            self.path().join(git_dir).to_string_lossy().into_owned()
        })
    }

    // ── reads ───────────────────────────────────────────────────────────────

    pub fn get_repository_status(&self) -> Json {
        if self.ensure_safe_directory().is_err() {
            return Json::Null;
        }
        if !self.wsl() {
            return match repository_status(&self.path()) {
                Ok(status) => repository_status_json(&status),
                Err(_) => Json::Null,
            };
        }
        let args = ["status", "--porcelain=v2", "--branch", "--untracked-files=all"];
        match self.git_with(&args, 15_000, &[]) {
            Ok(output) => parse_branch_status_json(&output),
            Err(_) => Json::Null,
        }
    }

    pub fn get_branch_status(&self, has_uncommitted_changes: bool) -> Json {
        if self.wsl() {
            return self.branch_status_via_cli(has_uncommitted_changes);
        }
        let status = self
            .ensure_safe_directory()
            .and_then(|()| branch_status(&self.path()).map_err(|e| e.to_string()));
        match status {
            Ok(None) => Json::Null,
            Ok(Some(status)) => {
                let mut entries =
                    vec![("name", s(status.name)), ("isDetached", Json::Bool(status.is_detached))];
                if let Some(hash) = status.detached_hash.filter(|h| !h.is_empty()) {
                    entries.push(("detachedHash", s(hash)));
                }
                entries.push(("ahead", n(status.ahead)));
                entries.push(("behind", n(status.behind)));
                if let Some(tracking) = status.tracking_branch.filter(|t| !t.is_empty()) {
                    entries.push(("trackingBranch", s(tracking)));
                }
                entries.push(("hasUncommittedChanges", Json::Bool(has_uncommitted_changes)));
                obj(entries)
            }
            Err(error) => {
                self.log("Failed to get branch status", Some(&error));
                Json::Null
            }
        }
    }

    fn branch_status_via_cli(&self, has_uncommitted_changes: bool) -> Json {
        let head_hash =
            self.git(&["rev-parse", "HEAD"]).map(|o| js_trim(&o).to_owned()).unwrap_or_default();
        if head_hash.is_empty() {
            return Json::Null;
        }
        let detached = self
            .git(&["symbolic-ref", "-q", "HEAD"])
            .map(|output| js_trim(&output).is_empty())
            .unwrap_or(true);
        if detached {
            return obj(vec![
                ("name", s("")),
                ("isDetached", Json::Bool(true)),
                ("detachedHash", s(head_hash)),
                ("ahead", n(0)),
                ("behind", n(0)),
                ("hasUncommittedChanges", Json::Bool(has_uncommitted_changes)),
            ]);
        }
        let Some(branch_name) = self.current_branch_name() else {
            return Json::Null;
        };
        let (tracking, ahead, behind) = self.tracking_branch_info(&branch_name);
        let mut entries = vec![
            ("name", s(branch_name)),
            ("isDetached", Json::Bool(false)),
            ("ahead", n(ahead)),
            ("behind", n(behind)),
        ];
        if let Some(tracking) = tracking {
            entries.push(("trackingBranch", s(tracking)));
        }
        entries.push(("hasUncommittedChanges", Json::Bool(has_uncommitted_changes)));
        obj(entries)
    }

    fn tracking_branch_info(&self, branch_name: &str) -> (Option<String>, f64, f64) {
        let upstream = format!("{branch_name}@{{upstream}}");
        let Ok(tracking) = self.git(&["rev-parse", "--abbrev-ref", &upstream]) else {
            return (None, 0.0, 0.0);
        };
        let tracking = js_trim(&tracking).to_owned();
        let range = format!("{tracking}...{branch_name}");
        match self.git(&["rev-list", "--left-right", "--count", &range]) {
            Ok(output) => {
                let [behind, ahead] = parse_behind_ahead(js_trim(&output));
                (Some(tracking), ahead, behind)
            }
            Err(error) => {
                self.log("Failed to get tracking info", Some(&error));
                (None, 0.0, 0.0)
            }
        }
    }

    /// `getCurrentBranchName`: `None` for detached, unborn, a branch named
    /// `HEAD`, and any failure.
    fn current_branch_name(&self) -> Option<String> {
        if !self.wsl() {
            self.ensure_safe_directory().ok()?;
            return current_branch_name(&self.path()).ok().flatten();
        }
        let output = self.git(&["rev-parse", "--abbrev-ref", "HEAD"]).ok()?;
        let name = js_trim(&output);
        (name != "HEAD").then(|| name.to_owned())
    }

    fn read_upstream_config(&self) -> Result<Upstream, String> {
        let detached = || "Cannot fetch or pull while HEAD is detached".to_owned();
        if !self.wsl() {
            let path = self.path();
            if !path.exists() {
                return Err(format!("The folder {} no longer exists", path.display()));
            }
            self.ensure_safe_directory()?;
            let config = upstream_config(&path)
                .map_err(|_| format!("{} is not a Git repository", path.display()))?
                .filter(|c| !c.branch_name.is_empty())
                .ok_or_else(detached)?;
            return Ok(Upstream {
                branch_name: config.branch_name,
                remotes: config.remotes,
                remote_refs: config.remote_refs,
            });
        }
        let branch_name = self
            .git(&["symbolic-ref", "--quiet", "--short", "HEAD"])
            .map(|o| js_trim(&o).to_owned())
            .map_err(|_| {
                if self.git(&["rev-parse", "--git-dir"]).is_err() {
                    format!("{} is not a Git repository", self.repo_root)
                } else {
                    detached()
                }
            })?;
        if branch_name.is_empty() {
            return Err(detached());
        }
        let values = |key: String| {
            self.git(&["config", "--get-all", &key])
                .map(|o| parse_config_values(&o))
                .unwrap_or_default()
        };
        Ok(Upstream {
            remotes: values(format!("branch.{branch_name}.remote")),
            remote_refs: values(format!("branch.{branch_name}.merge")),
            branch_name,
        })
    }

    fn current_branch_upstream(&self) -> Result<(String, String), String> {
        let Upstream { branch_name, remotes, remote_refs } = self.read_upstream_config()?;
        if remotes.is_empty() || remote_refs.is_empty() {
            return Err(format!("Current branch \"{branch_name}\" has no upstream configured"));
        }
        if remotes.len() != 1 || remote_refs.len() != 1 {
            return Err(format!(
                "Current branch \"{branch_name}\" has multiple upstream branches; fetch and pull require exactly one"
            ));
        }
        let not_exact =
            || format!("Current branch \"{branch_name}\" upstream must be one exact branch ref");
        let remote_ref = remote_refs[0].clone();
        if !remote_ref.starts_with("refs/heads/") {
            return Err(not_exact());
        }
        self.git(&["check-ref-format", &remote_ref]).map_err(|_| not_exact())?;
        Ok((remotes[0].clone(), remote_ref))
    }

    // ── branch lists ────────────────────────────────────────────────────────

    fn list_branches(&self, remote: bool, options: Option<&Json>) -> Page {
        let options = options.cloned().unwrap_or(Json::Obj(Vec::new()));
        let limit = match field(&options, "limit") {
            Some(Json::Num(value)) => to_u32(*value),
            Some(_) => 0,
            None => 100,
        };
        let offset = match field(&options, "offset") {
            Some(Json::Num(value)) => to_u32(*value),
            _ => 0,
        };
        let search = str_field(&options, "searchPattern").filter(|s| !s.is_empty());

        let result = self.ensure_safe_directory().and_then(|()| {
            if self.wsl() {
                self.list_branches_via_cli(remote, limit, offset, search.as_deref())
            } else {
                let query = BranchQuery { remote, limit, offset, search: search.clone() };
                list_branches(&self.path(), &query, self.now)
                    .map(|page| Page {
                        branches: page.branches.into_iter().map(Branch::from).collect(),
                        total_count: page.total_count.into(),
                        has_more: page.has_more,
                    })
                    .map_err(|e| e.to_string())
            }
        });
        result.unwrap_or_else(|error| {
            self.log("Failed to list branches", Some(&error));
            Page::empty()
        })
    }

    fn list_branches_via_cli(
        &self,
        remote: bool,
        limit: u32,
        offset: u32,
        search: Option<&str>,
    ) -> Result<Page, String> {
        let name_filter = match search.map(escape_regexp).filter(|p| !p.is_empty()) {
            Some(pattern) => format!(" | grep -i \"{pattern}\""),
            None => String::new(),
        };
        let count_args: &[&str] =
            if remote { &["branch", "-r", "--list"] } else { &["branch", "--list"] };
        let count_output = self.git(count_args)?;
        let total_count = js_trim(&count_output)
            .split('\n')
            .filter(|line| !js_trim(line).is_empty() && !(remote && line.contains("HEAD")))
            .filter(|line| match search {
                None => true,
                Some(search) => {
                    let name =
                        if remote { js_trim(line) } else { js_trim(line.get(2..).unwrap_or("")) };
                    name.to_lowercase().contains(&search.to_lowercase())
                }
            })
            .count() as u64;
        if total_count == 0 {
            return Ok(Page::empty());
        }

        let format = if remote {
            "%(refname:short)|%(subject)|%(committerdate:relative)"
        } else {
            "%(if)%(HEAD)%(then)*%(else) %(end)|%(refname:short)|%(subject)|%(committerdate:relative)"
        };
        let mut command =
            format!("git branch {}--format=\"{format}\"", if remote { "-r " } else { "" });
        if remote {
            command.push_str(" | grep -v \"HEAD\"");
        }
        command.push_str(&name_filter);
        if offset > 0 {
            command.push_str(&format!(" | tail -n +{}", u64::from(offset) + 1));
        }
        command.push_str(&format!(" | head -n {limit}"));

        let output = self.shell_via_wsl(&command)?;
        if js_trim(&output).is_empty() {
            return Ok(Page {
                branches: Vec::new(),
                total_count,
                has_more: u64::from(offset) + u64::from(limit) < total_count,
            });
        }
        let branches: Vec<Branch> = js_trim(&output)
            .split('\n')
            .map(|line| {
                let parts: Vec<&str> = line.split('|').collect();
                let part = |i: usize| parts.get(i).copied().unwrap_or("").to_owned();
                let name = if remote { part(0) } else { part(1) };
                let remote_name = match name.find('/') {
                    Some(index) if remote && index > 0 => Some(name[..index].to_owned()),
                    _ => None,
                };
                Branch {
                    is_current: !remote && part(0) == "*",
                    is_remote: remote,
                    remote_name,
                    last_commit_subject: if remote { part(1) } else { part(2) },
                    last_commit_date: if remote { part(2) } else { part(3) },
                    name,
                }
            })
            .filter(|branch| !branch.name.is_empty())
            .collect();
        let has_more = u64::from(offset) + (branches.len() as u64) < total_count;
        Ok(Page { branches, total_count, has_more })
    }

    fn all_of(&self, remote: bool) -> Page {
        self.list_branches(remote, Some(&obj(vec![("limit", n(NO_LIMIT))])))
    }

    fn count_of(&self, remote: bool, search: Option<&Json>) -> Json {
        let mut options = vec![("limit", n(0))];
        if let Some(search) = search {
            options.push(("searchPattern", search.clone()));
        }
        n(self.list_branches(remote, Some(&obj(options))).total_count as f64)
    }

    // ── writes ──────────────────────────────────────────────────────────────

    fn simple(&self, result: Result<String, String>, log: impl FnOnce() -> String) -> Json {
        match result {
            Ok(_) => ok(),
            Err(error) => {
                self.log(log(), Some(&error));
                fail(error)
            }
        }
    }

    /// A merge or stash pop that ended in a conflict answers with the paths
    /// and git's own reason; `kept` is added to the reason.
    fn stopped_on_conflict(&self, result: Result<String, String>, kept: &str) -> Json {
        let Err(error) = result else { return ok() };
        let paths: Vec<String> = self
            .read_git(&["diff", "--name-only", "--diff-filter=U", "-z"])
            .map(|o| o.split('\0').filter(|name| !name.is_empty()).map(str::to_owned).collect())
            .unwrap_or_default();
        if paths.is_empty() {
            self.log("Git operation failed".to_owned(), Some(&error));
            return fail(error);
        }
        obj(vec![
            ("success", Json::Bool(false)),
            ("error", s(format!("{error}{kept}"))),
            ("conflicts", strs(&paths)),
        ])
    }

    fn switch_branch(&self, branch_name: &str, options: Option<&Json>) -> Json {
        if let Err(error) = check_ref("branch name", branch_name) {
            return fail(error);
        }
        let mut args = vec!["checkout"];
        if options.is_some_and(|o| truthy(o.get("create"))) {
            args.push("-b");
        }
        if options.is_some_and(|o| truthy(o.get("force"))) {
            args.push("-f");
        }
        args.push(branch_name);
        self.simple(self.git(&args), || format!("Failed to switch to branch {branch_name}"))
    }

    fn push(&self, set_upstream: bool) -> Json {
        let branch = if set_upstream { self.current_branch_name() } else { None };
        let result = match branch.as_deref().filter(|b| !b.is_empty()) {
            Some(branch) => self.network_git(&["push", "-u", "origin", branch]),
            None => self.network_git(&["push"]),
        };
        self.simple(result, || "Failed to push".to_owned())
    }

    fn push_up_to(&self, commit_hash: &str) -> Json {
        let Some(branch) = self.current_branch_name().filter(|b| !b.is_empty()) else {
            return fail("Cannot determine current branch (detached HEAD?)");
        };
        let refspec = format!("{commit_hash}:refs/heads/{branch}");
        self.simple(self.network_git(&["push", "origin", &refspec]), || {
            "Failed to push up to commit".to_owned()
        })
    }

    /// Repair a stale submodule only when it is the entire tracked difference.
    pub fn repair_stale_submodules(&self, allow_fetch: bool) -> Result<(), String> {
        if self.repo_state().operation != "none" {
            return Err("Skipped: a Git operation is in progress.".to_owned());
        }
        submodules::repair(
            &|args, network| {
                if network {
                    self.network_git(args)
                } else {
                    self.git(args)
                }
            },
            allow_fetch,
        )
    }

    fn pulled(&self, pull: impl FnOnce() -> Result<String, String>, message: &str) -> Json {
        let git = |args: &[&str], network| {
            if network {
                self.network_git(args)
            } else {
                self.git(args)
            }
        };
        let before = submodules::snapshot(&git);
        match pull() {
            Err(error) => {
                let error = error.replacen(
                    "git -c submodule.recurse=false -c fetch.recurseSubmodules=false pull",
                    "git pull",
                    1,
                );
                self.log(message, Some(&error));
                fail(error)
            }
            Ok(_) => match submodules::sync(&git, before) {
                Some(output) => obj(vec![("success", Json::Bool(true)), ("output", s(output))]),
                None => ok(),
            },
        }
    }

    fn pull_current_branch(&self, rebase: bool) -> Json {
        self.pulled(
            || {
                self.current_branch_upstream().and_then(|(remote, remote_ref)| {
                    let mut args = vec![
                        "-c",
                        "submodule.recurse=false",
                        "-c",
                        "fetch.recurseSubmodules=false",
                        "pull",
                    ];
                    if rebase {
                        args.push("--rebase");
                    }
                    args.extend(["--no-tags", "--", &remote, &remote_ref]);
                    self.network_git(&args)
                })
            },
            "Failed to pull current branch",
        )
    }

    fn fetch_current_branch(&self) -> Json {
        let result = self.current_branch_upstream().and_then(|(remote, remote_ref)| {
            self.network_git(&["fetch", "--no-tags", "--", &remote, &remote_ref])
        });
        self.simple(result, || "Failed to fetch current branch".to_owned())
    }

    fn has_uncommitted_changes(&self) -> bool {
        self.read_git(&["status", "--porcelain"]).map(|o| !js_trim(&o).is_empty()).unwrap_or(false)
    }

    fn repo_state(&self) -> RepoState {
        let none =
            || RepoState { operation: "none", git_operation: None, conflict_files: Vec::new() };
        let Ok(git_dir) = self.resolved_git_dir() else {
            return none();
        };
        let git_dir = PathBuf::from(git_dir);
        let rebase_apply = git_dir.join("rebase-apply");
        let (operation, git_operation) = if git_dir.join("rebase-merge").exists() {
            ("rebase", None)
        } else if rebase_apply.exists() {
            if rebase_apply.join("applying").exists() {
                ("cherry-pick", Some("am"))
            } else {
                ("rebase", None)
            }
        } else if git_dir.join("MERGE_HEAD").exists() {
            ("merge", None)
        } else if git_dir.join("CHERRY_PICK_HEAD").exists() {
            ("cherry-pick", None)
        } else if git_dir.join("REVERT_HEAD").exists() {
            ("revert", None)
        } else {
            ("none", None)
        };
        let conflict_files = if operation == "none" {
            Vec::new()
        } else {
            self.read_git(&["diff", "--name-only", "--diff-filter=U", "-z"])
                .map(|o| o.split('\0').filter(|name| !name.is_empty()).map(str::to_owned).collect())
                .unwrap_or_default()
        };
        RepoState { operation, git_operation, conflict_files }
    }

    // ── cherry-pick ─────────────────────────────────────────────────────────

    fn cherry_pick_onto_current_head(&self, hash: &str) -> Json {
        match self.git(&["cherry-pick", hash]) {
            Ok(_) => obj(vec![
                ("success", Json::Bool(true)),
                ("conflicts", Json::Bool(false)),
                ("message", s("Cherry-pick applied successfully")),
            ]),
            Err(error) => {
                let conflicts = is_cherry_pick_conflict(&error);
                if !conflicts {
                    self.log(format!("Failed to cherry-pick {hash}"), Some(&error));
                }
                obj(vec![
                    ("success", Json::Bool(false)),
                    ("conflicts", Json::Bool(conflicts)),
                    ("message", s(error)),
                ])
            }
        }
    }

    fn switch_back_to_original_branch(&self, original: Option<&str>) {
        let Some(original) = original else { return };
        if self.current_branch_name().as_deref() == Some(original) {
            return;
        }
        if let Err(error) = self.git(&["checkout", original]) {
            self.log(format!("Failed to switch back to branch {original}"), Some(&error));
        }
    }

    fn cherry_pick(&self, hash: &str, options: Option<&Json>) -> Json {
        let hashes: Vec<String> = match options.and_then(|o| field(o, "hashes")) {
            Some(Json::Arr(items)) if !items.is_empty() => {
                items.iter().map(|item| item.as_str().unwrap_or("").to_owned()).collect()
            }
            _ => vec![hash.to_owned()],
        };
        let target: Option<String> =
            options.and_then(|o| str_field(o, "targetBranch")).map(|t| js_trim(&t).to_owned());
        let target_truthy = target.as_deref().is_some_and(|t| !t.is_empty());
        let Some(_) = options else {
            return self.cherry_pick_onto_current_head(hash);
        };
        if !target_truthy && hashes.len() == 1 {
            return self.cherry_pick_onto_current_head(hash);
        }

        let original = self.current_branch_name();
        let original_json = || original.clone().map_or(Json::Null, Json::Str);
        let with_branches = |mut entries: Vec<(&'static str, Json)>, target_value: Option<Json>| {
            if let Some(value) = target_value {
                entries.push(("targetBranch", value));
            }
            entries.push(("originalBranch", original_json()));
            entries
        };
        let target_json = || target.clone().map(Json::Str);

        if target_truthy && original.is_none() {
            return obj(with_branches(
                vec![
                    ("success", Json::Bool(false)),
                    ("conflicts", Json::Bool(false)),
                    ("message", s("Cannot determine current branch (detached HEAD?)")),
                ],
                target_json(),
            ));
        }
        let target_name = target.clone().unwrap_or_default();
        if let Err(error) = Some(target_name.as_str())
            .filter(|t| !t.is_empty())
            .map_or(Ok(()), |t| check_ref("branch name", t))
        {
            return obj(with_branches(
                vec![
                    ("success", Json::Bool(false)),
                    ("conflicts", Json::Bool(false)),
                    ("message", s(error)),
                ],
                target_json(),
            ));
        }
        let should_switch = target_truthy && original.as_deref().is_some_and(|o| o != target_name);
        let should_rollback = should_switch || hashes.len() > 1;

        if should_rollback && self.has_uncommitted_changes() {
            return obj(with_branches(
                vec![
                    ("success", Json::Bool(false)),
                    ("conflicts", Json::Bool(false)),
                    ("dirty", Json::Bool(true)),
                    (
                        "message",
                        s("Working tree must be clean before atomic cherry-picking. Please commit or stash your changes."),
                    ),
                ],
                target_json(),
            ));
        }

        let mut applied: Vec<String> = Vec::new();
        let mut starting_head: Option<String> = None;
        let attempt = (|| -> Result<(), String> {
            if should_switch {
                self.git(&["checkout", &target_name])?;
            }
            if should_rollback {
                starting_head = Some(js_trim(&self.git(&["rev-parse", "HEAD"])?).to_owned());
            }
            for commit in &hashes {
                self.git(&["cherry-pick", commit])?;
                applied.push(commit.clone());
            }
            Ok(())
        })();

        let result = match attempt {
            Ok(()) => {
                let reported = if target_truthy { target.clone() } else { original.clone() }
                    .filter(|t| !t.is_empty());
                let message = if hashes.len() == 1 {
                    "Cherry-pick applied successfully"
                } else {
                    "Cherry-picks applied successfully"
                };
                let mut entries = with_branches(
                    vec![
                        ("success", Json::Bool(true)),
                        ("conflicts", Json::Bool(false)),
                        ("message", s(message)),
                    ],
                    reported.map(Json::Str),
                );
                entries.push(("appliedHashes", strs(&applied)));
                obj(entries)
            }
            Err(error) => {
                let conflicts = is_cherry_pick_conflict(&error);
                let _ = self.git(&["cherry-pick", "--abort"]);
                if let Some(head) = starting_head.as_deref().filter(|h| !h.is_empty()) {
                    if let Err(reset) = self.git(&["reset", "--hard", head]) {
                        self.log(
                            format!("Failed to reset cherry-pick target branch to {head}"),
                            Some(&reset),
                        );
                    }
                }
                self.switch_back_to_original_branch(original.as_deref());
                if !conflicts {
                    self.log(format!("Failed to cherry-pick {}", hashes.join(", ")), Some(&error));
                }
                let mut entries = with_branches(
                    vec![
                        ("success", Json::Bool(false)),
                        ("conflicts", Json::Bool(conflicts)),
                        ("message", s(error)),
                    ],
                    target_json(),
                );
                entries.push(("appliedHashes", strs(&applied)));
                obj(entries)
            }
        };
        if should_switch {
            self.switch_back_to_original_branch(original.as_deref());
        }
        result
    }

    // ── patches ─────────────────────────────────────────────────────────────

    fn export_patch_payload(&self, hash: &str) -> Result<PatchPayload, String> {
        let trimmed = js_trim(hash);
        if !is_valid_commit_hash(trimmed) {
            return Err("Invalid commit hash".into());
        }
        let commit = format!("{trimmed}^{{commit}}");
        let commit_hash = js_trim(&self.git(&["rev-parse", "--verify", &commit])?).to_owned();
        let metadata =
            self.git(&["show", "-s", "--format=%H%x00%s%x00%an%x00%ae%x00%aI", &commit_hash])?;
        let metadata = metadata.strip_suffix('\n').unwrap_or(&metadata);
        let fields: Vec<&str> = metadata.split('\0').collect();
        let get = |i: usize| fields.get(i).copied().unwrap_or("");
        if (0..5).any(|i| get(i).is_empty()) {
            return Err("Failed to read commit metadata".into());
        }
        let patch =
            self.git_long(&["format-patch", "-1", "--stdout", "--no-stat", &commit_hash], &[])?;
        Ok(PatchPayload {
            commit_hash: get(0).to_owned(),
            subject: get(1).to_owned(),
            author_name: get(2).to_owned(),
            author_email: get(3).to_owned(),
            author_date: get(4).to_owned(),
            patch: if patch.ends_with('\n') { patch } else { format!("{patch}\n") },
        })
    }

    fn export_commit_patch(&self, hash: &str) -> Json {
        let trimmed = js_trim(hash);
        if !is_valid_commit_hash(trimmed) {
            return fail("Invalid commit hash");
        }
        match self.export_patch_payload(trimmed) {
            Ok(payload) => {
                let mut entries = vec![("success", Json::Bool(true))];
                entries.extend(payload.entries());
                obj(entries)
            }
            Err(error) => {
                self.log(format!("Failed to export commit patch {trimmed}"), Some(&error));
                fail(error)
            }
        }
    }

    fn export_commit_patches(&self, hashes: Option<&Json>) -> Json {
        let list: Vec<String> = match hashes {
            Some(Json::Arr(items)) => items
                .iter()
                .map(|item| item.as_str().map(|s| js_trim(s).to_owned()).unwrap_or_default())
                .filter(|value| !value.is_empty())
                .collect(),
            _ => Vec::new(),
        };
        if list.is_empty() {
            return fail("No commits to export");
        }
        let mut commits = Vec::new();
        let mut bodies = Vec::new();
        for hash in &list {
            match self.export_patch_payload(hash) {
                Ok(payload) => {
                    bodies.push(if payload.patch.ends_with('\n') {
                        payload.patch.clone()
                    } else {
                        format!("{}\n", payload.patch)
                    });
                    commits.push(obj(payload.entries()));
                }
                Err(error) => {
                    self.log(
                        format!("Failed to export commit patches {}", list.join(", ")),
                        Some(&error),
                    );
                    return fail(error);
                }
            }
        }
        obj(vec![
            ("success", Json::Bool(true)),
            ("patch", s(bodies.join("\n"))),
            ("commits", Json::Arr(commits)),
        ])
    }

    fn rev_parse_head_safe(&self) -> Option<String> {
        self.git(&["rev-parse", "HEAD"]).ok().map(|o| js_trim(&o).to_owned())
    }

    fn count_applied_commits(&self, base_head: Option<&str>) -> Option<i64> {
        let range = match base_head.filter(|h| !h.is_empty()) {
            Some(head) => format!("{head}..HEAD"),
            None => "HEAD".to_owned(),
        };
        let output = self.git(&["rev-list", "--count", &range]).ok()?;
        parse_int(js_trim(&output))
    }

    fn apply_commit_patch(&self, patch_body: Option<&str>, options: Option<&Json>) -> Json {
        let Some(patch_body) = patch_body.filter(|b| !js_trim(b).is_empty()) else {
            return obj(vec![
                ("success", Json::Bool(false)),
                ("conflicts", Json::Bool(false)),
                ("message", s("Patch body must not be empty")),
            ]);
        };
        let state = self.repo_state();
        if state.operation != "none" {
            return obj(vec![
                ("success", Json::Bool(false)),
                ("conflicts", Json::Bool(false)),
                (
                    "message",
                    s(format!(
                        "Repository already has a {} operation in progress",
                        state.git_operation.unwrap_or(state.operation)
                    )),
                ),
                ("gitState", state.json()),
            ]);
        }

        let mut stashed = false;
        let mut tmp_dir: Option<PathBuf> = None;
        let mut pre_apply_head: Option<String> = None;
        let attempt = (|| -> Result<Json, String> {
            if self.has_uncommitted_changes() {
                if !options.is_some_and(|o| truthy(o.get("stashAndContinue"))) {
                    return Ok(obj(vec![
                        ("success", Json::Bool(false)),
                        ("conflicts", Json::Bool(false)),
                        ("dirty", Json::Bool(true)),
                        ("stashed", Json::Bool(false)),
                        (
                            "message",
                            s("Target workspace has uncommitted changes. Choose stash and continue to proceed explicitly."),
                        ),
                    ]));
                }
                let message = options
                    .and_then(|o| str_field(o, "stashMessage"))
                    .unwrap_or_else(|| "CoC patch-transfer cherry-pick".to_owned());
                self.git(&["stash", "push", "-u", "-m", &message])?;
                stashed = true;
            }
            let git_dir = self.resolved_git_dir()?;
            let dir = mkdtemp(Path::new(&git_dir), "tmp-patch-apply-")?;
            tmp_dir = Some(dir.clone());
            let patch_path = dir.join("commit.patch");
            let body = if patch_body.ends_with('\n') {
                patch_body.to_owned()
            } else {
                format!("{patch_body}\n")
            };
            write_file(&patch_path, &body)?;
            pre_apply_head = self.rev_parse_head_safe();
            let patch_arg = patch_path.to_string_lossy().into_owned();
            self.git_long(&["am", "--3way", &patch_arg], &env(&[("GIT_EDITOR", "true")]))?;
            let head_hash = js_trim(&self.git(&["rev-parse", "HEAD"])?).to_owned();
            let applied = self.count_applied_commits(pre_apply_head.as_deref());
            let mut entries = vec![
                ("success", Json::Bool(true)),
                ("conflicts", Json::Bool(false)),
                ("message", s("Patch applied successfully")),
                ("headHash", s(head_hash)),
                ("stashed", Json::Bool(stashed)),
            ];
            if let Some(count) = applied {
                entries.push(("appliedCount", n(count as f64)));
            }
            Ok(obj(entries))
        })();

        let result = match attempt {
            Ok(result) => result,
            Err(error) => {
                let state = self.repo_state();
                let conflicts = state.git_operation == Some("am") || is_am_conflict(&error);
                if conflicts {
                    let applied = self.count_applied_commits(pre_apply_head.as_deref());
                    let mut entries = vec![
                        ("success", Json::Bool(false)),
                        ("conflicts", Json::Bool(true)),
                        ("message", s(error)),
                        ("stashed", Json::Bool(stashed)),
                        ("gitState", state.json()),
                    ];
                    if let Some(count) = applied {
                        entries.push(("appliedCount", n(count as f64)));
                    }
                    obj(entries)
                } else {
                    self.log("Failed to apply patch", Some(&error));
                    obj(vec![
                        ("success", Json::Bool(false)),
                        ("conflicts", Json::Bool(false)),
                        ("message", s(error)),
                        ("stashed", Json::Bool(stashed)),
                        ("gitState", state.json()),
                    ])
                }
            }
        };
        if let Some(dir) = tmp_dir {
            let _ = std::fs::remove_dir_all(dir);
        }
        result
    }

    // ── history rewriting ───────────────────────────────────────────────────

    fn amend_commit_message(
        &self,
        title: Option<&str>,
        body: Option<&str>,
    ) -> Result<Json, String> {
        let Some(title) = title.filter(|t| !js_trim(t).is_empty()) else {
            return Ok(fail("Commit title must not be empty"));
        };
        let message = match body.filter(|b| !b.is_empty()) {
            Some(body) => format!("{title}\n\n{body}"),
            None => title.to_owned(),
        };
        // Outside the try, as before: a `.git` that is not a directory rejects.
        let tmp_dir = mkdtemp(&self.path().join(".git"), "tmp-amend-")?;
        let msg_path = tmp_dir.join("COMMIT_MSG");
        let result = write_file(&msg_path, &message).and_then(|()| {
            let msg_arg = msg_path.to_string_lossy().into_owned();
            self.git(&["commit", "--amend", "--only", "-F", &msg_arg])?;
            Ok(js_trim(&self.git(&["rev-parse", "HEAD"])?).to_owned())
        });
        let _ = std::fs::remove_dir_all(&tmp_dir);
        Ok(match result {
            Ok(hash) => obj(vec![("success", Json::Bool(true)), ("hash", s(hash))]),
            Err(error) => {
                self.log("Failed to amend commit message", Some(&error));
                fail(error)
            }
        })
    }

    fn reword_commit(&self, hash: Option<&str>, title: Option<&str>) -> Json {
        let Some(hash) = hash.filter(|h| !js_trim(h).is_empty()) else {
            return fail("Commit hash must not be empty");
        };
        let Some(title) = title.filter(|t| !js_trim(t).is_empty()) else {
            return fail("Commit title must not be empty");
        };
        let mut tmp_dir: Option<PathBuf> = None;
        let result = (|| -> Result<(), String> {
            let full_hash = js_trim(&self.git(&["rev-parse", hash])?).to_owned();
            let parent = js_trim(&self.git(&["rev-parse", &format!("{full_hash}~1")])?).to_owned();
            self.ensure_safe_directory()?;
            let args = ["cat-file", "commit", &full_hash].map(str::to_owned);
            let invocation = git_invocation(
                &self.route,
                &self.repo_root,
                &args,
                DEFAULT_TIMEOUT_MS,
                env(&[("GIT_TERMINAL_PROMPT", "0")]),
            )
            .map_err(|error| error.to_string())?;
            let commit = self.spawner.run_bytes(&invocation).map_err(|error| error.to_string())?;
            let start = commit
                .windows(2)
                .position(|pair| pair == b"\n\n")
                .ok_or("Invalid commit object")?
                + 2;
            let message = &commit[start..];
            let body = message
                .windows(2)
                .position(|pair| pair == b"\n\n")
                .map(|index| &message[index + 2..]);
            let dir = mkdtemp(&self.path().join(".git"), "tmp-reword-")?;
            tmp_dir = Some(dir.clone());
            let msg_path = dir.join("message");
            let mut new_message = js_trim(title).as_bytes().to_vec();
            if let Some(body) = body {
                new_message.extend_from_slice(b"\n\n");
                new_message.extend_from_slice(body);
            } else {
                new_message.push(b'\n');
            }
            std::fs::write(&msg_path, new_message)
                .map_err(|error| node_fs_error(&error, "open", &msg_path.display().to_string()))?;
            let short: String = full_hash.chars().take(7).collect();
            let seq_editor = write_git_editor_script(
                &dir,
                "seq-editor.sh",
                &todo_rewrite_script(&short, "reword"),
            )?;
            let msg_editor = write_git_editor_script(
                &dir,
                "msg-editor.sh",
                &format!("cp \"{}\" \"$1\"", forward(&msg_path)),
            )?;
            self.git_long(
                &["-c", "commit.cleanup=verbatim", "rebase", "-i", &parent],
                &[
                    ("GIT_SEQUENCE_EDITOR".to_owned(), seq_editor),
                    ("GIT_EDITOR".to_owned(), msg_editor),
                ],
            )?;
            Ok(())
        })();
        if let Some(dir) = tmp_dir {
            let _ = std::fs::remove_dir_all(dir);
        }
        match result {
            Ok(()) => ok(),
            Err(error) => {
                self.log("Failed to reword commit", Some(&error));
                fail(error)
            }
        }
    }

    fn drop_commit(&self, hash: Option<&str>) -> Json {
        let Some(hash) = hash.filter(|h| !js_trim(h).is_empty()) else {
            return fail("Commit hash must not be empty");
        };
        let mut tmp_dir: Option<PathBuf> = None;
        let result = (|| -> Result<(), String> {
            let full_hash = js_trim(&self.git(&["rev-parse", hash])?).to_owned();
            let parent = js_trim(&self.git(&["rev-parse", &format!("{full_hash}~1")])?).to_owned();
            let dir = mkdtemp(&self.path().join(".git"), "tmp-drop-")?;
            tmp_dir = Some(dir.clone());
            let short: String = full_hash.chars().take(7).collect();
            let seq_editor = write_git_editor_script(
                &dir,
                "seq-editor.sh",
                &todo_rewrite_script(&short, "drop"),
            )?;
            self.git_long(
                &["rebase", "-i", &parent],
                &[("GIT_SEQUENCE_EDITOR".to_owned(), seq_editor)],
            )?;
            Ok(())
        })();
        let answer = match result {
            Ok(()) => ok(),
            Err(error) => {
                let _ = self.git(&["rebase", "--abort"]);
                self.log("Failed to drop commit", Some(&error));
                fail(error)
            }
        };
        if let Some(dir) = tmp_dir {
            let _ = std::fs::remove_dir_all(dir);
        }
        answer
    }

    // ── dispatch ────────────────────────────────────────────────────────────

    /// Refuse a commit, a remote or a new branch name that git could read as
    /// an option, before git runs.
    fn check_values(&self, op: &str, input: &Json) -> Result<(), String> {
        let mut commits: Vec<String> = Vec::new();
        for key in ["hash", "commitHash"] {
            commits.extend(str_field(input, key));
        }
        let hashes = [Some(input), field(input, "options")]
            .into_iter()
            .flatten()
            .filter_map(|source| field(source, "hashes"));
        for list in hashes {
            if let Json::Arr(items) = list {
                commits.extend(items.iter().filter_map(Json::as_str).map(str::to_owned));
            }
        }
        for commit in commits.iter().filter(|commit| !commit.is_empty()) {
            check_commit(commit.trim())?;
        }
        if let Some(remote) = str_field(input, "remote").filter(|remote| !remote.is_empty()) {
            let listed = self.git(&["remote"])?;
            let known: Vec<String> = listed.lines().map(|line| line.trim().to_owned()).collect();
            check_remote(&known, remote.trim())?;
        }
        let new_name = match op {
            "createBranch" => str_field(input, "branchName"),
            "renameBranch" => str_field(input, "newName"),
            _ => None,
        };
        if let Some(name) = new_name {
            check_ref("branch name", &name)?;
            if self.git(&["check-ref-format", "--branch", &name]).is_err() {
                return Err(format!("{name} is not a valid branch name"));
            }
        }
        if op == "renameBranch" {
            check_ref("branch name", &str_field(input, "oldName").unwrap_or_default())?;
        }
        Ok(())
    }

    /// Run one `BranchService` method by name. `Err` is a rejection (an
    /// unknown operation, or the one method that throws).
    pub fn call(&self, op: &str, input: &Json) -> Result<Json, String> {
        let text = |key: &str| str_field(input, key);
        let flag = |key: &str| truthy(input.get(key));
        let name = |key: &str| text(key).unwrap_or_default();
        if let Err(error) = self.check_values(op, input) {
            return Ok(if op == "cherryPick" {
                obj(vec![
                    ("success", Json::Bool(false)),
                    ("conflicts", Json::Bool(false)),
                    ("message", s(error)),
                ])
            } else {
                fail(error)
            });
        }
        Ok(match op {
            "parsePorcelainV2BranchStatus" => parse_branch_status_json(&name("output")),
            "getRepositoryStatus" => self.get_repository_status(),
            "getBranchStatus" => self.get_branch_status(flag("hasUncommittedChanges")),
            "getLocalBranches" => self.all_of(false).branches_json(),
            "getRemoteBranches" => self.all_of(true).branches_json(),
            "getAllBranches" => obj(vec![
                ("local", self.all_of(false).branches_json()),
                ("remote", self.all_of(true).branches_json()),
            ]),
            "getLocalBranchCount" => self.count_of(false, field(input, "searchPattern")),
            "getRemoteBranchCount" => self.count_of(true, field(input, "searchPattern")),
            "getLocalBranchesPaginated" => {
                self.list_branches(false, field(input, "options")).json()
            }
            "getRemoteBranchesPaginated" => {
                self.list_branches(true, field(input, "options")).json()
            }
            "searchBranches" => {
                let mut options = vec![(
                    "searchPattern",
                    field(input, "searchPattern").cloned().unwrap_or(Json::Null),
                )];
                options.push(("limit", field(input, "limit").cloned().unwrap_or(n(50))));
                let options = obj(options);
                obj(vec![
                    ("local", self.list_branches(false, Some(&options)).branches_json()),
                    ("remote", self.list_branches(true, Some(&options)).branches_json()),
                ])
            }
            "switchBranch" => self.switch_branch(&name("branchName"), field(input, "options")),
            "createBranch" => {
                let branch = name("branchName");
                let checkout = field(input, "checkout").is_none() || flag("checkout");
                if let Err(error) = check_ref("branch name", &branch) {
                    return Ok(fail(error));
                }
                let result = if checkout {
                    self.git(&["checkout", "-b", &branch])
                } else {
                    self.git(&["branch", &branch])
                };
                self.simple(result, || format!("Failed to create branch {branch}"))
            }
            "deleteBranch" => {
                let branch = name("branchName");
                let flag_arg = if flag("force") { "-D" } else { "-d" };
                if let Err(error) = check_ref("branch name", &branch) {
                    return Ok(fail(error));
                }
                self.simple(self.git(&["branch", flag_arg, &branch]), || {
                    format!("Failed to delete branch {branch}")
                })
            }
            "renameBranch" => {
                let (old, new) = (name("oldName"), name("newName"));
                if let Err(error) =
                    check_ref("branch name", &old).and_then(|()| check_ref("branch name", &new))
                {
                    return Ok(fail(error));
                }
                self.simple(self.git(&["branch", "-m", &old, &new]), || {
                    format!("Failed to rename branch {old} to {new}")
                })
            }
            "mergeBranch" => {
                let branch = name("branchName");
                if let Err(error) = check_ref("merge source", &branch) {
                    return Ok(fail(error));
                }
                self.stopped_on_conflict(self.git_explained(&["merge", &branch]), "")
            }
            "push" => self.push(flag("setUpstream")),
            "pushUpTo" => self.push_up_to(&name("commitHash")),
            "pull" => {
                let mut args = vec![
                    "-c",
                    "submodule.recurse=false",
                    "-c",
                    "fetch.recurseSubmodules=false",
                    "pull",
                ];
                if flag("rebase") {
                    args.push("--rebase");
                }
                self.pulled(|| self.network_git(&args), "Failed to pull")
            }
            "pullCurrentBranch" => self.pull_current_branch(flag("rebase")),
            "rebaseAutosquash" => {
                let editor = if cfg!(windows) { "true" } else { ":" };
                self.simple(
                    self.git_long(
                        &["rebase", "-i", "--autosquash", "@{upstream}"],
                        &env(&[("GIT_SEQUENCE_EDITOR", editor)]),
                    ),
                    || "Failed to rebase --autosquash".to_owned(),
                )
            }
            "fetch" => {
                let remote = text("remote").filter(|r| !r.is_empty());
                let result = match remote.as_deref() {
                    Some(remote) => check_git_argument("The remote", remote)
                        .and_then(|()| self.network_git(&["fetch", remote])),
                    None => self.network_git(&["fetch", "--all"]),
                };
                self.simple(result, || "Failed to fetch".to_owned())
            }
            "fetchCurrentBranch" => self.fetch_current_branch(),
            "stashChanges" => {
                let message = text("message").filter(|m| !m.is_empty());
                let result = match message.as_deref() {
                    Some(message) => self.git(&["stash", "push", "-m", message]),
                    None => self.git(&["stash", "push"]),
                };
                self.simple(result, || "Failed to stash changes".to_owned())
            }
            "cherryPick" => self.cherry_pick(&name("hash"), field(input, "options")),
            "exportCommitPatch" => self.export_commit_patch(&name("hash")),
            "exportCommitPatches" => self.export_commit_patches(field(input, "hashes")),
            "applyCommitPatch" => {
                self.apply_commit_patch(text("patchBody").as_deref(), field(input, "options"))
            }
            "popStash" => {
                let kept = " The stash was kept.";
                self.stopped_on_conflict(self.git_explained(&["stash", "pop"]), kept)
            }
            "amendCommitMessage" => {
                return self.amend_commit_message(text("title").as_deref(), text("body").as_deref())
            }
            "hasUncommittedChanges" => Json::Bool(self.has_uncommitted_changes()),
            "getRepoState" => self.repo_state().json(),
            "rebaseContinue" => {
                self.simple(self.git_continue("rebase"), || "Failed to continue rebase".to_owned())
            }
            "rebaseAbort" => self
                .simple(self.git(&["rebase", "--abort"]), || "Failed to abort rebase".to_owned()),
            "mergeContinue" => {
                self.simple(self.git_continue("merge"), || "Failed to continue merge".to_owned())
            }
            "mergeAbort" => {
                self.simple(self.git(&["merge", "--abort"]), || "Failed to abort merge".to_owned())
            }
            "cherryPickContinue" => self.simple(self.git_continue("cherry-pick"), || {
                "Failed to continue cherry-pick".to_owned()
            }),
            "cherryPickAbort" => self.simple(self.git(&["cherry-pick", "--abort"]), || {
                "Failed to abort cherry-pick".to_owned()
            }),
            "revertContinue" => {
                self.simple(self.git_continue("revert"), || "Failed to continue revert".to_owned())
            }
            "revertAbort" => self
                .simple(self.git(&["revert", "--abort"]), || "Failed to abort revert".to_owned()),
            "amContinue" => {
                self.simple(self.git_continue("am"), || "Failed to continue am".to_owned())
            }
            "amAbort" => {
                self.simple(self.git(&["am", "--abort"]), || "Failed to abort am".to_owned())
            }
            "rewordCommit" => self.reword_commit(text("hash").as_deref(), text("title").as_deref()),
            "dropCommit" => self.drop_commit(text("hash").as_deref()),
            other => return Err(format!("Unknown BranchService operation: {other}")),
        })
    }
}

/// Run one operation and render `{"result": ..., "logs": [...]}` as JSON text.
pub fn call_json(
    service: &BranchService<'_>,
    op: &str,
    input_json: &str,
) -> Result<String, String> {
    let input = Json::parse(input_json).unwrap_or(Json::Obj(Vec::new()));
    let result = service.call(op, &input)?;
    let logs = service
        .take_logs()
        .into_iter()
        .map(|line| {
            let mut entries = vec![("message", s(line.message))];
            if let Some(error) = line.error {
                entries.push(("error", s(error)));
            }
            obj(entries)
        })
        .collect();
    Ok(obj(vec![("result", result), ("logs", Json::Arr(logs))]).stringify())
}
