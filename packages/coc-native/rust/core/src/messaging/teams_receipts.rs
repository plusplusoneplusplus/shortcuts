//! The Teams answer relay's records: a receipt for every request it took on,
//! the chat each channel thread continues, and the thread roots it found.
//!
//! One JSON file per record, named by the hash of the Teams ids it is about,
//! under the workspace that owns the chat. Every change is on disk before it
//! is in memory. A receipt is what keeps a redelivered message from running
//! twice and an answer from being posted twice, so records that contradict
//! each other are an error, never a choice.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;

use sha2::{Digest, Sha256};

use super::files::{self, count, filled, flag_or_absent, json, replace_file, strings, Saved};
use super::teams_delivery::Delivery;
use crate::canvas_extensions::hex;
use crate::forge_skills::node_fs::{exists, node_error, read_dir};
use crate::forge_skills::node_path::join;
use crate::preferences::Val;
use crate::providers::util::iso_from_millis;
use crate::repos::pr_review_state::date_parse;
use crate::storage_snapshot::layout::repo_data_path;

const RECEIPTS: &str = "teams-answer-relay";
const SELECTIONS: &str = "teams-thread-roots";
const ROOTS: &str = "teams-thread-discovery";

/// Unfinished receipts one workspace may hold.
const MAX_OPEN: usize = 5_000;
/// Delivered receipts kept per workspace, within [`RETENTION_MS`].
const MAX_DELIVERED: usize = 2_000;
const RETENTION_MS: f64 = 30.0 * 24.0 * 60.0 * 60.0 * 1_000.0;
/// Command ids remembered per thread.
const MAX_COMMANDS: usize = 500;
/// Sends Teams may refuse before an answer is given up.
const MAX_RETRIES: u64 = 5;
/// Longest context line kept with a receipt, in UTF-16 units.
pub(super) const MAX_CONTEXT: usize = 140;

const STATUSES: [&str; 7] =
    ["admitting", "awaiting", "retryable", "sending", "delivered", "ambiguous", "failed"];

/// One receipt and where it is saved.
pub struct Receipt {
    pub file: String,
    pub value: Val,
}

impl Receipt {
    pub(super) fn text(&self, key: &str) -> Option<&str> {
        self.value.get(key).and_then(Val::as_str)
    }

    fn is(&self, key: &str, value: &str) -> bool {
        self.text(key) == Some(value)
    }

    fn on(&self, team_id: &str, channel_id: &str) -> bool {
        self.is("teamId", team_id) && self.is("channelId", channel_id)
    }

    fn of(&self, workspace_id: &str, process_id: &str) -> bool {
        self.is("workspaceId", workspace_id) && self.is("processId", process_id)
    }

    /// Whether the request opened its thread.
    fn is_root(&self) -> bool {
        self.text("messageId") == self.text("rootId")
    }

    pub(super) fn released(&self) -> bool {
        self.value.get("releaseState").is_some()
    }

    fn admission_only(&self) -> bool {
        self.value.get("admissionOnly").is_some()
    }

    fn name(&self) -> String {
        record_name([
            self.text("teamId").unwrap_or_default(),
            self.text("channelId").unwrap_or_default(),
            self.text("messageId").unwrap_or_default(),
        ])
    }

    /// How the answer names its request.
    pub(super) fn label(&self) -> String {
        self.name()[..10].to_owned()
    }
}

/// The chat a thread's replies go to.
struct Selection {
    file: String,
    value: Val,
}

/// A request to take on. Without `request_id` it starts a chat.
pub struct Admission {
    pub workspace_id: String,
    pub team_id: String,
    pub channel_id: String,
    pub message_id: String,
    pub root_id: String,
    pub task_id: String,
    pub process_id: String,
    pub request_id: Option<String>,
    /// Only the request is recorded; its answer is not relayed.
    pub admission_only: bool,
    /// The chat it follows up has not started yet.
    pub pending: bool,
}

#[derive(Debug, PartialEq)]
pub enum Admitted {
    /// Taken on; the receipt's file.
    New(String),
    /// The message was taken on before, as this task.
    Duplicate(String),
}

/// What a thread's replies continue.
#[derive(Debug, PartialEq)]
pub struct ThreadChat {
    /// The chat was selected in the thread, not started by its first message.
    pub selected: bool,
    pub workspace_id: String,
    /// `None` when a repo is selected and no chat.
    pub process_id: Option<String>,
    /// The queued task that will start the chat.
    pub task_id: Option<String>,
    /// The thread's own binding was given up.
    pub released: bool,
    /// Every request to the chat was given up.
    pub chat_released: bool,
}

/// A queue task that ended.
pub struct EndedTask {
    pub id: String,
    pub workspace_id: Option<String>,
    pub process_id: Option<String>,
    pub request_id: Option<String>,
    pub status: String,
}

/// What giving up a receipt's binding takes.
#[derive(Debug, PartialEq)]
pub enum Release {
    Done,
    /// Other receipts still use the chat: only this one is given up.
    Shared,
    /// The chat itself is let go; `origin` is the task that started it.
    Last {
        origin: Option<String>,
    },
}

