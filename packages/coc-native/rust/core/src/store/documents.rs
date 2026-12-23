//! JSON records in the shared `documents` table (coc's
//! `storage/document-collection.ts`): key lookups and per-workspace listing
//! for stores that are "a list of JSON records per workspace".
//!
//! Every call runs on the writer connection, so it joins an enclosing
//! TypeScript `db.transaction`.

use super::sql::{positional, text, text_column};
use crate::sqlite::{Database, Result, Value};

const CREATE: &str = "CREATE TABLE IF NOT EXISTS documents (
    collection TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (collection, workspace_id, id)
)";

/// One collection of the `documents` table.
#[derive(Clone)]
pub struct Documents {
    database: Database,
    collection: &'static str,
}

impl Documents {
    /// Creates the table when it is missing.
    pub fn new(database: Database, collection: &'static str) -> Result<Self> {
        database.exec(CREATE)?;
        Ok(Self { database, collection })
    }

    /// The record's JSON text.
    pub fn get(&self, workspace_id: &str, id: &str) -> Result<Option<String>> {
        let row = self
            .database
            .prepare(
                "SELECT json FROM documents WHERE collection = ? AND workspace_id = ? AND id = ?",
            )
            .get(&positional(vec![text(self.collection), text(workspace_id), text(id)]))?;
        Ok(row.as_ref().and_then(|row| text_column(row, "json")).map(str::to_owned))
    }

    /// Every `(id, JSON text)` in the workspace, ordered by id.
    pub fn list(&self, workspace_id: &str) -> Result<Vec<(String, String)>> {
        let rows = self
            .database
            .prepare(
                "SELECT id, json FROM documents WHERE collection = ? AND workspace_id = ? ORDER BY id",
            )
            .all(&positional(vec![text(self.collection), text(workspace_id)]))?;
        Ok(rows
            .iter()
            .filter_map(|row| {
                Some((text_column(row, "id")?.to_owned(), text_column(row, "json")?.to_owned()))
            })
            .collect())
    }

    pub fn put(&self, workspace_id: &str, id: &str, json: &str, now_ms: i64) -> Result<()> {
        self.database
            .prepare(
                "INSERT INTO documents (collection, workspace_id, id, json, updated_at) \
                 VALUES (?, ?, ?, ?, ?) \
                 ON CONFLICT (collection, workspace_id, id) \
                 DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
            )
            .run(&positional(vec![
                text(self.collection),
                text(workspace_id),
                text(id),
                text(json),
                Value::Integer(now_ms),
            ]))?;
        Ok(())
    }

    /// Whether a record was removed.
    pub fn delete(&self, workspace_id: &str, id: &str) -> Result<bool> {
        let done = self
            .database
            .prepare("DELETE FROM documents WHERE collection = ? AND workspace_id = ? AND id = ?")
            .run(&positional(vec![text(self.collection), text(workspace_id), text(id)]))?;
        Ok(done.changes > 0)
    }
}
