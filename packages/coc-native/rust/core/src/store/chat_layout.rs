//! How a workspace's chat list is arranged: chat folders, the groups of chats
//! that are pinned or filed in a folder, and the pin order.
//!
//! A folder is a `task_groups` row of type `chat-folder` with one
//! `task_group_members` row per filed chat. A group (a Ralph session, a
//! spawned tree) has no row of its own, so its pin and its folder are
//! `documents` records keyed by the group: a chat added to it later is filed
//! with it.
//!
//! Every call runs on the writer connection, so it joins an enclosing
//! TypeScript `db.transaction`.

use serde_json::json;

use super::documents::Documents;
use super::process;
use super::sql::text_column;
use super::task_group::{self, ChildLink, GroupFilter};
use super::task_group_domain::{update_group_json, upsert_group_json};
use crate::notes_fs::format_iso_instant as iso;
use crate::ralph::json::Js;
use crate::repo_files::locale_compare;
use crate::schedules::js_trim;
use crate::shared_runtime;
use crate::sqlite::{Database, Row};

/// The `task_groups` type of a chat folder.
const FOLDER: &str = "chat-folder";
/// What a filed chat is to its folder.
const MEMBER: &str = "member";
/// The groups a folder can hold. Any other type is a client bug, and a folder
/// no view could resolve.
const FILED_TYPES: [&str; 2] = ["ralph-session", "spawned-tree"];
/// Items one pin order may hold.
const MAX_PIN_ORDER: usize = 500;

/// Why a change was not made.
#[derive(Debug)]
pub enum LayoutError {
    /// Bad input.
    Invalid(String),
    /// There is no such folder.
    NotFound(String),
    Database(crate::sqlite::Error),
}

impl From<crate::sqlite::Error> for LayoutError {
    fn from(error: crate::sqlite::Error) -> Self {
        Self::Database(error)
    }
}

type Result<T> = std::result::Result<T, LayoutError>;

fn invalid<T>(message: impl Into<String>) -> Result<T> {
    Err(LayoutError::Invalid(message.into()))
}

fn no_folder<T>(id: &str) -> Result<T> {
    Err(LayoutError::NotFound(format!("folder {id} not found")))
}

#[derive(Clone, Debug, PartialEq)]
pub struct ChatFolder {
    pub id: String,
    pub name: String,
    pub color: String,
    pub sort_index: f64,
    pub created_at: String,
    pub updated_at: String,
}

/// A group of chats that is pinned, filed, or both.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ChatGroup {
    pub group_type: String,
    pub group_id: String,
    pub pinned_at: Option<String>,
    pub folder_id: Option<String>,
}

/// One item of a pin order: a chat, or a group of `group_type`.
#[derive(Clone, Debug)]
pub struct PinItem {
    pub group_type: Option<String>,
    pub id: String,
}

/// The chats that got a new pin time, and every pinned group.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PinOrder {
    pub chats: Vec<(String, String)>,
    pub groups: Vec<ChatGroup>,
}

/// What a deleted folder held.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Unfiled {
    pub chats: Vec<String>,
    pub groups: Vec<ChatGroup>,
}

/// Applies a folder rule the dashboard's rename field shares.
fn checked(rule: &str, value: &str) -> Result<String> {
    let answer = shared_runtime::call(rule, &json!([value]))
        .map_err(|error| LayoutError::Invalid(error.to_owned()))?;
    match answer["value"].as_str() {
        Some(value) => Ok(value.to_owned()),
        None => invalid(answer["error"].as_str().unwrap_or_default()),
    }
}

fn checked_name(name: &str) -> Result<String> {
    checked("normalizeChatFolderName", name)
}

fn checked_color(color: &str) -> Result<String> {
    checked("normalizeChatFolderColor", color)
}

fn default_color() -> String {
    shared_runtime::constants()["DEFAULT_CHAT_FOLDER_COLOR"].as_str().unwrap_or("blue").to_owned()
}

fn is_folder(row: &Row) -> bool {
    text_column(row, "type") == Some(FOLDER)
}

fn folder(row: &Row) -> ChatFolder {
    let column = |name| text_column(row, name).unwrap_or_default().to_owned();
    let extra = text_column(row, "extra").and_then(Js::parse).unwrap_or(Js::Null);
    ChatFolder {
        id: column("group_id"),
        name: column("title"),
        color: match extra.prop("color") {
            Js::Str(color) if checked_color(&color).is_ok() => color,
            _ => default_color(),
        },
        sort_index: match extra.prop("sortIndex") {
            Js::Num(index) if index.is_finite() => index,
            _ => 0.0,
        },
        created_at: column("created_at"),
        updated_at: column("updated_at"),
    }
}

