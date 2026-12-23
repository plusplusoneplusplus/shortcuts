//! Both full-text sides of a pull request's changed file
//! (`coc_native_core::git_file_content`), from local objects or
//! provider-fetched bytes. Git runs on `execGitAsync`'s route for the
//! repository, off the Node thread. Answers are JSON text: `{"value": …}`,
//! `{"badRequest": "<message>"}` or `{"notFound": "<resource>"}`; any other
//! failure rejects.

use coc_native_core::git_file_content::{
    build_provider_content, load_changed_file_content, ChangeSource, ContentError,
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
