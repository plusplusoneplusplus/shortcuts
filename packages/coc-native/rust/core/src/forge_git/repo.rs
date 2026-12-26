//! forge's repository git runner and the reads that had a host and a WSL
//! twin — was `git/exec.ts`, `git/remote.ts`, `git/git-history.ts` and the
//! routing halves of `WorkingTreeService` and `GitRangeService` (whose logic
//! is [`super::services`]).
//!
//! [`RepoGit`] is one repository on one [`Route`]. Host repositories run
//! `git -C <repo>` (or a `gix` read) here; a repository inside a WSL distro
//! runs `git -C <linux path>` through `wsl.exe`, with the caller's
//! environment spelled into the distro as `env K=V`. Either way a failure
//! reads `git <args> failed: <stderr>`, naming the arguments the caller
//! passed, so nothing above can tell which route served it.

use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use coc_base::workspace::{translate_for_execution, ExecutionContext, Host};

use crate::forge_git::transport::{Invocation, ProcessSpawner, Route, Spawner};
use crate::forge_git::{parse_count, safe_directory};
use crate::forge_utils::{is_js_space, js_trim};
use crate::git::branch::current_branch_name;
use crate::git::commit::file_content_at_commit;
use crate::git::log::{history_args, parse_history, read_history, Commit};
use crate::git::range::{
    count_commits_ahead, default_remote_branch, merge_base, resolve_base_ref, upstream_branch,
    BaseMode, BaseRefResolution, DefaultBranch,
};
use crate::git::remote::{detect_remote_url, remote_url};
use crate::git::running::RunningRecord;
use crate::git::status::{parse_porcelain, status_entries, StatusEntry, STATUS_TIMEOUT_MS};
use crate::git::{
    GitCommandOptions, GitError, GitErrorKind, DEFAULT_MAX_BUFFER_BYTES, DEFAULT_TIMEOUT_MS,
};

/// Node's `execFile` default `maxBuffer`, which WSL commands without an
/// explicit cap always had.
const NODE_DEFAULT_MAX_BUFFER: usize = 1024 * 1024;

/// What the TypeScript threw for a cancellable command on the host.
pub const HOST_SIGNAL_UNSUPPORTED: &str = "AbortSignal is supported only for WSL Git transport";

/// One git command's options.
#[derive(Debug, Clone)]
pub struct ExecOptions {
    pub timeout_ms: u64,
    /// `None`: 50 MiB on the host, Node's 1 MiB on WSL.
    pub max_buffer: Option<usize>,
    pub cwd: Option<String>,
    pub env: Vec<(String, String)>,
    /// Add the repository's `safe.directory` entry first (`execGitAsync`).
    pub safe_directory: bool,
    /// Translate path-shaped arguments into the distro's namespace (the
    /// working-tree runner, whose file arguments are host paths).
    pub translate_args: bool,
    /// Set by the caller's `AbortSignal` (any one stops the command); WSL only.
    pub cancellation: Vec<Arc<AtomicBool>>,
    /// Enter each git while it runs (`git::running`).
    pub running: Option<RunningRecord>,
}

impl ExecOptions {
    /// `execGitAsync`'s defaults: 30 s, 50 MiB, `safe.directory` first.
    pub fn exec() -> Self {
        ExecOptions {
            timeout_ms: DEFAULT_TIMEOUT_MS,
            max_buffer: Some(DEFAULT_MAX_BUFFER_BYTES),
            cwd: None,
            env: Vec::new(),
            safe_directory: true,
            translate_args: false,
            cancellation: Vec::new(),
            running: None,
        }
    }

    /// The working-tree runner: 30 s, no cap override, arguments translated,
    /// no `safe.directory` write.
    pub fn working_tree() -> Self {
        ExecOptions {
            max_buffer: None,
            safe_directory: false,
            translate_args: true,
            ..ExecOptions::exec()
        }
    }
}

/// A failed command: the git error, or a plain message.
#[derive(Debug, Clone)]
pub enum RepoGitError {
    Git(GitError),
    Message(String),
}

impl std::fmt::Display for RepoGitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RepoGitError::Git(error) => error.fmt(f),
            RepoGitError::Message(message) => f.write_str(message),
        }
    }
}

impl From<GitError> for RepoGitError {
    fn from(error: GitError) -> Self {
        RepoGitError::Git(error)
    }
}