/// Every record of one CoC server.
pub struct TeamsReceipts {
    data_dir: String,
    /// In the order they were taken on.
    receipts: BTreeMap<u64, Receipt>,
    by_file: HashMap<String, u64>,
    added: u64,
    selections: HashMap<String, Selection>,
    roots: HashMap<String, Val>,
    pub(super) deliveries: HashMap<String, Delivery>,
}

/// The file name of the record about these Teams ids.
fn record_name(ids: [&str; 3]) -> String {
    let key = Val::Arr(ids.map(|id| Val::Str(id.into())).to_vec());
    hex(&Sha256::digest(json(&key).as_bytes())) + ".json"
}

fn is_record_name(name: &str) -> bool {
    name.strip_suffix(".json").is_some_and(|hash| hash.len() == 64 && is_lower_hex(hash))
}

fn is_lower_hex(text: &str) -> bool {
    text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// A Teams message id CoC accepts from a send.
pub fn is_message_id(id: &str) -> bool {
    (1..=256).contains(&id.len())
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b":_@.-".contains(&b))
}

fn is_terminal(status: &str) -> bool {
    matches!(status, "completed" | "failed" | "cancelled")
}

fn record_names(dir: &str) -> Result<Vec<String>, String> {
    if !exists(dir) {
        return Ok(Vec::new());
    }
    let entries = read_dir(dir).map_err(|e| node_error(&e, "scandir", Some(dir), None))?;
    Ok(entries.into_iter().map(|entry| entry.name).filter(|name| is_record_name(name)).collect())
}

fn read_record(file: &str, invalid: &str) -> Result<Val, String> {
    match files::read_json(file)? {
        Saved::Value(value @ Val::Obj(_)) => Ok(value),
        _ => Err(invalid.into()),
    }
}

fn str_of(text: &str) -> Val {
    Val::Str(text.into())
}

fn object<const N: usize>(entries: [(&str, Val); N]) -> Val {
    Val::Obj(entries.map(|(key, value)| (key.to_owned(), value)).to_vec())
}

/// The value's optional list of non-empty ids.
fn valid_ids(value: Option<&Val>, valid: impl Fn(&str) -> bool) -> bool {
    value.is_none() || strings(value).is_some_and(|ids| ids.into_iter().all(valid))
}

/// `value`'s command ids and `id`, newest last.
fn with_command(value: Option<&Val>, id: Option<&str>) -> Val {
    let saved = value.and_then(|v| strings(v.get("commandIds"))).unwrap_or_default();
    let mut seen = HashSet::new();
    let ids: Vec<&str> = saved.into_iter().chain(id).filter(|id| seen.insert(*id)).collect();
    let newest = ids.len().saturating_sub(MAX_COMMANDS);
    Val::Arr(ids[newest..].iter().map(|id| str_of(id)).collect())
}

fn has_command(value: Option<&Val>, id: &str) -> bool {
    value.and_then(|v| strings(v.get("commandIds"))).is_some_and(|ids| ids.contains(&id))
}

fn read_receipt(file: &str) -> Result<Option<Val>, String> {
    const INVALID: &str = "Invalid Teams answer binding";
    if !exists(file) {
        return Ok(None);
    }
    let row = read_record(file, INVALID)?;
    if valid_receipt(&row) {
        Ok(Some(row))
    } else {
        Err(INVALID.into())
    }
}

fn valid_receipt(row: &Val) -> bool {
    const REQUIRED: [&str; 8] = [
        "workspaceId",
        "teamId",
        "channelId",
        "messageId",
        "rootId",
        "taskId",
        "processId",
        "createdAt",
    ];
    let optional = |key: &str, valid: &dyn Fn(&str) -> bool| {
        row.get(key).is_none_or(|value| value.as_str().is_some_and(valid))
    };
    let date = |text: &str| !date_parse(text).is_nan();
    let not_empty = |text: &str| !text.is_empty();
    let context = |text: &str| text.encode_utf16().count() <= MAX_CONTEXT;
    let parts = count(row.get("partCount"));
    let next = row.get("nextPart");

    row.get("version") == Some(&Val::Num(1.0))
        && row.get("status").and_then(Val::as_str).is_some_and(|s| STATUSES.contains(&s))
        && REQUIRED.iter().all(|key| filled(row.get(key)))
        && optional("createdAt", &date)
        && optional("requestId", &|id| {
            id.len() == 36 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
        })
        && flag_or_absent(row.get("admissionOnly"))
        && optional("releaseState", &|state| matches!(state, "releasing" | "released"))
        && optional("selectedWorkspaceId", &not_empty)
        && (row.get("selectedProcessId") == Some(&Val::Null)
            || optional("selectedProcessId", &not_empty))
        && optional("selectedTaskId", &not_empty)
        && valid_ids(row.get("commandIds"), not_empty)
        && optional("answerHash", &|hash| hash.len() == 64 && is_lower_hex(hash))
        && optional("attribution", &|kind| kind == "compact")
        && optional("answerContext", &context)
        && optional("sourceContext", &context)
        && matches!(row.get("continuationNoticeSent"), None | Some(Val::Bool(_)))
        && optional("acceptedMessageId", &is_message_id)
        && valid_ids(row.get("sentMessageIds"), is_message_id)
        && optional("lastReplyAt", &date)
        && valid_ids(row.get("lastReplyIds"), is_message_id)
        && (row.get("partCount").is_none() || parts.is_some_and(|n| n >= 1))
        && (next.is_none() || count(next).is_some_and(|n| parts.is_some_and(|total| n <= total)))
        && (row.get("retryCount").is_none()
            || count(row.get("retryCount")).is_some_and(|n| n <= MAX_RETRIES))
        && optional("terminalStatus", &is_terminal)
        && optional("nextAttemptAt", &date)
}

