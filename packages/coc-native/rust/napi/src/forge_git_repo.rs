//! forge's repository git runner, routed reads, PR git operations, worktree
//! argument plans and the git ops store (`coc_native_core::forge_git::{repo,
//! pull_request, ops_store}`). Each call resolves the repository's route
//! (host or WSL distro) and `safe.directory` entry, then runs on a blocking
//! worker.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use coc_base::workspace::Host;
use coc_native_core::forge_git::ops_store::GitOpsStore;
use coc_native_core::forge_git::pull_request::PullRequestGit;
use coc_native_core::forge_git::repo::{
    submodule_update_args, worktree_add_args, worktree_remove_args, ExecOptions, RepoGit,
};
use coc_native_core::forge_git::transport::{ProcessSpawner, Route};
use coc_native_core::git::GitErrorKind;
use coc_native_core::transcripts::json::Json;
use napi::bindgen_prelude::{Buffer, Env, Error, PromiseRaw, Result, Status};
use napi_derive::napi;

use crate::forge_git::safe_directory_entry;
use crate::git::{GitLogCommit, GitLogOptions};

fn failure(message: impl ToString) -> Error {
    Error::new(Status::GenericFailure, message.to_string())
}

type Pairs = Vec<(String, String)>;

fn pairs(env: Option<Vec<Vec<String>>>) -> Pairs {
    env.unwrap_or_default()
        .into_iter()
        .filter_map(|pair| match pair.as_slice() {
            [key, value] => Some((key.clone(), value.clone())),
            _ => None,
        })
        .collect()
}

/// Resolve the route and `safe.directory` entry, then run `job` with the
/// repository on a blocking worker.
pub(crate) async fn with_repo<T: Send + 'static>(
    repo_root: String,
    job: impl FnOnce(&RepoGit) -> Result<T> + Send + 'static,
) -> Result<T> {
    let safe_directory = safe_directory_entry(&repo_root).await;
    let host = Host::current();
    let context = host.resolve_context(Some(&repo_root));
    let system_root = std::env::var("SystemRoot").ok();
    let route = Route::from_context(context, system_root.as_deref());
    napi::tokio::task::spawn_blocking(move || {
        let repo = RepoGit::new(repo_root, route, &ProcessSpawner, safe_directory, host);
        job(&repo)
    })
    .await
    .map_err(failure)?
}

/// Cancels one `forgeGitExec` (its `AbortSignal`).
#[napi]
pub struct ForgeGitCancellation {
    pub(crate) flag: Arc<AtomicBool>,
}

#[napi]
impl ForgeGitCancellation {
    #[napi(constructor)]
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        ForgeGitCancellation { flag: Arc::new(AtomicBool::new(false)) }
    }

    #[napi]
    pub fn cancel(&self) {
        self.flag.store(true, Ordering::Release);
    }
}

/// `execGitAsync`'s options, already defaulted by the wrapper.
#[napi(object)]
pub struct ForgeGitExecOptions {
    pub timeout: u32,
    /// Bytes of output kept; absent means 50 MiB on the host, 1 MiB on WSL.
    pub max_buffer: Option<u32>,
    pub cwd: Option<String>,
    /// `[key, value]` pairs in the caller's order.
    pub env: Option<Vec<Vec<String>>>,
    /// Add the repository's `safe.directory` entry first.
    pub safe_directory: bool,
    /// Translate path-shaped arguments into a WSL distro's namespace.
    pub translate_args: bool,
}

