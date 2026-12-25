//! `coc.v1.GitService/Run`: the working tree, commits, branches, merge, stash,
//! reset, cherry-pick, fetch, push and, while this front owns the git operation
//! jobs, pull and the background history rewrites.
//!
//! The operations are `coc_native_core::forge_git`'s, which Node runs through
//! the addon; the answers follow coc's `server/rpc/git-service.ts`. After a
//! change Node is told `git-changed`, so it drops what it cached of the repo
//! and tells the open pages.
//!
//! Fetch, pull and push use the repo's connected account (`credentials`). When
//! that account can't be used the operation fails: Git never runs with other
//! credentials in its place, also when the host refuses the account's token.
//!
//! [`pull_unattended`] is the pull of a repo's timer (`auto_pull`).
//!
//! A clone belongs to no repo yet, so no account is chosen for it: Git signs in
//! as this computer is set up to.
//!
//! Removing a worktree is `git_worktrees`', and a commit's chat `commit_chats`'.
//!
//! Switching a branch asks the chat database whether a chat runs in the repo;
//! without that database or the jobs here it is Node's.
//!
//! Commits as patches are in [`patches`], what a model or a chat does in
//! [`by_agents`], and a project's pull in [`pull_all`]. Each stays Node's while
//! that has the jobs, the agents' tools or the queue it needs. A request goes to
//! Node only before anything ran: once an operation started, its failure is
//! answered here, so it never runs twice.

#[path = "git_run/by_agents.rs"]
mod by_agents;
#[path = "git_run/patches.rs"]
pub(super) mod patches;
#[path = "git_run/pull_all.rs"]
mod pull_all;

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use coc_api::v1::{
    run_request::Op, ChangeStage, CloneOp, ResetMode, RevertChange, RunRequest, RunResponse,
};
use coc_base::workspace::node_path_resolve;
use coc_native_core::forge_git::branch_service::{self, BranchService};
use coc_native_core::forge_git::ops_store::GitOpsStore;
use coc_native_core::forge_git::repo::{ExecOptions, RepoGit};
use coc_native_core::forge_git::safe_directory;
use coc_native_core::forge_git::services::{self, GitServices};
use coc_native_core::forge_git::transport::ProcessSpawner;
use coc_native_core::forge_utils::js_trim;
use coc_native_core::git_file_history::resolve_working_tree_path;
use coc_native_core::language_servers::runtimes::npath::NodePath;
use coc_native_core::providers::util::iso_from_millis;
use coc_native_core::server_git::git_reads::status_from_char;
use coc_native_core::server_git::git_rules::{clone_args, clone_name};
use coc_native_core::server_git::safe_pull::{self, PullResult};
use coc_native_core::sqlite::process_reads::ProcessFilter;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process::count_processes;
use coc_native_core::transcripts::json::Json;

use super::git_notes::Notes;
use super::git_service::{count, flag, invalid, required, s, string, text};
use super::{
    commit_chats, failed as failed_to, git_worktrees, Answer, Code, ConnectError, Registry,
};
use crate::chat_database::ChatDatabase;
use crate::credentials::{with_no_other_sign_in, Credentials};
use crate::rpc::{repo_root, send_event, Upstream};
use crate::stores::{GitOps, Stores};
use crate::task_queues::TaskQueues;
use crate::transforms::Transforms;

/// `execGitArgsAsync`'s limit, which `reset` runs under.
const RESET_TIMEOUT_MS: u64 = 5000;

/// The `BranchService` operations that reach the remote.
const NETWORK_OPS: [&str; 6] =
    ["push", "pushUpTo", "pull", "pullCurrentBranch", "fetch", "fetchCurrentBranch"];

pub fn register(registry: &mut Registry, stores: &Stores, node: &Upstream, notes: Option<Notes>) {
    let runs = Runs {
        node: node.clone(),
        notes,
        git_ops: stores.git_ops.clone(),
        chats: stores.chats.clone(),
        credentials: Credentials::default(),
        transforms: stores.transforms.clone(),
        queues: stores.queue.clone(),
    };
    registry.register_unary("coc.v1.GitService/Run", move |req| run(runs.clone(), req));
}

/// What the operations work with; `None` for what is Node's.
#[derive(Clone)]
struct Runs {
    node: Upstream,
    notes: Option<Notes>,
    git_ops: Option<Arc<GitOps>>,
    chats: Option<ChatDatabase>,
    credentials: Credentials,
    transforms: Option<Transforms>,
    queues: Option<TaskQueues>,
}

