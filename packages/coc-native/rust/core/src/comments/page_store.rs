//! The page comment store: `repos/<workspace>/page-comments/<processId>.json`
//! per chat, screenshots beside it in `<processId>/<commentId>.png`. Writes go
//! through a temp file and a rename; a comment's screenshot goes with it. Each
//! read-change-write runs under one lock, since `coc-server` serves the store
//! from many threads.

use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use std::sync::{Mutex, PoisonError};

use base64::Engine;

use super::ops::{mutate, Mutated, Mutation, MutationError};
use super::page::{self, format_message, image_name, new_page_comment, parse_create, PNG_PREFIX};
use super::{is_str, s, JsJson};
use crate::forge_skills::node_fs::node_error;
use crate::forge_skills::node_path::{dirname, join};
use crate::storage_snapshot::json::{utf16, ObjectBuilder};

pub const PAGE_COMMENTS_DIR: &str = "page-comments";

/// A store failure, with the message Node's `fs` would have thrown.
pub type StoreResult<T> = Result<T, String>;

/// A client error from a store operation (HTTP-style status).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Refusal {
    pub status: u16,
    pub message: &'static str,
}

const fn refuse(status: u16, message: &'static str) -> Refusal {
    Refusal { status, message }
}

/// One chat's comments under `data_dir`.
#[derive(Clone, Debug)]
pub struct PageCommentStore {
    data_dir: String,
}

fn has_image(comment: &JsJson) -> bool {
    comment.get("hasImage").is_some_and(JsJson::truthy)
}

fn id_text(comment: &JsJson) -> String {
    comment.get("id").map_or_else(|| "undefined".to_owned(), JsJson::to_js_string)
}

/// `writeFileAtomic`: a `.tmp-<name>-<hex>` file beside the target, renamed
/// over it.
fn write_atomic(file: &str, data: &[u8]) -> StoreResult<()> {
    let name =
        Path::new(file).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let hex = uuid::Uuid::new_v4().simple().to_string();
    let tmp = join(&[&dirname(file), &format!(".tmp-{name}-{}", &hex[..8])]);
    fs::write(&tmp, data).map_err(|e| node_error(&e, "open", Some(&tmp), None))?;
    fs::rename(&tmp, file).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        node_error(&e, "rename", Some(&tmp), Some(file))
    })
}

fn mkdir_p(dir: &str) -> StoreResult<()> {
    fs::create_dir_all(dir).map_err(|e| node_error(&e, "mkdir", Some(dir), None))
}

/// `fs.rmSync(path, { force: true })` (`recursive` for a directory).
fn remove(path: &str, recursive: bool) -> StoreResult<()> {
    let result = match fs::symlink_metadata(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
        Err(e) => Err(e),
        Ok(meta) if meta.is_dir() => {
            if recursive {
                fs::remove_dir_all(path)
            } else {
                return Err(format!(
                    "Path is a directory: rm returned EISDIR (is a directory) {path}"
                ));
            }
        }
        Ok(_) => fs::remove_file(path),
    };
    match result {
        Err(e) if e.kind() != ErrorKind::NotFound => Err(node_error(&e, "rm", Some(path), None)),
        _ => Ok(()),
    }
}

fn parse_list(text: &str) -> StoreResult<Vec<JsJson>> {
    match JsJson::parse(text) {
        Ok(JsJson::Arr(items)) => Ok(items),
        Ok(_) => Err("page comments: the file does not hold a list".to_owned()),
        Err(_) => Err("page comments: the file is not valid JSON".to_owned()),
    }
}

/// What a send of open comments needs: the message, the screenshots, and
/// each sent comment's `updatedAt` so a later edit keeps it open.
#[derive(Clone, Debug)]
pub struct PreparedSend {
    pub content: String,
    pub attachments: Vec<(String, String)>,
    pub sent: Vec<(String, JsJson)>,
}

impl PageCommentStore {
    pub fn new(data_dir: &str) -> Self {
        PageCommentStore { data_dir: data_dir.to_owned() }
    }

