//! `coc.v1.FileService` on notes roots: every call on their files, answered
//! for `file_service`. Was `notesRoot` and `updateNoteChat` of coc's
//! `server/rpc/file-service.ts` over `server/notes/notes-file-ops.ts`. The
//! file work is `coc_native_core::notes_fs`, which Node runs through the
//! addon.
//!
//! The chats bound to notes are in the chat database, so what reads or changes
//! them (`note_chats`, `note_chat`, a move and a delete) is declined unless
//! this process owns that database (`COC_STORE_OWNER_SQLITE=server`).
//!
//! Node needs no event after a write: its own notes index and the pages'
//! notes view follow the files.

use std::path::{Path, PathBuf};

use coc_api::v1::{File, FileSearchResult, GetFileResponse, ListFilesResponse, NoteChat};
use coc_native_core::comments::page::node_base64_decode;
use coc_native_core::canvas::js::string_to_number;
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::forge_utils::js_trim;
use coc_native_core::notes_files::attachments::save_attachment;
use coc_native_core::notes_files::paths::normalize_relative_note_path;
use coc_native_core::notes_files::search_scopes::Scope;
use coc_native_core::notes_files::{Failure, Refusal, RootRequest};
use coc_native_core::notes_fs::{
    self, ContentError, ContentOptions, CreateKind, EntryError, EntryKind, EntryOptions,
    SortedEntry, TreeEntryKind, TreeOptions, WriteOutcome,
};
use coc_native_core::notes_roots::ResolvedNotesRoot;
use coc_native_core::ralph::json::Js;
use coc_native_core::sandbox_manager::js_number;
use coc_native_core::sqlite::{Database, Error as SqliteError};
use coc_native_core::store::note_chat::{self, NoteChatBinding};
use prost_types::Timestamp;

use super::file_roots::Roots;
use super::file_service::{blocking, file, invalid, Search};
use super::notes_search::NotesSearch;
use super::sandbox_messages::time;
use super::{failed, Answer, Code, ConnectError};
use crate::chat_database::ChatDatabase;
use crate::snippets;

/// coc's `SYSTEM_FOLDER_NAMES`: folders of the default root that stay.
const SYSTEM_FOLDERS: [&str; 1] = ["Plans"];

#[derive(Clone)]
pub struct Notes {
    pub roots: Roots,
    /// The chat database, when this process owns it.
    pub chats: Option<ChatDatabase>,
    pub search: NotesSearch,
}

/// One notes root of a workspace, resolved.
struct Root {
    workspace_id: String,
    root: ResolvedNotesRoot,
    /// Folders an absolute path may be in, on the default root.
    allowed: Vec<PathBuf>,
    system: Vec<String>,
}

impl Root {
    fn path(&self) -> &Path {
        Path::new(&self.root.absolute_path)
    }

    fn content(&self) -> ContentOptions<'_> {
        ContentOptions { is_default_root: self.root.is_default, allowed_prefixes: &self.allowed }
    }

    fn entry(&self) -> EntryOptions<'_> {
        EntryOptions {
            is_default_root: self.root.is_default,
            system_folder_names: &self.system,
        }
    }
}

impl Notes {
    async fn request(&self, id: &str, name: &str) -> Result<RootRequest, Answer> {
        self.roots.notes_request(id, name).await
    }

    async fn root(&self, id: &str, name: &str) -> Result<Root, Answer> {
        let request = self.request(id, name).await?;
        blocking(move || {
            let root = request.resolve().map_err(|error| refused(error, Code::FailedPrecondition))?;
            let repo = Path::new(&request.data_dir).join("repos").join(&request.workspace_id);
            let copilot = coc_base::paths::home_dir().map(|home| home.join(".copilot"));
            let workspace = request.workspace_root.filter(|root| !root.is_empty());
            let allowed = [Some(repo), copilot, workspace.map(PathBuf::from)];
            Ok(Root {
                workspace_id: request.workspace_id,
                root,
                allowed: allowed.into_iter().flatten().collect(),
                system: SYSTEM_FOLDERS.map(str::to_owned).to_vec(),
            })
        })
        .await
    }

    /// The chat database, or Node's turn while this process has none.
    fn database(&self) -> Result<Database, Answer> {
        self.chats.as_ref().and_then(ChatDatabase::get).ok_or(Answer::Decline)
    }

