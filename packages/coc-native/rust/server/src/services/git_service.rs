//! `coc.v1.GitService` reads of a repo answered by this front: `Diff`,
//! `ListCommits`, `Compare`, `Blame`, `ListBranches`, `GetStatus`,
//! `GetOperation`, `GetCommit` and `ListWorktrees` ([`git_worktrees`]).
//!
//! Each composes the reads of `coc_native_core::server_git::git_reads`. Nothing
//! is cached here: agents change the repos too.
//!
//! `Run` is in [`git_run`], and a repo's notes in [`super::git_notes`].

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use coc_api::v1::{
    diff_request::Source, BlameLine, BlameRequest, BlameResponse, Branch, ChangeStage, Commit,
    CompareBase, CompareRequest, CompareResponse, DiffRequest, DiffResponse, DiffSide, FileChange,
    FileStatus, GetCommitRequest, GetCommitResponse, GetOperationRequest, GetOperationResponse, GetStatusRequest, GetStatusResponse, ListBranchesRequest,
    ListBranchesResponse, ListCommitsRequest, ListCommitsResponse, Operation,
};
use coc_api_core::paging;
use coc_base::store_owner::StoreId;
use coc_native_core::forge_git::repo::RepoGit;
use coc_native_core::forge_git::safe_directory;
use coc_native_core::forge_utils::js_trim;
use coc_native_core::language_servers::runtimes::npath::NodePath;
use coc_native_core::ralph::json::Js;
use coc_native_core::server_git::auto_pull_state::date_parse;
use coc_native_core::server_git::git_reads::{read_checkout, ReadCache, ReadError};
use coc_native_core::store::chat_bindings::{BoundTo, ChatBindings};
use coc_native_core::transcripts::json::Json;

use super::auto_pull::AutoPull;
use super::git_notes::Notes;
use super::project_service::registered_repos;
use super::sandbox_reads::sandbox_record;
use super::{failed, git_run, git_worktrees, page_offset, Answer, Code, ConnectError, Registry, ServiceContext};
use crate::chat_database::ChatDatabase;
use crate::credentials::Credentials;
use crate::json::json_struct;
use crate::rpc::Upstream;
use crate::stores::GitOps;

pub const SERVICE: &str = "GitService";
/// The start refuses this service without them.
pub const STORES: &[StoreId] = &[
    StoreId::Sqlite,
    StoreId::GitOps,
    StoreId::NotesSync,
    // `NotesSync` needs these two.
    StoreId::Settings,
    StoreId::AgentCatalog,
    StoreId::Queue,
];

pub fn register(registry: &mut Registry, context: &ServiceContext) {
    let (stores, upstream) = (&context.stores, &context.node);
    // The start refuses this service without the stores in `STORES`.
    let Some(sync) = stores.notes_sync.clone() else { return };
    let Some(git_ops) = stores.git_ops.clone() else { return };
    let Some(chats) = stores.chats.clone() else { return };
    let Some(transforms) = stores.transforms.clone() else { return };
    let Some(queues) = stores.queue.clone() else { return };
    let repos = Repos { chats: chats.clone(), auto_pull: stores.auto_pull.clone() };
    let notes = Notes { sync, repos: repos.clone(), node: upstream.clone() };
    git_worktrees::register(registry, &repos, upstream);
    registry.register_unary("coc.v1.GitService/GetOperation", {
        let (repos, git_ops) = (repos.clone(), Arc::clone(&git_ops));
        move |req| get_operation(repos.clone(), Arc::clone(&git_ops), req)
    });
    registry.register_unary("coc.v1.GitService/GetCommit", {
        let repos = repos.clone();
        move |req| get_commit(repos.clone(), req)
    });
    let credentials = Credentials::default();
    let (node_of_runs, notes_of_runs) = (upstream.clone(), notes.clone());
    git_run::register(
        registry,
        git_run::Runs {
            node: node_of_runs,
            repos: repos.clone(),
            notes: notes_of_runs,
            git_ops,
            chats,
            credentials,
            transforms,
            queues,
        },
    );
    registry.register_unary("coc.v1.GitService/Diff", {
        let (node, repos, notes) = (upstream.clone(), repos.clone(), notes.clone());
        move |req| diff(node.clone(), repos.clone(), notes.clone(), req)
    });
    registry.register_unary("coc.v1.GitService/ListCommits", {
        let (repos, notes) = (repos.clone(), notes.clone());
        move |req| list_commits(repos.clone(), notes.clone(), req)
    });
    let of = repos.clone();
    registry.register_unary("coc.v1.GitService/Compare", move |req| compare(of.clone(), req));
    let of = repos.clone();
    registry.register_unary("coc.v1.GitService/Blame", move |req| blame(of.clone(), req));
    let of = repos.clone();
    registry.register_unary("coc.v1.GitService/ListBranches", move |req| {
        list_branches(of.clone(), req)
    });
    registry.register_unary("coc.v1.GitService/GetStatus", move |req| {
        get_status(repos.clone(), notes.clone(), req)
    });
}

