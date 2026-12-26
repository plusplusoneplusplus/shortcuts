//! forge's `pullRequestGit`: the typed git operations PR submission runs —
//! was `git/pull-request-git.ts`.
//!
//! Every command goes through [`RepoGit::exec`] with `safe.directory` first,
//! a 10 MiB output cap and a 30 s deadline unless the operation says
//! otherwise, and answers stdout JS-trimmed. Network credentials come from
//! the caller (`network_env`) for fetch, push and the remote probes.

use crate::forge_git::repo::{first_token, ExecOptions, RepoGit, RepoGitError, RepoResult};
use crate::forge_git::transport::merge_env;
use crate::forge_git::{
    check_commit, check_git_argument, check_ref, is_merge_tree_conflict, is_push_up_to_date,
    parse_git_version, parse_symref_default_branch, push_failure_detail, split_whitespace_tokens,
};
use crate::forge_utils::js_trim;
use crate::transcripts::json::Json;

const LOCAL_TIMEOUT_MS: u64 = 30_000;
const LONG_RUNNING_TIMEOUT_MS: u64 = 600_000;
const PROBE_TIMEOUT_MS: u64 = 15_000;
/// Long enough for a full checkout of a large repository.
pub const WORKTREE_TIMEOUT_MS: u64 = 600_000;
const MAX_BUFFER: usize = 10 * 1024 * 1024;

fn no_prompt() -> Vec<(String, String)> {
    vec![("GIT_TERMINAL_PROMPT".into(), "0".into())]
}

/// One repository's PR git operations.
pub struct PullRequestGit<'a> {
    repo: &'a RepoGit<'a>,
    network_env: Vec<(String, String)>,
}

/// `pickCommitsInMemory`'s answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InMemoryPick {
    Picked(String),
    Conflict(String),
    /// Git older than 2.40 or a merge commit: use a worktree instead.
    Unsupported,
}

impl<'a> PullRequestGit<'a> {
    pub fn new(repo: &'a RepoGit<'a>, network_env: Vec<(String, String)>) -> Self {
        PullRequestGit { repo, network_env }
    }

    fn run_with(
        &self,
        args: &[&str],
        timeout_ms: u64,
        env: Vec<(String, String)>,
    ) -> RepoResult<String> {
        let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
        let options =
            ExecOptions { timeout_ms, max_buffer: Some(MAX_BUFFER), env, ..ExecOptions::exec() };
        Ok(js_trim(&self.repo.exec(&args, &options)?).to_owned())
    }

    fn run(&self, args: &[&str]) -> RepoResult<String> {
        self.run_with(args, LOCAL_TIMEOUT_MS, Vec::new())
    }

    fn network(&self) -> Vec<(String, String)> {
        merge_env(&self.network_env, &no_prompt())
    }

    pub fn remote_url(&self) -> RepoResult<String> {
        self.run(&["config", "--get", "remote.origin.url"])
    }