    /// Run a read-change-write on its own; every writer goes through this.
    pub(super) fn locked<T>(&self, change: impl FnOnce() -> T) -> T {
        static WRITES: Mutex<()> = Mutex::new(());
        let _guard = WRITES.lock().unwrap_or_else(PoisonError::into_inner);
        change()
    }

    fn dir(&self, ws_id: &str) -> String {
        join(&[&self.data_dir, "repos", ws_id, PAGE_COMMENTS_DIR])
    }

    /// The chat's JSON file.
    pub fn file(&self, ws_id: &str, process_id: &str) -> String {
        join(&[&self.dir(ws_id), &format!("{process_id}.json")])
    }

    /// A screenshot's file.
    pub fn image_file(&self, ws_id: &str, process_id: &str, comment_id: &str) -> String {
        join(&[&self.dir(ws_id), process_id, &format!("{comment_id}.png")])
    }

    /// The file's text; `None` when there is none.
    pub fn read_text(&self, ws_id: &str, process_id: &str) -> StoreResult<Option<String>> {
        let file = self.file(ws_id, process_id);
        match fs::read(&file) {
            Ok(bytes) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
            Err(e) => Err(node_error(&e, "open", Some(&file), None)),
        }
    }

    /// Every comment of the chat (`[]` when it has none).
    pub fn read(&self, ws_id: &str, process_id: &str) -> StoreResult<Vec<JsJson>> {
        self.read_text(ws_id, process_id)?.map_or(Ok(Vec::new()), |text| parse_list(&text))
    }

    /// Replace the chat's comments; screenshots of comments that are gone are
    /// removed. `current` is the list `next` was made from.
    pub fn write(
        &self,
        ws_id: &str,
        process_id: &str,
        current: &[JsJson],
        next: &[JsJson],
    ) -> StoreResult<()> {
        let file = self.file(ws_id, process_id);
        mkdir_p(&dirname(&file))?;
        write_atomic(&file, JsJson::Arr(next.to_vec()).stringify_pretty().as_bytes())?;
        for gone in current
            .iter()
            .filter(|c| has_image(c) && !next.iter().any(|n| n.get("id") == c.get("id")))
        {
            remove(&self.image_file(ws_id, process_id, &id_text(gone)), false)?;
        }
        Ok(())
    }

    pub fn write_image(
        &self,
        ws_id: &str,
        process_id: &str,
        comment_id: &str,
        png: &[u8],
    ) -> StoreResult<()> {
        let file = self.image_file(ws_id, process_id, comment_id);
        mkdir_p(&dirname(&file))?;
        write_atomic(&file, png)
    }

    /// The screenshot as a data URL; `None` when the comment has none or the
    /// file cannot be read.
    pub fn read_image(&self, ws_id: &str, process_id: &str, comment: &JsJson) -> Option<String> {
        if !has_image(comment) {
            return None;
        }
        let png = fs::read(self.image_file(ws_id, process_id, &id_text(comment))).ok()?;
        Some(format!("{PNG_PREFIX}{}", base64::engine::general_purpose::STANDARD.encode(png)))
    }

    /// The chat was deleted: its file and screenshots go.
    pub fn delete_chat(&self, ws_id: &str, process_id: &str) -> StoreResult<()> {
        if !page::is_valid_process_id(process_id) {
            return Ok(());
        }
        self.locked(|| {
            remove(&self.file(ws_id, process_id), false)?;
            remove(&dirname(&self.image_file(ws_id, process_id, "x")), true)
        })
    }

    /// Create a comment from a request body: checked, its screenshot written,
    /// then appended under the next pin number.
    pub fn create(
        &self,
        ws_id: &str,
        process_id: Option<&str>,
        body: &JsJson,
        id: &str,
        now: &str,
    ) -> StoreResult<Result<JsJson, Refusal>> {
        let Some(process_id) = process_id.filter(|k| !k.is_empty()) else {
            return Ok(Err(refuse(400, "Missing required query parameter: key")));
        };
        let draft = match parse_create(body) {
            Ok(draft) => draft,
            Err(message) => return Ok(Err(refuse(400, message))),
        };
        self.locked(|| {
            if let Some(png) = &draft.png {
                self.write_image(ws_id, process_id, id, png)?;
            }
            let existing = self.read(ws_id, process_id)?;
            let Some(created) = new_page_comment(&existing, &draft, id, now) else {
                return Ok(Err(refuse(
                    409,
                    "This chat has too many page comments; delete some first",
                )));
            };
            let mut next = existing.clone();
            next.push(created.clone());
            self.write(ws_id, process_id, &existing, &next)?;
            Ok(Ok(created))
        })
    }