pub type RepoResult<T> = Result<T, RepoGitError>;

/// One repository's git, on the host or inside a WSL distro.
pub struct RepoGit<'a> {
    repo_root: String,
    route: Route,
    spawner: &'a dyn Spawner,
    safe_directory: Option<String>,
    host: Host,
}

fn strings(args: &[&str]) -> Vec<String> {
    args.iter().map(|arg| (*arg).to_owned()).collect()
}

/// First whitespace-separated token of `text` (`text.split(/\s+/)[0]`).
pub fn first_token(text: &str) -> String {
    text.split(is_js_space).next().unwrap_or("").to_owned()
}

impl<'a> RepoGit<'a> {
    pub fn new(
        repo_root: impl Into<String>,
        route: Route,
        spawner: &'a dyn Spawner,
        safe_directory: Option<String>,
        host: Host,
    ) -> Self {
        RepoGit { repo_root: repo_root.into(), route, spawner, safe_directory, host }
    }

    /// The repository at `repo_root` on this machine's route (host or WSL).
    pub fn open(repo_root: impl Into<String>, safe_directory: Option<String>) -> Self {
        let repo_root = repo_root.into();
        let host = Host::current();
        let system_root = std::env::var("SystemRoot").ok();
        let context = host.resolve_context(Some(&repo_root));
        let route = Route::from_context(context, system_root.as_deref());
        Self::new(repo_root, route, &ProcessSpawner, safe_directory, host)
    }

    pub fn repo_root(&self) -> &str {
        &self.repo_root
    }

    pub fn route(&self) -> &Route {
        &self.route
    }

    pub fn is_wsl(&self) -> bool {
        self.route.is_wsl()
    }

    fn context(&self) -> Option<&ExecutionContext> {
        match &self.route {
            Route::Wsl { context, .. } => Some(context),
            Route::Host => None,
        }
    }

    /// The repository root as git in the distro sees it.
    fn execution_root(&self) -> String {
        match self.context() {
            Some(context) => translate_for_execution(&self.repo_root, context)
                .unwrap_or_else(|_| self.repo_root.clone()),
            None => self.repo_root.clone(),
        }
    }

    /// The process that runs `git <args>` for this repository.
    pub fn invocation(&self, args: &[String], options: &ExecOptions) -> Invocation {
        let command_options = |max_buffer: usize| GitCommandOptions {
            timeout_ms: options.timeout_ms,
            max_buffer_bytes: max_buffer,
            cwd: options.cwd.as_ref().map(Into::into),
            env: options.env.clone(),
            success_exit_codes: Vec::new(),
            cancellation: options.cancellation.clone(),
            running: options.running.clone(),
        };
        match &self.route {
            Route::Host => Invocation {
                program: "git".into(),
                argv: args.to_vec(),
                error_args: args.to_vec(),
                repo_root: Some(self.repo_root.clone().into()),
                options: command_options(options.max_buffer.unwrap_or(DEFAULT_MAX_BUFFER_BYTES)),
            },
            Route::Wsl { linux_working_directory, distro, executable, context } => {
                let mut inner: Vec<String> = vec!["git".into()];
                inner.push("-C".into());
                inner.push(self.execution_root());
                inner.extend(args.iter().map(|arg| {
                    if options.translate_args {
                        translate_for_execution(arg, context).unwrap_or_else(|_| arg.clone())
                    } else {
                        arg.clone()
                    }
                }));
                let inner: Vec<&str> = inner.iter().map(String::as_str).collect();
                Invocation {
                    // An unknown `wsl.exe` fails to spawn, which is the
                    // `git <args> failed: ` the TypeScript threw for it.
                    program: executable.clone().unwrap_or_default(),
                    argv: coc_base::workspace::build_wsl_command_args(
                        linux_working_directory,
                        distro.as_deref(),
                        &inner,
                    ),
                    error_args: args.to_vec(),
                    repo_root: None,
                    options: GitCommandOptions {
                        env: coc_base::workspace::wsl_env(
                            &options.env,
                            std::env::var("WSLENV").ok().as_deref(),
                        ),
                        ..command_options(options.max_buffer.unwrap_or(NODE_DEFAULT_MAX_BUFFER))
                    },
                }
            }
        }
    }