// ── Running a read ──────────────────────────────────────────────────────────

/// A repo or sandbox checkout.
struct Repo {
    id: String,
    root: String,
}

/// Stops git when the client goes away and the request's future is dropped.
struct CancelOnDrop(Arc<AtomicBool>);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Release);
    }
}

impl Repo {
    async fn find(repos: &Repos, id: String) -> Result<Repo, Answer> {
        let root = repos.root(&id).await?;
        Ok(Repo { id, root })
    }

    async fn read(&self, op: &'static str, input: Vec<(&str, Json)>) -> Result<Json, Answer> {
        let safe_directory = safe_directory::entry_for(&self.root).await;
        let input = Json::Obj(input.into_iter().map(|(key, value)| (key.into(), value)).collect());
        let (id, root) = (self.id.clone(), self.root.clone());
        let cancelled = Arc::new(AtomicBool::new(false));
        let _cancel = CancelOnDrop(Arc::clone(&cancelled));
        let read = tokio::task::spawn_blocking(move || {
            let repo = RepoGit::open(root, safe_directory.clone());
            let cache = ReadCache::default();
            read_checkout(&repo, safe_directory, &cache, &id, cancelled, op, &input)
        });
        let (answer, logs) = read.await.map_err(|error| failed("the Git read", error))?;
        for (message, error) in logs {
            eprintln!(
                "[coc-server] git: {message}{}",
                error.map_or(String::new(), |e| format!(": {e}"))
            );
        }
        answer.map_err(refusal)
    }
}

fn refusal(error: ReadError) -> Answer {
    let refusal = match error {
        ReadError::Refused(refusal) => refusal,
        ReadError::Failed(cause) => return failed("the Git read", cause),
        ReadError::Aborted => return failed("the Git read", "it was stopped"),
    };
    let refusal = refusal.stringify().and_then(|text| Json::parse(&text));
    let error = refusal.as_ref().and_then(|refusal| refusal.get("error"));
    let code = match error.and_then(|error| error.get("status")) {
        Some(Json::Num(400.0)) => Code::InvalidArgument,
        Some(Json::Num(404.0)) => Code::NotFound,
        _ => return failed("the Git read", error.map_or("", |error| text(error, "message"))),
    };
    ConnectError::new(code, error.map_or("", |error| text(error, "message"))).into()
}

pub(super) fn invalid(message: &str) -> Answer {
    ConnectError::new(Code::InvalidArgument, message).into()
}

pub(super) fn required<'a>(value: &'a str, name: &str) -> Result<&'a str, Answer> {
    if js_trim(value).is_empty() {
        return Err(invalid(&format!("{name} is required")));
    }
    Ok(value)
}

// ── Reading JSON ────────────────────────────────────────────────────────────

pub(super) fn s(text: impl Into<String>) -> Json {
    Json::Str(text.into())
}

pub(super) fn text<'a>(value: &'a Json, key: &str) -> &'a str {
    value.get(key).and_then(Json::as_str).unwrap_or_default()
}

pub(super) fn string(value: &Json, key: &str) -> String {
    text(value, key).to_owned()
}

pub(super) fn flag(value: &Json, key: &str) -> bool {
    matches!(value.get(key), Some(Json::Bool(true)))
}

pub(super) fn count(value: &Json, key: &str) -> i32 {
    match value.get(key) {
        Some(Json::Num(number)) => *number as i32,
        _ => 0,
    }
}

pub(super) fn items<'a>(value: &'a Json, key: &str) -> &'a [Json] {
    value.get(key).and_then(Json::as_array).unwrap_or_default()
}

// ── Messages ────────────────────────────────────────────────────────────────