fn filed_key(group_type: &str, group_id: &str) -> String {
    format!("{group_type}:{group_id}")
}

fn pin_key(group_type: &str, group_id: &str) -> String {
    Js::Arr(vec![Js::str(group_type), Js::str(group_id)]).to_json()
}

fn pin_type(value: &str) -> Result<&str> {
    match js_trim(value) {
        "" => invalid("invalid group pin type"),
        group_type => Ok(group_type),
    }
}

fn checked_group_id(value: &str) -> Result<&str> {
    match js_trim(value) {
        "" => invalid("invalid group id"),
        id => Ok(id),
    }
}

fn string(record: &Js, key: &str) -> String {
    match record.prop(key) {
        Js::Str(value) => value,
        _ => String::new(),
    }
}

/// The chat list arrangement of every workspace in a process database.
#[derive(Clone)]
pub struct ChatLayout {
    database: Database,
    filed: Documents,
    pins: Documents,
}

impl ChatLayout {
    pub fn new(database: Database) -> Result<Self> {
        let filed = Documents::new(database.clone(), "group-folders")?;
        let pins = Documents::new(database.clone(), "group-pins")?;
        Ok(Self { database, filed, pins })
    }

    /// The folders in the user's order; the newest first among equals.
    pub fn folders(&self, workspace_id: &str) -> Result<Vec<ChatFolder>> {
        let filter = GroupFilter { group_type: Some(FOLDER.to_owned()), ..Default::default() };
        let rows = task_group::list_groups(&self.database, workspace_id, &filter)?.groups;
        let mut folders: Vec<ChatFolder> = rows.iter().map(folder).collect();
        folders.sort_by(|a, b| {
            a.sort_index.total_cmp(&b.sort_index).then_with(|| b.created_at.cmp(&a.created_at))
        });
        Ok(folders)
    }

    fn folder(&self, workspace_id: &str, id: &str) -> Result<ChatFolder> {
        match task_group::get_group(&self.database, workspace_id, id)? {
            Some(found) if is_folder(&found.group) => Ok(folder(&found.group)),
            _ => no_folder(id),
        }
    }

    /// Checked as something is filed, so a folder deleted meanwhile refuses.
    fn check_target(&self, workspace_id: &str, folder_id: &str) -> Result<()> {
        match self.folder(workspace_id, folder_id) {
            Err(LayoutError::NotFound(message)) => {
                if task_group::find_group_anywhere(&self.database, folder_id, Some(FOLDER))?
                    .is_some()
                {
                    return invalid("the folder belongs to a different workspace");
                }
                Err(LayoutError::NotFound(message))
            }
            found => found.map(|_| ()),
        }
    }

    /// Adds a folder above the others.
    pub fn create_folder(
        &self,
        workspace_id: &str,
        id: &str,
        name: &str,
        color: Option<&str>,
        now: &str,
    ) -> Result<ChatFolder> {
        let name = checked_name(name)?;
        let color = match color {
            None | Some("") => default_color(),
            Some(color) => checked_color(color)?,
        };
        self.database.transaction_with(|| {
            for folder in &self.folders(workspace_id)? {
                let extra = Js::obj(vec![("sortIndex", Js::Num(folder.sort_index + 1.0))]);
                self.patch(workspace_id, &folder.id, vec![("extra", extra)], now)?;
            }
            let record = Js::obj(vec![
                ("groupId", Js::str(id)),
                ("workspaceId", Js::str(workspace_id)),
                ("type", Js::str(FOLDER)),
                ("title", Js::str(name)),
                // A folder never runs; the column needs a value.
                ("status", Js::str("draft")),
                ("createdAt", Js::str(now)),
                ("updatedAt", Js::str(now)),
                ("extra", Js::obj(vec![("color", Js::str(color)), ("sortIndex", Js::Num(0.0))])),
            ]);
            upsert_group_json(&self.database, &record.to_json())?;
            self.folder(workspace_id, id)
        })?
    }

    fn patch(
        &self,
        workspace_id: &str,
        id: &str,
        mut change: Vec<(&str, Js)>,
        now: &str,
    ) -> crate::sqlite::Result<()> {
        change.push(("updatedAt", Js::str(now)));
        update_group_json(&self.database, workspace_id, id, &Js::obj(change).to_json())?;
        Ok(())
    }

