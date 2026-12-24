//! Chat Pads (was coc's `server/pad/pad-store.ts`): one small key and value
//! note per chat, in the `chat-pads` collection of the `documents` table. A
//! pad file of an older version (`repos/<workspace>/chat-pads/<chat>.json`) is
//! taken in on the first read and deleted.
//!
//! Every change is one transaction and bumps `revision`; a user's save names
//! the revision it started from. Rows are kept as they are stored, other
//! fields included.

use std::collections::{HashMap, HashSet};
use std::fs;

use super::documents::Documents;
use super::task_group_domain::now_iso;
use crate::dreams::now_millis;
use crate::github::request::encode_uri_component;
use crate::ralph::json::Js;
use crate::schedules::js_trim;
use crate::sqlite::{Database, Error as SqliteError};
use crate::storage_snapshot::layout::repo_data_path;

/// The collection, and the folder of the older files.
pub(crate) const CHAT_PADS: &str = "chat-pads";
const MAX_KEY: usize = 64;
const MAX_VALUE: usize = 2000;
const MAX_NOTE: usize = 2000;

pub enum PadError {
    /// Input the pad does not take: for the user or the model to fix.
    Invalid(String),
    Database(SqliteError),
}

impl From<SqliteError> for PadError {
    fn from(error: SqliteError) -> Self {
        Self::Database(error)
    }
}

type Result<T> = std::result::Result<T, PadError>;

fn invalid<T>(message: impl Into<String>) -> Result<T> {
    Err(PadError::Invalid(message.into()))
}