    fn spawn(&self, invocation: &Invocation) -> Result<String, GitError> {
        if invocation.program.is_empty() {
            return Err(GitError::from_parts(GitErrorKind::Spawn, &invocation.error_args, ""));
        }
        self.spawner.run(invocation)
    }

    /// Add the `safe.directory` entry; a failure reads as `args` failing.
    fn ensure_safe_directory(&self, args: &[String]) -> Result<(), GitError> {
        safe_directory::ensure(self.safe_directory.as_deref())
            .map_err(|_| GitError::from_parts(GitErrorKind::Spawn, args, ""))
    }

    /// `execGitAsync` (and the working-tree runner): run `git <args>` and
    /// answer stdout with one trailing line ending removed.
    pub fn exec(&self, args: &[String], options: &ExecOptions) -> RepoResult<String> {
        if options.safe_directory {
            self.ensure_safe_directory(args)?;
        }
        if !self.is_wsl() && !options.cancellation.is_empty() {
            return Err(RepoGitError::Message(HOST_SIGNAL_UNSUPPORTED.into()));
        }
        Ok(self.spawn(&self.invocation(args, options))?)
    }

    /// Read patch text without removing a CR that belongs to the last line.
    pub fn exec_patch(&self, args: &[String], options: &ExecOptions) -> RepoResult<String> {
        if options.safe_directory {
            self.ensure_safe_directory(args)?;
        }
        let invocation = self.invocation(args, options);
        if invocation.program.is_empty() {
            return Err(GitError::from_parts(GitErrorKind::Spawn, args, "").into());
        }
        Ok(self.spawner.run_patch(&invocation)?)
    }

    /// Add this repository's `safe.directory` entry (`ensureGitSafeDirectoryAsync`).
    pub fn ensure_safe_directory_entry(&self) -> Result<(), GitError> {
        safe_directory::ensure(self.safe_directory.as_deref())
    }

    /// The host this repository was resolved on.
    pub fn host(&self) -> &Host {
        &self.host
    }

    fn exec_default(&self, args: &[&str]) -> RepoResult<String> {
        self.exec(&strings(args), &ExecOptions::exec())
    }

    /// `readGitBlob`: an object's bytes, failing `BlobTooLarge` past `max_bytes`.
    pub fn read_blob(
        &self,
        sha: &str,
        max_bytes: usize,
        timeout_ms: u64,
    ) -> Result<Vec<u8>, GitError> {
        let args = strings(&["cat-file", "blob", sha]);
        self.ensure_safe_directory(&args)?;
        let options = ExecOptions {
            timeout_ms,
            max_buffer: Some(max_bytes),
            safe_directory: false,
            ..ExecOptions::exec()
        };
        let mut invocation = self.invocation(&args, &options);
        if self.is_wsl() {
            // The WSL reader named every argument it ran, `-C` included, and
            // reported a deadline as `timed out`.
            invocation.error_args = ["-C".to_owned(), self.execution_root()]
                .into_iter()
                .chain(args.iter().cloned())
                .collect();
        }
        if invocation.program.is_empty() {
            return Err(GitError::from_parts(GitErrorKind::Spawn, &invocation.error_args, ""));
        }
        self.spawner.run_bytes(&invocation).map_err(|error| {
            if self.is_wsl() && error.kind == GitErrorKind::Timeout {
                GitError::from_parts(GitErrorKind::Timeout, &error.args, "timed out")
            } else {
                error
            }
        })
    }

    // ── Working tree ────────────────────────────────────────────────────────

    /// The working tree's change list (`status --porcelain -z`), 15 s deadline.
    pub fn status_entries(&self) -> RepoResult<Vec<StatusEntry>> {
        if self.is_wsl() {
            let args = strings(&["status", "--porcelain", "-z", "--untracked-files=all"]);
            let options =
                ExecOptions { timeout_ms: STATUS_TIMEOUT_MS, ..ExecOptions::working_tree() };
            return Ok(parse_porcelain(&self.exec(&args, &options)?));
        }
        let options =
            GitCommandOptions { timeout_ms: STATUS_TIMEOUT_MS, ..GitCommandOptions::default() };
        Ok(status_entries(Path::new(&self.repo_root), &options)?)
    }

    // ── Remotes ─────────────────────────────────────────────────────────────

