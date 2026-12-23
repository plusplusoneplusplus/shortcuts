//! Both full-text sides of one changed file (`coc_native_core::git_file_content`):
//! working-tree stages, a commit, a branch range, a pull request's local
//! objects, and provider-fetched bytes. Git runs on `execGitAsync`'s route for
//! the repository, off the Node thread. Answers are JSON text: `{"value": …}`,
//! `{"badRequest": "<message>"}` or `{"notFound": "<resource>"}`; any other
//! failure rejects.

use coc_native_core::git_file_content::{
    build_provider_content, build_working_tree_content, load_changed_file_content,
    resolve_branch_range_refs, resolve_commit_file_refs, resolve_working_tree_sources,
    snapshot_matches_working_copy, ChangeSource, ContentError, ResolvedRefs, Stage,
    WorkingTreeSources,
};
use coc_native_core::language_servers::runtimes::npath::NodePath;
use coc_native_core::transcripts::json::Json;
use napi::bindgen_prelude::{Buffer, Error, Result, Status};
use napi_derive::napi;

use crate::forge_git_repo::with_repo;

fn cwd() -> String {
    std::env::current_dir().map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_default()
}

fn failure(message: impl ToString) -> Error {
    Error::new(Status::GenericFailure, message.to_string())
}

fn answer(result: std::result::Result<Json, ContentError>) -> Result<String> {
    let (key, value) = match result {
        Ok(value) => ("value", value),
        Err(ContentError::BadRequest(message)) => ("badRequest", Json::Str(message)),
        Err(ContentError::NotFound(resource)) => ("notFound", Json::Str(resource)),
        Err(ContentError::Failed(message)) => return Err(failure(message)),
    };
    Ok(Json::Obj(vec![(key.into(), value)]).stringify())
}

fn refs_json(refs: ResolvedRefs) -> Json {
    Json::Obj(vec![
        ("filePath".into(), Json::Str(refs.file_path)),
        ("headRef".into(), Json::Str(refs.head_ref)),
        ("baseRef".into(), Json::Str(refs.base_ref)),
    ])
}

/// Resolve a working-tree change's two sides: the serialized
/// `WorkingTreeSources` (with its `fingerprint`), passed back to build.
#[napi]
pub async fn git_resolve_working_tree_content(
    repo_root: String,
    abs_path: String,
    base_abs_path: String,
    stage: String,
) -> Result<String> {
    let stage = Stage::parse(&stage).ok_or_else(|| failure(format!("Invalid stage: {stage}")))?;
    with_repo(repo_root.clone(), move |repo| {
        let cwd = cwd();
        let np = NodePath::new(cfg!(windows), &cwd);
        let sources =
            resolve_working_tree_sources(np, repo, &repo_root, &abs_path, &base_abs_path, stage)
                .map_err(|e| failure(e.message()))?;
        serde_json::to_string(&sources).map_err(failure)
    })
    .await
}

/// Read the sides `gitResolveWorkingTreeContent` resolved: the content JSON.
#[napi]
pub async fn git_build_working_tree_content(
    repo_root: String,
    request_path: String,
    abs_path: String,
    sources: String,
) -> Result<String> {
    let sources: WorkingTreeSources = serde_json::from_str(&sources).map_err(failure)?;
    with_repo(repo_root, move |repo| {
        let cwd = cwd();
        let np = NodePath::new(cfg!(windows), &cwd);
        build_working_tree_content(np, repo, &request_path, &abs_path, &sources)
            .map(|content| content.to_json().stringify())
            .map_err(|e| failure(e.message()))
    })
    .await
}

/// A commit's `{filePath, headRef, baseRef}` (first parent, `""` at a root).
#[napi]
pub async fn git_resolve_commit_file_refs(
    repo_root: String,
    hash: String,
    request_path: String,
) -> Result<String> {
    with_repo(repo_root.clone(), move |repo| {
        let cwd = cwd();
        let np = NodePath::new(cfg!(windows), &cwd);
        answer(resolve_commit_file_refs(np, repo, &repo_root, &hash, &request_path).map(refs_json))
    })
    .await
}

/// A branch range's `{filePath, headRef, baseRef}` (`baseRef` is the merge base).
#[napi]
pub async fn git_resolve_branch_range_refs(
    repo_root: String,
    base_ref: String,
    request_path: String,
) -> Result<String> {
    with_repo(repo_root.clone(), move |repo| {
        let cwd = cwd();
        let np = NodePath::new(cfg!(windows), &cwd);
        answer(
            resolve_branch_range_refs(np, repo, &repo_root, &base_ref, &request_path)
                .map(refs_json),
        )
    })
    .await
}

/// One changed file's content between two refs; `source` is `commit`,
/// `branch-range` or `pull-request` (whose missing objects answer `null`).
#[napi]
pub async fn git_load_changed_file_content(
    repo_root: String,
    request_path: String,
    file_path: String,
    base_ref: String,
    head_ref: String,
    source: String,
) -> Result<String> {
    let source = ChangeSource::parse(&source)
        .ok_or_else(|| failure(format!("Unknown change source: {source}")))?;
    with_repo(repo_root, move |repo| {
        let cwd = cwd();
        let np = NodePath::new(cfg!(windows), &cwd);
        answer(
            load_changed_file_content(
                np,
                repo,
                &request_path,
                &file_path,
                &base_ref,
                &head_ref,
                source,
            )
            .map(|content| content.map_or(Json::Null, |c| c.to_json())),
        )
    })
    .await
}

/// Whether a snapshot's new side (`null` when it is binary, too large or
/// absent) equals the file's bytes on disk.
#[napi]
pub async fn git_snapshot_matches_working_copy(
    repo_root: String,
    file_path: String,
    head_content: Option<String>,
) -> Result<String> {
    napi::tokio::task::spawn_blocking(move || {
        let cwd = cwd();
        let np = NodePath::new(cfg!(windows), &cwd);
        answer(
            snapshot_matches_working_copy(np, &repo_root, &file_path, head_content.as_deref())
                .map(Json::Bool),
        )
    })
    .await
    .map_err(failure)?
}

/// Both sides read through a provider API (`null`: the side is absent).
#[napi]
pub fn git_build_provider_file_content(
    request_path: String,
    base_sha: String,
    head_sha: String,
    base: Option<Buffer>,
    head: Option<Buffer>,
) -> String {
    let cwd = cwd();
    let np = NodePath::new(cfg!(windows), &cwd);
    build_provider_content(
        np,
        &request_path,
        &base_sha,
        &head_sha,
        base.as_deref(),
        head.as_deref(),
    )
    .to_json()
    .stringify()
}
