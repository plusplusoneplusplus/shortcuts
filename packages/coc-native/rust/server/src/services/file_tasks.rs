//! `coc.v1.FileService` on a repo's task plan folders (`ROOT_KIND_TASKS`),
//! answered for `file_service`. Was coc's `server/rpc/task-files.ts` over
//! `server/tasks/tasks-file-ops.ts`. The file work is
//! `coc_native_core::task_files`, which Node runs through the addon.
//!
//! The root's id is the repo's; its name is a task folder's absolute path,
//! empty for the repo's own. Paths are relative to that folder, or absolute
//! for the repo's markdown files outside it.
//!
//! Node keeps the tree it last answered (for callers it still answers), so it
//! hears `tasks-changed` after each change. Here every list is a new scan.

use coc_api::v1::{
    CreateFileRequest, DeleteFileRequest, File, GetFileRequest, GetFileResponse, ListFilesRequest,
    ListFilesResponse, Root, TaskInfo, UpdateFileRequest,
};
use coc_native_core::canvas::js::string_to_number;
use coc_native_core::forge_tasks::{ScannedTaskDocument, ScannedTaskFolder};
use coc_native_core::js_yaml_load::{self, Value};
use coc_native_core::notes_files::Failure;
use coc_native_core::sandbox_manager::js_number;
use coc_native_core::task_files::{TaskRepo, WriteOutcome};
use serde_json::json;

use super::file_notes::timestamp_of;
use super::file_service::{blocking, file, invalid, required};
use super::settings::Context;
use super::{failed, Answer, Code, ConnectError};
use crate::rpc::{self, Upstream};

const STATUSES: [&str; 4] = ["pending", "in-progress", "done", "future"];

/// The task folders of the repos Node knows.
#[derive(Clone)]
pub struct Tasks {
    pub node: Upstream,
}

impl Tasks {
    async fn repo(&self, id: &str, missing: &str) -> Result<TaskRepo, Answer> {
        let repo = Context::ask(&self.node, id).await?.tasks_of(id);
        repo.ok_or_else(|| ConnectError::new(Code::NotFound, missing).into())
    }