    pub async fn list(
        self,
        id: String,
        name: String,
        path: String,
        recursive: bool,
    ) -> Result<ListFilesResponse, Answer> {
        let root = self.root(&id, &name).await?;
        blocking(move || {
            let made = |error| failed("making the notes folder", error);
            std::fs::create_dir_all(root.path()).map_err(made)?;
            // System folders exist only in the default managed root.
            let system: &[String] = if root.root.is_default { &root.system } else { &[] };
            for folder in system {
                std::fs::create_dir_all(root.path().join(folder)).map_err(made)?;
            }
            let options = TreeOptions { is_default_root: root.root.is_default };
            let tree = notes_fs::scan_notes_tree(root.path(), options).map_err(|error| {
                let shown = root.path().display();
                answer(500, format!("Failed to read notes at {shown}: {error}"))
            })?;
            let mut entries = notes_fs::sort_tree(tree);
            if !path.is_empty() {
                let folder = find(entries, &path).and_then(|found| found.children);
                entries = folder.ok_or_else(|| {
                    ConnectError::new(Code::NotFound, format!("folder {path} not found"))
                })?;
            }
            let mut files = Vec::new();
            flatten(entries, system, recursive, &mut files);
            Ok(ListFilesResponse {
                files,
                root_path: root.root.absolute_path,
                ..Default::default()
            })
        })
        .await
    }

    pub async fn get(
        self,
        id: String,
        name: String,
        path: String,
    ) -> Result<GetFileResponse, Answer> {
        let root = self.root(&id, &name).await?;
        blocking(move || {
            let note =
                notes_fs::read_note(root.path(), &path, root.content()).map_err(content_error)?;
            Ok(GetFileResponse {
                file: Some(page(path, note.mtime_ms, note.content.len())),
                content: note.content,
                invalid_utf8: note.invalid_utf8,
                mime_type: "text/markdown".to_owned(),
                ..Default::default()
            })
        })
        .await
    }

    pub async fn create(
        self,
        id: String,
        name: String,
        path: String,
        is_dir: bool,
        content: String,
        binary: bool,
    ) -> Result<File, Answer> {
        // Binary content is an attachment (image or PDF): stored under the
        // root's attachment folder with a fresh name; the answer says where.
        if binary {
            if is_dir {
                return Err(invalid("an attachment is a file"));
            }
            let request = self.request(&id, &name).await?;
            return blocking(move || {
                let units: Vec<u16> = content.encode_utf16().collect();
                let data = node_base64_decode(&units);
                let saved = save_attachment(&request, &path, &data).map_err(|error| match error {
                    Failure::Refused(error) => refused(error, Code::FailedPrecondition),
                    Failure::Io(error) => failed("saving the attachment", error),
                })?;
                Ok(file(saved.path, data.len() as i64))
            })
            .await;
        }
        let kind = match (is_dir, path.contains('/')) {
            (false, _) => CreateKind::Page,
            (true, true) => CreateKind::Section,
            (true, false) => CreateKind::Notebook,
        };
        let root = self.root(&id, &name).await?;
        let created = blocking(move || {
            notes_fs::create_entry(root.path(), &path, kind, root.entry())
                .map_err(|error| entry_error(error, Code::AlreadyExists))
        })
        .await?;
        if is_dir {
            return Ok(File { is_dir: true, ..file(created.path, 0) });
        }
        if !content.is_empty() {
            return self.write(id, name, created.path, content, false, "").await;
        }
        Ok(self.get(id, name, created.path).await?.file.unwrap_or_default())
    }

    pub async fn write(
        &self,
        id: String,
        name: String,
        path: String,
        content: String,
        binary: bool,
        base_revision: &str,
    ) -> Result<File, Answer> {
        if binary {
            return Err(invalid("notes are written as text"));
        }
        let expected = (!base_revision.is_empty()).then(|| string_to_number(base_revision));
        if expected.is_some_and(|expected| !expected.is_finite()) {
            return Err(invalid(format!("bad base_revision {base_revision}")));
        }
        let root = self.root(&id, &name).await?;
        blocking(move || {
            let options = root.content();
            let written = notes_fs::write_note(root.path(), &path, &content, expected, options);
            match written.map_err(content_error)? {
                WriteOutcome::Written { mtime_ms } => Ok(page(path, mtime_ms, content.len())),
                WriteOutcome::Conflict { .. } => {
                    let message = "the note changed since it was read";
                    Err(ConnectError::new(Code::Aborted, message).into())
                }
            }
        })
        .await
    }