/// The time a git date names; none for the relative dates branches carry.
pub(super) fn time(date: &str) -> Option<prost_types::Timestamp> {
    let ms = Some(date_parse(date)).filter(|ms| ms.is_finite())? as i64;
    Some(prost_types::Timestamp {
        seconds: ms.div_euclid(1000),
        nanos: ms.rem_euclid(1000) as i32 * 1_000_000,
    })
}

/// A file's row. Only the working tree's have a stage.
fn file_change(file: &Json) -> FileChange {
    let status = match text(file, "status") {
        "M" => FileStatus::Modified,
        "A" => FileStatus::Added,
        "D" => FileStatus::Deleted,
        "R" => FileStatus::Renamed,
        "C" => FileStatus::Copied,
        "U" => FileStatus::Conflicted,
        "?" => FileStatus::Untracked,
        _ => FileStatus::Unspecified,
    };
    FileChange {
        path: string(file, "path"),
        old_path: string(file, "oldPath"),
        status: status.into(),
        additions: count(file, "additions"),
        deletions: count(file, "deletions"),
        ..Default::default()
    }
}

fn commit(commit: &Json) -> Commit {
    let parents = items(commit, "parentHashes").iter().filter_map(Json::as_str);
    Commit {
        sha: string(commit, "hash"),
        short_sha: string(commit, "shortHash"),
        subject: string(commit, "subject"),
        body: js_trim(text(commit, "body")).to_owned(),
        author: string(commit, "author"),
        author_email: string(commit, "authorEmail"),
        committed_at: time(text(commit, "date")),
        parent_shas: parents.map(str::to_owned).collect(),
        ..Default::default()
    }
}

/// A commit of one file's history or blame.
fn file_commit(row: &Json) -> Commit {
    Commit { file: Some(file_change(row)), ..commit(row) }
}

// ── Paging ──────────────────────────────────────────────────────────────────

pub(super) fn page_limit(requested: i32, default: i32, max: i32) -> i32 {
    if requested > 0 { requested } else { default }.min(max)
}

pub(super) fn continue_page(offset: u64, returned: u64, more: bool) -> String {
    paging::continue_after(offset, returned, more).map_or(String::new(), |next| next.to_string())
}

// ── Methods ─────────────────────────────────────────────────────────────────

fn base_mode(base: i32) -> Json {
    s(if base == CompareBase::Upstream as i32 { "upstream" } else { "default-branch" })
}

async fn diff(
    node: Upstream,
    repos: Repos,
    notes: Notes,
    req: DiffRequest,
) -> Result<DiffResponse, Answer> {
    if req.notes {
        return notes.diff(req).await;
    }
    if let Some(Source::FormatPatch(shas)) = req.source {
        return git_run::patches::export(&node, &repos, req.repo_id, shas).await;
    }
    let repo = Repo::find(&repos, req.repo_id).await?;
    let stage = match req.source {
        Some(Source::Stage(stage)) => match ChangeStage::try_from(stage) {
            Ok(ChangeStage::Staged) => "staged",
            Ok(ChangeStage::Unstaged) => "unstaged",
            Ok(ChangeStage::Untracked) => "untracked",
            _ => return Err(invalid("stage must be STAGED, UNSTAGED or UNTRACKED")),
        },
        Some(_) => "",
        None => {
            return Err(invalid("stage, commit_sha, compare or format_patch is required"));
        }
    };
    if req.sides {
        let path = ("path", s(required(&req.path, "path")?));
        let content = match req.source {
            Some(Source::CommitSha(sha)) => {
                repo.read("commitFileDiffContent", vec![("hash", s(sha)), path]).await?
            }
            Some(Source::Compare(base)) => {
                let input = vec![path, ("baseMode", base_mode(base))];
                repo.read("branchRangeFileDiffContent", input).await?
            }
            _ => repo.read("workingTreeFileContent", vec![path, ("stage", s(stage))]).await?,
        };
        let side = |key: &str| {
            content.get(key).map(|side| DiffSide {
                content: string(side, "content"),
                r#ref: string(side, "ref"),
                exists: flag(side, "exists"),
            })
        };
        return Ok(DiffResponse {
            base: side("base"),
            head: side("head"),
            binary: flag(&content, "binary"),
            too_large: flag(&content, "tooLarge"),
            language: string(&content, "language"),
            head_matches_working_copy: flag(&content, "modifiedMatchesWorkingCopy"),
            ..Default::default()
        });
    }
    let full = ("full", Json::Bool(req.full));
    let patch = match req.source {
        Some(Source::CommitSha(sha)) => {
            let mut input = vec![("hash", s(sha))];
            if req.path.is_empty() {
                repo.read("commitDiff", input).await?
            } else {
                input.extend([("path", s(req.path)), full, ("oldPath", s(req.old_path))]);
                repo.read("commitFileDiff", input).await?
            }
        }
        Some(Source::Compare(base)) => {
            let mut input = vec![("baseMode", base_mode(base))];
            if req.path.is_empty() {
                repo.read("branchRangeDiff", input).await?
            } else {
                input.extend([("path", s(req.path)), full]);
                repo.read("branchRangeFileDiff", input).await?
            }
        }
        _ => {
            let path = required(&req.path, "path")?;
            let input = vec![("path", s(path)), ("stage", s(stage))];
            if stage == "untracked" {
                let content = repo.read("workingTreeFileContent", input).await?;
                return Ok(DiffResponse {
                    diff: untracked_diff(&repo.root, path, &content),
                    ..Default::default()
                });
            }
            repo.read(
                "workingTreeFileDiff",
                input.into_iter().chain([full, ("oldPath", s(req.old_path))]).collect(),
            )
            .await?
        }
    };
    Ok(DiffResponse {
        diff: string(&patch, "diff"),
        truncated: flag(&patch, "truncated"),
        total_lines: count(&patch, "totalLines"),
        ..Default::default()
    })
}

