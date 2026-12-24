//! Chats bound to notes (`note_chat_bindings`): one chat per note path, or
//! per section when the path is a folder. Paths are relative to the notes
//! root with forward slashes; callers normalize them first.
//!
//! Every call runs on the writer connection, so it joins an enclosing
//! TypeScript `db.transaction`.

use super::sql::{positional, text, text_column};
use crate::sqlite::{Database, Result, Row, Value};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NoteChatBinding {
    pub note_path: String,
    pub task_id: String,
    pub created_at: String,
}

const SELECT: &str = "SELECT note_path, task_id, created_at FROM note_chat_bindings";

fn binding(row: &Row) -> NoteChatBinding {
    let column = |name| text_column(row, name).unwrap_or_default().to_owned();
    NoteChatBinding {
        note_path: column("note_path"),
        task_id: column("task_id"),
        created_at: column("created_at"),
    }
}

fn run(database: &Database, sql: &str, values: &[&str]) -> Result<u64> {
    let values: Vec<Value> = values.iter().map(|v| text(v)).collect();
    Ok(database.prepare(sql).run(&positional(values))?.changes)
}

/// Every binding in a workspace's notes.
pub fn list(database: &Database, workspace_id: &str) -> Result<Vec<NoteChatBinding>> {
    let rows = database
        .prepare(format!("{SELECT} WHERE workspace_id = ?"))
        .all(&positional(vec![text(workspace_id)]))?;
    Ok(rows.iter().map(binding).collect())
}

pub fn get(
    database: &Database,
    workspace_id: &str,
    note_path: &str,
) -> Result<Option<NoteChatBinding>> {
    let row = database
        .prepare(format!("{SELECT} WHERE workspace_id = ? AND note_path = ?"))
        .get(&positional(vec![text(workspace_id), text(note_path)]))?;
    Ok(row.as_ref().map(binding))
}

/// Bind a path to a chat, replacing the binding it had.
pub fn bind(
    database: &Database,
    workspace_id: &str,
    note_path: &str,
    task_id: &str,
    now: &str,
) -> Result<()> {
    run(
        database,
        "INSERT INTO note_chat_bindings (workspace_id, note_path, task_id, created_at) \
         VALUES (?, ?, ?, ?) ON CONFLICT (workspace_id, note_path) \
         DO UPDATE SET task_id = excluded.task_id, created_at = excluded.created_at",
        &[workspace_id, note_path, task_id, now],
    )?;
    Ok(())
}

/// Remove a path's binding; whether there was one.
pub fn unbind(database: &Database, workspace_id: &str, note_path: &str) -> Result<bool> {
    let sql = "DELETE FROM note_chat_bindings WHERE workspace_id = ? AND note_path = ?";
    Ok(run(database, sql, &[workspace_id, note_path])? > 0)
}

/// Remove every binding to a chat, e.g. when it is deleted.
pub fn unbind_task(database: &Database, workspace_id: &str, task_id: &str) -> Result<u64> {
    let sql = "DELETE FROM note_chat_bindings WHERE workspace_id = ? AND task_id = ?";
    run(database, sql, &[workspace_id, task_id])
}

/// Move one row, replacing whatever is at `to`.
fn move_row(database: &Database, workspace_id: &str, from: &str, to: &str) -> Result<u64> {
    unbind(database, workspace_id, to)?;
    let sql =
        "UPDATE note_chat_bindings SET note_path = ? WHERE workspace_id = ? AND note_path = ?";
    run(database, sql, &[to, workspace_id, from])
}

/// A note was renamed: move its binding, replacing one at the new path.
pub fn rename_path(database: &Database, workspace_id: &str, from: &str, to: &str) -> Result<u64> {
    if from == to {
        return Ok(0);
    }
    database.transaction(|| move_row(database, workspace_id, from, to))
}

fn trim_slash(folder: &str) -> &str {
    folder.strip_suffix('/').unwrap_or(folder)
}

/// A `LIKE … ESCAPE '\'` pattern, in lower case, for everything under `folder`.
fn under(folder: &str) -> String {
    let escaped =
        folder.to_ascii_lowercase().replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
    format!("{escaped}/%")
}

/// A folder was renamed: move the bindings under it and its own section
/// binding. Returns how many moved.
pub fn rename_folder(database: &Database, workspace_id: &str, from: &str, to: &str) -> Result<u64> {
    let (from, to) = (trim_slash(from), trim_slash(to));
    if from == to {
        return Ok(0);
    }
    database.transaction(|| {
        let rows = database
            .prepare(
                "SELECT note_path FROM note_chat_bindings \
                 WHERE workspace_id = ? AND lower(note_path) LIKE ? ESCAPE '\\'",
            )
            .all(&positional(vec![text(workspace_id), text(&under(from))]))?;
        let mut moved = 0;
        for path in rows.iter().filter_map(|row| text_column(row, "note_path")) {
            // The match ignores ASCII case, so the prefix may be spelled
            // differently, but it has the same length.
            let destination = format!("{to}{}", &path[from.len()..]);
            if destination != path {
                move_row(database, workspace_id, path, &destination)?;
                moved += 1;
            }
        }
        // A section chat is keyed on the folder itself, which `folder/%` misses.
        Ok(moved + move_row(database, workspace_id, from, to)?)
    })
}

/// A folder was deleted: remove the bindings under it and its own section
/// binding. Returns how many went.
pub fn delete_folder(database: &Database, workspace_id: &str, folder: &str) -> Result<u64> {
    let folder = trim_slash(folder);
    let sql =
        "DELETE FROM note_chat_bindings WHERE workspace_id = ? AND lower(note_path) LIKE ? ESCAPE '\\'";
    let removed = run(database, sql, &[workspace_id, &under(folder)])?;
    Ok(removed + u64::from(unbind(database, workspace_id, folder)?))
}