    /// Whether a move or delete can be answered here: it takes the notes'
    /// chats along.
    pub fn moves(&self) -> Result<(), Answer> {
        self.database().map(|_| ())
    }

    pub async fn rename(
        &self,
        id: String,
        name: String,
        path: String,
        to: String,
    ) -> Result<File, Answer> {
        let database = self.database()?;
        let root = self.root(&id, &name).await?;
        blocking(move || {
            let renamed = notes_fs::rename_entry(root.path(), &path, &to, root.entry())
                .map_err(|error| entry_error(error, Code::AlreadyExists))?;
            let (workspace, from, to) = (&root.workspace_id, &renamed.old_rel, &renamed.new_rel);
            let moved = match renamed.kind {
                Some(EntryKind::Dir) => note_chat::rename_folder(&database, workspace, from, to),
                Some(EntryKind::File) => note_chat::rename_path(&database, workspace, from, to),
                None => Ok(0),
            };
            moved.map_err(chats_error)?;
            Ok(file(renamed.effective_new_path, 0))
        })
        .await
    }

    pub async fn delete(self, id: String, name: String, path: String) -> Result<(), Answer> {
        let database = self.database()?;
        let root = self.root(&id, &name).await?;
        blocking(move || {
            let deleted = notes_fs::delete_entry(root.path(), &path, root.entry())
                .map_err(|error| entry_error(error, Code::FailedPrecondition))?;
            // The chats stay; only what binds them to the entry goes.
            let workspace = &root.workspace_id;
            match deleted.kind {
                EntryKind::Dir => note_chat::delete_folder(&database, workspace, &deleted.rel)
                    .map(|_| ()),
                EntryKind::File => {
                    note_chat::unbind(&database, workspace, &deleted.rel).map(|_| ())
                }
            }
            .map_err(chats_error)
        })
        .await
    }

    pub async fn order(
        &self,
        id: String,
        name: String,
        path: String,
        order: Vec<String>,
    ) -> Result<File, Answer> {
        let root = self.root(&id, &name).await?;
        blocking(move || {
            notes_fs::write_order(root.path(), &path, &order, root.entry())
                .map_err(|error| entry_error(error, Code::FailedPrecondition))?;
            Ok(File { is_dir: true, order, ..file(path, 0) })
        })
        .await
    }

    pub async fn search(
        self,
        id: String,
        name: String,
        req: Search,
    ) -> Result<(Vec<FileSearchResult>, bool), Answer> {
        let default = if req.content { 200 } else { 50 };
        let limit = if req.limit > 0 { req.limit } else { default }.min(500) as usize;
        let root = self.root(&id, &name).await?;
        let scope = Scope {
            workspace_id: root.workspace_id,
            root_id: root.root.root_id,
            absolute_path: root.root.absolute_path,
            is_default: root.root.is_default,
            is_task_derived: root.root.is_task_derived,
        };
        blocking(move || {
            let found = self.search.search(scope, &req.query);
            let found =
                found.map_err(|error| answer(500, format!("Failed to search notes: {error}")))?;
            let mut results = Vec::new();
            for result in found.results {
                // A line of 0 is a match in the name.
                for hit in result.matches.into_iter().filter(|hit| req.content == (hit.line > 0)) {
                    results.push(FileSearchResult {
                        path: result.path.clone(),
                        line: hit.line as i32,
                        highlights: snippets::ranges(&hit.text, &req.query),
                        text: hit.text,
                        ..Default::default()
                    });
                }
            }
            let truncated = found.truncated || results.len() > limit;
            results.truncate(limit);
            Ok((results, truncated))
        })
        .await
    }

    /// The chats bound to a workspace's notes and folders.
    pub async fn bound_chats(self, id: String) -> Result<ListFilesResponse, Answer> {
        let database = self.database()?;
        blocking(move || {
            let mut bound = note_chat::list(&database, &id).map_err(chats_error)?;
            // Node keys them in an object, which lists whole numbers first.
            bound.sort_by_key(|chat| array_index(&chat.note_path).map_or(u64::MAX, u64::from));
            let files = bound.into_iter().map(bound_file).collect();
            Ok(ListFilesResponse { files, ..Default::default() })
        })
        .await
    }