/// Run `git <args>` for `repoRoot` (host or WSL) and resolve with stdout,
/// one trailing line ending removed; rejects `git <args> failed: <stderr>`.
#[napi(ts_return_type = "Promise<string>")]
pub fn forge_git_exec<'env>(
    env: &'env Env,
    repo_root: String,
    args: Vec<String>,
    options: ForgeGitExecOptions,
    cancellation: Option<&ForgeGitCancellation>,
) -> Result<PromiseRaw<'env, String>> {
    let exec = ExecOptions {
        timeout_ms: u64::from(options.timeout),
        max_buffer: options.max_buffer.map(|bytes| bytes as usize),
        cwd: options.cwd,
        env: pairs(options.env),
        safe_directory: options.safe_directory,
        translate_args: options.translate_args,
        cancellation: cancellation.map(|c| c.flag.clone()).into_iter().collect(),
    };
    env.spawn_future(async move {
        with_repo(repo_root, move |repo| repo.exec(&args, &exec).map_err(failure)).await
    })
}

/// `readGitBlob`: the object's bytes, or `null` when it passes `maxBytes`.
#[napi]
pub async fn forge_git_read_blob(
    repo_root: String,
    sha: String,
    max_bytes: u32,
    timeout: u32,
) -> Result<Option<Buffer>> {
    with_repo(repo_root, move |repo| {
        match repo.read_blob(&sha, max_bytes as usize, u64::from(timeout)) {
            Ok(bytes) => Ok(Some(Buffer::from(bytes))),
            Err(error) if error.kind == GitErrorKind::BlobTooLarge => Ok(None),
            Err(error) => Err(failure(error)),
        }
    })
    .await
}

/// `getRemoteUrl`: `null` when the remote is missing or anything fails.
#[napi]
pub async fn forge_git_remote_url(repo_root: String, remote: String) -> Result<Option<String>> {
    with_repo(repo_root, move |repo| Ok(repo.remote_url(&remote))).await
}

/// `detectRemoteUrl`: `origin`, else the first remote; `null` for none.
#[napi]
pub async fn forge_git_detect_remote_url(repo_root: String) -> Result<Option<String>> {
    with_repo(repo_root, |repo| Ok(repo.detect_remote_url())).await
}

/// `loadGitHistory`: history with the shared format; a missing single
/// revision is an empty list.
#[napi]
pub async fn forge_git_history(
    repo_root: String,
    options: GitLogOptions,
    rev: Option<String>,
    fixed_search: Option<bool>,
) -> Result<Vec<GitLogCommit>> {
    with_repo(repo_root, move |repo| {
        repo.history(
            options.max_count,
            options.skip,
            options.search.as_deref(),
            options.include_details.unwrap_or(false),
            rev.as_deref(),
            fixed_search.unwrap_or(false),
        )
        .map(|commits| commits.into_iter().map(GitLogCommit::from).collect())
        .map_err(failure)
    })
    .await
}

/// A host path as git for `repoRoot` sees it (`worktreeExecutionPath`).
#[napi]
pub fn forge_git_execution_path(repo_root: String, path: String) -> Result<String> {
    let host = Host::current();
    let route = Route::from_context(host.resolve_context(Some(&repo_root)), None);
    RepoGit::new(repo_root, route, &ProcessSpawner, None, host)
        .execution_path(&path)
        .map_err(failure)
}

/// `git worktree add` arguments: a new `branch`, or detached when absent.
#[napi]
pub fn forge_git_worktree_add_args(
    target: String,
    base: String,
    branch: Option<String>,
) -> Vec<String> {
    worktree_add_args(&target, &base, branch.as_deref())
}

#[napi]
pub fn forge_git_worktree_remove_args(target: String, force: bool) -> Vec<String> {
    worktree_remove_args(&target, force)
}

/// `submodule update --init --recursive` when `checkoutPath` has a
/// `.gitmodules`; `null` otherwise.
#[napi]
pub fn forge_git_submodule_update_args(checkout_path: String) -> Option<Vec<String>> {
    submodule_update_args(&checkout_path)
}