async fn run(runs: Runs, req: RunRequest) -> Result<RunResponse, Answer> {
    let Runs { node, notes, git_ops, chats, credentials, transforms, queues } = runs;
    let of_mirror = matches!(req.op, Some(Op::SyncNotesMirror(_)));
    if req.notes || of_mirror {
        let notes = notes.ok_or(Answer::Decline)?;
        // On its own task: a client that goes away must not stop it halfway.
        let run = tokio::spawn(async move {
            match req.notes {
                true => notes.run(&req.repo_id, req.op).await,
                false => notes.sync_mirror(&req.repo_id).await,
            }
        });
        return run.await.map_err(|error| failed_to("the notes operation", error))?;
    }
    let Some(op) = req.op else {
        repo_root(node.addr, &req.repo_id).await?;
        return Err(invalid("op is required"));
    };
    if is_of_notes(&op) {
        return Err(invalid(&format!("{} is only for notes", op_name(&op))));
    }
    if let Op::Clone(op) = op {
        return tokio::spawn(clone(op)).await.map_err(|error| failed_to("the clone", error))?;
    }
    if let Op::RemoveWorktree(id) = op {
        let chats = chats.ok_or(Answer::Decline)?;
        return git_worktrees::remove(&chats, &node, req.repo_id, id).await;
    }
    if commit_chats::is_of_chat(&op) {
        let database = chats.and_then(|chats| chats.get()).ok_or(Answer::Decline)?;
        repo_root(node.addr, &req.repo_id).await?;
        return commit_chats::run(database, &node, req.repo_id, op).await;
    }
    let jobs = git_ops.and_then(|git_ops| git_ops.store());
    if jobs.is_none() && in_background(&op) {
        return Err(Answer::Decline);
    }
    let data_dir = chats.as_ref().and_then(|chats| chats.data_dir());
    let data_dir = data_dir.map(|data_dir| data_dir.to_string_lossy().into_owned());
    if matches!(op, Op::PullAll(_)) {
        let (jobs, data_dir) = jobs.zip(data_dir).ok_or(Answer::Decline)?;
        let pull = async move {
            pull_all::pull_all(&node, jobs, credentials, &data_dir, &req.repo_id).await
        };
        return tokio::spawn(pull).await.map_err(|_| failed())?;
    }
    let database = chats.and_then(|chats| chats.get());
    // Its answer depends on the jobs and the chats that run.
    if matches!(op, Op::BranchSwitch(_)) && (jobs.is_none() || database.is_none()) {
        return Err(Answer::Decline);
    }
    let root = repo_root(node.addr, &req.repo_id).await?;
    let safe_directory = safe_directory::entry_for(&root).await;
    let repo = Repo { id: req.repo_id, root, safe_directory, node, jobs, credentials };
    match op {
        Op::GenerateMessage(op) => {
            let (transforms, data_dir) = transforms.zip(data_dir).ok_or(Answer::Decline)?;
            return repo.generate_message(op, &transforms, &data_dir).await;
        }
        Op::RebaseReorder(shas) => {
            let queues = queues.ok_or(Answer::Decline)?;
            let reorder = async move { repo.reorder(shas.shas, &queues).await };
            return tokio::spawn(reorder).await.map_err(|_| failed())?;
        }
        _ => {}
    }
    if let (Op::BranchSwitch(name), Some(database)) = (&op, database) {
        let name = name.clone();
        let switch = async move { repo.switch_branch(&name, database).await };
        return tokio::spawn(switch).await.map_err(|_| failed())?;
    }
    // On its own task: a client that goes away must not leave a change
    // unreported or a job unsettled.
    tokio::spawn(async move { repo.run(op).await }).await.map_err(|_| failed())?
}

/// Pull a repo with a rebase while nobody watches (`safe_pull`), as a `pull`
/// job like the Pull button's: a skipped pull records none.
pub(super) async fn pull_unattended(
    node: &Upstream,
    jobs: Arc<GitOpsStore>,
    credentials: Credentials,
    id: String,
    root: String,
) -> Result<PullResult, Answer> {
    let safe_directory = safe_directory::entry_for(&root).await;
    let repo = Repo { id, root, safe_directory, node: node.clone(), jobs: Some(jobs), credentials };
    let in_flight = || PullResult { outcome: "skipped-in-flight", message: None, updated: None };
    if repo.is_running("pull").await? {
        return Ok(in_flight());
    }
    let (env, no_credentials) = match repo.network_env().await {
        Ok(env) => (env, None),
        Err(error) => (Vec::new(), Some(error)),
    };
    if let Some(skipped) =
        repo.safe_pull(env.clone(), no_credentials.clone(), safe_pull::check).await?
    {
        return Ok(skipped);
    }
    // Someone may have pulled while the tree was checked.
    if repo.is_running("pull").await? {
        return Ok(in_flight());
    }
    let job = repo.record("pull").await?;
    let pulled = repo.safe_pull(env, no_credentials, safe_pull::pull).await;
    let settled = match &pulled {
        Ok((_, job)) if job.success => Ok(job.output.as_ref().map(s)),
        Ok((_, job)) => Err(job.error.as_ref().map(s)),
        Err(_) => Err(Some(s("Unknown error"))),
    };
    repo.settle("pull", job, settled).await;
    pulled.map(|(result, _)| result)
}

