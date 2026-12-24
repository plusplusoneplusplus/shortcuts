//! Task groups: workspace-scoped parent records (`task_groups`) and their
//! child links (`task_group_members`).
//!
//! Ported from forge's `SqliteTaskGroupStore`; forge keeps mapping rows to
//! records and merging partial updates.

use super::sql::{
    insert_sql, integer, named, optional_text, placeholders, positional, text, text_column,
};
use crate::sqlite::{Database, Parameters, Result, Row, Value};

/// Columns `upsert_group` writes.
pub const TASK_GROUP_COLUMNS: [&str; 12] = [
    "workspace_id",
    "group_id",
    "type",
    "title",
    "status",
    "hidden",
    "origin_process_id",
    "parent_group_id",
    "created_at",
    "updated_at",
    "completed_at",
    "extra",
];

const MEMBERS_OF_GROUP: &str =
    "SELECT * FROM task_group_members WHERE workspace_id = ? AND group_id = ?";

/// Insert a group, or update it keeping `created_at` and, when the new value
/// is NULL, its title, origin process and extra.
pub fn upsert_group(database: &Database, row: &Row) -> Result<()> {
    let sql = format!(
        "{} ON CONFLICT(workspace_id, group_id) DO UPDATE SET \
             type = excluded.type, \
             title = COALESCE(excluded.title, task_groups.title), \
             status = excluded.status, \
             hidden = excluded.hidden, \
             origin_process_id = COALESCE(excluded.origin_process_id, task_groups.origin_process_id), \
             parent_group_id = excluded.parent_group_id, \
             updated_at = excluded.updated_at, \
             completed_at = excluded.completed_at, \
             extra = COALESCE(excluded.extra, task_groups.extra)",
        insert_sql("task_groups", &TASK_GROUP_COLUMNS)
    );
    database.prepare(sql).run(&named(&TASK_GROUP_COLUMNS, row))?;
    Ok(())
}

/// A group row and its member rows, ordered by `member_index`, then `id`.
#[derive(Clone, Debug, PartialEq)]
pub struct GroupWithMembers {
    pub group: Row,
    pub members: Vec<Row>,
}

pub fn get_member_rows(
    database: &Database,
    workspace_id: &str,
    group_id: &str,
) -> Result<Vec<Row>> {
    database
        .prepare(format!("{MEMBERS_OF_GROUP} ORDER BY member_index ASC NULLS FIRST, id ASC"))
        .all(&positional(vec![text(workspace_id), text(group_id)]))
}

pub fn get_group(
    database: &Database,
    workspace_id: &str,
    group_id: &str,
) -> Result<Option<GroupWithMembers>> {
    let Some(group) = database
        .prepare("SELECT * FROM task_groups WHERE workspace_id = ? AND group_id = ?")
        .get(&positional(vec![text(workspace_id), text(group_id)]))?
    else {
        return Ok(None);
    };
    let members = get_member_rows(database, workspace_id, group_id)?;
    Ok(Some(GroupWithMembers { group, members }))
}

/// The oldest group with this id in any workspace, optionally of one type.
pub fn find_group_anywhere(
    database: &Database,
    group_id: &str,
    group_type: Option<&str>,
) -> Result<Option<Row>> {
    let mut sql = "SELECT * FROM task_groups WHERE group_id = ?".to_owned();
    let mut values = vec![text(group_id)];
    if let Some(group_type) = group_type {
        sql.push_str(" AND type = ?");
        values.push(text(group_type));
    }
    sql.push_str(" ORDER BY created_at ASC LIMIT 1");
    database.prepare(sql).get(&positional(values))
}

/// Which groups `list_groups` returns.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct GroupFilter {
    pub group_type: Option<String>,
    /// Any of these statuses; empty means any status.
    pub statuses: Vec<String>,
    pub include_hidden: bool,
}

/// A workspace's groups, most recently updated first.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct GroupList {
    pub groups: Vec<Row>,
    /// Every member row of the workspace (empty when no group matched),
    /// ordered by `member_index`, then `id`.
    pub members: Vec<Row>,
}

pub fn list_groups(
    database: &Database,
    workspace_id: &str,
    filter: &GroupFilter,
) -> Result<GroupList> {
    let mut clauses = vec!["workspace_id = ?".to_owned()];
    let mut values = vec![text(workspace_id)];
    if let Some(group_type) = &filter.group_type {
        clauses.push("type = ?".to_owned());
        values.push(text(group_type));
    }
    if !filter.include_hidden {
        clauses.push("hidden = 0".to_owned());
    }
    if !filter.statuses.is_empty() {
        clauses.push(format!("status IN ({})", placeholders(filter.statuses.len())));
        values.extend(filter.statuses.iter().map(|status| text(status)));
    }
    let groups = database
        .prepare(format!(
            "SELECT * FROM task_groups WHERE {} ORDER BY updated_at DESC",
            clauses.join(" AND ")
        ))
        .all(&positional(values))?;
    if groups.is_empty() {
        return Ok(GroupList::default());
    }
    let members = database
        .prepare(
            "SELECT * FROM task_group_members WHERE workspace_id = ? ORDER BY member_index ASC NULLS FIRST, id ASC",
        )
        .all(&positional(vec![text(workspace_id)]))?;
    Ok(GroupList { groups, members })
}

/// A child link to record. `None` fields keep what an existing link holds.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ChildLink {
    pub role: String,
    pub task_id: Option<String>,
    pub process_id: Option<String>,
    pub item_key: Option<String>,
    pub member_index: Option<i64>,
    pub linked_at: String,
}