    /// `getRemoteUrl`: the URL configured for `remote`, `None` when it does
    /// not exist or anything fails.
    pub fn remote_url(&self, remote: &str) -> Option<String> {
        if self.is_wsl() {
            return self.exec_default(&["remote", "get-url", remote]).ok();
        }
        self.ensure_safe_directory(&[]).ok()?;
        remote_url(Path::new(&self.repo_root), remote).ok().flatten()
    }

    /// `detectRemoteUrl`: `origin`, else the first remote; `None` for none.
    pub fn detect_remote_url(&self) -> Option<String> {
        if !self.is_wsl() {
            self.ensure_safe_directory(&[]).ok()?;
            return detect_remote_url(Path::new(&self.repo_root)).ok().flatten();
        }
        // The fallback runs only when `get-url origin` fails: an origin with
        // an empty URL answers `None` rather than asking another remote.
        match self.exec_default(&["remote", "get-url", "origin"]) {
            Ok(url) => Some(url).filter(|url| !url.is_empty()),
            Err(_) => {
                let remotes = self.exec_default(&["remote"]).ok()?;
                let first = js_trim(&remotes).split('\n').find(|name| !name.is_empty())?.to_owned();
                self.exec_default(&["remote", "get-url", &first]).ok().filter(|url| !url.is_empty())
            }
        }
    }

    // ── History ─────────────────────────────────────────────────────────────

    /// `loadGitHistory`: `git log` with the shared format, decoded in Rust.
    /// A missing single revision (`<rev>^!`) is an empty list.
    pub fn history(
        &self,
        max_count: u32,
        skip: u32,
        search: Option<&str>,
        include_details: bool,
        rev: Option<&str>,
        fixed_search: bool,
    ) -> RepoResult<Vec<Commit>> {
        let args = history_args(max_count, skip, search, rev, fixed_search, include_details);
        let result = if self.is_wsl() {
            self.exec(&args, &ExecOptions::exec()).map(|output| parse_history(&output))
        } else {
            self.ensure_safe_directory(&args)
                .and_then(|_| read_history(Path::new(&self.repo_root), &args))
                .map_err(RepoGitError::from)
        };
        match result {
            Err(_) if args.last().is_some_and(|arg| arg.ends_with("^!")) => Ok(Vec::new()),
            other => other,
        }
    }

    // ── Range reads ─────────────────────────────────────────────────────────

    /// The checked-out branch; `None` for a detached or unborn HEAD.
    pub fn current_branch(&self) -> RepoResult<Option<String>> {
        if self.is_wsl() {
            let branch = self.exec_default(&["rev-parse", "--abbrev-ref", "HEAD"])?;
            return Ok(Some(branch).filter(|b| !b.is_empty()));
        }
        Ok(current_branch_name(Path::new(&self.repo_root))?)
    }

    /// `origin/main`, `origin/master`, `origin/HEAD`'s target, then local
    /// `main` or `master`.
    pub fn default_branch(&self) -> RepoResult<Option<DefaultBranch>> {
        if !self.is_wsl() {
            return Ok(default_remote_branch(Path::new(&self.repo_root))?);
        }
        for candidate in ["origin/main", "origin/master"] {
            if self.exec_default(&["rev-parse", "--verify", candidate]).is_ok() {
                return Ok(Some(DefaultBranch { name: candidate.into(), from_remote: true }));
            }
        }
        if let Ok(head) = self.exec_default(&["symbolic-ref", "refs/remotes/origin/HEAD"]) {
            if !head.is_empty() {
                return Ok(Some(DefaultBranch {
                    name: head.replacen("refs/remotes/", "", 1),
                    from_remote: true,
                }));
            }
        }
        for candidate in ["main", "master"] {
            if self.exec_default(&["rev-parse", "--verify", candidate]).is_ok() {
                return Ok(Some(DefaultBranch { name: candidate.into(), from_remote: false }));
            }
        }
        Ok(None)
    }

    /// The current branch's upstream, e.g. `origin/feature`.
    pub fn upstream_branch(&self) -> RepoResult<Option<String>> {
        if self.is_wsl() {
            let upstream = self.exec_default(&[
                "rev-parse",
                "--abbrev-ref",
                "--symbolic-full-name",
                "@{upstream}",
            ])?;
            return Ok(Some(upstream).filter(|u| !u.is_empty()));
        }
        Ok(upstream_branch(Path::new(&self.repo_root))?)
    }