/// `updatedAt` as a time; without one, the oldest.
fn updated(value: &Val) -> f64 {
    let at = date_parse(value.get("updatedAt").and_then(Val::as_str).unwrap_or_default());
    if at.is_nan() {
        0.0
    } else {
        at
    }
}

fn read_selection(file: &str, name: &str, workspace_id: &str) -> Result<Val, String> {
    const INVALID: &str = "Invalid Teams thread root";
    let row = read_record(file, INVALID)?;
    let text = |key: &str| row.get(key).and_then(Val::as_str);
    let ids = ["teamId", "channelId", "rootId"].map(|key| text(key).unwrap_or_default());
    let valid = row.get("version") == Some(&Val::Num(1.0))
        && ids.iter().all(|id| !id.is_empty())
        && !workspace_id.is_empty()
        && text("workspaceId") == Some(workspace_id)
        && (row.get("processId") == Some(&Val::Null) || filled(row.get("processId")))
        && (row.get("taskId").is_none() || filled(row.get("taskId")))
        && row
            .get("updatedAt")
            .is_none_or(|at| at.as_str().is_some_and(|at| !date_parse(at).is_nan()))
        && valid_ids(row.get("commandIds"), |id| !id.is_empty())
        && record_name(ids) == name;
    if !valid {
        return Err(INVALID.into());
    }
    const KEYS: [&str; 9] = [
        "version",
        "teamId",
        "channelId",
        "rootId",
        "workspaceId",
        "processId",
        "taskId",
        "commandIds",
        "updatedAt",
    ];
    let known = |key: &&str| Some(((*key).to_owned(), row.get(key)?.clone()));
    Ok(Val::Obj(KEYS.iter().filter_map(known).collect()))
}

fn read_root(file: &str, name: &str) -> Result<Val, String> {
    const INVALID: &str = "Invalid Teams root identity";
    let row = read_record(file, "Invalid Teams root")?;
    let id = |key: &str| row.get(key).and_then(Val::as_str).ok_or(INVALID);
    let (team, channel, root) = (id("teamId")?, id("channelId")?, id("rootId")?);
    if !valid_ids(row.get("commandIds"), |id| !id.is_empty())
        || record_name([team, channel, root]) != name
    {
        return Err(INVALID.into());
    }
    let mut value = object([
        ("teamId", str_of(team)),
        ("channelId", str_of(channel)),
        ("rootId", str_of(root)),
    ]);
    if let Some(ids) = row.get("commandIds") {
        value.set("commandIds", ids.clone());
    }
    Ok(value)
}

impl TeamsReceipts {
    pub fn new(data_dir: &str) -> Self {
        Self {
            data_dir: data_dir.into(),
            receipts: BTreeMap::new(),
            by_file: HashMap::new(),
            added: 0,
            selections: HashMap::new(),
            roots: HashMap::new(),
            deliveries: HashMap::new(),
        }
    }

    /// Reads every saved record. `workspace_ids` are the registered
    /// workspaces; thread selections of removed ones are read too, so their
    /// threads don't fall back to an older chat.
    pub fn load(&mut self, workspace_ids: &[String], now: f64) -> Result<(), String> {
        let roots = join(&[&self.data_dir, ROOTS]);
        for name in record_names(&roots)? {
            let value = read_root(&join(&[&roots, &name]), &name)?;
            self.roots.insert(name, value);
        }
        let repos = join(&[&self.data_dir, "repos"]);
        let mut scopes = workspace_ids.to_vec();
        if exists(&repos) {
            let entries =
                read_dir(&repos).map_err(|e| node_error(&e, "scandir", Some(&repos), None))?;
            scopes.extend(entries.into_iter().filter(|entry| entry.is_dir).map(|entry| entry.name));
        }
        let mut seen = HashSet::new();
        for workspace_id in scopes.iter().filter(|id| seen.insert(id.as_str())) {
            let dir = repo_data_path(&self.data_dir, workspace_id, SELECTIONS);
            for name in record_names(&dir)? {
                let file = join(&[&dir, &name]);
                let value = read_selection(&file, &name, workspace_id)?;
                let newer =
                    self.selections.get(&name).is_none_or(|s| updated(&s.value) < updated(&value));
                if newer {
                    self.selections.insert(name, Selection { file, value });
                }
            }
        }
        let mut names = HashSet::new();
        for workspace_id in workspace_ids {
            let dir = repo_data_path(&self.data_dir, workspace_id, RECEIPTS);
            for name in record_names(&dir)? {
                let file = join(&[&dir, &name]);
                let Some(value) = read_receipt(&file)? else { continue };
                let receipt = Receipt { file, value };
                if !receipt.is("workspaceId", workspace_id) || receipt.name() != name {
                    return Err("Teams answer binding identity mismatch".into());
                }
                if !names.insert(name) {
                    return Err(
                        "Conflicting Teams workspace bindings require reconciliation".into()
                    );
                }
                self.put(receipt);
            }
        }
        self.compact(now);
        Ok(())
    }

