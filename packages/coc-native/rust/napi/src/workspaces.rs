//! N-API binding for project files, the My Work notes and the server's own
//! folders (`core::workspaces`). `src/project-files.ts`, `src/my-work.ts` and
//! `src/server-folders.ts` wrap it.
//!
//! Operations cross as JSON text and answer `{"value": …}` or
//! `{"error": {kind, message, code?, status?}}`, from which the wrapper
//! rebuilds the error the TypeScript threw. What the TypeScript did with
//! promises runs on the blocking pool; project files stay synchronous.

use coc_native_core::ralph::json::Js;
use coc_native_core::workspaces::{ensure_root, my_work, project_files, server_fs, Outcome};
use napi::bindgen_prelude::Buffer;
use napi::{Error, Result};
use napi_derive::napi;

pub(crate) fn parse(json: &str) -> Result<Js> {
    Js::parse(json).ok_or_else(|| Error::from_reason("invalid workspace operation JSON"))
}

pub(crate) fn answer(outcome: Outcome) -> String {
    let answer = match outcome {
        Ok(value) => Js::obj(vec![("value", value)]),
        Err(error) => Js::obj(vec![("error", error.to_js())]),
    };
    answer.stringify().unwrap_or_default()
}

pub(crate) async fn blocking(work: impl FnOnce() -> Outcome + Send + 'static) -> Result<String> {
    napi::tokio::task::spawn_blocking(move || answer(work()))
        .await
        .map_err(|error| Error::from_reason(error.to_string()))
}

/// Runs one operation on a project's files folder (`op` names it; see
/// `project_files::run`).
#[napi]
pub fn project_files_run(root: String, op_json: String) -> Result<String> {
    Ok(answer(project_files::run(&root, &parse(&op_json)?)))
}

/// Writes a project file, creating its folders; answers its entry.
#[napi]
pub fn project_files_write(root: String, relative: String, data: Buffer) -> String {
    answer(project_files::write(&root, &relative, &data))
}

/// The Content-Type a project file is served with.
#[napi]
pub fn project_file_content_type(file: String) -> String {
    project_files::content_type(&file).to_owned()
}

/// Runs one operation on My Work note text (see `my_work::run`).
#[napi]
pub fn my_work_text_run(op_json: String) -> Result<String> {
    Ok(answer(my_work::run(&parse(&op_json)?)))
}

/// Runs one operation on the My Work notes in `notes_dir` (see
/// `my_work::run_on_disk`).
#[napi]
pub async fn my_work_notes_run(notes_dir: String, op_json: String) -> Result<String> {
    let op = parse(&op_json)?;
    blocking(move || my_work::run_on_disk(&notes_dir, &op)).await
}

/// Creates a virtual workspace's root, seeding the My Work notes on first use
/// when asked; answers whether it seeded.
#[napi]
pub fn workspace_ensure_root(root: String, seed_my_work: bool) -> String {
    answer(ensure_root(&root, seed_my_work).map(Js::Bool))
}

/// `raw` with `~` expanded, resolved; the home folder when blank.
#[napi]
pub fn server_folder_resolve(raw: String, home: String) -> String {
    server_fs::resolve_path(&raw, &home)
}

/// One folder's sub-folders for the repo folder picker.
#[napi]
pub async fn server_folder_browse(dir: String, show_hidden: bool) -> Result<String> {
    let wsl = server_fs::default_wsl_home().await;
    blocking(move || server_fs::browse_for_picker(&dir, show_hidden, wsl)).await
}

/// A file of at most 1 MiB. The caller checks that the path is trusted.
#[napi]
pub async fn server_file_read(path: String) -> Result<String> {
    blocking(move || server_fs::read(&path)).await
}

/// True when a workspace root holds `.git`.
#[napi]
pub fn workspace_has_git_directory(root: String) -> bool {
    server_fs::has_git_directory(&root)
}

/// Git repos at `dir` and its direct children that are not `registered` roots.
#[napi]
pub async fn workspace_discover_repos(dir: String, registered: Vec<String>) -> Result<String> {
    blocking(move || server_fs::discover_repos(&dir, &registered)).await
}
