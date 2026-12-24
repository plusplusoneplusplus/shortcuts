//! Chats bound to a commit or a pull request: one chat per key and scope.
//! A scope is a workspace id for commits and an origin id for pull requests;
//! the column keeps its old name `workspace_id`.
//!
//! Every call runs on the writer connection, so it joins an enclosing
//! TypeScript `db.transaction`.

use std::collections::HashSet;

use super::sql::{positional, text, text_column};
use crate::schedules::js_trim;
use crate::sqlite::{Database, Result, Row, Value};

/// What the chats of a store are bound to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BoundTo {
    Commit,
    PullRequest,
}

impl BoundTo {
    fn table(self) -> &'static str {
        match self {
            BoundTo::Commit => "commit_chat_bindings",
            BoundTo::PullRequest => "pull_request_chat_bindings",
        }
    }

    fn key(self) -> &'static str {
        match self {
            BoundTo::Commit => "commit_hash",
            BoundTo::PullRequest => "pr_id",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChatBinding {
    pub key: String,
    pub task_id: String,
    pub created_at: String,
}

/// The bindings of one table.
#[derive(Clone)]
pub struct ChatBindings {
    database: Database,
    to: BoundTo,
}

fn binding(row: &Row) -> ChatBinding {
    let column = |name| text_column(row, name).unwrap_or_default().to_owned();
    ChatBinding { key: column("key"), task_id: column("task_id"), created_at: column("created_at") }
}

impl ChatBindings {
    pub fn new(database: Database, to: BoundTo) -> Self {
        Self { database, to }
    }

    fn select(&self, filter: &str, values: &[&str]) -> Result<Vec<ChatBinding>> {
        let sql = format!(
            "SELECT {} AS key, task_id, created_at FROM {} WHERE workspace_id = ?{filter}",
            self.to.key(),
            self.to.table(),
        );
        let values: Vec<Value> = values.iter().map(|v| text(v)).collect();
        Ok(self.database.prepare(sql).all(&positional(values))?.iter().map(binding).collect())
    }

    fn run(&self, sql: String, values: &[&str]) -> Result<u64> {
        let values: Vec<Value> = values.iter().map(|v| text(v)).collect();
        Ok(self.database.prepare(sql).run(&positional(values))?.changes)
    }

    /// Every binding of a scope.
    pub fn list(&self, scope: &str) -> Result<Vec<ChatBinding>> {
        self.select("", &[scope])
    }

    /// Every binding with its scope, the newest first.
    pub fn newest_first(&self) -> Result<Vec<(String, ChatBinding)>> {
        let sql = format!(
            "SELECT workspace_id, {} AS key, task_id, created_at FROM {} ORDER BY created_at DESC",
            self.to.key(),
            self.to.table(),
        );
        let scope = |row: &Row| text_column(row, "workspace_id").unwrap_or_default().to_owned();
        let rows = self.database.prepare(sql).all(&positional(Vec::new()))?;
        Ok(rows.iter().map(|row| (scope(row), binding(row))).collect())
    }

    /// The bindings of a scope to one chat.
    pub fn list_by_task(&self, scope: &str, task_id: &str) -> Result<Vec<ChatBinding>> {
        self.select(" AND task_id = ?", &[scope, task_id])
    }

    pub fn get(&self, scope: &str, key: &str) -> Result<Option<ChatBinding>> {
        let filter = format!(" AND {} = ?", self.to.key());
        Ok(self.select(&filter, &[scope, key])?.pop())
    }

    /// Bind a key to a chat, replacing the binding it had.
    pub fn bind(&self, scope: &str, key: &str, task_id: &str, created_at: &str) -> Result<()> {
        let (table, column) = (self.to.table(), self.to.key());
        self.run(
            format!(
                "INSERT INTO {table} (workspace_id, {column}, task_id, created_at) \
                 VALUES (?, ?, ?, ?) ON CONFLICT (workspace_id, {column}) \
                 DO UPDATE SET task_id = excluded.task_id, created_at = excluded.created_at"
            ),
            &[scope, key, task_id, created_at],
        )?;
        Ok(())
    }

    /// Remove a key's binding; whether there was one.
    pub fn unbind(&self, scope: &str, key: &str) -> Result<bool> {
        let (table, column) = (self.to.table(), self.to.key());
        let sql = format!("DELETE FROM {table} WHERE workspace_id = ? AND {column} = ?");
        Ok(self.run(sql, &[scope, key])? > 0)
    }

    /// Move a binding to another key, replacing the one there (a commit was
    /// amended or rebased). Whether there was one to move.
    pub fn rebind(&self, scope: &str, from: &str, to: &str) -> Result<bool> {
        let (table, column) = (self.to.table(), self.to.key());
        self.database.transaction(|| {
            // Nothing to move, so the destination keeps its own.
            let found = self.get(scope, from)?.is_some();
            if !found || from == to {
                return Ok(found);
            }
            // The row at the destination would fail the update.
            self.unbind(scope, to)?;
            let sql =
                format!("UPDATE {table} SET {column} = ? WHERE workspace_id = ? AND {column} = ?");
            Ok(self.run(sql, &[to, scope, from])? > 0)
        })
    }

    /// Move the rows of older scopes into `scope`. The newest binding per key
    /// wins among them, a row already in `scope` stays, and the older scopes
    /// end up empty.
    pub fn migrate(&self, scope: &str, legacy: &[String]) -> Result<()> {
        let mut seen = HashSet::new();
        let legacy: Vec<&str> = legacy
            .iter()
            .map(|id| js_trim(id))
            .filter(|id| !id.is_empty() && *id != scope && seen.insert(*id))
            .collect();
        if legacy.is_empty() {
            return Ok(());
        }
        self.database.transaction(|| {
            let mut newest: Vec<ChatBinding> = Vec::new();
            for older in &legacy {
                for row in self.list(older)? {
                    match newest.iter_mut().find(|kept| kept.key == row.key) {
                        Some(kept) if row.created_at > kept.created_at => *kept = row,
                        Some(_) => {}
                        None => newest.push(row),
                    }
                }
            }
            for row in &newest {
                if self.get(scope, &row.key)?.is_none() {
                    self.bind(scope, &row.key, &row.task_id, &row.created_at)?;
                }
            }
            for older in &legacy {
                let sql = format!("DELETE FROM {} WHERE workspace_id = ?", self.to.table());
                self.run(sql, &[older])?;
            }
            Ok(())
        })
    }
}