/// Clone into a folder on this server, with no time limit: only the size of
/// the repo and the network say how long it may take.
async fn clone(op: CloneOp) -> Result<RunResponse, Answer> {
    let (url, name) = (js_trim(&op.url).to_owned(), js_trim(&op.dir_name).to_owned());
    if url.is_empty() || js_trim(&op.parent_dir).is_empty() {
        return Err(invalid("url and parent_dir are required"));
    }
    let args = clone_args(&url, &name).map_err(|error| invalid(&error))?;
    let parent = node_path_resolve(cfg!(windows), &op.parent_dir);
    let safe_directory = safe_directory::entry_for(&parent).await;
    let done = tokio::task::spawn_blocking(move || {
        let folder = if name.is_empty() { clone_name(&url).to_owned() } else { name };
        let cloned_path = NodePath::new(cfg!(windows), "").join(&[&parent, &folder]);
        let options = ExecOptions { timeout_ms: 0, ..ExecOptions::exec() };
        let cloned = RepoGit::open(parent, safe_directory).exec(&args, &options);
        cloned.map(|_| RunResponse { success: true, cloned_path, ..Default::default() })
    });
    let done = done.await.map_err(|error| failed_to("the clone", error))?;
    // Git's own words reach the person.
    done.map_err(|error| ConnectError::new(Code::Internal, error.to_string()).into())
}

fn is_of_notes(op: &Op) -> bool {
    matches!(
        op,
        Op::Init(_) | Op::Deinit(_) | Op::Sync(_) | Op::ResetFromOrigin(_) | Op::RestoreFile(_)
    )
}

/// The name an operation has in JSON, by which errors name it.
pub(super) fn op_name(op: &Op) -> String {
    let request = RunRequest { op: Some(op.clone()), ..Default::default() };
    let json = crate::json::encode(&request);
    json.split('"').nth(1).unwrap_or_default().to_owned()
}

/// The operations that record a job (`abort_operation` records none, but pairs
/// with `continue_operation`).
fn in_background(op: &Op) -> bool {
    matches!(
        op,
        Op::Pull(_)
            | Op::RebaseAutosquash(_)
            | Op::Reword(_)
            | Op::DropCommit(_)
            | Op::ContinueOperation(_)
            | Op::AbortOperation(_)
            | Op::ApplyPatch(_)
            | Op::PullAll(_)
            | Op::RebaseReorder(_)
    )
}

/// connect-node's answer when a handler throws something unexpected.
fn failed() -> Answer {
    ConnectError::new(Code::Internal, "internal error").into()
}

fn refused(message: impl Into<String>) -> RunResponse {
    RunResponse { message: message.into(), ..Default::default() }
}

fn succeeded(result: &Json) -> bool {
    flag(result, "success")
}

fn error_or<'a>(result: &'a Json, fallback: &'a str) -> &'a str {
    Some(text(result, "error")).filter(|error| !error.is_empty()).unwrap_or(fallback)
}

fn strings(result: &Json, key: &str) -> Vec<String> {
    let items = result.get(key).and_then(Json::as_array).unwrap_or_default();
    items.iter().filter_map(Json::as_str).map(str::to_owned).collect()
}

/// An operation's result as it is: a failure keeps git's own message.
fn outcome(result: &Json) -> RunResponse {
    let conflict_paths = strings(result, "conflicts");
    RunResponse {
        success: result.get("success") != Some(&Json::Bool(false)),
        message: error_or(result, text(result, "message")).to_owned(),
        conflicts: flag(result, "conflicts") || !conflict_paths.is_empty(),
        conflict_paths,
        ..Default::default()
    }
}

/// The result of an operation on many paths, `separator` between its errors.
fn many(result: &Json, taken: &str, separator: &str) -> RunResponse {
    let errors = strings(result, "errors");
    RunResponse {
        success: succeeded(result),
        file_count: count(result, taken),
        message: errors.join(separator),
        errors,
        ..Default::default()
    }
}

fn input(fields: Vec<(&str, Json)>) -> Json {
    Json::Obj(fields.into_iter().map(|(key, value)| (key.into(), value)).collect())
}

fn list(items: &[String]) -> Json {
    Json::Arr(items.iter().map(s).collect())
}

fn log(message: &str, error: &str) {
    let separator = if error.is_empty() { "" } else { ": " };
    eprintln!("[coc-server] git: {message}{separator}{error}");
}

/// An operation's `{"result"|"error", "logs"}`.
fn unwrap(answer: &str) -> Result<Json, Answer> {
    let answer = Json::parse(answer).ok_or_else(failed)?;
    for entry in answer.get("logs").and_then(Json::as_array).unwrap_or_default() {
        log(text(entry, "message"), text(entry, "error"));
    }
    answer.get("result").cloned().ok_or_else(failed)
}

pub(super) fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |now| now.as_millis() as i64)
}

