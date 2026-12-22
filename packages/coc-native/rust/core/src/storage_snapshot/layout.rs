//! Where the snapshot domains find their files under the data directory.

use crate::forge_skills::node_path::join;

use super::fs::{exists, is_directory, read_dir_sorted, read_json, ReadJson};
use super::json::JsJson;

/// Global preferences file at the data-dir root and in every repo directory.
pub const PREFERENCES_FILE_NAME: &str = "preferences.json";
/// Per-repo queue file.
pub const QUEUES_FILE_NAME: &str = "queues.json";
/// Suffix of a per-task image blob file under `<dataDir>/blobs`.
pub const IMAGE_BLOB_SUFFIX: &str = ".images.json";

/// A per-repo data directory, `<dataDir>/repos/<repoId>`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RepoDir {
    pub repo_id: String,
    pub dir: String,
}

/// Every repo data directory under `<dataDir>/repos`, sorted by repo id
/// (UTF-16 order); entries that are not directories are left out.
pub fn list_repo_dirs(data_dir: &str) -> Result<Vec<RepoDir>, String> {
    let repos_dir = join(&[data_dir, "repos"]);
    if !is_directory(&repos_dir) {
        return Ok(Vec::new());
    }
    Ok(read_dir_sorted(&repos_dir)?
        .into_iter()
        .map(|name| RepoDir { dir: join(&[&repos_dir, &name]), repo_id: name })
        .filter(|repo| is_directory(&repo.dir))
        .collect())
}

/// Existing `<repoDir>/<filename>` paths (files or directories) across every
/// repo directory. `filename` may hold separators (`canvas-ext/generated`).
pub fn list_repo_files(data_dir: &str, filename: &str) -> Result<Vec<String>, String> {
    Ok(list_repo_dirs(data_dir)?
        .into_iter()
        .map(|repo| join(&[&repo.dir, filename]))
        .filter(|path| exists(path))
        .collect())
}

/// Sorted `*.images.json` names under `<dataDir>/blobs` (directories with
/// that suffix included, as `readdirSync` lists them); empty when there is
/// no blobs directory.
pub fn list_blob_names(data_dir: &str) -> Result<Vec<String>, String> {
    let blobs_dir = join(&[data_dir, "blobs"]);
    if !is_directory(&blobs_dir) {
        return Ok(Vec::new());
    }
    Ok(read_dir_sorted(&blobs_dir)?
        .into_iter()
        .filter(|name| name.ends_with(IMAGE_BLOB_SUFFIX))
        .collect())
}

/// Sorted `<dataDir>/blobs/*.images.json` paths.
pub fn list_blob_files(data_dir: &str) -> Result<Vec<String>, String> {
    let blobs_dir = join(&[data_dir, "blobs"]);
    Ok(list_blob_names(data_dir)?.into_iter().map(|name| join(&[&blobs_dir, &name])).collect())
}

/// A repo's root path from its `queues.json`, or `""` when the file is
/// missing, unreadable, not JSON, or has no string `repoRootPath`.
pub fn read_repo_root_path_from_queue_file(repo_dir: &str) -> String {
    let queue_file = join(&[repo_dir, QUEUES_FILE_NAME]);
    if !exists(&queue_file) {
        return String::new();
    }
    match read_json(&queue_file) {
        ReadJson::Value(value) => match value.get("repoRootPath") {
            Some(JsJson::Str(units)) => String::from_utf16_lossy(units),
            _ => String::new(),
        },
        _ => String::new(),
    }
}

/// System configuration a wipe keeps: `<dataDir>/config.yaml` and
/// `<dataDir>/skills`, those that exist.
pub fn preserved_files(data_dir: &str) -> Vec<String> {
    ["config.yaml", "skills"]
        .into_iter()
        .map(|name| join(&[data_dir, name]))
        .filter(|path| exists(path))
        .collect()
}

/// forge's `getRepoDataPath`: `<dataDir>/repos/<repoId>/<filename>`.
pub fn repo_data_path(data_dir: &str, repo_id: &str, filename: &str) -> String {
    join(&[data_dir, "repos", repo_id, filename])
}
