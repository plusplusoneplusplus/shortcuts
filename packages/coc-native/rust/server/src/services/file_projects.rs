//! `coc.v1.FileService` on a project's shared files, answered for
//! `file_service`. Was `projectFilesRoot` of coc's `server/rpc/file-service.ts`
//! over coc-native's `createProjectFileOps` (`src/project-files.ts`). The file
//! work is `coc_native_core::workspaces::project_files`, which Node runs
//! through the addon.
//!
//! Pins are in the project's `group.json` and follow moves and deletes. They
//! are changed under the lock Node's changes take too (`repo_groups::lock`);
//! Node then hears `project-changed`, to refresh the pages.

use coc_api::v1::{File, FileSearchResult, FileStorage, GetFileResponse, ListFilesResponse};
use coc_native_core::comments::page::node_base64_decode;
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::chat_context::files_root;
use coc_native_core::repo_groups::{file as group_file, lock::lock, ops, GroupError};
use coc_native_core::workspaces::project_files::{check_text, content_type, run, write, write_text};
use coc_native_core::workspaces::OpError;
use serde_json::json;

use super::file_roots::Roots;
use super::file_service::{blocking, clean, file, invalid, Search};
use super::sandbox_messages::{items, text, time};
use super::{failed, Answer, Code, ConnectError};
use crate::rpc;
use crate::snippets;

#[derive(Clone)]
pub struct ProjectFiles {
    pub roots: Roots,
}

/// One project's files folder.
#[derive(Clone)]
struct Folder {
    data_dir: String,
    id: String,
    root: String,
}

impl Folder {
    /// The project's files, or `None` of a project that does not exist.
    fn open(data_dir: String, id: String) -> Result<Self, Answer> {
        if group_file::read(&data_dir, &id, false).is_none() {
            let message = format!("Project not found: {id}");
            return Err(ConnectError::new(Code::NotFound, message).into());
        }
        let root = files_root(&data_dir, &id);
        Ok(Self { data_dir, id, root })
    }

    fn run(&self, op: &str, args: Vec<(&str, &str)>) -> Result<Js, OpError> {
        let args = args.into_iter().map(|(key, value)| (key, Js::str(value)));
        run(&self.root, &Js::obj([("op", Js::str(op))].into_iter().chain(args).collect()))
    }

    fn pins(&self) -> Vec<Js> {
        let group = group_file::read(&self.data_dir, &self.id, false);
        group.map_or(Vec::new(), |group| items(&group.prop("pinnedFiles")).to_vec())
    }

    /// The entry at `path`, if something is there.
    fn entry(&self, path: &str) -> Result<Option<File>, Answer> {
        let found = self.run("find", vec![("path", path)]).map_err(refused)?;
        Ok(found.truthy().then(|| entry_file(&found, &self.pins())))
    }

    fn must(&self, path: &str) -> Result<File, Answer> {
        let missing = || ConnectError::new(Code::NotFound, format!("{path} not found")).into();
        self.entry(path)?.ok_or_else(missing)
    }

    fn put(&self, path: &str, content: &str, binary: bool) -> Result<File, Answer> {
        let written = if binary {
            let data = node_base64_decode(&content.encode_utf16().collect::<Vec<_>>());
            write(&self.root, path, &data)
        } else {
            write_text(&self.root, path, content)
        }.map_err(refused)?;
        self.must(&text(&written.prop("path")))
    }

    /// Changes the pins; whether they are different now.
    fn change_pins(&self, change: Vec<(&str, Js)>) -> Result<bool, Answer> {
        let _held = lock(&self.data_dir).map_err(group_error)?;
        let before = self.pins();
        let op = Js::obj(vec![
            ("op", Js::str("pinnedFiles")),
            ("groupId", Js::str(&*self.id)),
            ("change", Js::obj(change)),
        ]);
        let after = ops::run(&self.data_dir, &op, &iso_from_millis(now_millis()));
        Ok(items(&after.map_err(group_error)?) != before)
    }
}