    /// Runs `work` on the repo's task folders, off the async threads.
    async fn with<T: Send + 'static>(
        &self,
        id: &str,
        work: impl FnOnce(TaskRepo) -> Result<T, Failure> + Send + 'static,
    ) -> Result<T, Answer> {
        let repo = self.repo(id, "Workspace not found").await?;
        blocking(move || work(repo).map_err(refused)).await
    }

    /// [`Self::with`] for a change, which Node then hears of.
    async fn change<T: Send + 'static>(
        &self,
        id: &str,
        work: impl FnOnce(TaskRepo) -> Result<T, Failure> + Send + 'static,
    ) -> Result<T, Answer> {
        let done = self.with(id, work).await?;
        self.changed(id).await;
        Ok(done)
    }

    async fn changed(&self, id: &str) {
        rpc::send_event(&self.node, "tasks-changed", &json!({ "repoId": id })).await;
    }

    pub async fn list(self, req: ListFilesRequest) -> Result<ListFilesResponse, Answer> {
        let (id, name) = root(req.root)?;
        if !req.path.is_empty() || !name.is_empty() {
            let message = "task roots list the whole merged tree (root name and path \"\")";
            return Err(invalid(message));
        }
        self.with(&id, |repo| {
            let mut files = Vec::new();
            flatten(&repo.tree(), 0, &mut files);
            Ok(ListFilesResponse { files, ..Default::default() })
        })
        .await
    }

    pub async fn get(self, req: GetFileRequest) -> Result<GetFileResponse, Answer> {
        let (id, name) = root(req.root)?;
        let path = required(&req.path, "path")?.to_owned();
        self.with(&id, move |repo| {
            let read = repo.read(&path, &name)?;
            Ok(GetFileResponse {
                file: Some(written(&path, read.mtime, read.content.len())),
                content: read.content,
                invalid_utf8: read.invalid_utf8,
                mime_type: "text/markdown".to_owned(),
                ..Default::default()
            })
        })
        .await
    }

    pub async fn create(self, req: CreateFileRequest) -> Result<File, Answer> {
        let (id, name) = root(req.root)?;
        let path = slash(required(&req.path, "path")?);
        if !name.is_empty() {
            return Err(invalid("task files are created in the repo's own task root"));
        }
        if !req.content.is_empty() || req.binary {
            let message = "task files are created from the template; write content after";
            return Err(invalid(message));
        }
        let (folder, name) = split(&path);
        let (folder, name) = (folder.to_owned(), name.to_owned());
        if req.is_dir {
            let made = self.change(&id, move |repo| repo.create_folder(&folder, &name)).await?;
            let path = slash(&made.path);
            return Ok(File { path, name: made.name, is_dir: true, ..Default::default() });
        }
        // "<folder>/<name>.md" or "<folder>/<name>.<docType>.md".
        if !name.to_lowercase().ends_with(".md") {
            return Err(invalid("task files end in .md"));
        }
        let made = self.change(&id, move |repo| {
            let stem = &name[..name.len() - ".md".len()];
            let (stem, doc_type) = match stem.rsplit_once('.') {
                Some((stem, doc_type)) => (stem, Some(doc_type)),
                None => (stem, None),
            };
            repo.create_task(&folder, stem, doc_type)
        });
        Ok(named(&made.await?.path))
    }

    pub async fn update(self, req: UpdateFileRequest) -> Result<File, Answer> {
        let (id, root) = root(req.root)?;
        let mut path = required(&req.path, "path")?.to_owned();
        let mask = req.update_mask.unwrap_or_default().paths;
        if mask.is_empty() {
            return Err(invalid("update_mask is required"));
        }
        let known = ["content", "path", "name", "task.status", "task.archived"];
        let unknown: Vec<&str> =
            mask.iter().map(String::as_str).filter(|field| !known.contains(field)).collect();
        if !unknown.is_empty() {
            return Err(invalid(format!("can't update {}", unknown.join(", "))));
        }
        let has = |field: &str| mask.iter().any(|name| name == field);
        let to = req.file.unwrap_or_default();
        let task = to.task.unwrap_or_default();
        let mut result = named(&path);

        if has("content") {
            if req.binary {
                return Err(invalid("task files are written as text"));
            }
            let base = req.base_revision;
            let expected = (!base.is_empty()).then(|| string_to_number(&base));
            if expected.is_some_and(|expected| !expected.is_finite()) {
                return Err(invalid(format!("bad base_revision {base}")));
            }
            let (at, content, root, size) =
                (path.clone(), req.content.clone(), root.clone(), req.content.len());
            let done = self.with(&id, move |repo| repo.write(&at, &content, expected, &root));
            let WriteOutcome::Written(mtime) = done.await? else {
                let message = "the file changed since it was read";
                return Err(ConnectError::new(Code::Aborted, message).into());
            };
            self.changed(&id).await;
            result = written(&path, mtime, size);
        }
        if has("task.status") {
            let status = required(&task.status, "file.task.status")?.to_owned();
            let (at, set) = (path.clone(), status.clone());
            self.change(&id, move |repo| repo.set_status(&at, &set)).await?;
            result.task = Some(TaskInfo { status, ..Default::default() });
        }
        if has("name") {
            let name = required(&to.name, "file.name")?.to_owned();
            path = self.change(&id, move |repo| repo.rename(&path, &name)).await?.path;
            result = named(&path);
        }
        if has("path") {
            // A move: into file.path's folder, keeping the name (a taken one gets a suffix).
            let folder = split(&slash(&to.path)).0.to_owned();
            let other = req.destination_root.unwrap_or_default().id;
            let destination = if other.is_empty() || other == id {
                None
            } else {
                Some(self.repo(&other, "Destination workspace not found").await?)
            };
            let across = destination.is_some();
            let moved = self.change(&id, move |repo| {
                repo.move_item(&path, &folder, destination.as_ref())
            });
            let moved = moved.await?;
            if across {
                self.changed(&other).await;
            }
            result = File { path: slash(&moved.path), name: moved.name, ..Default::default() };
            path = moved.path;
        }
        if has("task.archived") {
            let archived = task.archived;
            let done = self.change(&id, move |repo| repo.archive(&path, archived, &root)).await?;
            let task = Some(TaskInfo { archived, ..Default::default() });
            result = File { task, name: named(&done).name, path: done, ..Default::default() };
        }
        Ok(result)
    }

    pub async fn delete(self, req: DeleteFileRequest) -> Result<(), Answer> {
        let (id, root) = root(req.root)?;
        let path = required(&req.path, "path")?.to_owned();
        self.change(&id, move |repo| repo.remove(&path, &root)).await
    }
}