/// Loose key identity: case, spaces, `_` and `-` don't count.
fn normalize_key(key: &str) -> String {
    let dropped =
        |c: char| matches!(c, '_' | '-') || js_trim(c.encode_utf8(&mut [0; 4])).is_empty();
    key.to_lowercase().chars().filter(|c| !dropped(*c)).collect()
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn checked_key(raw: &Js) -> Result<String> {
    let Js::Str(raw) = raw else { return invalid("key must be a string") };
    let key = js_trim(raw);
    if normalize_key(key).is_empty() {
        return invalid("key must not be empty");
    }
    if utf16_len(key) > MAX_KEY {
        return invalid(format!("key exceeds {MAX_KEY} characters"));
    }
    Ok(key.to_owned())
}

fn checked_value(raw: Js) -> Result<String> {
    let Js::Str(value) = raw else { return invalid("value must be a string") };
    if utf16_len(&value) > MAX_VALUE {
        return invalid(format!("value exceeds {MAX_VALUE} characters"));
    }
    Ok(value)
}

struct Pad {
    rows: Vec<Js>,
    note: Js,
    revision: f64,
}

impl Pad {
    fn from_js(stored: &Js) -> Self {
        Self {
            rows: match stored.prop("rows") {
                Js::Arr(rows) => rows,
                _ => Vec::new(),
            },
            note: match stored.prop("note") {
                note @ Js::Str(_) => note,
                _ => Js::str(""),
            },
            revision: match stored.prop("revision") {
                Js::Num(revision) => revision,
                _ => 0.0,
            },
        }
    }

    fn into_js(self) -> Js {
        Js::obj(vec![
            ("rows", Js::Arr(self.rows)),
            ("note", self.note),
            ("revision", Js::Num(self.revision)),
        ])
    }
}

fn row(id: Js, key: Js, value: String, editor: &str) -> Js {
    Js::obj(vec![
        ("id", id),
        ("key", key),
        ("value", Js::Str(value)),
        ("updatedAt", Js::Str(now_iso())),
        ("updatedBy", Js::str(editor)),
    ])
}

fn new_row_id() -> Js {
    Js::str(&uuid::Uuid::new_v4().simple().to_string()[..12])
}

pub struct ChatPads {
    documents: Documents,
    data_dir: String,
}

impl ChatPads {
    pub fn new(database: Database, data_dir: impl Into<String>) -> crate::sqlite::Result<Self> {
        Ok(Self { documents: Documents::new(database, CHAT_PADS)?, data_dir: data_dir.into() })
    }

    /// The older version's file; `None` for a chat id that can't name one.
    fn old_file(&self, workspace: &str, chat: &str) -> Option<String> {
        let name = encode_uri_component(chat);
        let usable = !name.is_empty() && name != "." && name != "..";
        let folder = || repo_data_path(&self.data_dir, workspace, CHAT_PADS);
        usable.then(|| format!("{}{}{name}.json", folder(), std::path::MAIN_SEPARATOR))
    }

    fn read(&self, workspace: &str, chat: &str) -> Result<Pad> {
        let parsed = |json: &str| Js::parse(json).unwrap_or(Js::Null);
        if let Some(stored) = self.documents.get(workspace, chat)? {
            return Ok(Pad::from_js(&parsed(&stored)));
        }
        let old = self.old_file(workspace, chat);
        let found = old.and_then(|file| Some((Js::parse(&fs::read_to_string(&file).ok()?)?, file)));
        let Some((stored, file)) = found else { return Ok(Pad::from_js(&Js::Null)) };
        let taken = Pad::from_js(&stored).into_js();
        self.documents.put(workspace, chat, &taken.to_json(), now_millis())?;
        let _ = fs::remove_file(file);
        Ok(Pad::from_js(&taken))
    }

    fn write(&self, workspace: &str, chat: &str, mut pad: Pad) -> Result<Js> {
        if self.old_file(workspace, chat).is_none() {
            return invalid("invalid process id");
        }
        pad.revision += 1.0;
        let pad = pad.into_js();
        self.documents.put(workspace, chat, &pad.to_json(), now_millis())?;
        Ok(pad)
    }

    /// `{ rows, note, revision }`; empty at revision 0 for a chat without one.
    pub fn get(&self, workspace: &str, chat: &str) -> Result<Js> {
        self.documents.transaction_with(|| Ok(self.read(workspace, chat)?.into_js()))?
    }

    /// Add, change or (with an empty value) remove the row of a key. The last
    /// write wins, also over the user's; a row keeps its first label. Answers
    /// `{ pad, action, row? }`.
    pub fn set_value(
        &self,
        workspace: &str,
        chat: &str,
        key: &Js,
        value: Js,
        editor: &str,
    ) -> Result<Js> {
        let (key, value) = (checked_key(key)?, checked_value(value)?);
        let wanted = normalize_key(&key);
        let same = |row: &Js| normalize_key(&row.prop("key").js_string()) == wanted;
        self.documents.transaction_with(|| {
            let mut pad = self.read(workspace, chat)?;
            let at = pad.rows.iter().position(same);
            let (action, row) = match at {
                None if value.is_empty() => {
                    let action = Js::str("unchanged");
                    return Ok(Js::obj(vec![("pad", pad.into_js()), ("action", action)]));
                }
                Some(at) if value.is_empty() => ("deleted", pad.rows.remove(at)),
                Some(at) => {
                    let row = pad.rows[at].spread(vec![
                        ("value", Js::Str(value)),
                        ("updatedAt", Js::Str(now_iso())),
                        ("updatedBy", Js::str(editor)),
                    ]);
                    pad.rows[at] = row.clone();
                    ("updated", row)
                }
                None => {
                    let row = row(new_row_id(), Js::Str(key), value, editor);
                    pad.rows.push(row.clone());
                    ("added", row)
                }
            };
            let pad = self.write(workspace, chat, pad)?;
            Ok(Js::obj(vec![("pad", pad), ("action", Js::str(action)), ("row", row)]))
        })?
    }

    /// Replace the pad with the user's edit `{ rows, note, expectedRevision }`.
    /// Answers `{ ok, pad }`: not ok, with the pad as it is, when that is not
    /// its revision any more.
    pub fn replace(&self, workspace: &str, chat: &str, edit: &Js) -> Result<Js> {
        let Js::Arr(entries) = edit.prop("rows") else { return invalid("rows must be an array") };
        let Js::Str(note) = edit.prop("note") else { return invalid("note must be a string") };
        if utf16_len(&note) > MAX_NOTE {
            return invalid(format!("note exceeds {MAX_NOTE} characters"));
        }
        let Js::Num(expected) = edit.prop("expectedRevision") else {
            return invalid("expectedRevision must be a number");
        };
        let answer = |ok, pad| Js::obj(vec![("ok", Js::Bool(ok)), ("pad", pad)]);
        self.documents.transaction_with(|| {
            let pad = self.read(workspace, chat)?;
            if expected != pad.revision {
                return Ok(answer(false, pad.into_js()));
            }
            let known: HashMap<String, &Js> =
                pad.rows.iter().map(|row| (row.prop("id").js_string(), row)).collect();
            let mut seen = HashSet::new();
            let mut rows = Vec::new();
            for entry in entries {
                let key = checked_key(&entry.prop("key"))?;
                let value = checked_value(entry.prop("value"))?;
                if !seen.insert(normalize_key(&key)) {
                    return invalid(format!("duplicate key: {key}"));
                }
                let before = match entry.prop("id") {
                    Js::Str(id) => known.get(&id).copied(),
                    _ => None,
                };
                rows.push(match before {
                    Some(before)
                        if before.prop("key") == Js::str(key.as_str())
                            && before.prop("value") == Js::str(value.as_str()) =>
                    {
                        before.clone()
                    }
                    before => {
                        let id = before.map_or_else(new_row_id, |row| row.prop("id"));
                        row(id, Js::Str(key), value, "user")
                    }
                });
            }
            let next = Pad { rows, note: Js::Str(note), revision: pad.revision };
            Ok(answer(true, self.write(workspace, chat, next)?))
        })?
    }

    /// Remove a chat's pad; there may be none.
    pub fn delete(&self, workspace: &str, chat: &str) -> crate::sqlite::Result<()> {
        self.documents.delete(workspace, chat)?;
        if let Some(file) = self.old_file(workspace, chat) {
            let _ = fs::remove_file(file);
        }
        Ok(())
    }
}