    /// Changes the fields that are given.
    pub fn update_folder(
        &self,
        workspace_id: &str,
        id: &str,
        name: Option<&str>,
        color: Option<&str>,
        sort_index: Option<f64>,
        now: &str,
    ) -> Result<ChatFolder> {
        self.folder(workspace_id, id)?;
        let mut change = Vec::new();
        let mut extra = Vec::new();
        if let Some(name) = name {
            change.push(("title", Js::Str(checked_name(name)?)));
        }
        if let Some(color) = color {
            extra.push(("color", Js::Str(checked_color(color)?)));
        }
        if let Some(sort_index) = sort_index {
            if !sort_index.is_finite() {
                return invalid("sortIndex must be a finite number");
            }
            extra.push(("sortIndex", Js::Num(sort_index)));
        }
        if !extra.is_empty() {
            change.push(("extra", Js::obj(extra)));
        }
        self.patch(workspace_id, id, change, now)?;
        self.folder(workspace_id, id)
    }

    /// Deletes a folder; the chats and groups in it stay, in no folder.
    pub fn delete_folder(&self, workspace_id: &str, id: &str) -> Result<Unfiled> {
        self.database.transaction_with(|| {
            self.folder(workspace_id, id)?;
            let held: Vec<ChatGroup> = self
                .filed_groups(workspace_id)?
                .into_iter()
                .filter(|group| group.folder_id.as_deref() == Some(id))
                .collect();
            let members = task_group::get_member_rows(&self.database, workspace_id, id)?;
            for group in &held {
                self.filed.delete(workspace_id, &filed_key(&group.group_type, &group.group_id))?;
            }
            task_group::remove_group(&self.database, workspace_id, id)?;
            let chats = members
                .iter()
                .filter_map(|row| text_column(row, "process_id").map(str::to_owned))
                .collect();
            Ok(Unfiled { chats, groups: held })
        })?
    }

    /// The groups filed in a folder, in the order they are stored.
    fn filed_groups(&self, workspace_id: &str) -> Result<Vec<ChatGroup>> {
        Ok(records(&self.filed, workspace_id)?
            .map(|record| ChatGroup {
                group_type: string(&record, "type"),
                group_id: string(&record, "groupId"),
                folder_id: Some(string(&record, "folderId")),
                pinned_at: None,
            })
            .collect())
    }

    /// The pinned groups, the last pinned first.
    pub fn pinned_groups(&self, workspace_id: &str) -> Result<Vec<ChatGroup>> {
        let mut pinned: Vec<ChatGroup> = records(&self.pins, workspace_id)?
            .map(|record| ChatGroup {
                group_type: string(&record, "type"),
                group_id: string(&record, "groupId"),
                pinned_at: Some(string(&record, "pinnedAt")),
                folder_id: None,
            })
            .collect();
        pinned.sort_by(|a, b| b.pinned_at.cmp(&a.pinned_at));
        Ok(pinned)
    }

    /// The pinned groups, then the ones that are only filed.
    pub fn groups(&self, workspace_id: &str) -> Result<Vec<ChatGroup>> {
        let mut groups = self.pinned_groups(workspace_id)?;
        let mut filed = self.filed_groups(workspace_id)?;
        filed.sort_by(|a, b| {
            locale_compare(
                &filed_key(&a.group_type, &a.group_id),
                &filed_key(&b.group_type, &b.group_id),
            )
        });
        for group in filed {
            let same = |other: &&mut ChatGroup| {
                other.group_type == group.group_type && other.group_id == group.group_id
            };
            match groups.iter_mut().find(same) {
                Some(pinned) => pinned.folder_id = group.folder_id,
                None => groups.push(group),
            }
        }
        Ok(groups)
    }

    fn group(&self, workspace_id: &str, group_type: &str, group_id: &str) -> Result<ChatGroup> {
        let groups = self.groups(workspace_id)?;
        let found =
            groups.into_iter().find(|g| g.group_type == group_type && g.group_id == group_id);
        Ok(found.unwrap_or_else(|| ChatGroup {
            group_type: group_type.to_owned(),
            group_id: group_id.to_owned(),
            ..Default::default()
        }))
    }

    /// Pins or unpins a group of any type.
    pub fn pin_group(
        &self,
        workspace_id: &str,
        group_type: &str,
        group_id: &str,
        pinned: bool,
        now_ms: i64,
    ) -> Result<ChatGroup> {
        let (group_type, group_id) = (pin_type(group_type)?, checked_group_id(group_id)?);
        let key = pin_key(group_type, group_id);
        if pinned {
            let record = Js::obj(vec![
                ("type", Js::str(group_type)),
                ("groupId", Js::str(group_id)),
                ("pinnedAt", Js::Str(iso(now_ms))),
            ]);
            self.pins.put(workspace_id, &key, &record.to_json(), now_ms)?;
        } else {
            self.pins.delete(workspace_id, &key)?;
        }
        self.group(workspace_id, group_type, group_id)
    }