/// Record or refresh a child link, in one transaction. An existing link
/// matches by task id, then process id, then — for a link with neither
/// recorded — by role and item key; otherwise a new link is inserted, so
/// retries of one item add links.
pub fn link_child(
    database: &Database,
    workspace_id: &str,
    group_id: &str,
    link: &ChildLink,
) -> Result<()> {
    database.transaction(|| {
        let rows = database
            .prepare(MEMBERS_OF_GROUP)
            .all(&positional(vec![text(workspace_id), text(group_id)]))?;
        let by = |column: &str, wanted: Option<&str>| {
            wanted.and_then(|wanted| rows.iter().find(|row| text_column(row, column) == Some(wanted)))
        };
        let matched = by("task_id", link.task_id.as_deref())
            .or_else(|| by("process_id", link.process_id.as_deref()))
            .or_else(|| {
                let item_key = link.item_key.as_deref()?;
                rows.iter().find(|row| {
                    text_column(row, "role") == Some(link.role.as_str())
                        && text_column(row, "item_key") == Some(item_key)
                        && row.get("task_id").is_none_or(|value| *value == Value::Null)
                        && row.get("process_id").is_none_or(|value| *value == Value::Null)
                })
            });
        let member_index = link.member_index.map_or(Value::Null, Value::Integer);
        let mut values = vec![
            ("role".to_owned(), text(&link.role)),
            ("task_id".to_owned(), optional_text(link.task_id.as_deref())),
            ("process_id".to_owned(), optional_text(link.process_id.as_deref())),
            ("item_key".to_owned(), optional_text(link.item_key.as_deref())),
            ("member_index".to_owned(), member_index),
        ];
        if let Some(matched) = matched {
            values.push(("id".to_owned(), Value::Integer(integer(matched, "id").unwrap_or(0))));
            database
                .prepare(
                    "UPDATE task_group_members SET \
                         role = @role, \
                         task_id = COALESCE(@task_id, task_id), \
                         process_id = COALESCE(@process_id, process_id), \
                         item_key = COALESCE(@item_key, item_key), \
                         member_index = COALESCE(@member_index, member_index) \
                     WHERE id = @id",
                )
                .run(&Parameters::Named(values))?;
            return Ok(());
        }
        values.push(("workspace_id".to_owned(), text(workspace_id)));
        values.push(("group_id".to_owned(), text(group_id)));
        values.push(("linked_at".to_owned(), text(&link.linked_at)));
        database
            .prepare(
                "INSERT INTO task_group_members \
                     (workspace_id, group_id, role, task_id, process_id, item_key, member_index, linked_at) \
                 VALUES \
                     (@workspace_id, @group_id, @role, @task_id, @process_id, @item_key, @member_index, @linked_at)",
            )
            .run(&Parameters::Named(values))?;
        Ok(())
    })
}

/// Delete a process's links in one group; returns the number removed.
pub fn unlink_child(
    database: &Database,
    workspace_id: &str,
    group_id: &str,
    process_id: &str,
) -> Result<u64> {
    Ok(database
        .prepare("DELETE FROM task_group_members WHERE workspace_id = ? AND group_id = ? AND process_id = ?")
        .run(&positional(vec![text(workspace_id), text(group_id), text(process_id)]))?
        .changes)
}

fn membership_scope(
    workspace_id: &str,
    process_id: Option<&str>,
    group_type: Option<&str>,
) -> (String, Vec<Value>) {
    let mut clauses = vec!["m.workspace_id = ?"];
    let mut values = vec![text(workspace_id)];
    match process_id {
        Some(process_id) => {
            clauses.push("m.process_id = ?");
            values.push(text(process_id));
        }
        None => clauses.push("m.process_id IS NOT NULL"),
    }
    if let Some(group_type) = group_type {
        clauses.push("g.type = ?");
        values.push(text(group_type));
    }
    (
        format!(
            "FROM task_group_members m \
             JOIN task_groups g ON g.workspace_id = m.workspace_id AND g.group_id = m.group_id \
             WHERE {}",
            clauses.join(" AND ")
        ),
        values,
    )
}

/// The most recent member row linking a process into a group (of one type).
pub fn find_membership(
    database: &Database,
    workspace_id: &str,
    process_id: &str,
    group_type: Option<&str>,
) -> Result<Option<Row>> {
    let (from, values) = membership_scope(workspace_id, Some(process_id), group_type);
    database
        .prepare(format!("SELECT m.* {from} ORDER BY m.linked_at DESC, m.id DESC LIMIT 1"))
        .get(&positional(values))
}

/// `(process id, group id)` for every process membership of a workspace (in
/// groups of one type), the most recent link of a process last.
pub fn list_memberships(
    database: &Database,
    workspace_id: &str,
    group_type: Option<&str>,
) -> Result<Vec<(String, String)>> {
    let (from, values) = membership_scope(workspace_id, None, group_type);
    let rows = database
        .prepare(format!(
            "SELECT m.process_id, m.group_id {from} ORDER BY m.linked_at ASC, m.id ASC"
        ))
        .all(&positional(values))?;
    Ok(rows
        .iter()
        .filter_map(|row| {
            Some((
                text_column(row, "process_id")?.to_owned(),
                text_column(row, "group_id")?.to_owned(),
            ))
        })
        .collect())
}

/// Delete a group and its links in one transaction; true when the group
/// existed.
pub fn remove_group(database: &Database, workspace_id: &str, group_id: &str) -> Result<bool> {
    database.transaction(|| {
        let key = positional(vec![text(workspace_id), text(group_id)]);
        database
            .prepare("DELETE FROM task_group_members WHERE workspace_id = ? AND group_id = ?")
            .run(&key)?;
        Ok(database
            .prepare("DELETE FROM task_groups WHERE workspace_id = ? AND group_id = ?")
            .run(&key)?
            .changes
            > 0)
    })
}