    fn put(&mut self, receipt: Receipt) {
        let id = *self.by_file.entry(receipt.file.clone()).or_insert_with(|| {
            self.added += 1;
            self.added
        });
        self.receipts.insert(id, receipt);
    }

    pub fn get(&self, file: &str) -> Option<&Receipt> {
        self.receipts.get(self.by_file.get(file)?)
    }

    fn all(&self) -> impl Iterator<Item = &Receipt> {
        self.receipts.values()
    }

    fn message(&self, team_id: &str, channel_id: &str, message_id: &str) -> Option<&Receipt> {
        self.all().find(|r| r.on(team_id, channel_id) && r.is("messageId", message_id))
    }

    /// The receipt of the request that opened the thread.
    fn root(&self, team_id: &str, channel_id: &str, root_id: &str) -> Option<&Receipt> {
        self.all().find(|r| r.on(team_id, channel_id) && r.is_root() && r.is("messageId", root_id))
    }

    fn selection(&self, team_id: &str, channel_id: &str, root_id: &str) -> Option<&Val> {
        self.selections.get(&record_name([team_id, channel_id, root_id])).map(|s| &s.value)
    }

    /// Saves `status` and `patch` on a receipt.
    pub fn update(
        &mut self,
        file: &str,
        status: &str,
        patch: Vec<(String, Val)>,
    ) -> Result<(), String> {
        let receipt = self.get(file).ok_or("Teams answer binding missing")?;
        let mut value = receipt.value.clone();
        value.set("status", str_of(status));
        for (key, field) in patch {
            value.set(&key, field);
        }
        replace_file(file, &json(&value))?;
        self.put(Receipt { file: file.into(), value });
        Ok(())
    }

    /// Saves `patch` on a receipt, leaving its status.
    fn patch(&mut self, file: &str, patch: Vec<(String, Val)>) -> Result<(), String> {
        let status = self.get(file).and_then(|r| r.text("status")).unwrap_or_default().to_owned();
        self.update(file, &status, patch)
    }

    // ── Threads ─────────────────────────────────────────────────────────────

    /// The threads of a channel whose replies CoC reads.
    pub fn thread_roots(&self, team_id: &str, channel_id: &str) -> Vec<String> {
        let on = |value: &&Val| {
            value.get("teamId").and_then(Val::as_str) == Some(team_id)
                && value.get("channelId").and_then(Val::as_str) == Some(channel_id)
        };
        let requests = self.all().filter(|r| !r.released() && r.is_root()).map(|r| &r.value);
        let selected = self.selections.values().map(|s| &s.value);
        let mut roots: Vec<String> = requests
            .chain(selected)
            .chain(self.roots.values())
            .filter(on)
            .filter_map(|value| value.get("rootId")?.as_str().map(str::to_owned))
            .collect();
        roots.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        roots.dedup();
        roots
    }

    /// Remembers a post whose replies may be requests.
    pub fn found_root(
        &mut self,
        team_id: &str,
        channel_id: &str,
        root_id: &str,
    ) -> Result<(), String> {
        let name = record_name([team_id, channel_id, root_id]);
        if self.roots.contains_key(&name) {
            return Ok(());
        }
        let value = object([
            ("teamId", str_of(team_id)),
            ("channelId", str_of(channel_id)),
            ("rootId", str_of(root_id)),
        ]);
        self.save_root(name, value)
    }

    fn save_root(&mut self, name: String, value: Val) -> Result<(), String> {
        replace_file(&join(&[&self.data_dir, ROOTS, &name]), &json(&value))?;
        self.roots.insert(name, value);
        Ok(())
    }

    /// What replies in the thread continue: the chat selected in it, else the
    /// one its first message started.
    pub fn thread(&self, team_id: &str, channel_id: &str, root_id: &str) -> Option<ThreadChat> {
        let root = self.root(team_id, channel_id, root_id);
        let selected = self.selection(team_id, channel_id, root_id);
        let of_root = |key: &str| root.and_then(|r| r.text(key));
        let of_selected = |key: &str| selected.and_then(|s| s.get(key)).and_then(Val::as_str);
        let workspace_id = of_selected("workspaceId")
            .or_else(|| of_root("selectedWorkspaceId"))
            .or_else(|| of_root("workspaceId"))?;
        let (process_id, task_id) = if selected.is_some() {
            (of_selected("processId"), of_selected("taskId"))
        } else if root.is_some_and(|r| r.value.get("selectedProcessId") == Some(&Val::Null)) {
            (None, None)
        } else {
            (
                of_root("selectedProcessId").or_else(|| of_root("processId")),
                of_root("selectedTaskId").or_else(|| of_root("taskId")),
            )
        };
        let released = root.is_some_and(|r| {
            r.released() && (selected.is_none() || of_selected("processId") == r.text("processId"))
        });
        let mut requests =
            self.all().filter(|r| process_id.is_some_and(|id| r.of(workspace_id, id))).peekable();
        let chat_released = requests.peek().is_some() && requests.all(Receipt::released);
        Some(ThreadChat {
            selected: selected.is_some(),
            workspace_id: workspace_id.into(),
            process_id: process_id.map(str::to_owned),
            task_id: task_id.map(str::to_owned),
            released,
            chat_released,
        })
    }

