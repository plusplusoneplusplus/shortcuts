//! The threads that asked to be resolved (`thread_resolve_requests`); the
//! rules are in `chat_tools::thread_resolve`.

use crate::sqlite::{Database, Parameters, Result, Row, Value};

fn bound(values: &[&str]) -> Parameters {
    Parameters::Positional(values.iter().map(|value| Value::Text((*value).to_owned())).collect())
}

/// The pending requests, one per chat.
#[derive(Clone)]
pub struct ThreadResolveRequests {
    database: Database,
}

impl ThreadResolveRequests {
    /// Creates the table when it is missing.
    pub fn new(database: Database) -> Result<Self> {
        database.exec(
            "CREATE TABLE IF NOT EXISTS thread_resolve_requests (
                process_id TEXT PRIMARY KEY,
                requested_at TEXT NOT NULL
            )",
        )?;
        Ok(Self { database })
    }

    pub fn request(&self, process_id: &str, at: &str) -> Result<()> {
        self.database
            .prepare("INSERT INTO thread_resolve_requests (process_id, requested_at) VALUES (?, ?) ON CONFLICT (process_id) DO UPDATE SET requested_at = excluded.requested_at")
            .run(&bound(&[process_id, at]))?;
        Ok(())
    }

    /// Whether there was a request to drop. Reads first, so that a chat
    /// without one, the usual case, takes no write lock.
    pub fn cancel(&self, process_id: &str) -> Result<bool> {
        let one = bound(&[process_id]);
        let find = "SELECT 1 AS hit FROM thread_resolve_requests WHERE process_id = ?";
        if self.database.prepare(find).get(&one)?.is_none() {
            return Ok(false);
        }
        let dropped = self
            .database
            .prepare("DELETE FROM thread_resolve_requests WHERE process_id = ?")
            .run(&one)?;
        Ok(dropped.changes > 0)
    }

    /// Every `(chat, time)`, oldest first.
    pub fn list(&self) -> Result<Vec<(String, String)>> {
        let rows = self
            .database
            .prepare("SELECT process_id, requested_at FROM thread_resolve_requests ORDER BY requested_at")
            .all(&Parameters::None)?;
        let column = |row: &Row, name: &str| match row.get(name) {
            Some(Value::Text(value)) => value.clone(),
            _ => String::new(),
        };
        Ok(rows
            .iter()
            .map(|row| (column(row, "process_id"), column(row, "requested_at")))
            .collect())
    }
}