/// An untracked file has no patch; its whole text shows as added lines.
fn untracked_diff(root: &str, path: &str, content: &Json) -> String {
    if flag(content, "binary") || flag(content, "tooLarge") {
        return String::new();
    }
    let body = content.get("head").map_or("", |head| text(head, "content"));
    let lines: Vec<&str> = body.strip_suffix('\n').unwrap_or(body).split('\n').collect();
    let path = repo_relative(root, path);
    let mut diff = format!("--- /dev/null\n+++ b/{path}\n@@ -0,0 +1,{} @@\n", lines.len());
    for line in lines {
        diff.push('+');
        diff.push_str(line);
        diff.push('\n');
    }
    diff
}

/// `path` relative to `root` with `/` when it lies under it, else unchanged.
fn repo_relative(root: &str, path: &str) -> String {
    let paths = NodePath::new(cfg!(windows), "");
    if !paths.is_absolute(path) {
        return path.replace('\\', "/");
    }
    let relative = paths.relative(root, path);
    if relative.is_empty() || relative.starts_with("..") || paths.is_absolute(&relative) {
        return path.to_owned();
    }
    relative.replace(paths.sep(), "/")
}

fn is_sha(sha: &str) -> bool {
    (4..=40).contains(&sha.len()) && sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

async fn get_commit(
    repos: Repos,
    req: GetCommitRequest,
) -> Result<GetCommitResponse, Answer> {
    if !is_sha(&req.sha) {
        let message = format!("commit {} not found", req.sha);
        return Err(ConnectError::new(Code::NotFound, message).into());
    }
    let bindings = ChatBindings::new(git_run::open(&repos.chats)?, BoundTo::Commit);
    let repo = Repo::find(&repos, req.repo_id).await?;
    let hash = || vec![("hash", s(req.sha.as_str()))];
    // The commit's own answer decides the error: the files read answers 400,
    // not 404, for a commit it can't find.
    let (found, files) = tokio::join!(repo.read("getCommit", hash()), async {
        if req.skip_files { Ok(Json::Null) } else { repo.read("commitFiles", hash()).await }
    });
    let (found, files) = (found?, files?);
    let full_sha = string(&found, "hash");
    let chat = tokio::task::spawn_blocking(move || {
        // A chat can be bound to the short sha it was opened with.
        for sha in [&full_sha, &req.sha] {
            if let Some(binding) = bindings.get(&repo.id, sha)? {
                return Ok(binding.task_id);
            }
        }
        Ok::<_, coc_native_core::sqlite::Error>(String::new())
    });
    let chat_id = chat
        .await
        .map_err(|error| failed("finding the commit's chat", error))?
        .map_err(|error| failed("finding the commit's chat", error))?;
    Ok(GetCommitResponse {
        commit: Some(Commit { chat_id, ..commit(&found) }),
        files: items(&files, "files").iter().map(file_change).collect(),
    })
}

/// The registered repos and the sandboxes' checkouts. Asked on every call and
/// never kept: a repo can move or go away at any time.
#[derive(Clone)]
pub struct Repos {
    pub chats: ChatDatabase,
    pub auto_pull: Option<AutoPull>,
}

impl Repos {
    /// The folder of repo `id`.
    pub async fn root(&self, id: &str) -> Result<String, Answer> {
        required(id, "repo_id")?;
        git_run::open(&self.chats)?;
        let registered = registered_repos(&self.chats, vec![id.to_owned()]).await?.pop();
        let root = match registered {
            Some(repo) => Some(repo.root_path),
            None => checkout(&self.chats, id)?,
        };
        let unknown = || ConnectError::new(Code::NotFound, format!("repo {id} not found"));
        Ok(root.ok_or_else(unknown)?)
    }

    /// `GetStatus` without the branch and the changes.
    async fn status(&self, id: &str) -> Result<GetStatusResponse, Answer> {
        let repo = Repo { root: self.root(id).await?, id: id.to_owned() };
        let mut status = GetStatusResponse::default();
        stopped_operation(&repo.read("repoState", vec![]).await?, &mut status);
        let data_dir = self.chats.data_dir().unwrap_or_default();
        let schedule = |pulls: &AutoPull| pulls.status(&data_dir.to_string_lossy(), id);
        status.auto_pull = self.auto_pull.as_ref().map(schedule);
        status.root_path = repo.root;
        Ok(status)
    }
}

/// The folder of the sandbox checkout `sandbox-<id>/<repo name>` (coc's
/// `sandboxes/sandbox-repo-ids.ts`).
fn checkout(chats: &ChatDatabase, id: &str) -> Result<Option<String>, Answer> {
    let Some((sandbox, name)) = id.strip_prefix("sandbox-").and_then(|id| id.split_once('/'))
    else {
        return Ok(None);
    };
    let unread = |error: String| failed("reading the sandbox", error);
    let database = chats.get().ok_or_else(|| unread("the chat database is not open".into()))?;
    let Js::Arr(repos) = sandbox_record(&database, sandbox).map_err(unread)?.prop("repos") else {
        return Ok(None);
    };
    let repo = repos.iter().find(|repo| repo.prop("name") == Js::str(name));
    let path = repo.map(|repo| repo.prop("path")).filter(Js::truthy);
    Ok(path.map(|path| path.js_string()))
}

async fn get_status(
    repos: Repos,
    notes: Notes,
    req: GetStatusRequest,
) -> Result<GetStatusResponse, Answer> {
    if req.notes_mirror {
        let notes_mirror = Some(notes.mirror(&req.repo_id)?);
        return Ok(GetStatusResponse { notes_mirror, ..Default::default() });
    }
    if req.notes {
        return notes.status(&req.repo_id).await;
    }
    let mut status = repos.status(&req.repo_id).await?;
    if req.skip_branch && req.skip_changes {
        return Ok(status);
    }
    let repo = Repo { id: req.repo_id, root: status.root_path.clone() };
    let (branch, changes) = tokio::try_join!(
        async {
            if req.skip_branch {
                return Ok(None);
            }
            repo.read("branchStatus", vec![]).await.map(Some)
        },
        async {
            if req.skip_changes {
                return Ok(None);
            }
            repo.read("changes", vec![("refresh", Json::Bool(req.refresh))]).await.map(Some)
        },
    )?;
    if let Some(branch) = &branch {
        if flag(branch, "isDetached") {
            status.detached_sha = string(branch, "detachedHash");
        } else {
            status.branch = string(branch, "name");
        }
        status.upstream = string(branch, "trackingBranch");
        status.ahead = count(branch, "ahead");
        status.behind = count(branch, "behind");
        status.dirty = flag(branch, "hasUncommittedChanges");
    }
    if let Some(changes) = &changes {
        let row = |change| working_tree_change(&repo.root, change);
        status.changes = items(changes, "changes").iter().map(row).collect();
        status.untracked_truncated = flag(changes, "untrackedTruncated");
        status.untracked_total = count(changes, "untrackedTotal");
        // As of the same read as the changes.
        stopped_operation(changes.get("repoState").unwrap_or(&Json::Null), &mut status);
    }
    Ok(status)
}

fn stopped_operation(state: &Json, status: &mut GetStatusResponse) {
    let operation = if text(state, "gitOperation") == "am" {
        Some("am")
    } else {
        Some(text(state, "operation")).filter(|name| *name != "none")
    };
    status.operation = operation.unwrap_or_default().to_owned();
    let conflicts = items(state, "conflictFiles").iter().filter_map(Json::as_str);
    status.conflict_paths = conflicts.map(str::to_owned).collect();
}

/// A row of the working tree. The read's paths are absolute; the answer's are
/// relative to the repo.
fn working_tree_change(root: &str, change: &Json) -> FileChange {
    let stage = match text(change, "stage") {
        "staged" => ChangeStage::Staged,
        "unstaged" => ChangeStage::Unstaged,
        "untracked" => ChangeStage::Untracked,
        _ => ChangeStage::Unspecified,
    };
    let path = |key| Some(text(change, key)).filter(|path| !path.is_empty());
    let relative = |key| path(key).map_or(String::new(), |path| repo_relative(root, path));
    FileChange {
        path: relative("filePath"),
        old_path: relative("oldPath"),
        stage: stage.into(),
        binary: flag(change, "isBinary"),
        ..file_change(change)
    }
}

async fn list_commits(
    repos: Repos,
    notes: Notes,
    req: ListCommitsRequest,
) -> Result<ListCommitsResponse, Answer> {
    if req.notes {
        return notes.commits(req).await;
    }
    let repo = Repo::find(&repos, req.repo_id).await?;
    let limit = page_limit(req.page_size, 50, 200);
    let skip = page_offset(&req.page_token)?;
    if !req.path.is_empty() {
        let input = vec![
            ("path", s(req.path)),
            ("limit", Json::Num(f64::from(limit))),
            ("skip", Json::Num(skip.min(10_000) as f64)),
        ];
        let page = repo.read("fileHistory", input).await?;
        return Ok(ListCommitsResponse {
            commits: items(&page, "commits").iter().map(file_commit).collect(),
            next_page_token: continue_page(skip, limit as u64, flag(&page, "hasMore")),
            ..Default::default()
        });
    }
    let input = vec![
        ("limit", Json::Num(f64::from(limit + 1))),
        ("skip", Json::Num(skip as f64)),
        ("search", s(req.query)),
    ];
    let page = repo.read("listCommits", input).await?;
    let commits = items(&page, "commits");
    let more = commits.len() > limit as usize;
    Ok(ListCommitsResponse {
        commits: commits.iter().take(limit as usize).map(commit).collect(),
        next_page_token: continue_page(skip, limit as u64, more),
        unpushed_count: count(&page, "unpushedCount"),
        upstream: string(&page, "upstream"),
    })
}

async fn compare(repos: Repos, req: CompareRequest) -> Result<CompareResponse, Answer> {
    let repo = Repo::find(&repos, req.repo_id).await?;
    let range = repo.read("branchRange", vec![("baseMode", base_mode(req.base))]).await?;
    let base = if text(&range, "baseMode") == "upstream" {
        CompareBase::Upstream
    } else {
        CompareBase::DefaultBranch
    };
    let answer = CompareResponse {
        on_base: flag(&range, "onDefaultBranch"),
        branch: string(&range, "branchName"),
        base_ref: string(&range, "baseRef"),
        base: base.into(),
        base_fallback: flag(&range, "baseModeFallback"),
        ..Default::default()
    };
    if answer.on_base {
        return Ok(answer);
    }
    let files: Vec<FileChange> = items(&range, "files").iter().map(file_change).collect();
    Ok(CompareResponse {
        head_ref: string(&range, "headRef"),
        base_sha: string(&range, "baseSha"),
        head_sha: string(&range, "headSha"),
        merge_base: string(&range, "mergeBase"),
        commit_count: count(&range, "commitCount"),
        additions: count(&range, "additions"),
        deletions: count(&range, "deletions"),
        file_count: files.len() as i32,
        files,
        commits: items(&range, "commits").iter().map(commit).collect(),
        ..answer
    })
}

async fn blame(repos: Repos, req: BlameRequest) -> Result<BlameResponse, Answer> {
    let repo = Repo::find(&repos, req.repo_id).await?;
    let path = s(required(&req.path, "path")?);
    let blame = repo.read("blame", vec![("path", path)]).await?;
    let line = |line: &Json| BlameLine { sha: string(line, "hash"), text: string(line, "text") };
    let commits = match blame.get("commits") {
        Some(Json::Obj(commits)) => commits.iter().map(|(_, row)| file_commit(row)).collect(),
        _ => Vec::new(),
    };
    Ok(BlameResponse { lines: items(&blame, "lines").iter().map(line).collect(), commits })
}

async fn list_branches(
    repos: Repos,
    req: ListBranchesRequest,
) -> Result<ListBranchesResponse, Answer> {
    let repo = Repo::find(&repos, req.repo_id).await?;
    let limit = page_limit(req.page_size, 100, 500);
    let offset = page_offset(&req.page_token)?;
    let kind = if req.remote { "remote" } else { "local" };
    let mut input = vec![
        ("type", s(kind)),
        ("limit", Json::Num(f64::from(limit))),
        ("offset", Json::Num(offset as f64)),
    ];
    if !req.query.is_empty() {
        input.push(("search", s(req.query)));
    }
    let answer = repo.read("branches", input).await?;
    let page = answer.get(kind).ok_or_else(|| failed("reading the branches", "none in the answer"))?;
    let branches: Vec<Branch> = items(page, "branches")
        .iter()
        .map(|branch| Branch {
            name: string(branch, "name"),
            current: flag(branch, "isCurrent"),
            remote: flag(branch, "isRemote"),
            remote_name: string(branch, "remoteName"),
            last_commit_subject: string(branch, "lastCommitSubject"),
            last_commit_at: time(text(branch, "lastCommitDate")),
        })
        .collect();
    Ok(ListBranchesResponse {
        next_page_token: continue_page(offset, branches.len() as u64, flag(page, "hasMore")),
        total_count: count(page, "totalCount"),
        branches,
    })
}

async fn get_operation(
    repos: Repos,
    git_ops: Arc<GitOps>,
    req: GetOperationRequest,
) -> Result<GetOperationResponse, Answer> {
    let repo = Repo::find(&repos, req.repo_id).await?;
    let store = git_ops.opened()?;
    let (id, kind) = (req.id.clone(), Some(req.kind).filter(|kind| !kind.is_empty()));
    let job = tokio::task::spawn_blocking(move || {
        if id.is_empty() {
            store.get_latest(&repo.id, kind.as_deref())
        } else {
            store.get_by_id(&repo.id, &id)
        }
    });
    let Some(job) = job.await.map_err(|error| failed("reading the Git operation", error))? else {
        if req.id.is_empty() {
            return Ok(GetOperationResponse::default());
        }
        let message = format!("git operation {} not found", req.id);
        return Err(ConnectError::new(Code::NotFound, message).into());
    };
    let operation = Operation {
        id: string(&job, "id"),
        kind: string(&job, "op"),
        status: string(&job, "status"),
        started_at: time(text(&job, "startedAt")),
        finished_at: time(text(&job, "finishedAt")),
        output: string(&job, "output"),
        error: string(&job, "error"),
        metadata: job
            .get("metadata")
            .and_then(|metadata| Js::parse(&metadata.stringify()))
            .filter(Js::truthy)
            .map(|metadata| json_struct(&metadata)),
    };
    Ok(GetOperationResponse { operation: Some(operation) })
}

#[cfg(test)]
mod tests {
    use coc_native_core::store::documents::Documents;

    use super::*;

    #[test]
    fn finds_the_checkouts_of_a_sandbox() {
        let dir = tempfile::tempdir().unwrap();
        let chats = ChatDatabase::default();
        chats.open(dir.path().to_str().unwrap()).unwrap();
        let records = Documents::new(chats.get().unwrap(), "sandboxes").unwrap();
        let record = r#"{"id":"s1","repos":[{"name":"a","path":"/x/a"},{"name":"b"}]}"#;
        records.put("_server", "s1", record, 0).unwrap();
        let folder = |id: &str| checkout(&chats, id).unwrap();
        assert_eq!(folder("sandbox-s1/a").as_deref(), Some("/x/a"));
        for id in ["sandbox-s1/b", "sandbox-s1/c", "sandbox-s2/a", "sandbox-s1", "repo/a"] {
            assert_eq!(folder(id), None, "{id}");
        }
    }
}