impl ProjectFiles {
    /// Runs `work` on the project's folder, off the async threads.
    async fn with<T: Send + 'static>(
        &self,
        id: String,
        work: impl FnOnce(&Folder) -> Result<T, Answer> + Send + 'static,
    ) -> Result<T, Answer> {
        let data_dir = self.roots.data_dir().await?;
        blocking(move || work(&Folder::open(data_dir, id)?)).await
    }

    /// [`Self::with`] for a change that says whether the pins changed too.
    async fn change<T: Send + 'static>(
        &self,
        id: String,
        work: impl FnOnce(&Folder) -> Result<(T, bool), Answer> + Send + 'static,
    ) -> Result<T, Answer> {
        let (done, pins) = self.with(id.clone(), work).await?;
        if pins {
            let body = json!({ "projectId": id, "action": "updated" });
            rpc::send_event(&self.roots.node, "project-changed", &body).await;
        }
        Ok(done)
    }

    pub async fn list(
        self,
        id: String,
        path: String,
        recursive: bool,
    ) -> Result<ListFilesResponse, Answer> {
        self.with(id, move |folder| {
            let op = if recursive { "walk" } else { "list" };
            let listed = folder.run(op, vec![("path", &path)]).map_err(refused)?;
            let pins = folder.pins();
            let files = items(&listed).iter().map(|entry| entry_file(entry, &pins)).collect();
            if recursive {
                return Ok(ListFilesResponse { files, ..Default::default() });
            }
            let storage = folder.run("storage", vec![]).map_err(refused)?;
            let free_bytes = match storage.prop("freeBytes") {
                Js::Num(free) => Some(free as i64),
                _ => None,
            };
            Ok(ListFilesResponse {
                files,
                root_path: folder.root.clone(),
                storage: Some(FileStorage { used_bytes: number(&storage, "usedBytes"), free_bytes }),
                ..Default::default()
            })
        })
        .await
    }

    pub async fn get(self, id: String, path: String) -> Result<GetFileResponse, Answer> {
        self.with(id, move |folder| {
            let found = folder.must(&path)?;
            if found.is_dir {
                return Err(invalid(format!("{path} is a folder")));
            }
            let read = folder.run("read", vec![("path", &path)]).map_err(refused)?;
            let absolute = text(&read.prop("absolute"));
            let mime_type = content_type(&absolute).split(';').next().unwrap_or_default().trim();
            let bytes = std::fs::read(&absolute)
                .map_err(|error| failed("reading the file", error))?;
            let binary = !is_text(mime_type);
            let content = if binary {
                coc_native_core::image_file::to_base64(&bytes)
            } else {
                String::from_utf8_lossy(&bytes).into_owned()
            };
            Ok(GetFileResponse {
                file: Some(found),
                content,
                binary,
                invalid_utf8: !binary && std::str::from_utf8(&bytes).is_err(),
                mime_type: mime_type.to_owned(),
                ..Default::default()
            })
        })
        .await
    }

    pub async fn create(
        self,
        id: String,
        path: String,
        is_dir: bool,
        content: String,
        binary: bool,
    ) -> Result<File, Answer> {
        self.with(id, move |folder| {
            if folder.entry(&path)?.is_some() {
                let message = format!("{path} already exists");
                return Err(ConnectError::new(Code::AlreadyExists, message).into());
            }
            if is_dir {
                let made = folder.run("createFolder", vec![("path", &path)]).map_err(refused)?;
                return folder.must(&text(&made.prop("path")));
            }
            folder.put(&path, &content, binary)
        })
        .await
    }

    pub async fn write(
        &self,
        id: String,
        path: String,
        content: String,
        binary: bool,
        base_revision: String,
    ) -> Result<File, Answer> {
        self.with(id, move |folder| {
            if !binary {
                check_text(&folder.root, &path).map_err(refused)?;
            }
            if !base_revision.is_empty() && folder.must(&path)?.revision != base_revision {
                let message = format!("{path} changed since revision {base_revision}");
                return Err(ConnectError::new(Code::Aborted, message).into());
            }
            folder.put(&path, &content, binary)
        })
        .await
    }

    pub async fn rename(&self, id: String, path: String, to: String) -> Result<File, Answer> {
        let moved = self.change(id.clone(), move |folder| {
            let taken = |error: OpError| {
                let conflict = error.message.to_ascii_lowercase().contains("already exists");
                match (conflict, error.kind) {
                    (true, "path") => ConnectError::new(Code::AlreadyExists, error.message).into(),
                    _ => refused(error),
                }
            };
            let moved = folder.run("move", vec![("from", &path), ("to", &to)]).map_err(taken)?;
            let to = text(&moved.prop("to"));
            let pins = vec![("from", moved.prop("from")), ("to", moved.prop("to"))];
            Ok((to, folder.change_pins(pins)?))
        });
        let to = moved.await?;
        self.with(id, move |folder| folder.must(&to)).await
    }

    pub async fn pin(&self, id: String, path: String, pinned: bool) -> Result<File, Answer> {
        let of = path.clone();
        let changed = self.change(id.clone(), move |folder| {
            let target = folder.run("resolve", vec![("path", &of)]).map_err(refused)?;
            let relative = text(&target.prop("relative"));
            // Only an existing file can be pinned; unpinning works for
            // anything already pinned.
            if pinned {
                folder.run("read", vec![("path", &relative)]).map_err(refused)?;
            }
            folder.change_pins(vec![("pin", Js::Str(relative)), ("pinned", Js::Bool(pinned))])?;
            Ok(((), true))
        });
        changed.await?;
        self.with(id, move |folder| folder.must(&path)).await
    }

    pub async fn delete(self, id: String, path: String) -> Result<(), Answer> {
        self.change(id, move |folder| {
            let removed = folder.run("remove", vec![("path", &path)]).map_err(refused)?;
            Ok(((), folder.change_pins(vec![("removed", removed)])?))
        })
        .await
    }

    pub async fn search(
        self,
        id: String,
        req: Search,
    ) -> Result<(Vec<FileSearchResult>, bool), Answer> {
        if req.content {
            return Err(invalid("project files are searched by name"));
        }
        let limit = if req.limit > 0 { req.limit } else { 50 }.min(500) as usize;
        self.with(id, move |folder| {
            let found = folder.run("walk", vec![("path", clean(&req.path))]).map_err(refused)?;
            let mut results = Vec::new();
            for entry in items(&found).iter().map(|entry| entry_file(entry, &[])) {
                let highlights = snippets::ranges(&entry.name, &req.query);
                if !entry.is_dir && !highlights.is_empty() {
                    results.push(FileSearchResult {
                        path: entry.path,
                        text: entry.name,
                        highlights,
                        ..Default::default()
                    });
                }
            }
            let truncated = results.len() > limit;
            results.truncate(limit);
            Ok((results, truncated))
        })
        .await
    }
}