    /// Selects what the thread's replies continue. `command_id` is the
    /// message that asked for it.
    pub fn select(
        &mut self,
        [team_id, channel_id, root_id]: [&str; 3],
        chat: &ThreadChat,
        command_id: Option<&str>,
        now: f64,
    ) -> Result<(), String> {
        let name = record_name([team_id, channel_id, root_id]);
        let saved = self.selections.get(&name);
        let file = repo_data_path(&self.data_dir, &chat.workspace_id, &join(&[SELECTIONS, &name]));
        let mut value = object([
            ("version", Val::Num(1.0)),
            ("teamId", str_of(team_id)),
            ("channelId", str_of(channel_id)),
            ("rootId", str_of(root_id)),
            ("workspaceId", str_of(&chat.workspace_id)),
            ("processId", chat.process_id.as_deref().map_or(Val::Null, str_of)),
        ]);
        if let Some(task_id) = &chat.task_id {
            value.set("taskId", str_of(task_id));
        }
        value.set("updatedAt", Val::Str(iso_from_millis(now as i64)));
        if command_id.is_some() || saved.is_some_and(|s| s.value.get("commandIds").is_some()) {
            value.set("commandIds", with_command(saved.map(|s| &s.value), command_id));
        }
        replace_file(&file, &json(&value))?;
        if let Some(old) = saved.map(|s| s.file.clone()).filter(|old| *old != file) {
            fs::remove_file(&old).map_err(|e| node_error(&e, "unlink", Some(&old), None))?;
        }
        self.selections.insert(name, Selection { file, value });
        Ok(())
    }

    /// Whether the message was handled as a command in its thread.
    pub fn has_command(&self, [team_id, channel_id, root_id]: [&str; 3], message_id: &str) -> bool {
        let found = self.roots.get(&record_name([team_id, channel_id, root_id]));
        has_command(self.root(team_id, channel_id, root_id).map(|r| &r.value), message_id)
            || has_command(self.selection(team_id, channel_id, root_id), message_id)
            || has_command(found, message_id)
    }

    /// Remembers a handled command with whatever records its thread.
    pub fn record_command(
        &mut self,
        ids @ [team_id, channel_id, root_id]: [&str; 3],
        message_id: &str,
    ) -> Result<(), String> {
        let name = record_name(ids);
        if let Some(selection) = self.selections.get_mut(&name) {
            let mut value = selection.value.clone();
            value.set("commandIds", with_command(Some(&value), Some(message_id)));
            replace_file(&selection.file, &json(&value))?;
            selection.value = value;
            return Ok(());
        }
        if let Some(root) = self.root(team_id, channel_id, root_id) {
            let ids = with_command(Some(&root.value), Some(message_id));
            let file = root.file.clone();
            return self.patch(&file, vec![("commandIds".into(), ids)]);
        }
        let commands = with_command(self.roots.get(&name), Some(message_id));
        let value = object([
            ("teamId", str_of(team_id)),
            ("channelId", str_of(channel_id)),
            ("rootId", str_of(root_id)),
            ("commandIds", commands),
        ]);
        self.save_root(name, value)
    }

    /// Whether the thread's replies now go to another chat than the receipt's.
    pub(super) fn switched(&self, receipt: &Receipt) -> bool {
        let ids =
            ["teamId", "channelId", "rootId"].map(|key| receipt.text(key).unwrap_or_default());
        let [team_id, channel_id, root_id] = ids;
        self.thread(team_id, channel_id, root_id).is_some_and(|chat| {
            Some(chat.workspace_id.as_str()) != receipt.text("workspaceId")
                || chat.process_id.as_deref() != receipt.text("processId")
        })
    }

    // ── Messages ────────────────────────────────────────────────────────────

    /// Whether the message has a receipt; with `admitted_only`, one that
    /// counts even while answers are off.
    pub fn has_message(&self, ids: [&str; 3], admitted_only: bool) -> bool {
        let [team_id, channel_id, message_id] = ids;
        self.all().any(|r| {
            r.on(team_id, channel_id)
                && r.is("messageId", message_id)
                && (!admitted_only || r.admission_only() || r.released())
        })
    }

    /// The task a message was taken on as.
    pub fn task_of(&self, [team_id, channel_id, message_id]: [&str; 3]) -> Option<&str> {
        self.message(team_id, channel_id, message_id)?.text("taskId")
    }