    pub fn merge_base(&self, one: &str, two: &str) -> RepoResult<Option<String>> {
        if self.is_wsl() {
            let base = self.exec_default(&["merge-base", one, two])?;
            return Ok(Some(base).filter(|b| !b.is_empty()));
        }
        Ok(merge_base(Path::new(&self.repo_root), one, two)?)
    }

    pub fn count_ahead(&self, base_ref: &str, head_ref: &str) -> RepoResult<f64> {
        if self.is_wsl() {
            let range = format!("{base_ref}..{head_ref}");
            return Ok(parse_count(&self.exec_default(&["rev-list", "--count", &range])?));
        }
        Ok(f64::from(count_commits_ahead(Path::new(&self.repo_root), base_ref, head_ref)?))
    }

    /// The ref a range is measured against. On WSL a missing upstream or
    /// default branch reads as absent, as the TypeScript's swallowing
    /// helpers made it.
    pub fn resolve_base_ref(&self, base_mode: BaseMode) -> RepoResult<BaseRefResolution> {
        if !self.is_wsl() {
            return Ok(resolve_base_ref(Path::new(&self.repo_root), base_mode)?);
        }
        let default = || self.default_branch().ok().flatten().map(|branch| branch.name);
        if base_mode == BaseMode::Upstream {
            if let Some(upstream) = self.upstream_branch().ok().flatten() {
                return Ok(BaseRefResolution {
                    base_ref: Some(upstream),
                    base_mode: BaseMode::Upstream,
                    base_mode_fallback: false,
                });
            }
            return Ok(BaseRefResolution {
                base_ref: default(),
                base_mode: BaseMode::DefaultBranch,
                base_mode_fallback: true,
            });
        }
        Ok(BaseRefResolution {
            base_ref: default(),
            base_mode: BaseMode::DefaultBranch,
            base_mode_fallback: false,
        })
    }

    /// A file's content at `rev` (`None` when the path names nothing there).
    pub fn file_at_ref(&self, rev: &str, path: &str) -> RepoResult<Option<String>> {
        if self.is_wsl() {
            return Ok(Some(self.exec_default(&["show", &format!("{rev}:{path}")])?));
        }
        Ok(file_content_at_commit(Path::new(&self.repo_root), rev, path)?)
    }

    // ── Paths ───────────────────────────────────────────────────────────────

    /// A host path as git for this repository sees it (`worktreeExecutionPath`).
    pub fn execution_path(&self, path: &str) -> Result<String, String> {
        match self.context() {
            Some(context) => translate_for_execution(path, context).map_err(|e| e.0),
            None => Ok(path.to_owned()),
        }
    }

    /// A path git returned, as the host filesystem reaches it.
    pub fn host_path(&self, path: &str) -> Result<String, String> {
        let fallback;
        let context = match self.context() {
            Some(context) => context,
            None => {
                fallback =
                    ExecutionContext::Windows { working_directory: Some(self.repo_root.clone()) };
                &fallback
            }
        };
        self.host.translate_for_host_filesystem(path, Some(context)).map_err(|e| e.0)
    }
}

/// `git worktree add` arguments: a new `branch`, or a detached HEAD.
pub fn worktree_add_args(target: &str, base: &str, branch: Option<&str>) -> Vec<String> {
    let mut args = strings(&["worktree", "add"]);
    match branch {
        Some(branch) => args.extend(strings(&["-b", branch])),
        None => args.push("--detach".into()),
    }
    args.push(target.into());
    args.push(base.into());
    args
}

/// `git worktree remove` arguments.
pub fn worktree_remove_args(target: &str, force: bool) -> Vec<String> {
    let mut args = strings(&["worktree", "remove"]);
    if force {
        args.push("--force".into());
    }
    args.push(target.into());
    args
}

/// `git submodule update --init --recursive` for a checkout with a
/// `.gitmodules`; `None` when it has none.
pub fn submodule_update_args(checkout_path: &str) -> Option<Vec<String>> {
    Path::new(checkout_path)
        .join(".gitmodules")
        .exists()
        .then(|| strings(&["submodule", "update", "--init", "--recursive"]))
}
