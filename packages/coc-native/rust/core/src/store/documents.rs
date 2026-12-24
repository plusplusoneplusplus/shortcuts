//! JSON records in the shared `documents` table (coc's
//! `storage/document-collection.ts`): key lookups and per-workspace listing
//! for stores that are "a list of JSON records per workspace".
//!
//! Every call runs on the writer connection, so it joins an enclosing
//! TypeScript `db.transaction`.
//!
//! [`Documents::list_cached`] answers from memory until something in this
//! process writes the table, or another process writes the database. [`note_written`] is for code that writes it with
//! its own SQL.

use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use super::sql::{positional, text, text_column};
use crate::sqlite::{Database, Result, Value};

/// Bumped by every write to the table in this process.
static WRITES: AtomicU64 = AtomicU64::new(0);

/// Marks every cached listing stale.
pub fn note_written() {
    WRITES.fetch_add(1, Ordering::SeqCst);
}

/// A workspace's `(id, JSON text)` rows, ordered by id.
type Rows = Arc<Vec<(String, String)>>;

/// The writes a listing was read after: this process's and the others'.
type ReadAt = (u64, i64);

const CREATE: &str = "CREATE TABLE IF NOT EXISTS documents (
    collection TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (collection, workspace_id, id)
)";

/// Creates the table when it is missing.
pub(crate) fn create_table(database: &Database) -> Result<()> {
    database.exec(CREATE)
}

/// One collection of the `documents` table.
#[derive(Clone)]
pub struct Documents {
    database: Database,
    collection: Cow<'static, str>,
    /// Rows per workspace with the writes they were read after.
    cache: Arc<Mutex<HashMap<String, (ReadAt, Rows)>>>,
}

impl Documents {
    /// Creates the table when it is missing.
    pub fn new(database: Database, collection: impl Into<Cow<'static, str>>) -> Result<Self> {
        create_table(&database)?;
        Ok(Self { database, collection: collection.into(), cache: Arc::default() })
    }

    /// Another collection of the same table.
    pub fn collection(&self, collection: impl Into<Cow<'static, str>>) -> Self {
        Self {
            database: self.database.clone(),
            collection: collection.into(),
            cache: Arc::default(),
        }
    }

    /// The database the collection is in.
    pub fn database(&self) -> &Database {
        &self.database
    }

    /// Run `change`, reads included, as one step (see
    /// [`Database::transaction`]).
    pub fn transaction_with<T, E>(
        &self,
        change: impl FnOnce() -> std::result::Result<T, E>,
    ) -> Result<std::result::Result<T, E>> {
        self.database.transaction_with(change)
    }

    /// The record's JSON text.
    pub fn get(&self, workspace_id: &str, id: &str) -> Result<Option<String>> {
        let row = self
            .database
            .prepare(
                "SELECT json FROM documents WHERE collection = ? AND workspace_id = ? AND id = ?",
            )
            .get(&positional(vec![text(&self.collection), text(workspace_id), text(id)]))?;
        Ok(row.as_ref().and_then(|row| text_column(row, "json")).map(str::to_owned))
    }

    /// Every `(id, JSON text)` in the workspace, ordered by id.
    pub fn list(&self, workspace_id: &str) -> Result<Vec<(String, String)>> {
        let rows = self
            .database
            .prepare(
                "SELECT id, json FROM documents WHERE collection = ? AND workspace_id = ? ORDER BY id",
            )
            .all(&positional(vec![text(&self.collection), text(workspace_id)]))?;
        Ok(rows
            .iter()
            .filter_map(|row| {
                Some((text_column(row, "id")?.to_owned(), text_column(row, "json")?.to_owned()))
            })
            .collect())
    }

    /// Same as [`Self::list`], from memory when nothing wrote the table
    /// since the last read.
    pub fn list_cached(&self, workspace_id: &str) -> Result<Rows> {
        // Both counts are read before the rows, so a write during the read makes them stale.
        let writes = WRITES.load(Ordering::SeqCst);
        let Some(outside) = self.database.outside_version()? else {
            return Ok(Arc::new(self.list(workspace_id)?));
        };
        let now = (writes, outside);
        let mut cache = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((read_at, rows)) = cache.get(workspace_id) {
            if *read_at == now {
                return Ok(rows.clone());
            }
        }
        let rows = Arc::new(self.list(workspace_id)?);
        cache.insert(workspace_id.to_owned(), (now, rows.clone()));
        Ok(rows)
    }

    /// Same as [`Self::get`], from the [`Self::list_cached`] copy.
    pub fn get_cached(&self, workspace_id: &str, id: &str) -> Result<Option<String>> {
        let rows = self.list_cached(workspace_id)?;
        Ok(rows.iter().find(|(key, _)| key == id).map(|(_, json)| json.clone()))
    }

    /// The JSON text of every record, of all workspaces.
    pub fn list_everywhere(&self) -> Result<Vec<String>> {
        let rows = self
            .database
            .prepare("SELECT json FROM documents WHERE collection = ?")
            .all(&positional(vec![text(&self.collection)]))?;
        Ok(rows.iter().filter_map(|row| text_column(row, "json")).map(str::to_owned).collect())
    }

    /// Every record id in the workspace, in order, without reading the records.
    pub fn list_ids(&self, workspace_id: &str) -> Result<Vec<String>> {
        let rows = self
            .database
            .prepare(
                "SELECT id FROM documents WHERE collection = ? AND workspace_id = ? ORDER BY id",
            )
            .all(&positional(vec![text(&self.collection), text(workspace_id)]))?;
        Ok(rows.iter().filter_map(|row| text_column(row, "id")).map(str::to_owned).collect())
    }

    /// Every workspace that holds at least one record, sorted.
    pub fn list_workspace_ids(&self) -> Result<Vec<String>> {
        let rows = self
            .database
            .prepare(
                "SELECT DISTINCT workspace_id FROM documents WHERE collection = ? \
                 ORDER BY workspace_id",
            )
            .all(&positional(vec![text(&self.collection)]))?;
        Ok(rows
            .iter()
            .filter_map(|row| text_column(row, "workspace_id"))
            .map(str::to_owned)
            .collect())
    }

    /// Delete the records of every workspace last written before `cutoff_ms`.
    /// Returns how many there were.
    pub fn delete_older_than(&self, cutoff_ms: i64) -> Result<i64> {
        note_written();
        let done = self
            .database
            .prepare("DELETE FROM documents WHERE collection = ? AND updated_at < ?")
            .run(&positional(vec![text(&self.collection), Value::Integer(cutoff_ms)]))?;
        Ok(done.changes as i64)
    }

    pub fn put(&self, workspace_id: &str, id: &str, json: &str, now_ms: i64) -> Result<()> {
        note_written();
        self.database
            .prepare(
                "INSERT INTO documents (collection, workspace_id, id, json, updated_at) \
                 VALUES (?, ?, ?, ?, ?) \
                 ON CONFLICT (collection, workspace_id, id) \
                 DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
            )
            .run(&positional(vec![
                text(&self.collection),
                text(workspace_id),
                text(id),
                text(json),
                Value::Integer(now_ms),
            ]))?;
        Ok(())
    }

    /// Whether a record was removed.
    pub fn delete(&self, workspace_id: &str, id: &str) -> Result<bool> {
        note_written();
        let done = self
            .database
            .prepare("DELETE FROM documents WHERE collection = ? AND workspace_id = ? AND id = ?")
            .run(&positional(vec![text(&self.collection), text(workspace_id), text(id)]))?;
        Ok(done.changes > 0)
    }
}
