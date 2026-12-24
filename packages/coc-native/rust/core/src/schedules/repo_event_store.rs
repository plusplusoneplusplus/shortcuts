//! What coc's repo-event poller keeps across restarts, in the shared
//! `documents` table (`RepoEventStore` in TypeScript before the port):
//!
//! - `repo-event-cursors`: per workspace and `owner/repo:kind`, the list's
//!   ETag, when watching started, when it was last read, and item snapshots.
//! - `repo-event-receipts`: one per (schedule, event) that started a run, so
//!   a restart never fires the same event twice. Kept 7 days.
//! - `repo-event-skips`: events that matched a schedule's event kind but
//!   started no run, with the reason. Kept 7 days, newest 200 per schedule.
//! - `repo-event-item-chats`: for `one-per-item` schedules, the chat each PR
//!   or issue uses. Kept 30 days after its last run.
//!
//! Records cross as JSON text and are stored as `JSON.stringify` writes them,
//! key order kept. The caller passes `now` (ms) to every write.

use crate::sqlite::{self, Database};
use crate::store::documents::Documents;
use crate::transcripts::json::Json;

use super::set_key;

/// Receipts and skips are kept this long (ms).
pub const REPO_EVENT_RETENTION_MS: i64 = 7 * 24 * 60 * 60 * 1000;
/// Item chats are kept this long after their last run (ms).
pub const ITEM_CHAT_RETENTION_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const MAX_SKIPS_PER_SCHEDULE: usize = 200;

const CURSORS: &str = "repo-event-cursors";
const RECEIPTS: &str = "repo-event-receipts";
const SKIPS: &str = "repo-event-skips";
const ITEM_CHATS: &str = "repo-event-item-chats";

/// A failed store operation.
#[derive(Debug)]
pub enum RepoEventStoreError {
    Sqlite(sqlite::Error),
    /// A record that is not valid JSON (`JSON.parse` would throw).
    InvalidJson(String),
}

impl std::fmt::Display for RepoEventStoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Sqlite(error) => error.fmt(f),
            Self::InvalidJson(what) => write!(f, "{what} is not valid JSON"),
        }
    }
}

impl std::error::Error for RepoEventStoreError {}

impl From<sqlite::Error> for RepoEventStoreError {
    fn from(error: sqlite::Error) -> Self {
        Self::Sqlite(error)
    }
}

pub type StoreResult<T> = Result<T, RepoEventStoreError>;

fn parse(json: &str, what: &str) -> StoreResult<Json> {
    Json::parse(json).ok_or_else(|| RepoEventStoreError::InvalidJson(what.to_owned()))
}

/// The repo-event poller's records on one shared database.
pub struct RepoEventStore {
    cursors: Documents,
    receipts: Documents,
    skips: Documents,
    item_chats: Documents,
    skip_seq: u64,
}

impl RepoEventStore {
    /// Creates the `documents` table when it is missing.
    pub fn new(database: Database) -> StoreResult<Self> {
        let cursors = Documents::new(database, CURSORS)?;
        Ok(Self {
            receipts: cursors.collection(RECEIPTS),
            skips: cursors.collection(SKIPS),
            item_chats: cursors.collection(ITEM_CHATS),
            cursors,
            skip_seq: 0,
        })
    }

    /// The stored cursor's JSON text.
    pub fn get_cursor(&self, workspace_id: &str, key: &str) -> StoreResult<Option<String>> {
        Ok(self.cursors.get(workspace_id, key)?)
    }

    pub fn put_cursor(
        &self,
        workspace_id: &str,
        key: &str,
        cursor: &Json,
        now_ms: i64,
    ) -> StoreResult<()> {
        Ok(self.cursors.put(workspace_id, key, &cursor.stringify(), now_ms)?)
    }

    /// Drop cursors this workspace no longer polls.
    pub fn retain_cursors(&self, workspace_id: &str, keep: &[String]) -> StoreResult<()> {
        for key in self.cursors.list_ids(workspace_id)? {
            if !keep.contains(&key) {
                self.cursors.delete(workspace_id, &key)?;
            }
        }
        Ok(())
    }

    pub fn has_receipt(
        &self,
        workspace_id: &str,
        schedule_id: &str,
        dedupe_key: &str,
    ) -> StoreResult<bool> {
        Ok(self.receipts.get(workspace_id, &format!("{schedule_id}|{dedupe_key}"))?.is_some())
    }