    /// Whether a reply in the thread is one CoC posted.
    pub fn is_own_reply(
        &self,
        [team_id, channel_id, root_id]: [&str; 3],
        message_id: &str,
        text: &str,
    ) -> bool {
        self.all().any(|r| {
            r.on(team_id, channel_id)
                && r.is("rootId", root_id)
                && (strings(r.value.get("sentMessageIds"))
                    .is_some_and(|ids| ids.contains(&message_id))
                    || (filled(r.value.get("answerHash")) && is_answer_part(text, &r.label())))
        })
    }

    /// Whether a reply created at `at` was already read in its thread.
    pub fn has_seen(
        &self,
        [team_id, channel_id, root_id]: [&str; 3],
        message_id: &str,
        at: f64,
    ) -> bool {
        let Some(root) = self.root(team_id, channel_id, root_id) else { return false };
        let Some(last) = root.text("lastReplyAt").map(date_parse) else { return false };
        at < last
            || (at == last
                && strings(root.value.get("lastReplyIds"))
                    .is_some_and(|ids| ids.contains(&message_id)))
    }

    /// Remembers the newest reply read in a thread; `at` is when it was created.
    pub fn record_seen(
        &mut self,
        [team_id, channel_id, root_id]: [&str; 3],
        message_id: &str,
        at: f64,
    ) -> Result<(), String> {
        let Some(root) = self.root(team_id, channel_id, root_id) else { return Ok(()) };
        let last = root.text("lastReplyAt").map_or(f64::NEG_INFINITY, date_parse);
        let mut ids = strings(root.value.get("lastReplyIds")).unwrap_or_default();
        if at < last || (at == last && ids.contains(&message_id)) {
            return Ok(());
        }
        if at != last {
            ids.clear();
        }
        ids.push(message_id);
        let ids = Val::Arr(ids.into_iter().map(str_of).collect());
        let file = root.file.clone();
        self.patch(
            &file,
            vec![
                ("lastReplyAt".into(), Val::Str(iso_from_millis(at as i64))),
                ("lastReplyIds".into(), ids),
            ],
        )
    }

    /// Remembers a message CoC posted in a thread.
    pub fn record_sent(
        &mut self,
        [team_id, channel_id, root_id]: [&str; 3],
        message_id: &str,
    ) -> Result<(), String> {
        if !is_message_id(message_id) {
            return Ok(());
        }
        let Some(root) = self.root(team_id, channel_id, root_id) else { return Ok(()) };
        let mut ids = strings(root.value.get("sentMessageIds")).unwrap_or_default();
        if ids.contains(&message_id) {
            return Ok(());
        }
        ids.push(message_id);
        let ids = Val::Arr(ids.into_iter().map(str_of).collect());
        let file = root.file.clone();
        self.patch(&file, vec![("sentMessageIds".into(), ids)])
    }

    // ── Admission ───────────────────────────────────────────────────────────

    /// Takes on a request, or finds that its message was taken on before.
    pub fn admit(&mut self, request: &Admission, now: f64) -> Result<Admitted, String> {
        let ids = [&request.team_id, &request.channel_id, &request.message_id].map(String::as_str);
        let file = repo_data_path(
            &self.data_dir,
            &request.workspace_id,
            &join(&[RECEIPTS, &record_name(ids)]),
        );
        let [team_id, channel_id, message_id] = ids;
        let saved;
        let mut prior = self.message(team_id, channel_id, message_id);
        if prior.is_none() && request.request_id.is_none() {
            // A receipt from before this server started may not be loaded yet.
            saved = read_receipt(&file)?.map(|value| Receipt { file: file.clone(), value });
            prior = saved.as_ref();
            if prior.is_some_and(|r| !r.on(team_id, channel_id) || !r.is("messageId", message_id)) {
                return Err("Teams answer binding identity mismatch".into());
            }
        }
        if let Some(prior) = prior {
            if request.request_id.is_some()
                && (!prior.of(&request.workspace_id, &request.process_id)
                    || (request.pending && prior.text("requestId").is_none()))
            {
                return Err("Teams follow-up binding identity mismatch".into());
            }
            return Ok(Admitted::Duplicate(prior.text("taskId").unwrap_or_default().into()));
        }
        let open = |r: &&Receipt| {
            r.is("workspaceId", &request.workspace_id)
                && !r.released()
                && !r.is("status", "delivered")
        };
        if self.all().filter(open).count() >= MAX_OPEN {
            return Err("Teams answer relay capacity reached".into());
        }
        let mut value = object([
            ("version", Val::Num(1.0)),
            ("workspaceId", str_of(&request.workspace_id)),
            ("teamId", str_of(team_id)),
            ("channelId", str_of(channel_id)),
            ("messageId", str_of(message_id)),
            ("rootId", str_of(&request.root_id)),
            ("taskId", str_of(&request.task_id)),
            ("processId", str_of(&request.process_id)),
        ]);
        if let Some(request_id) = &request.request_id {
            value.set("requestId", str_of(request_id));
        }
        value.set("status", str_of("admitting"));
        if request.admission_only {
            value.set("admissionOnly", Val::Bool(true));
        }
        value.set("createdAt", Val::Str(iso_from_millis(now as i64)));
        replace_file(&file, &json(&value))?;
        self.put(Receipt { file: file.clone(), value });
        Ok(Admitted::New(file))
    }