/// Run one `pullRequestGit` method (`op`, arguments by name in `inputJson`)
/// and resolve with its value as JSON text. `networkEnv` pairs are layered
/// onto fetch, push and the remote branch probes.
#[napi]
pub async fn forge_git_pull_request(
    repo_root: String,
    op: String,
    input_json: String,
    network_env: Option<Vec<Vec<String>>>,
) -> Result<String> {
    let network_env = pairs(network_env);
    with_repo(repo_root, move |repo| {
        let input = Json::parse(&input_json).unwrap_or(Json::Obj(Vec::new()));
        PullRequestGit::new(repo, network_env)
            .call(&op, &input)
            .map(|value| value.stringify())
            .map_err(failure)
    })
    .await
}

/// forge's `GitOpsStore` over one data directory. Every method resolves with
/// `{"result": ..., "warnings": [...]}` as JSON text.
#[napi]
pub struct ForgeGitOpsStore {
    store: Arc<GitOpsStore>,
}

fn envelope(result: Json, warnings: Vec<String>) -> String {
    Json::Obj(vec![
        ("result".into(), result),
        ("warnings".into(), Json::Arr(warnings.into_iter().map(Json::Str).collect())),
    ])
    .stringify()
}

fn option(value: Option<Json>) -> Json {
    value.unwrap_or(Json::Null)
}

#[napi]
impl ForgeGitOpsStore {
    #[napi(constructor)]
    pub fn new(data_dir: String, max_jobs: u32) -> Self {
        ForgeGitOpsStore { store: Arc::new(GitOpsStore::new(data_dir, max_jobs as usize)) }
    }

    async fn run(
        store: Arc<GitOpsStore>,
        job: impl FnOnce(&GitOpsStore, &mut Vec<String>) -> std::result::Result<Json, String>
            + Send
            + 'static,
    ) -> Result<String> {
        napi::tokio::task::spawn_blocking(move || {
            let mut warnings = Vec::new();
            job(&store, &mut warnings).map(|result| envelope(result, warnings)).map_err(failure)
        })
        .await
        .map_err(failure)?
    }

    /// Append a job (JSON text) to its workspace's list.
    #[napi]
    pub async fn create(&self, job_json: String) -> Result<String> {
        Self::run(self.store.clone(), move |store, warnings| {
            let job = Json::parse(&job_json).ok_or("job is not JSON")?;
            store.create(job, warnings)
        })
        .await
    }

    /// Merge `setJson` (an object) into a job and drop the `unset` keys.
    #[napi]
    pub async fn update(
        &self,
        workspace_id: String,
        job_id: String,
        set_json: String,
        unset: Vec<String>,
    ) -> Result<String> {
        Self::run(self.store.clone(), move |store, warnings| {
            let set = match Json::parse(&set_json) {
                Some(Json::Obj(entries)) => entries,
                _ => Vec::new(),
            };
            store.update(&workspace_id, &job_id, &set, &unset, warnings).map(option)
        })
        .await
    }

    #[napi]
    pub async fn get_by_id(&self, workspace_id: String, job_id: String) -> Result<String> {
        Self::run(self.store.clone(), move |store, _| {
            Ok(option(store.get_by_id(&workspace_id, &job_id)))
        })
        .await
    }

    #[napi]
    pub async fn get_latest(&self, workspace_id: String, op: Option<String>) -> Result<String> {
        Self::run(self.store.clone(), move |store, _| {
            Ok(option(store.get_latest(&workspace_id, op.as_deref())))
        })
        .await
    }

    #[napi]
    pub async fn get_running(&self, workspace_id: String, op: Option<String>) -> Result<String> {
        Self::run(self.store.clone(), move |store, _| {
            Ok(Json::Arr(store.get_running(&workspace_id, op.as_deref())))
        })
        .await
    }

    /// Mark jobs a restart left `running` as `interrupted` at `now` (ISO).
    #[napi]
    pub async fn mark_stale_running_jobs(&self, now: String) -> Result<String> {
        Self::run(self.store.clone(), move |store, warnings| {
            store.mark_stale_running_jobs(&now, warnings).map(Json::Num)
        })
        .await
    }
}