    /// `origin/HEAD`'s branch, else the remote's `HEAD`, else `main`.
    pub fn default_branch(&self) -> String {
        if let Ok(head) =
            self.run(&["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])
        {
            if let Some(branch) = head.strip_prefix("origin/") {
                return branch.to_owned();
            }
        }
        if let Ok(output) = self.run_with(
            &["ls-remote", "--symref", "origin", "HEAD"],
            PROBE_TIMEOUT_MS,
            no_prompt(),
        ) {
            if let Some(branch) = parse_symref_default_branch(&output) {
                return branch;
            }
        }
        "main".into()
    }

    pub fn commits_in_range(&self, range: &str) -> RepoResult<Vec<String>> {
        Ok(split_whitespace_tokens(&self.run(&["rev-list", "--reverse", range])?))
    }

    pub fn resolve_commit(&self, rev: &str) -> RepoResult<String> {
        self.run(&["rev-parse", "--verify", &format!("{rev}^{{commit}}")])
    }

    /// `shas` in topological order, oldest first, keeping only those asked for.
    pub fn order_commits(&self, shas: &[String]) -> RepoResult<Vec<String>> {
        let mut args = vec!["rev-list", "--reverse", "--topo-order"];
        args.extend(shas.iter().map(String::as_str));
        Ok(split_whitespace_tokens(&self.run(&args)?)
            .into_iter()
            .filter(|sha| shas.contains(sha))
            .collect())
    }

    pub fn ref_exists(&self, rev: &str) -> bool {
        self.run(&["rev-parse", "--verify", "--quiet", rev]).is_ok()
    }

    pub fn fetch_branch(&self, base: &str) -> RepoResult<String> {
        check_git_argument("The base branch", base).map_err(RepoGitError::Message)?;
        self.run_with(&["fetch", "origin", base], LONG_RUNNING_TIMEOUT_MS, self.network())
    }

    pub fn short_sha(&self, sha: &str) -> RepoResult<String> {
        self.run(&["rev-parse", "--short", sha])
    }

    pub fn commit_subject(&self, sha: &str) -> RepoResult<String> {
        self.run(&["log", "-1", "--pretty=%s", sha])
    }

    /// A worktree on a new `branch` from `origin/<base>`; answers its host path
    /// (a distro's worktree keeps its UNC alias on Windows).
    pub fn add_worktree(&self, branch: &str, file_path: &str, base: &str) -> RepoResult<String> {
        let target = self.repo.execution_path(file_path).map_err(RepoGitError::Message)?;
        let host_path = self.repo.host_path(&target).map_err(RepoGitError::Message)?;
        let origin_base = format!("origin/{base}");
        self.run_with(
            &["worktree", "add", "-b", branch, &target, &origin_base],
            WORKTREE_TIMEOUT_MS,
            Vec::new(),
        )?;
        Ok(host_path)
    }

    pub fn remove_worktree(&self, file_path: &str) -> RepoResult<()> {
        let target = self.repo.execution_path(file_path).map_err(RepoGitError::Message)?;
        self.run_with(
            &["worktree", "remove", "--force", &target],
            WORKTREE_TIMEOUT_MS,
            Vec::new(),
        )?;
        Ok(())
    }

    pub fn delete_branch(&self, branch: &str) -> RepoResult<String> {
        self.run(&["branch", "-D", branch])
    }

    /// Replay `commits` onto `origin/<base>` without a checkout: each pick is
    /// a `merge-tree --write-tree` three-way merge plus `commit-tree`, keeping
    /// the original author and message. Picks already on base are skipped.
    pub fn pick_commits_in_memory(
        &self,
        base: &str,
        commits: &[String],
    ) -> RepoResult<InMemoryPick> {
        let version = parse_git_version(&self.run(&["version"])?);
        match version {
            Some([major, minor]) if major > 2.0 || (major == 2.0 && minor >= 40.0) => {}
            _ => return Ok(InMemoryPick::Unsupported),
        }
        let mut tip = self.run(&["rev-parse", "--verify", &format!("origin/{base}^{{commit}}")])?;
        for sha in commits {
            let parents: Vec<String> =
                split_whitespace_tokens(&self.run(&["rev-list", "--parents", "-n", "1", sha])?)
                    .into_iter()
                    .skip(1)
                    .collect();
            if parents.len() != 1 {
                return Ok(InMemoryPick::Unsupported);
            }
            let merge_base = format!("--merge-base={}", parents[0]);
            let tree = match self.run_with(
                &["merge-tree", "--write-tree", &merge_base, &tip, sha],
                LONG_RUNNING_TIMEOUT_MS,
                Vec::new(),
            ) {
                Ok(output) => first_token(&output),
                Err(error) if is_merge_tree_conflict(&error.to_string()) => {
                    return Ok(InMemoryPick::Conflict(sha.clone()));
                }
                Err(error) => return Err(error),
            };
            if tree == self.run(&["rev-parse", &format!("{tip}^{{tree}}")])? {
                continue;
            }
            let author = self.run(&["log", "-1", "--format=%an%x00%ae%x00%aI", sha])?;
            let mut parts = author.split('\0').map(str::to_owned);
            // A missing field reached `env` as JavaScript's `undefined`.
            let mut next = || parts.next().unwrap_or_else(|| "undefined".into());
            let env = vec![
                ("GIT_AUTHOR_NAME".to_owned(), next()),
                ("GIT_AUTHOR_EMAIL".to_owned(), next()),
                ("GIT_AUTHOR_DATE".to_owned(), next()),
            ];
            let message = self.run(&["log", "-1", "--format=%B", sha])?;
            tip = self.run_with(
                &["commit-tree", &tree, "-p", &tip, "-m", &message],
                LOCAL_TIMEOUT_MS,
                env,
            )?;
        }
        Ok(InMemoryPick::Picked(tip))
    }

    pub fn create_branch(&self, branch: &str, sha: &str) -> RepoResult<String> {
        self.run(&["branch", branch, sha])
    }

    pub fn cherry_pick(&self, sha: &str) -> RepoResult<String> {
        self.run_with(&["cherry-pick", sha], LONG_RUNNING_TIMEOUT_MS, Vec::new())
    }

    pub fn skip_cherry_pick(&self) -> RepoResult<String> {
        self.run_with(&["cherry-pick", "--skip"], LONG_RUNNING_TIMEOUT_MS, Vec::new())
    }

    pub fn abort_cherry_pick(&self) -> RepoResult<String> {
        self.run(&["cherry-pick", "--abort"])
    }

    pub fn status(&self) -> RepoResult<String> {
        self.run(&["status", "--porcelain"])
    }

    pub fn rebase(&self, base: &str) -> RepoResult<String> {
        self.run_with(&["rebase", &format!("origin/{base}")], LONG_RUNNING_TIMEOUT_MS, Vec::new())
    }

    pub fn abort_rebase(&self) -> RepoResult<String> {
        self.run(&["rebase", "--abort"])
    }

    /// True when `origin/<branch>` already points at the local branch tip.
    fn branch_landed(&self, branch: &str, env: &[(String, String)]) -> bool {
        let Ok(local) =
            self.run(&["rev-parse", "--verify", &format!("refs/heads/{branch}^{{commit}}")])
        else {
            return false;
        };
        let head = format!("refs/heads/{branch}");
        let Ok(line) = self.run_with(
            &["ls-remote", "--heads", "origin", &head],
            PROBE_TIMEOUT_MS,
            env.to_vec(),
        ) else {
            return false;
        };
        !local.is_empty() && first_token(&line) == local
    }

    /// `git push -u origin <branch>`. Done when git exits 0, says "Everything
    /// up-to-date", or the remote branch already points at the local tip.
    /// Otherwise `git push -u origin <branch> failed: <detail>` with progress
    /// and host hints dropped.
    pub fn push_branch(&self, branch: &str) -> RepoResult<String> {
        check_git_argument("The branch", branch).map_err(RepoGitError::Message)?;
        let args = ["push", "-u", "origin", branch];
        let env = self.network();
        let error = match self.run_with(&args, LONG_RUNNING_TIMEOUT_MS, env.clone()) {
            Ok(output) => return Ok(output),
            Err(error) => error,
        };
        let text = error.to_string();
        let prefix = format!("git {} failed:", args.join(" "));
        let raw = js_trim(text.strip_prefix(prefix.as_str()).unwrap_or(&text)).to_owned();
        if is_push_up_to_date(&raw) || self.branch_landed(branch, &env) {
            return Ok(String::new());
        }
        let mut detail = push_failure_detail(&raw);
        if detail.is_empty() {
            detail = "git exited non-zero or timed out with no error output, and the remote branch does not match the local branch".into();
        }
        Err(RepoGitError::Message(format!("{prefix} {detail}")))
    }

    pub fn current_branch(&self) -> RepoResult<String> {
        self.run(&["rev-parse", "--abbrev-ref", "HEAD"])
    }

    pub fn head_sha(&self) -> RepoResult<String> {
        self.run(&["rev-parse", "HEAD"])
    }

    pub fn remote_branch_sha(&self, branch: &str) -> RepoResult<String> {
        let head = format!("refs/heads/{branch}");
        let line = self.run_with(
            &["ls-remote", "--heads", "origin", &head],
            PROBE_TIMEOUT_MS,
            self.network(),
        )?;
        Ok(first_token(&line))
    }

    /// Refuse a ref, commit or branch name that git would read as an option,
    /// and a new branch name git would refuse, before git runs.
    fn check_values(
        &self,
        op: &str,
        arg: &dyn Fn(&str) -> String,
        list: &dyn Fn(&str) -> Vec<String>,
    ) -> RepoResult<()> {
        let refuse = |error: String| RepoGitError::Message(error);
        for (key, kind) in [
            ("range", "revision range"),
            ("ref", "ref"),
            ("base", "base branch"),
            ("branch", "branch name"),
            ("filePath", "worktree path"),
        ] {
            let value = arg(key);
            if !value.is_empty() {
                check_ref(kind, value.trim()).map_err(refuse)?;
            }
        }
        let sha = arg("sha");
        if !sha.is_empty() {
            check_commit(sha.trim()).map_err(refuse)?;
        }
        for sha in list("shas").iter().chain(list("commits").iter()) {
            check_commit(sha.trim()).map_err(refuse)?;
        }
        if matches!(op, "addWorktree" | "createBranch") {
            let branch = arg("branch");
            if self.run(&["check-ref-format", "--branch", &branch]).is_err() {
                return Err(refuse(format!("{branch} is not a valid branch name")));
            }
        }
        Ok(())
    }

    /// Run one operation by its TypeScript method name, `input` holding its
    /// arguments by name; the answer is the method's resolved value.
    pub fn call(&self, op: &str, input: &Json) -> RepoResult<Json> {
        let arg = |key: &str| -> String {
            input.get(key).and_then(Json::as_str).unwrap_or_default().to_owned()
        };
        let list = |key: &str| -> Vec<String> {
            input
                .get(key)
                .and_then(Json::as_array)
                .map(|items| items.iter().filter_map(Json::as_str).map(str::to_owned).collect())
                .unwrap_or_default()
        };
        let text = |value: RepoResult<String>| value.map(Json::Str);
        let strs = |values: Vec<String>| Json::Arr(values.into_iter().map(Json::Str).collect());
        self.check_values(op, &arg, &list)?;
        match op {
            "remoteUrl" => text(self.remote_url()),
            "defaultBranch" => Ok(Json::Str(self.default_branch())),
            "commitsInRange" => self.commits_in_range(&arg("range")).map(strs),
            "resolveCommit" => text(self.resolve_commit(&arg("ref"))),
            "orderCommits" => self.order_commits(&list("shas")).map(strs),
            "refExists" => Ok(Json::Bool(self.ref_exists(&arg("ref")))),
            "fetchBranch" => text(self.fetch_branch(&arg("base"))),
            "shortSha" => text(self.short_sha(&arg("sha"))),
            "commitSubject" => text(self.commit_subject(&arg("sha"))),
            "addWorktree" => {
                text(self.add_worktree(&arg("branch"), &arg("filePath"), &arg("base")))
            }
            "removeWorktree" => self.remove_worktree(&arg("filePath")).map(|_| Json::Null),
            "deleteBranch" => text(self.delete_branch(&arg("branch"))),
            "pickCommitsInMemory" => {
                self.pick_commits_in_memory(&arg("base"), &list("commits")).map(|pick| {
                    let kind = |k: &str| ("kind".to_owned(), Json::Str(k.into()));
                    Json::Obj(match pick {
                        InMemoryPick::Picked(tip) => {
                            vec![kind("picked"), ("tip".into(), Json::Str(tip))]
                        }
                        InMemoryPick::Conflict(sha) => {
                            vec![kind("conflict"), ("sha".into(), Json::Str(sha))]
                        }
                        InMemoryPick::Unsupported => vec![kind("unsupported")],
                    })
                })
            }
            "createBranch" => text(self.create_branch(&arg("branch"), &arg("sha"))),
            "cherryPick" => text(self.cherry_pick(&arg("sha"))),
            "skipCherryPick" => text(self.skip_cherry_pick()),
            "abortCherryPick" => text(self.abort_cherry_pick()),
            "status" => text(self.status()),
            "rebase" => text(self.rebase(&arg("base"))),
            "abortRebase" => text(self.abort_rebase()),
            "pushBranch" => text(self.push_branch(&arg("branch"))),
            "currentBranch" => text(self.current_branch()),
            "headSha" => text(self.head_sha()),
            "remoteBranchSha" => text(self.remote_branch_sha(&arg("branch"))),
            other => {
                Err(RepoGitError::Message(format!("unknown pull request git operation: {other}")))
            }
        }
    }
}
