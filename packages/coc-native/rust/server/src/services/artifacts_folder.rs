//! `ProjectService`'s `GetArtifactsFolder`, `MoveArtifactsFolder` and
//! `CancelArtifactsMove`: the project's artifacts folder on this computer. The
//! moves run in `coc_native_core::canvas::folder_moves`.

use coc_api::v1::{
    ArtifactsFolder, ArtifactsMove, CancelArtifactsMoveRequest, CancelArtifactsMoveResponse,
    GetArtifactsFolderRequest, GetArtifactsFolderResponse, MoveArtifactsFolderRequest,
    MoveArtifactsFolderResponse,
};
use coc_native_core::canvas::folder_moves::{self, FolderSettings};
use coc_native_core::canvas::fsx::Failure;
use coc_native_core::canvas::location::MOVE_REFUSED;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::file::read as read_group;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::sqlite::Database;

use super::file_artifacts::refused_or;
use super::project_changes::invalid;
use super::project_service::{not_found, text, with_database};
use super::sandbox_service::read_all_records;
use super::{failed, Answer, Registry};
use crate::chat_database::ChatDatabase;

const WHAT: &str = "changing the artifacts folder";

pub(super) fn register(registry: &mut Registry, chats: &ChatDatabase) {
    let of = chats.clone();
    let get = move |request: GetArtifactsFolderRequest| {
        let chats = of.clone();
        async move {
            let id = request.project_id;
            let folder = with(&chats, id, |_, _, _| Ok(())).await?;
            Ok(GetArtifactsFolderResponse { folder: Some(folder) })
        }
    };
    registry.register_unary("coc.v1.ProjectService/GetArtifactsFolder", get);
    let of = chats.clone();
    let start = move |request: MoveArtifactsFolderRequest| {
        let chats = of.clone();
        async move {
            let (path, leave) = (request.path, request.leave_missing);
            let start = move |data_dir: &str, id: &str, sandboxes: &[String]| {
                folder_moves::start(data_dir, id, sandboxes, &path, leave)
            };
            let folder = with(&chats, request.project_id, start).await?;
            Ok(MoveArtifactsFolderResponse { folder: Some(folder) })
        }
    };
    registry.register_unary("coc.v1.ProjectService/MoveArtifactsFolder", start);
    let of = chats.clone();
    let cancel = move |request: CancelArtifactsMoveRequest| {
        let chats = of.clone();
        async move {
            let cancel = move |data_dir: &str, id: &str, _: &[String]| {
                folder_moves::cancel(data_dir, id);
                Ok(())
            };
            with(&chats, request.project_id, cancel).await?;
            Ok(CancelArtifactsMoveResponse {})
        }
    };
    registry.register_unary("coc.v1.ProjectService/CancelArtifactsMove", cancel);
}

/// Runs `work` for a project, then reads its artifacts folder.
async fn with(
    chats: &ChatDatabase,
    id: String,
    work: impl FnOnce(&str, &str, &[String]) -> Result<(), Failure> + Send + 'static,
) -> Result<ArtifactsFolder, Answer> {
    with_database(chats, move |database, data_dir| {
        let data_dir = data_dir.to_string_lossy();
        if !is_group_id(&id) || read_group(&data_dir, &id, false).is_none() {
            return Err(not_found(&id));
        }
        let sandboxes = local_sandboxes(database, &id)?;
        let done = work(&data_dir, &id, &sandboxes);
        let settings = done.and_then(|()| folder_moves::settings(&data_dir, &id, &sandboxes));
        settings.map(message).map_err(|error| match error.code.as_deref() {
            Some(MOVE_REFUSED) => invalid(error.message),
            _ => refused_or(WHAT, error),
        })
    })
    .await
}

/// The workspaces of the project's sandboxes on this server, removed ones too.
fn local_sandboxes(database: &Database, project: &str) -> Result<Vec<String>, Answer> {
    let records = read_all_records(database).map_err(|error| failed(WHAT, error))?;
    let own = |record: &&Js| {
        record.prop("local").truthy() && text(&record.prop("origin"), "project") == project
    };
    Ok(records.iter().filter(own).map(|record| text(record, "workspaceId")).collect())
}

fn message(settings: FolderSettings) -> ArtifactsFolder {
    let count = |n: usize| i32::try_from(n).unwrap_or(i32::MAX);
    ArtifactsFolder {
        path: settings.folder,
        default_path: settings.default_folder,
        missing_reason: settings.missing,
        artifact_count: count(settings.artifacts),
        size_bytes: i64::try_from(settings.bytes).unwrap_or(i64::MAX),
        r#move: settings.current_move.map(|now| ArtifactsMove {
            path: now.folder,
            copied_files: count(now.copied_files),
            total_files: count(now.total_files),
            running: now.running,
            error: now.error,
        }),
    }
}