/// `<op>-<epochMillis>-<suffix>`, as Node names its jobs.
fn job_id(op: &str) -> String {
    let mut random = [0u8; 6];
    // Without randomness the time still tells two jobs apart.
    let _ = getrandom::getrandom(&mut random);
    let digit = |byte: u8| char::from(b"0123456789abcdefghijklmnopqrstuvwxyz"[byte as usize % 36]);
    format!("{op}-{}-{}", now_ms(), random.map(digit).iter().collect::<String>())
}

pub(super) fn branch_service(
    repo: &RepoGit<'_>,
    safe_directory: Option<String>,
    network_env: Vec<(String, String)>,
) -> BranchService<'static> {
    let (root, route) = (repo.repo_root().to_owned(), repo.route().clone());
    BranchService::new(root, route, &ProcessSpawner, safe_directory, network_env, now_ms() / 1000)
}

/// The repo a request is about, as Node resolved its id.
#[derive(Clone)]
struct Repo {
    id: String,
    root: String,
    safe_directory: Option<String>,
    node: Upstream,
    jobs: Option<Arc<GitOpsStore>>,
    credentials: Credentials,
}

/// A background operation: what to run and how its job reads.
struct Job {
    kind: &'static str,
    already_running: Option<&'static str>,
    op: &'static str,
    input: Json,
}

impl Repo {
    /// Run `work` on the repo on a blocking thread.
    async fn git<T: Send + 'static>(
        &self,
        work: impl FnOnce(RepoGit<'static>, Option<String>) -> T + Send + 'static,
    ) -> Result<T, Answer> {
        let (root, safe_directory) = (self.root.clone(), self.safe_directory.clone());
        let work = move || work(RepoGit::open(root, safe_directory.clone()), safe_directory);
        tokio::task::spawn_blocking(work).await.map_err(|_| failed())
    }

    /// One `WorkingTreeService` operation.
    async fn tree(&self, op: &'static str, input: Json) -> Result<Json, Answer> {
        let answer = self.git(move |repo, _| {
            services::call_json(&GitServices::new(&repo, Arc::default()), op, &input.stringify())
        });
        unwrap(&answer.await?)
    }

    /// One `BranchService` operation. One that reaches the remote gets the
    /// repo's account, and fails without running Git when there is none to use.
    async fn branch(&self, op: &'static str, fields: Json) -> Result<Json, Answer> {
        let mut network_env = Vec::new();
        if NETWORK_OPS.contains(&op) {
            match self.network_env().await {
                Ok(env) => network_env = env,
                Err(error) => {
                    return Ok(input(vec![("success", Json::Bool(false)), ("error", s(error))]));
                }
            }
        }
        let answer = self.git(move |repo, safe_directory| {
            let service = branch_service(&repo, safe_directory, network_env);
            branch_service::call_json(&service, op, &fields.stringify())
        });
        unwrap(&answer.await?.map_err(|_| failed())?)
    }

    /// The environment of a git command that reaches the remote, or why the
    /// repo's account can't be used.
    async fn network_env(&self) -> Result<Vec<(String, String)>, String> {
        let env = self.credentials.git_env_for_root(&self.node, &self.root).await;
        env.map(with_no_other_sign_in).map_err(|error| error.to_string())
    }