    /// Binds a chat to a note or folder, or with an empty id unbinds it.
    pub async fn bind_chat(&self, id: String, path: &str, chat: &str) -> Result<File, Answer> {
        let Some(path) = normalize_relative_note_path(path) else {
            return Err(invalid("path must be a relative note or folder path"));
        };
        let (database, chat) = (self.database()?, js_trim(chat).to_owned());
        blocking(move || {
            if chat.is_empty() {
                note_chat::unbind(&database, &id, &path).map_err(chats_error)?;
                return Ok(file(path, 0));
            }
            let now = iso_from_millis(now_millis());
            note_chat::bind(&database, &id, &path, &chat, &now).map_err(chats_error)?;
            let bound = note_chat::get(&database, &id, &path).map_err(chats_error)?;
            let made = NoteChatBinding { note_path: path, task_id: chat, created_at: now };
            Ok(bound_file(bound.unwrap_or(made)))
        })
        .await
    }
}

fn bound_file(bound: NoteChatBinding) -> File {
    let created_at = time(&Js::Str(bound.created_at));
    File {
        note_chat: Some(NoteChat { chat_id: bound.task_id, created_at }),
        ..file(bound.note_path, 0)
    }
}

/// `key` as the array index JavaScript objects list first.
fn array_index(key: &str) -> Option<u32> {
    key.parse().ok().filter(|index: &u32| *index < u32::MAX && index.to_string() == key)
}

/// A file time as a JavaScript `Date` holds it, in whole milliseconds.
pub(crate) fn timestamp_of(mtime_ms: f64) -> Timestamp {
    let ms = mtime_ms.trunc() as i64;
    Timestamp { seconds: ms.div_euclid(1000), nanos: (ms.rem_euclid(1000) * 1_000_000) as i32 }
}

/// A note, with its modified time as the revision.
fn page(path: String, mtime_ms: f64, size: usize) -> File {
    File {
        revision: js_number(mtime_ms),
        updated_at: Some(timestamp_of(mtime_ms)),
        ..file(path, size as i64)
    }
}

fn find(entries: Vec<SortedEntry>, path: &str) -> Option<SortedEntry> {
    for entry in entries {
        if entry.path == path {
            return Some(entry);
        }
        if let Some(found) = entry.children.and_then(|children| find(children, path)) {
            return Some(found);
        }
    }
    None
}

/// Each entry, and with `recursive` a folder followed by what is in it.
fn flatten(entries: Vec<SortedEntry>, system: &[String], recursive: bool, files: &mut Vec<File>) {
    for entry in entries {
        let is_dir = entry.kind != TreeEntryKind::Page;
        files.push(File {
            system: is_dir && system.contains(&entry.path),
            path: entry.path,
            name: entry.name,
            is_dir,
            updated_at: entry.last_modified_at.and_then(|at| time(&Js::Str(at))),
            ..Default::default()
        });
        if recursive {
            flatten(entry.children.unwrap_or_default(), system, recursive, files);
        }
    }
}

/// coc's `notesCall`: the code of a status; a 409 is `conflict`.
fn with_status(status: u16, message: String, conflict: Code) -> Answer {
    let code = match status {
        404 => Code::NotFound,
        400 => Code::InvalidArgument,
        403 => Code::PermissionDenied,
        409 => conflict,
        _ => Code::Internal,
    };
    ConnectError::new(code, message).into()
}

fn answer(status: u16, message: String) -> Answer {
    with_status(status, message, Code::FailedPrecondition)
}

fn refused(error: Refusal, conflict: Code) -> Answer {
    with_status(error.status_code, error.error, conflict)
}

fn content_error(error: ContentError) -> Answer {
    match error {
        ContentError::Denied(denied) => answer(denied.status_code, denied.error),
        ContentError::NotFound => answer(404, "File not found".to_owned()),
        ContentError::InvalidUtf8 => answer(400, "File is not UTF-8 text".to_owned()),
        ContentError::Io(error) => answer(500, error.to_string()),
    }
}

fn entry_error(error: EntryError, conflict: Code) -> Answer {
    with_status(error.status_code(), error.message(), conflict)
}

fn chats_error(error: SqliteError) -> Answer {
    failed("reading or changing the chats of the notes", error)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whole_numbers_are_object_indexes() {
        assert_eq!(array_index("2024"), Some(2024));
        assert_eq!(array_index("0"), Some(0));
        for name in ["02", "4294967295", "a", "", "-1", "+1", "a.md"] {
            assert_eq!(array_index(name), None, "{name}");
        }
    }
}