/// `SearchFiles` on a task root.
pub fn no_search() -> Answer {
    let message = "task roots are not searched here; list the tree";
    ConnectError::new(Code::Unimplemented, message).into()
}

/// The repo and the task folder a root names.
fn root(root: Option<Root>) -> Result<(String, String), Answer> {
    let root = root.unwrap_or_default();
    required(&root.id, "root.id")?;
    Ok((root.id, root.name))
}

fn slash(path: &str) -> String {
    path.replace('\\', "/")
}

/// A path with `/` as its folder and its name.
fn split(path: &str) -> (&str, &str) {
    path.rsplit_once('/').unwrap_or(("", path))
}

fn named(path: &str) -> File {
    file(slash(path), 0)
}

fn written(path: &str, mtime: f64, size: usize) -> File {
    File {
        revision: js_number(mtime),
        updated_at: Some(timestamp_of(mtime)),
        ..file(slash(path), size as i64)
    }
}

/// The task tree in order: each folder, then its documents, then its folders.
fn flatten(folder: &ScannedTaskFolder, depth: i32, files: &mut Vec<File>) {
    let root = folder.task_root_path.clone().unwrap_or_default();
    files.push(File {
        path: slash(&folder.relative_path),
        name: folder.name.clone(),
        is_dir: true,
        task: Some(TaskInfo {
            depth,
            task_root_path: root.clone(),
            absolute_path: folder.folder_path.clone(),
            relative_path: slash(&folder.relative_path),
            archived: folder.is_archived,
            ..Default::default()
        }),
        ..Default::default()
    });
    let mut add = |document: &ScannedTaskDocument, grouped: bool, context: bool| {
        let relative_path = slash(document.relative_path.as_deref().unwrap_or_default());
        let path = match relative_path.as_str() {
            "" => slash(&document.file_name),
            folder => slash(&format!("{folder}/{}", document.file_name)),
        };
        let status = document.frontmatter.as_deref().filter(|_| !context).and_then(status_of);
        files.push(File {
            path,
            name: document.file_name.clone(),
            updated_at: Some(timestamp_of(document.modified_time)),
            task: Some(TaskInfo {
                depth: depth + 1,
                task_root_path: root.clone(),
                absolute_path: document.file_path.clone(),
                relative_path,
                base_name: document.base_name.clone(),
                doc_type: document.doc_type.clone().unwrap_or_default(),
                status: status.unwrap_or_default().to_owned(),
                archived: document.is_archived,
                grouped,
                context,
            }),
            ..Default::default()
        });
    };
    for document in &folder.single_documents {
        add(document, false, false);
    }
    for document in folder.document_groups.iter().flat_map(|group| &group.documents) {
        add(document, true, false);
    }
    for document in folder.context_documents.iter().flatten() {
        add(document, false, true);
    }
    for child in &folder.children {
        flatten(child, depth + 1, files);
    }
}

/// `parseTaskStatusFrontmatter`: `status` of a task's frontmatter, unless the
/// YAML or the value is not a valid one.
fn status_of(frontmatter: &str) -> Option<&'static str> {
    let document = js_yaml_load::load(frontmatter).ok()??;
    let Value::Map(root) = document.root else { return None };
    let Value::Str(status) = document.mappings[root].get("status")? else { return None };
    STATUSES.into_iter().find(|valid| valid.encode_utf16().eq(status.iter().copied()))
}

/// coc's `tasksCall`.
fn refused(failure: Failure) -> Answer {
    let refusal = match failure {
        Failure::Refused(refusal) => refusal,
        Failure::Io(error) => return failed("a change or read of the task files", error),
    };
    let code = match refusal.status_code {
        400 => Code::InvalidArgument,
        403 => Code::PermissionDenied,
        404 => Code::NotFound,
        409 => Code::AlreadyExists,
        _ => Code::Internal,
    };
    ConnectError::new(code, refusal.error).into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_only_a_valid_status() {
        assert_eq!(status_of("title: x\nstatus: in-progress"), Some("in-progress"));
        assert_eq!(status_of("status: 'done'"), Some("done"));
        for text in ["status: nearly", "status: [done]", "- status", "status: : x", "", "title: x"]
        {
            assert_eq!(status_of(text), None, "{text}");
        }
    }
}