    /// One step of a safe pull.
    async fn safe_pull<T: Send + 'static>(
        &self,
        network_env: Vec<(String, String)>,
        credentials_error: Option<String>,
        step: fn(&dyn safe_pull::Repository) -> T,
    ) -> Result<T, Answer> {
        self.git(move |repo, safe_directory| {
            let branches = branch_service(&repo, safe_directory, network_env);
            let services = GitServices::new(&repo, Arc::default());
            let read_head = || {
                let head = repo.exec(&["rev-parse".into(), "HEAD".into()], &ExecOptions::exec());
                head.map_err(|error| error.to_string())
            };
            let checkout = safe_pull::Checkout {
                branches: &branches,
                services: &services,
                credentials_error,
                read_head: &read_head,
            };
            let done = step(&checkout);
            for line in services.take_logs() {
                log(&line.message, line.error.as_deref().unwrap_or_default());
            }
            for line in branches.take_logs() {
                log(&line.message, line.error.as_deref().unwrap_or_default());
            }
            done
        })
        .await
    }

    /// Tell Node the repo changed; `trigger` is what the open pages see.
    async fn changed(&self, trigger: &str) {
        let body = serde_json::json!({ "repoId": self.id, "trigger": trigger });
        send_event(&self.node, "git-changed", &body).await;
    }

    /// Paths of the request, absolute: relative ones are relative to the repo.
    fn paths(&self, paths: &[String], needed: bool) -> Result<Vec<String>, Answer> {
        if (needed && paths.is_empty()) || paths.iter().any(|path| js_trim(path).is_empty()) {
            return Err(invalid("paths must be non-empty"));
        }
        paths.iter().map(|path| self.path(path)).collect()
    }

    fn path(&self, path: &str) -> Result<String, Answer> {
        resolve_working_tree_path(NodePath::new(cfg!(windows), ""), &self.root, path)
            .ok_or_else(|| invalid("Path is outside the workspace"))
    }

    async fn run(&self, op: Op) -> Result<RunResponse, Answer> {
        match op {
            Op::Stage(op) => {
                self.index(&op.paths, ["wt.stageFile", "wt.stageFiles"], "staged", "stage").await
            }
            Op::Unstage(op) => {
                let ops = ["wt.unstageFile", "wt.unstageFiles"];
                self.index(&op.paths, ops, "unstaged", "unstage").await
            }
            Op::Discard(op) => {
                self.each(&op.paths, "wt.discardChanges", ("discard", "discard")).await
            }
            Op::DeleteUntracked(op) => {
                let words = ("delete", "delete-untracked");
                self.each(&op.paths, "wt.deleteUntrackedFile", words).await
            }
            Op::DiscardAll(_) => {
                let result = self.tree("wt.discardAll", input(vec![])).await?;
                self.changed("discard-all").await;
                Ok(many(&result, "discarded", "; "))
            }
            Op::Revert(op) => self.revert(op).await,
            Op::Commit(op) => {
                let message = js_trim(required(&op.message, "message")?);
                let result =
                    self.tree("wt.commitChanges", input(vec![("message", s(message))])).await?;
                if !succeeded(&result) {
                    return Ok(refused(error_or(&result, "Commit failed")));
                }
                self.changed("commit").await;
                Ok(RunResponse {
                    success: true,
                    sha: string(&result, "hash"),
                    file_count: count(&result, "fileCount"),
                    commit_mode: string(&result, "mode"),
                    ..Default::default()
                })
            }
            Op::Amend(op) => {
                let mut fields = vec![("title", s(required(&op.title, "title")?))];
                if !op.body.is_empty() {
                    fields.push(("body", s(op.body)));
                }
                let result = self.branch("amendCommitMessage", input(fields)).await?;
                if !succeeded(&result) {
                    return Ok(refused(error_or(&result, "Failed to amend commit message")));
                }
                self.changed("amend").await;
                Ok(RunResponse {
                    success: true,
                    sha: string(&result, "hash"),
                    ..Default::default()
                })
            }
            Op::BranchCreate(op) => {
                let name = s(required(&op.name, "name")?);
                let fields = vec![("branchName", name), ("checkout", Json::Bool(op.checkout))];
                self.plain("createBranch", fields, "branch-create").await
            }
            Op::BranchRename(op) => {
                let old = s(required(&op.old_name, "old_name")?);
                let fields =
                    vec![("oldName", old), ("newName", s(required(&op.new_name, "new_name")?))];
                self.plain("renameBranch", fields, "branch-rename").await
            }
            Op::BranchDelete(op) => {
                let name = s(required(&op.name, "name")?);
                let fields = vec![("branchName", name), ("force", Json::Bool(op.force))];
                self.plain("deleteBranch", fields, "branch-delete").await
            }
            Op::Merge(name) => {
                let fields = vec![("branchName", s(required(&name, "merge")?))];
                self.plain("mergeBranch", fields, "merge").await
            }
            Op::Stash(op) => {
                let fields =
                    if op.message.is_empty() { vec![] } else { vec![("message", s(op.message))] };
                self.plain("stashChanges", fields, "stash").await
            }
            Op::StashPop(_) => self.plain("popStash", vec![], "stash-pop").await,
            Op::Reset(op) => {
                let sha = required(&op.sha, "sha")?.to_owned();
                let mode = match ResetMode::try_from(op.mode) {
                    Ok(ResetMode::Soft) => "--soft",
                    Ok(ResetMode::Mixed) => "--mixed",
                    _ => "--hard",
                };
                let args = ["reset".to_owned(), mode.to_owned(), sha];
                let options = ExecOptions { timeout_ms: RESET_TIMEOUT_MS, ..ExecOptions::exec() };
                if let Err(error) = self.git(move |repo, _| repo.exec(&args, &options)).await? {
                    return Ok(refused(format!("Failed to reset: {error}")));
                }
                self.changed("reset").await;
                Ok(RunResponse { success: true, ..Default::default() })
            }
            Op::CherryPick(op) => self.cherry_pick(&op.shas, js_trim(&op.target_branch)).await,
            Op::Fetch(op) if op.current_branch_only => {
                self.plain("fetchCurrentBranch", vec![], "fetch").await
            }
            Op::Fetch(op) => {
                let fields =
                    if op.remote.is_empty() { vec![] } else { vec![("remote", s(op.remote))] };
                self.plain("fetch", fields, "fetch").await
            }
            Op::Push(op) if op.up_to_sha.is_empty() => {
                let fields = vec![("setUpstream", Json::Bool(op.set_upstream))];
                self.plain("push", fields, "push").await
            }
            Op::Push(op) => {
                self.plain("pushUpTo", vec![("commitHash", s(op.up_to_sha))], "push").await
            }
            Op::Pull(op) => {
                self.start(Job {
                    kind: "pull",
                    already_running: Some("A pull operation is already running"),
                    op: if op.current_branch_only { "pullCurrentBranch" } else { "pull" },
                    input: input(vec![("rebase", Json::Bool(op.rebase))]),
                })
                .await
            }
            Op::RebaseAutosquash(_) => {
                self.start(Job {
                    kind: "rebase-autosquash",
                    already_running: Some("A rebase-autosquash operation is already running"),
                    op: "rebaseAutosquash",
                    input: input(vec![]),
                })
                .await
            }
            Op::Reword(op) => {
                let sha = s(required(&op.sha, "sha")?);
                let title = s(required(&op.title, "title")?);
                self.start(Job {
                    kind: "reword",
                    already_running: Some("A reword operation is already running"),
                    op: "rewordCommit",
                    input: input(vec![("hash", sha), ("title", title)]),
                })
                .await
            }
            Op::DropCommit(sha) => {
                self.start(Job {
                    kind: "drop-commit",
                    already_running: Some("A drop-commit operation is already running"),
                    op: "dropCommit",
                    input: input(vec![("hash", s(required(&sha, "drop_commit")?))]),
                })
                .await
            }
            Op::ContinueOperation(_) => {
                let (kind, op) = match self.in_progress().await? {
                    Stopped::Merge => ("merge-continue", "mergeContinue"),
                    Stopped::Rebase => ("rebase-continue", "rebaseContinue"),
                    Stopped::CherryPick => ("cherry-pick-continue", "cherryPickContinue"),
                    Stopped::Revert => ("revert-continue", "revertContinue"),
                    Stopped::Am => ("am-continue", "amContinue"),
                };
                self.start(Job { kind, already_running: None, op, input: input(vec![]) }).await
            }
            Op::AbortOperation(_) => {
                let (op, trigger, fallback) = match self.in_progress().await? {
                    Stopped::Merge => ("mergeAbort", "merge-abort", "Failed to abort merge"),
                    Stopped::Rebase => ("rebaseAbort", "rebase-abort", "Failed to abort rebase"),
                    Stopped::CherryPick => {
                        ("cherryPickAbort", "cherry-pick-abort", "Failed to abort cherry-pick")
                    }
                    Stopped::Revert => ("revertAbort", "revert-abort", "Failed to abort revert"),
                    Stopped::Am => ("amAbort", "am-abort", "Failed to abort am"),
                };
                let result = self.branch(op, input(vec![])).await?;
                if !succeeded(&result) {
                    return Ok(refused(error_or(&result, fallback)));
                }
                self.changed(trigger).await;
                Ok(RunResponse { success: true, ..Default::default() })
            }
            Op::ApplyPatch(op) => self.apply_patch(op).await,
            // `run` answers the others itself.
            _ => Err(failed()),
        }
    }

    /// Stage or unstage: one path or a batch.
    async fn index(
        &self,
        paths: &[String],
        [one, batch]: [&'static str; 2],
        taken: &str,
        trigger: &str,
    ) -> Result<RunResponse, Answer> {
        let paths = self.paths(paths, false)?;
        if let [path] = paths.as_slice() {
            let result = self.tree(one, input(vec![("filePath", s(path))])).await?;
            self.changed(trigger).await;
            return Ok(outcome(&result));
        }
        let result = self.tree(batch, input(vec![("filePaths", list(&paths))])).await?;
        self.changed(&format!("{trigger}-batch")).await;
        Ok(many(&result, taken, ", "))
    }

    /// One operation per path; the others still run when one fails.
    async fn each(
        &self,
        paths: &[String],
        op: &'static str,
        (verb, trigger): (&str, &str),
    ) -> Result<RunResponse, Answer> {
        let mut errors = Vec::new();
        for path in self.paths(paths, true)? {
            let result = self.tree(op, input(vec![("filePath", s(&path))])).await?;
            if !succeeded(&result) {
                errors.push(error_or(&result, &format!("{verb} {path} failed")).to_owned());
            }
        }
        self.changed(trigger).await;
        Ok(RunResponse {
            success: errors.is_empty(),
            message: errors.join(", "),
            errors,
            ..Default::default()
        })
    }

    /// A branch operation that is reported whether or not it worked.
    async fn plain(
        &self,
        op: &'static str,
        fields: Vec<(&str, Json)>,
        trigger: &str,
    ) -> Result<RunResponse, Answer> {
        let result = self.branch(op, input(fields)).await?;
        self.changed(trigger).await;
        Ok(outcome(&result))
    }

    /// Switch to a local branch, unless work runs here or a change could be lost.
    async fn switch_branch(&self, name: &str, chats: Database) -> Result<RunResponse, Answer> {
        let refuse = |why: &str| Err(ConnectError::new(Code::FailedPrecondition, why).into());
        let name = s(required(name, "branch_switch")?);
        let id = self.id.clone();
        let jobs = self.job_store(move |jobs, _| Ok(jobs.get_running(&id, None).len())).await?;
        let of_repo = ProcessFilter {
            workspace_id: Some(self.id.clone()),
            statuses: Some(["queued", "running", "cancelling"].map(str::to_owned).to_vec()),
            ..Default::default()
        };
        let chats = tokio::task::spawn_blocking(move || count_processes(&chats, &of_repo)).await;
        let chats = chats.map_err(|_| failed())?;
        if jobs > 0 || chats.map_err(|error| failed_to("reading the running chats", error))? > 0 {
            return refuse("Cannot switch branches while workspace work is active");
        }
        let state = self.branch("getRepoState", input(vec![])).await?;
        if text(&state, "operation") != "none" || !strings(&state, "conflictFiles").is_empty() {
            return refuse(
                "Resolve the current Git operation or conflicts before switching branches",
            );
        }
        let status = self.branch("getRepositoryStatus", input(vec![])).await?;
        if status == Json::Null {
            return refuse("Cannot read repository status; branch was not switched");
        }
        if flag(&status, "dirty") {
            return refuse("Commit or stash your changes before switching branches");
        }
        let result = self.branch("switchBranch", input(vec![("branchName", name)])).await?;
        if succeeded(&result) {
            self.changed("branch-switch").await;
        }
        Ok(outcome(&result))
    }

    async fn revert(&self, op: RevertChange) -> Result<RunResponse, Answer> {
        let stage = |stage: i32| match ChangeStage::try_from(stage) {
            Ok(ChangeStage::Staged) => Some("staged"),
            Ok(ChangeStage::Unstaged) => Some("unstaged"),
            Ok(ChangeStage::Untracked) => Some("untracked"),
            _ => None,
        };
        let missing = || invalid("path, stage and expected rows are required");
        let row_stage = stage(op.stage).filter(|_| !op.path.is_empty()).ok_or_else(missing)?;
        let mut expected = Vec::new();
        for row in &op.expected {
            let known = stage(row.stage).filter(|_| !row.path.is_empty() && !row.status.is_empty());
            let mut fields = vec![
                ("filePath", s(&row.path)),
                ("stage", s(known.ok_or_else(missing)?)),
                ("status", s(status_from_char(&row.status))),
            ];
            if !row.old_path.is_empty() {
                fields.push(("originalPath", s(&row.old_path)));
            }
            expected.push(input(fields));
        }
        if expected.is_empty() {
            return Err(missing());
        }
        self.path(&op.path)?;
        for row in &op.expected {
            self.path(&row.path)?;
            if !row.old_path.is_empty() {
                self.path(&row.old_path)?;
            }
        }
        let request = input(vec![
            ("filePath", s(op.path)),
            ("stage", s(row_stage)),
            ("expected", Json::Arr(expected)),
        ]);
        let result = self.tree("wt.revertChange", input(vec![("request", request)])).await?;
        if succeeded(&result) {
            self.changed("revert").await;
        }
        Ok(outcome(&result))
    }

    async fn cherry_pick(&self, shas: &[String], target: &str) -> Result<RunResponse, Answer> {
        let shas: Vec<String> =
            shas.iter().map(|sha| js_trim(sha).to_owned()).filter(|sha| !sha.is_empty()).collect();
        let Some(last) = shas.last() else { return Err(invalid("shas is required")) };
        let mut options = Vec::new();
        if shas.len() > 1 {
            options.push(("hashes", list(&shas)));
        }
        if !target.is_empty() {
            let branches = self.branch("getLocalBranches", input(vec![])).await?;
            let branches = branches.as_array().unwrap_or_default();
            if !branches.iter().any(|branch| text(branch, "name") == target) {
                return Err(invalid("Target branch must be a local branch"));
            }
            options.push(("targetBranch", s(target)));
        }
        let fields = vec![("hash", s(last)), ("options", input(options))];
        let result = self.branch("cherryPick", input(fields)).await?;
        let message = text(&result, "message");
        if succeeded(&result) {
            self.changed("cherry-pick").await;
            return Ok(RunResponse {
                success: true,
                target_branch: string(&result, "targetBranch"),
                original_branch: string(&result, "originalBranch"),
                applied_shas: strings(&result, "appliedHashes"),
                ..Default::default()
            });
        }
        if flag(&result, "dirty") {
            return Ok(refused(message));
        }
        if flag(&result, "conflicts") {
            let aborted = "Cherry-pick failed; changes were aborted and branch restored.";
            let message = if message.is_empty() { aborted } else { message };
            return Ok(RunResponse { conflicts: true, ..refused(message) });
        }
        Ok(refused(format!("Cherry-pick failed: {message}")))
    }

    /// The operation that stopped and waits for the user.
    async fn in_progress(&self) -> Result<Stopped, Answer> {
        let state = self.branch("getRepoState", input(vec![])).await?;
        match text(&state, "operation") {
            "merge" => Ok(Stopped::Merge),
            "rebase" => Ok(Stopped::Rebase),
            "cherry-pick" if text(&state, "gitOperation") == "am" => Ok(Stopped::Am),
            "cherry-pick" => Ok(Stopped::CherryPick),
            "revert" => Ok(Stopped::Revert),
            _ => {
                let message = "No merge or rebase is in progress";
                Err(ConnectError::new(Code::FailedPrecondition, message).into())
            }
        }
    }

    // ── Background operations ───────────────────────────────────────────────

    /// One call on the job store.
    async fn job_store<T: Send + 'static>(
        &self,
        work: impl FnOnce(&GitOpsStore, &mut Vec<String>) -> Result<T, String> + Send + 'static,
    ) -> Result<T, Answer> {
        let store = self.jobs.clone().ok_or_else(failed)?;
        let done = tokio::task::spawn_blocking(move || {
            let mut warnings = Vec::new();
            let result = work(&store, &mut warnings);
            for line in warnings.iter().chain(result.as_ref().err()) {
                eprintln!("[coc-server] git operation jobs: {line}");
            }
            result.map_err(|_| failed())
        });
        done.await.map_err(|_| failed())?
    }

    /// Start a background operation and answer its job's id.
    async fn start(&self, job: Job) -> Result<RunResponse, Answer> {
        if let Some(message) = job.already_running {
            if self.is_running(job.kind).await? {
                return Err(ConnectError::new(Code::Aborted, message).into());
            }
        }
        let id = self.record(job.kind).await?;
        let (repo, job_id) = (self.clone(), id.clone());
        tokio::spawn(async move {
            let result = match repo.branch(job.op, job.input).await {
                Ok(result) if succeeded(&result) => Ok(result.get("output").cloned()),
                Ok(result) => Err(result.get("error").cloned()),
                Err(_) => Err(Some(s("Unknown error"))),
            };
            repo.settle(job.kind, job_id, result).await;
        });
        Ok(RunResponse { success: true, job_id: id, ..Default::default() })
    }

    async fn is_running(&self, kind: &'static str) -> Result<bool, Answer> {
        let repo_id = self.id.clone();
        self.job_store(move |store, _| Ok(!store.get_running(&repo_id, Some(kind)).is_empty()))
            .await
    }

    /// Record a running job; answers its id.
    async fn record(&self, kind: &'static str) -> Result<String, Answer> {
        let id = job_id(kind);
        let record = input(vec![
            ("pid", Json::Num(std::process::id().into())),
            ("id", s(&id)),
            ("workspaceId", s(&self.id)),
            ("op", s(kind)),
            ("status", s("running")),
            ("startedAt", s(iso_from_millis(now_ms()))),
        ]);
        self.job_store(move |store, warnings| store.create(record, warnings)).await?;
        Ok(id)
    }

    /// Record a job that is over; answers its id.
    async fn record_done(
        &self,
        kind: &'static str,
        started: String,
        metadata: Json,
    ) -> Result<String, Answer> {
        let id = job_id(kind);
        let record = input(vec![
            ("pid", Json::Num(std::process::id().into())),
            ("id", s(&id)),
            ("workspaceId", s(&self.id)),
            ("op", s(kind)),
            ("status", s("success")),
            ("startedAt", s(started)),
            ("finishedAt", s(iso_from_millis(now_ms()))),
            ("metadata", metadata),
        ]);
        self.job_store(move |store, warnings| store.create(record, warnings)).await?;
        Ok(id)
    }

    /// Record how a job ended, with the error of one that failed, and report
    /// the change.
    async fn settle(
        &self,
        kind: &'static str,
        id: String,
        result: Result<Option<Json>, Option<Json>>,
    ) {
        let (status, error, output) = match result {
            Ok(output) => ("success", None, output),
            Err(error) => ("failed", error, None),
        };
        self.settle_as(kind, id, status, error, output).await;
    }

    async fn settle_as(
        &self,
        kind: &'static str,
        id: String,
        status: &'static str,
        error: Option<Json>,
        output: Option<Json>,
    ) {
        let repo_id = self.id.clone();
        let update = self.job_store(move |store, warnings| {
            let mut set = vec![
                ("status".to_owned(), s(status)),
                ("finishedAt".to_owned(), s(iso_from_millis(now_ms()))),
            ];
            set.extend(error.map(|error| ("error".to_owned(), error)));
            set.extend(output.map(|output| ("output".to_owned(), output)));
            store.update(&repo_id, &id, &set, &[], warnings)
        });
        // Already logged; the pages still have to hear of the change.
        let _ = update.await;
        self.changed(kind).await;
    }
}

enum Stopped {
    Merge,
    Rebase,
    CherryPick,
    Revert,
    Am,
}