fn number(value: &Js, key: &str) -> i64 {
    match value.prop(key) {
        Js::Num(number) => number as i64,
        _ => 0,
    }
}

fn entry_file(entry: &Js, pins: &[Js]) -> File {
    let is_dir = entry.prop("type") == Js::str("folder");
    let modified = entry.prop("modifiedAt");
    File {
        name: text(&entry.prop("name")),
        is_dir,
        revision: if is_dir { String::new() } else { text(&modified) },
        updated_at: time(&modified),
        pinned: pins.contains(&entry.prop("path")),
        ..file(text(&entry.prop("path")), number(entry, "size"))
    }
}

/// coc's `TEXT_TYPES`.
fn is_text(mime_type: &str) -> bool {
    ["text/", "application/json", "application/xml", "application/javascript", "image/svg+xml"]
        .iter()
        .any(|prefix| mime_type.starts_with(prefix))
}

/// coc's `projectError`; anything else is no caller's mistake.
fn refused(error: OpError) -> Answer {
    let code = match error.kind {
        "missing" => Code::NotFound,
        "path" => Code::InvalidArgument,
        _ => return failed("a change or read of the project files", error.message),
    };
    ConnectError::new(code, error.message).into()
}

fn group_error(error: GroupError) -> Answer {
    match error {
        GroupError::Validation(message) => invalid(message),
        error => failed("pinning the project's files", format!("{error:?}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_types_are_cocs() {
        assert!(["text/markdown", "application/json", "image/svg+xml"].into_iter().all(is_text));
        assert!(!["image/png", "application/pdf"].into_iter().any(is_text));
    }
}