    /// Apply one edit to one comment. A user reply reopens a comment that was
    /// sent or marked fixed.
    pub fn mutate(
        &self,
        ws_id: &str,
        process_id: &str,
        comment_id: &str,
        mutation: &Mutation,
        now: &str,
    ) -> StoreResult<Result<Mutated, MutationError>> {
        self.locked(|| {
            let current = self.read(ws_id, process_id)?;
            let mut done = match mutate(&current, comment_id, mutation, now) {
                Ok(done) => done,
                Err(refused) => return Ok(Err(refused)),
            };
            if let (Mutation::AddReply { .. }, Some(index), Some(comment), Some(reply)) =
                (mutation, done.index, &mut done.comment, &done.reply)
            {
                let status = comment.get("status");
                let by_user = !reply.get("isAI").is_some_and(JsJson::truthy);
                if by_user && (is_str(status, "fixed") || is_str(status, "sent")) {
                    comment.assign(&utf16("status"), s("open"));
                    done.comments[index] = comment.clone();
                }
            }
            self.write(ws_id, process_id, &current, &done.comments)?;
            Ok(Ok(done))
        })
    }

    /// The open comments to send (those in `ids` when given), the message and
    /// screenshots. 409 when there is none.
    pub fn prepare_send(
        &self,
        ws_id: &str,
        process_id: &str,
        ids: Option<&[JsJson]>,
    ) -> StoreResult<Result<PreparedSend, Refusal>> {
        let batch: Vec<JsJson> = self
            .read(ws_id, process_id)?
            .into_iter()
            .filter(|c| is_str(c.get("status"), "open"))
            .filter(|c| ids.is_none_or(|ids| c.get("id").is_some_and(|id| ids.contains(id))))
            .collect();
        if batch.is_empty() {
            return Ok(Err(refuse(409, "No open comments to send")));
        }
        let attachments = batch
            .iter()
            .filter_map(|c| self.read_image(ws_id, process_id, c).map(|url| (image_name(c), url)))
            .collect();
        let sent = batch
            .iter()
            .map(|c| (id_text(c), c.get("updatedAt").cloned().unwrap_or(JsJson::Null)))
            .collect();
        Ok(Ok(PreparedSend { content: format_message(&batch), attachments, sent }))
    }

    /// Mark sent comments `sent`; one edited or answered while it was being
    /// sent (its `updatedAt` moved) stays open.
    pub fn mark_sent(
        &self,
        ws_id: &str,
        process_id: &str,
        sent: &[(String, JsJson)],
        now: &str,
    ) -> StoreResult<()> {
        self.locked(|| {
            let current = self.read(ws_id, process_id)?;
            let next: Vec<JsJson> = current
                .iter()
                .map(|c| {
                    let was_sent = sent.iter().any(|(id, updated)| {
                        is_str(c.get("id"), id)
                            && c.get("updatedAt").unwrap_or(&JsJson::Null) == updated
                    });
                    if is_str(c.get("status"), "open") && was_sent {
                        let mut out = c.clone();
                        out.assign(&utf16("status"), s("sent"));
                        out.assign(&utf16("updatedAt"), s(now));
                        out
                    } else {
                        c.clone()
                    }
                })
                .collect();
            self.write(ws_id, process_id, &current, &next)
        })
    }
}

/// An attachment as the chat send takes it.
pub fn attachment_json(name: &str, data_url: &str) -> JsJson {
    let size = page::node_base64_decode(&utf16(&data_url[PNG_PREFIX.len()..])).len();
    ObjectBuilder::new()
        .set("name", Some(s(name)))
        .set("mimeType", Some(s("image/png")))
        .set("size", Some(JsJson::Num(size as f64)))
        .set("dataUrl", Some(s(data_url)))
        .build()
}