    /// Files a group in a folder, or takes it out of its folder.
    pub fn file_group(
        &self,
        workspace_id: &str,
        group_type: &str,
        group_id: &str,
        folder_id: Option<&str>,
        now_ms: i64,
    ) -> Result<ChatGroup> {
        let group_type = js_trim(group_type);
        if !FILED_TYPES.contains(&group_type) {
            return invalid("invalid group type");
        }
        let group_id = checked_group_id(group_id)?;
        let key = filed_key(group_type, group_id);
        self.database.transaction_with(|| {
            if let Some(folder_id) = folder_id {
                self.check_target(workspace_id, folder_id)?;
                let record = Js::obj(vec![
                    ("type", Js::str(group_type)),
                    ("groupId", Js::str(group_id)),
                    ("folderId", Js::str(folder_id)),
                    ("updatedAt", Js::Str(iso(now_ms))),
                ]);
                self.filed.put(workspace_id, &key, &record.to_json(), now_ms)?;
            } else {
                self.filed.delete(workspace_id, &key)?;
            }
            self.group(workspace_id, group_type, group_id)
        })?
    }

    /// Gives what is already pinned new pin times, a millisecond apart, so the
    /// pinned section follows `items`. Nothing gets pinned by it.
    pub fn set_pin_order(
        &self,
        workspace_id: &str,
        items: &[PinItem],
        now_ms: i64,
    ) -> Result<PinOrder> {
        if items.is_empty() {
            return invalid("pin order must not be empty");
        }
        if items.len() > MAX_PIN_ORDER {
            return invalid(format!("pin order must hold at most {MAX_PIN_ORDER} items"));
        }
        let mut chats: Vec<(String, String)> = Vec::new();
        let mut groups: Vec<(String, String)> = Vec::new();
        for (item, at) in items.iter().zip((0..).map(|place| iso(now_ms - place))) {
            let (list, id) = match &item.group_type {
                Some(group_type) => {
                    (&mut groups, pin_key(pin_type(group_type)?, checked_group_id(&item.id)?))
                }
                None if js_trim(&item.id).is_empty() => return invalid("invalid chat id"),
                None => (&mut chats, item.id.clone()),
            };
            if list.iter().any(|(other, _)| *other == id) {
                return invalid("duplicate pin order item");
            }
            list.push((id, at));
        }
        self.database.transaction(|| {
            let pinned = process::set_pin_order(&self.database, workspace_id, &chats)?;
            chats.retain(|(id, _)| pinned.contains(id));
            for (key, at) in &groups {
                if let Some(pin) = self.pins.get(workspace_id, key)?.as_deref().and_then(Js::parse)
                {
                    let pin = pin.spread(vec![("pinnedAt", Js::str(at))]);
                    self.pins.put(workspace_id, key, &pin.to_json(), now_ms)?;
                }
            }
            Ok(())
        })?;
        Ok(PinOrder { chats, groups: self.pinned_groups(workspace_id)? })
    }

    /// Files a chat in a folder, or takes it out. A chat is in one folder.
    pub fn file_chat(
        &self,
        workspace_id: &str,
        process_id: &str,
        folder_id: Option<&str>,
        now: &str,
    ) -> Result<()> {
        self.database.transaction_with(|| {
            if let Some(folder_id) = folder_id {
                self.check_target(workspace_id, folder_id)?;
            }
            let current = self.folder_of(workspace_id, process_id)?;
            if current.as_deref() == folder_id {
                return Ok(());
            }
            if let Some(current) = &current {
                task_group::unlink_child(&self.database, workspace_id, current, process_id)?;
            }
            if let Some(folder_id) = folder_id {
                let link = ChildLink {
                    role: MEMBER.to_owned(),
                    process_id: Some(process_id.to_owned()),
                    linked_at: now.to_owned(),
                    ..Default::default()
                };
                task_group::link_child(&self.database, workspace_id, folder_id, &link)?;
            }
            Ok(())
        })?
    }

    /// The folder a chat is filed in.
    pub fn folder_of(&self, workspace_id: &str, process_id: &str) -> Result<Option<String>> {
        let row =
            task_group::find_membership(&self.database, workspace_id, process_id, Some(FOLDER))?;
        Ok(row.as_ref().and_then(|row| text_column(row, "group_id")).map(str::to_owned))
    }
}

fn records(documents: &Documents, workspace_id: &str) -> Result<impl Iterator<Item = Js>> {
    let rows = documents.list(workspace_id)?;
    Ok(rows.into_iter().filter_map(|(_, record)| Js::parse(&record)))
}