    /// Forgets a request that was refused, so the message may be retried.
    pub fn discard(&mut self, file: &str) -> Result<(), String> {
        fs::remove_file(file).map_err(|e| node_error(&e, "unlink", Some(file), None))?;
        self.forget(file);
        Ok(())
    }

    fn forget(&mut self, file: &str) {
        if let Some(id) = self.by_file.remove(file) {
            self.receipts.remove(&id);
        }
    }

    /// Marks a task's requests as accepted by the queue.
    pub fn acknowledge_task(&mut self, task_id: &str) -> Result<(), String> {
        let files: Vec<String> = self
            .all()
            .filter(|r| r.is("taskId", task_id) && r.is("status", "admitting"))
            .map(|r| r.file.clone())
            .collect();
        files.iter().try_for_each(|file| self.update(file, "awaiting", Vec::new()))
    }

    /// Marks a message's request as accepted; returns its tasks.
    pub fn acknowledge_message(
        &mut self,
        [team_id, channel_id, message_id]: [&str; 3],
    ) -> Result<Vec<String>, String> {
        let requests: Vec<(String, String)> = self
            .all()
            .filter(|r| {
                r.on(team_id, channel_id)
                    && r.is("messageId", message_id)
                    && r.is("status", "admitting")
            })
            .map(|r| (r.file.clone(), r.text("taskId").unwrap_or_default().to_owned()))
            .collect();
        for (file, _) in &requests {
            self.update(file, "awaiting", Vec::new())?;
        }
        Ok(requests.into_iter().map(|(_, task_id)| task_id).collect())
    }

    /// Receipts a stopped server left while it was taking on a request or
    /// sending an answer.
    pub fn unsettled(&self) -> Vec<&Receipt> {
        self.all()
            .filter(|r| !r.released() && matches!(r.text("status"), Some("admitting" | "sending")))
            .collect()
    }

    /// The receipt of the request that starts this chat, named by task or process.
    pub fn starting(&self, team_id: &str, channel_id: &str, id: &str) -> Option<&Receipt> {
        self.all().find(|r| {
            r.text("requestId").is_none()
                && (r.is("taskId", id) || r.is("processId", id))
                && r.on(team_id, channel_id)
        })
    }

    /// The receipt an `ask_user` question of this turn is asked under.
    pub fn asking(&self, process_id: &str, request_id: &str) -> Option<&Receipt> {
        self.all().find(|r| {
            !r.released()
                && !r.admission_only()
                && r.is("processId", process_id)
                && r.text("requestId").or_else(|| r.text("taskId")) == Some(request_id)
        })
    }

    // ── Answers ─────────────────────────────────────────────────────────────

    /// Saves how a task ended on the receipts it answers.
    pub fn task_ended(&mut self, task: &EndedTask) -> Result<(), String> {
        if !is_terminal(&task.status) {
            return Ok(());
        }
        let answers = |r: &&Receipt| {
            r.text("workspaceId") == task.workspace_id.as_deref()
                && match &task.request_id {
                    Some(id) => {
                        r.is("requestId", id) && r.text("processId") == task.process_id.as_deref()
                    }
                    None => {
                        r.text("requestId").is_none()
                            && r.is("taskId", &task.id)
                            && task
                                .process_id
                                .as_deref()
                                .is_none_or(|id| id.is_empty() || r.is("processId", id))
                    }
                }
        };
        let rows: Vec<(String, bool)> =
            self.all().filter(answers).map(|r| (r.file.clone(), r.admission_only())).collect();
        for (file, admission_only) in rows {
            let mut patch = Vec::new();
            if task.request_id.is_some() {
                patch.push(("taskId".into(), str_of(&task.id)));
            }
            patch.push(("terminalStatus".into(), str_of(&task.status)));
            if admission_only {
                self.update(&file, "delivered", patch)?;
            } else {
                self.patch(&file, patch)?;
            }
        }
        Ok(())
    }

    /// The next receipt after `cursor` whose answer may be sent now, for
    /// `task_id` or any task.
    pub fn next_due(
        &self,
        cursor: u64,
        task_id: Option<&str>,
        now: f64,
    ) -> Option<(u64, &Receipt)> {
        self.receipts
            .range(cursor + 1..)
            .find(|(_, r)| {
                task_id.is_none_or(|id| r.is("taskId", id))
                    && !r.released()
                    && !r.admission_only()
                    && matches!(r.text("status"), Some("awaiting" | "retryable"))
                    && r.text("nextAttemptAt").is_none_or(|at| date_parse(at) <= now)
            })
            .map(|(id, receipt)| (*id, receipt))
    }

    /// The tasks of a chat's requests.
    pub fn tasks_of(&self, process_id: &str) -> Vec<String> {
        let mut seen = HashSet::new();
        self.all()
            .filter(|r| r.is("processId", process_id))
            .filter_map(|r| r.text("taskId"))
            .filter(|id| seen.insert(*id))
            .map(str::to_owned)
            .collect()
    }