    pub fn put_receipt(
        &self,
        workspace_id: &str,
        schedule_id: &str,
        dedupe_key: &str,
        now_ms: i64,
    ) -> StoreResult<()> {
        let at = super::iso_from_ms(now_ms as f64).map_err(RepoEventStoreError::InvalidJson)?;
        let record = Json::Obj(vec![("at".into(), Json::Str(at))]);
        let id = format!("{schedule_id}|{dedupe_key}");
        Ok(self.receipts.put(workspace_id, &id, &record.stringify(), now_ms)?)
    }

    /// The `processId` field of the item's record, as JSON text.
    pub fn get_item_chat(
        &self,
        workspace_id: &str,
        schedule_id: &str,
        item_key: &str,
    ) -> StoreResult<Option<String>> {
        let Some(json) = self.item_chats.get(workspace_id, &format!("{schedule_id}|{item_key}"))?
        else {
            return Ok(None);
        };
        let record = parse(&json, "item chat record")?;
        Ok(record.get("processId").map(Json::stringify))
    }

    pub fn put_item_chat(
        &self,
        workspace_id: &str,
        schedule_id: &str,
        item_key: &str,
        process_id: &str,
        now_ms: i64,
    ) -> StoreResult<()> {
        let record = Json::Obj(vec![("processId".into(), Json::Str(process_id.into()))]);
        let id = format!("{schedule_id}|{item_key}");
        Ok(self.item_chats.put(workspace_id, &id, &record.stringify(), now_ms)?)
    }

    /// Store a skip as `{ ...skip, scheduleId }` and keep the newest 200 of
    /// the schedule. `at` is the skip's `at` as `${skip.at}` writes it.
    pub fn add_skip(
        &mut self,
        workspace_id: &str,
        schedule_id: &str,
        skip: &Json,
        now_ms: i64,
    ) -> StoreResult<()> {
        let seq = self.skip_seq % 1_000_000;
        self.skip_seq += 1;
        let at = match skip.get("at") {
            Some(value) => super::js_string(value),
            None => "undefined".to_owned(),
        };
        let mut record = match skip {
            Json::Obj(entries) => entries.clone(),
            _ => Vec::new(),
        };
        set_key(&mut record, "scheduleId", Json::Str(schedule_id.into()));
        let id = format!("{schedule_id}|{at}|{seq:06}");
        self.skips.put(workspace_id, &id, &Json::Obj(record).stringify(), now_ms)?;
        let mine = self.skip_ids(workspace_id, schedule_id)?;
        let excess = mine.len().saturating_sub(MAX_SKIPS_PER_SCHEDULE);
        for id in &mine[..excess] {
            self.skips.delete(workspace_id, id)?;
        }
        Ok(())
    }

    /// The schedule's skips, newest first, without their `scheduleId`.
    pub fn list_skips(&self, workspace_id: &str, schedule_id: &str) -> StoreResult<Vec<Json>> {
        let mut skips = Vec::new();
        for (_, json) in self.skips.list(workspace_id)? {
            let record = parse(&json, "skip record")?;
            if record.get("scheduleId").and_then(Json::as_str) != Some(schedule_id) {
                continue;
            }
            if let Json::Obj(entries) = record {
                skips.push(Json::Obj(
                    entries.into_iter().filter(|(k, _)| k != "scheduleId").collect(),
                ));
            }
        }
        skips.reverse();
        Ok(skips)
    }

    /// Forget a deleted schedule's receipts, skips and item chats.
    pub fn remove_schedule(&self, workspace_id: &str, schedule_id: &str) -> StoreResult<()> {
        for id in self.skip_ids(workspace_id, schedule_id)? {
            self.skips.delete(workspace_id, &id)?;
        }
        let prefix = format!("{schedule_id}|");
        for records in [&self.receipts, &self.item_chats] {
            for id in records.list_ids(workspace_id)? {
                if id.starts_with(&prefix) {
                    records.delete(workspace_id, &id)?;
                }
            }
        }
        Ok(())
    }

    /// Delete receipts and skips older than the retention window, and item
    /// chats older than theirs.
    pub fn prune(&self, now_ms: i64) -> StoreResult<()> {
        let cutoff = now_ms - REPO_EVENT_RETENTION_MS;
        self.receipts.delete_older_than(cutoff)?;
        self.skips.delete_older_than(cutoff)?;
        self.item_chats.delete_older_than(now_ms - ITEM_CHAT_RETENTION_MS)?;
        Ok(())
    }

    /// Oldest first (ids sort by time).
    fn skip_ids(&self, workspace_id: &str, schedule_id: &str) -> StoreResult<Vec<String>> {
        let prefix = format!("{schedule_id}|");
        Ok(self
            .skips
            .list_ids(workspace_id)?
            .into_iter()
            .filter(|id| id.starts_with(&prefix))
            .collect())
    }
}
