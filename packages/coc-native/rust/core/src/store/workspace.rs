//! Workspace registry rows, the workspace id rename, deleted projects and
//! storage counts.

use super::sql::{assignments, integer, named, positional, text, text_column, upsert_sql};
use crate::sqlite::{Database, Result, Row, Value};

/// Columns `register_workspace` writes.
pub const WORKSPACE_COLUMNS: [&str; 10] = [
    "id",
    "name",
    "root_path",
    "color",
    "remote_url",
    "description",
    "enabled_mcp_servers",
    "disabled_skills",
    "extra_skill_folders",
    "virtual",
];

/// Every workspace column except the key, which only a rename moves.
const WORKSPACE_UPDATE_COLUMNS: [&str; 9] = [
    "name",
    "root_path",
    "color",
    "remote_url",
    "description",
    "enabled_mcp_servers",
    "disabled_skills",
    "extra_skill_folders",
    "virtual",
];

/// Columns outside `workspaces` and `processes` that hold a workspace id; a
/// rename re-keys each one whose table and column exist.
pub const WORKSPACE_ID_REFERENCE_COLUMNS: [(&str, &str); 13] = [
    ("commit_chat_bindings", "workspace_id"),
    ("note_chat_bindings", "workspace_id"),
    ("pull_request_chat_bindings", "workspace_id"),
    ("work_item_chat_bindings", "workspace_id"),
    ("task_groups", "workspace_id"),
    ("task_group_members", "workspace_id"),
    ("crons", "workspace_id"),
    ("container_sessions", "routing_override_workspace_id"),
    ("container_session_turns", "routing_workspace_id"),
    ("queue_tasks", "repo_id"),
    ("queue_repo_state", "repo_id"),
    ("queue_repo_paths", "repo_id"),
    ("schedule_runs", "repo_id"),
];

/// Insert or replace a workspace. Missing columns bind NULL.
pub fn register_workspace(database: &Database, workspace: &Row) -> Result<()> {
    database
        .prepare(upsert_sql("workspaces", &WORKSPACE_COLUMNS, &["id"]))
        .run(&named(&WORKSPACE_COLUMNS, workspace))?;
    Ok(())
}

pub fn get_workspace_rows(database: &Database) -> Result<Vec<Row>> {
    database.prepare("SELECT * FROM workspaces").all(&positional(Vec::new()))
}

pub fn get_workspace_row(database: &Database, id: &str) -> Result<Option<Row>> {
    database.prepare("SELECT * FROM workspaces WHERE id = ?").get(&positional(vec![text(id)]))
}

/// Chats of a project that is no longer registered: deleting a project leaves
/// its chats where they were, and they are then chats with no project. The
/// range (`.` follows `-`) keeps these reads on the workspace index.
const IN_DELETED_PROJECT: &str = "workspace_id >= 'group-' AND workspace_id < 'group.' \
     AND workspace_id NOT IN (SELECT id FROM workspaces)";

/// The deleted projects that still have chats, in id order.
pub fn deleted_projects(database: &Database) -> Result<Vec<String>> {
    let sql = format!(
        "SELECT DISTINCT workspace_id FROM processes WHERE {IN_DELETED_PROJECT} \
         ORDER BY workspace_id"
    );
    let rows = database.prepare(sql).all(&positional(Vec::new()))?;
    Ok(rows.iter().filter_map(|row| text_column(row, "workspace_id")).map(str::to_owned).collect())
}

/// The deleted project chat `id` is in, if it is in one.
pub fn deleted_project_of(database: &Database, id: &str) -> Result<Option<String>> {
    let sql = format!("SELECT workspace_id FROM processes WHERE id = ? AND {IN_DELETED_PROJECT}");
    let row = database.prepare(sql).get(&positional(vec![text(id)]))?;
    Ok(row.as_ref().and_then(|row| text_column(row, "workspace_id")).map(str::to_owned))
}

/// Delete one workspace; returns the number deleted.
pub fn remove_workspace(database: &Database, id: &str) -> Result<u64> {
    Ok(database
        .prepare("DELETE FROM workspaces WHERE id = ?")
        .run(&positional(vec![text(id)]))?
        .changes)
}

/// Delete every workspace; returns the number deleted.
pub fn clear_workspaces(database: &Database) -> Result<u64> {
    Ok(database.prepare("DELETE FROM workspaces").run(&positional(Vec::new()))?.changes)
}

/// Assign whitelisted workspace columns; returns the number of rows changed.
pub fn update_workspace(database: &Database, id: &str, updates: &[(String, Value)]) -> Result<u64> {
    let (clauses, mut values) = assignments(&WORKSPACE_UPDATE_COLUMNS, "workspace", updates)?;
    if clauses.is_empty() {
        return Ok(0);
    }
    values.push(text(id));
    let sql = format!("UPDATE workspaces SET {} WHERE id = ?", clauses.join(", "));
    Ok(database.prepare(sql).run(&positional(values))?.changes)
}

/// Re-key every reference to workspace `old_id` to `new_id` in one
/// transaction: the workspace row, its processes (and the `workspaceId` in
/// their metadata) and each existing reference column. Returns false, having
/// changed nothing, when the ids are empty or equal, `old_id` is unknown or
/// `new_id` is already taken: a rename never merges two workspaces.
pub fn rename_workspace_id(database: &Database, old_id: &str, new_id: &str) -> Result<bool> {
    if old_id.is_empty() || new_id.is_empty() || old_id == new_id {
        return Ok(false);
    }
    database.transaction(|| {
        if get_workspace_row(database, old_id)?.is_none()
            || get_workspace_row(database, new_id)?.is_some()
        {
            return Ok(false);
        }
        // A metadata envelope that is not a JSON object is replaced by one
        // holding only the workspace id, as the TypeScript `{ ...parsed }` did
        // for unparseable metadata.
        database
            .prepare(
                "UPDATE processes SET metadata = CASE \
                   WHEN json_valid(metadata) AND json_type(metadata) = 'object' \
                     THEN json_set(metadata, '$.workspaceId', ?1) \
                   ELSE json_set('{}', '$.workspaceId', ?1) END \
                 WHERE workspace_id = ?2",
            )
            .run(&positional(vec![text(new_id), text(old_id)]))?;
        let pair = positional(vec![text(new_id), text(old_id)]);
        database.prepare("UPDATE workspaces SET id = ? WHERE id = ?").run(&pair)?;
        database
            .prepare("UPDATE processes SET workspace_id = ? WHERE workspace_id = ?")
            .run(&pair)?;
        for (table, column) in WORKSPACE_ID_REFERENCE_COLUMNS {
            if database.columns(table)?.iter().any(|name| name == column) {
                database
                    .prepare(format!("UPDATE {table} SET {column} = ? WHERE {column} = ?"))
                    .run(&pair)?;
            }
        }
        Ok(true)
    })
}

/// Row counts behind the storage stats: `(processes, workspaces)`.
pub fn storage_counts(database: &Database) -> Result<(i64, i64)> {
    let count = |table: &str| -> Result<i64> {
        Ok(database
            .prepare(format!("SELECT COUNT(*) AS cnt FROM {table}"))
            .get(&positional(Vec::new()))?
            .and_then(|row| integer(&row, "cnt"))
            .unwrap_or(0))
    };
    Ok((count("processes")?, count("workspaces")?))
}
