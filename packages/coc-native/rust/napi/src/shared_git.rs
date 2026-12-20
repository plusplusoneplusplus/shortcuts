use coc_native_core::shared_git as core;
use napi::bindgen_prelude::{Either, Null};
use napi::{Error, Result, Status};
use napi_derive::napi;

#[napi(object)]
pub struct CanonicalOriginInput {
    pub remote_url: Option<Either<String, Null>>,
    pub workspace_id: Option<Either<String, Null>>,
}

#[napi(object)]
pub struct CanonicalOriginIdentity {
    pub origin_id: String,
    #[napi(ts_type = "'github' | 'azure-devops' | 'git' | 'local'")]
    pub provider: String,
    pub remote_url: Either<String, Null>,
    pub normalized_remote_url: Either<String, Null>,
    pub workspace_id: Option<String>,
    pub owner: Option<String>,
    pub repo: Option<String>,
    pub org: Option<String>,
    pub project: Option<String>,
    pub remote_hash: Option<String>,
}

#[napi(object)]
pub struct RepoIdentityInput {
    pub remote_url: Option<Either<String, Null>>,
    pub name: Option<Either<String, Null>>,
    pub root_path: Option<Either<String, Null>>,
}

#[napi(object)]
pub struct RepoIdentity {
    pub normalized_origin: Either<String, Null>,
    pub repo_name: String,
}

fn nullable(value: Option<String>) -> Either<String, Null> {
    value.map_or(Either::B(Null), Either::A)
}

fn origin(input: &CanonicalOriginInput) -> Result<core::OriginIdentity> {
    core::resolve_canonical_origin(optional(&input.remote_url), optional(&input.workspace_id))
        .map_err(|message| Error::new(Status::InvalidArg, message))
}

fn optional(value: &Option<Either<String, Null>>) -> Option<&str> {
    match value {
        Some(Either::A(value)) => Some(value),
        _ => None,
    }
}

fn repo(input: RepoIdentity) -> core::RepoIdentity {
    core::RepoIdentity {
        normalized_origin: match input.normalized_origin {
            Either::A(value) => Some(value),
            Either::B(_) => None,
        },
        repo_name: input.repo_name,
    }
}

/// Normalize a Git URL for grouping, preserving casing and Azure DevOps aliases.
#[napi]
pub fn normalize_remote_url(raw: String) -> String {
    core::normalize_remote_url(&raw)
}

/// Protocol-sensitive normalization used by historical remote hashes.
#[napi]
pub fn normalize_remote_url_for_hash(raw: String) -> String {
    core::normalize_remote_url_for_hash(&raw)
}

#[napi]
pub fn compute_remote_hash(raw: String) -> String {
    core::compute_remote_hash(&raw)
}

/// Resolve the persisted origin scope. A local origin requires a workspace ID.
#[napi]
pub fn resolve_canonical_origin(input: CanonicalOriginInput) -> Result<CanonicalOriginIdentity> {
    let identity = origin(&input)?;
    Ok(CanonicalOriginIdentity {
        origin_id: identity.origin_id,
        provider: identity.provider.into(),
        remote_url: nullable(identity.remote_url),
        normalized_remote_url: nullable(identity.normalized_remote_url),
        workspace_id: identity.workspace_id,
        owner: identity.owner,
        repo: identity.repo,
        org: identity.org,
        project: identity.project,
        remote_hash: identity.remote_hash,
    })
}

#[napi]
pub fn resolve_canonical_origin_id(input: CanonicalOriginInput) -> Result<String> {
    Ok(origin(&input)?.origin_id)
}

#[napi]
pub fn resolve_repo_identity(input: Option<RepoIdentityInput>) -> RepoIdentity {
    let input =
        input.unwrap_or(RepoIdentityInput { remote_url: None, name: None, root_path: None });
    let identity = core::resolve_repo_identity(
        optional(&input.remote_url),
        optional(&input.name),
        optional(&input.root_path),
    );
    RepoIdentity {
        normalized_origin: nullable(identity.normalized_origin),
        repo_name: identity.repo_name,
    }
}

#[napi]
pub fn is_same_normalized_origin(a: Option<String>, b: Option<String>) -> bool {
    core::is_same_normalized_origin(a.as_deref(), b.as_deref())
}

#[napi]
pub fn is_same_repo_clone(source: RepoIdentity, target: RepoIdentity) -> bool {
    core::is_same_repo_clone(&repo(source), &repo(target))
}