    /// Teams refused a send. Returns whether it is tried again, after a delay
    /// that doubles and is at least the one Teams asked for.
    pub fn refused(
        &mut self,
        file: &str,
        retry_after_ms: Option<f64>,
        now: f64,
    ) -> Result<bool, String> {
        let retries =
            self.get(file).and_then(|r| count(r.value.get("retryCount"))).unwrap_or(0) + 1;
        let mut patch = vec![("retryCount".to_owned(), Val::Num(retries as f64))];
        let again = retries < MAX_RETRIES;
        if again {
            let backoff = (1_000.0 * f64::from(1_u32 << (retries - 1))).min(60_000.0);
            let asked = retry_after_ms.filter(|ms| ms.is_finite()).unwrap_or(0.0);
            let delay = backoff.max(asked.min(2_147_483_647.0));
            patch.push(("nextAttemptAt".into(), Val::Str(iso_from_millis((now + delay) as i64))));
        }
        self.update(file, if again { "retryable" } else { "failed" }, patch)?;
        Ok(again)
    }

    /// When the next refused send is due.
    pub fn next_retry(&self) -> Option<f64> {
        self.all()
            .filter(|r| r.is("status", "retryable"))
            .filter_map(|r| r.text("nextAttemptAt").map(date_parse))
            .reduce(f64::min)
    }

    /// Deletes delivered follow-up receipts that are old or over the limit.
    /// A chat's first receipt, and every one of a chat with none left, stays.
    pub fn compact(&mut self, now: f64) {
        let owner = |r: &Receipt| {
            ["workspaceId", "processId"].map(|key| r.text(key).unwrap_or_default().to_owned())
        };
        let keeps_chat = |r: &Receipt| r.text("requestId").is_none() || r.is_root();
        let owned: HashSet<[String; 2]> =
            self.all().filter(|r| !r.released() && keeps_chat(r)).map(owner).collect();
        let created = |r: &Receipt| date_parse(r.text("createdAt").unwrap_or_default());
        let mut delivered: Vec<(f64, &Receipt)> =
            self.all().filter(|r| r.is("status", "delivered")).map(|r| (created(r), r)).collect();
        delivered.sort_by(|a, b| b.0.total_cmp(&a.0));
        let mut counts: HashMap<&str, usize> = HashMap::new();
        let mut old = Vec::new();
        for (at, receipt) in delivered {
            let count = counts.entry(receipt.text("workspaceId").unwrap_or_default()).or_default();
            *count += 1;
            if !receipt.released()
                && !keeps_chat(receipt)
                && owned.contains(&owner(receipt))
                && (at < now - RETENTION_MS || *count > MAX_DELIVERED)
            {
                old.push(receipt.file.clone());
            }
        }
        for file in old {
            // One that can't be deleted now is found again next time.
            if fs::remove_file(&file).is_ok() {
                self.forget(&file);
            }
        }
    }

    // ── Release ─────────────────────────────────────────────────────────────

    /// The file of a message's receipt.
    pub fn file_of(&self, workspace_id: &str, ids: [&str; 3]) -> Option<&str> {
        let name = join(&[RECEIPTS, &record_name(ids)]);
        self.get(&repo_data_path(&self.data_dir, workspace_id, &name)).map(|r| r.file.as_str())
    }

    /// Whether giving up the chat's binding has started and not finished.
    pub fn releasing(&self, workspace_id: &str, process_id: &str) -> bool {
        self.all().any(|r| r.of(workspace_id, process_id) && r.is("releaseState", "releasing"))
    }

    /// One unfinished release per chat.
    pub fn unreleased(&self) -> Vec<&Receipt> {
        let mut seen = HashSet::new();
        self.all()
            .filter(|r| r.is("releaseState", "releasing"))
            .filter(|r| seen.insert((r.text("workspaceId"), r.text("processId"))))
            .collect()
    }

    /// What giving up this receipt's binding takes now.
    pub fn release(&self, file: &str) -> Option<Release> {
        let receipt = self.get(file)?;
        if receipt.is("releaseState", "released") {
            return Some(Release::Done);
        }
        let (workspace_id, process_id) = (receipt.text("workspaceId")?, receipt.text("processId")?);
        let chat = || self.all().filter(|r| r.of(workspace_id, process_id));
        if chat().any(|r| r.file != file && !r.released()) {
            return Some(Release::Shared);
        }
        let started = |r: &Receipt| {
            r.text("taskId")
                .filter(|id| process_id.strip_prefix("queue_") == Some(id))
                .map(str::to_owned)
        };
        Some(Release::Last { origin: chat().find_map(started) })
    }

    pub fn set_release(&mut self, file: &str, state: &str) -> Result<(), String> {
        self.patch(file, vec![("releaseState".into(), str_of(state))])
    }
}

/// Whether `text` is headed as a part of the answer labeled `label`.
fn is_answer_part(text: &str, label: &str) -> bool {
    use super::js::{units, Re};
    let marker = format!(
        r"(?:^|>)(?:CoC \u00b7 |AI: )?Request {label} \u00b7 Part [1-9]\d*/[1-9]\d*(?:<|\s|$)"
    );
    Re::new(&marker, "").test(&units(text))
}
