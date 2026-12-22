//! Task-group rows to and from the records forge's callers work with.
//!
//! Reads turn `task_groups` and `task_group_members` rows into the JSON of a
//! `TaskGroupRecord`, `TaskGroupSummaryRecord` (record plus `childCount` and
//! `children`) or `TaskGroupChildLink`: camelCase keys in the order the
//! TypeScript mapping wrote them, absent values left out, an unknown status
//! read as `draft`, `extra` kept only when it parses to an object or array.
//! Writes take `JSON.stringify` of a record, or of a partial update that is
//! merged over the stored record (`extra` shallow-merged, as `{ ...a, ...b }`
//! does). Ported from forge's `task-group-store.ts`;
//! `tests/fixtures/queue_domain/golden.json` pins the TypeScript it replaced.

use super::raw_json::{
    array, decode_string, is_one, js_key_order, js_restringify, parse_raw, raw_to_value,
    raw_truthy, spread_entries, write_object, write_value, Object, Writer,
};
use super::task_group::{self, GroupFilter};
use crate::sqlite::{Database, Error, Result, Row, Value};

/// The normalized group lifecycle states; anything else reads as `draft`.
pub const TASK_GROUP_STATUSES: [&str; 5] = ["draft", "running", "completed", "failed", "cancelled"];

/// `new Date().toISOString()`, the default `linkedAt` of a child link.
pub fn now_iso() -> String {
    // Truncate to whole milliseconds first, as `Date` holds no finer time.
    let ms = jiff::Timestamp::now().as_millisecond();
    jiff::Timestamp::from_millisecond(ms)
        .expect("now is in range")
        .strftime("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string()
}

fn column<'a>(row: &'a Row, name: &str) -> &'a Value {
    row.get(name).unwrap_or(&Value::Null)
}

fn is_null(row: &Row, name: &str) -> bool {
    matches!(column(row, name), Value::Null)
}

/// The row's status when it is a known one, else `draft`.
fn status_of(row: &Row) -> &str {
    match column(row, "status") {
        Value::Text(status) if TASK_GROUP_STATUSES.contains(&status.as_str()) => status,
        _ => "draft",
    }
}

/// `extra` as raw JSON when it parses to an object or array.
fn extra_of(row: &Row) -> Option<String> {
    let raw = match column(row, "extra") {
        Value::Null => return None,
        Value::Text(text) => parse_raw(text)?.to_owned(),
        other => {
            let mut out = String::new();
            write_value(&mut out, other);
            out
        }
    };
    (raw.starts_with('{') || raw.starts_with('[')).then_some(raw)
}

fn write_record(out: &mut Writer, row: &Row) {
    out.value("groupId", column(row, "group_id"));
    out.value("workspaceId", column(row, "workspace_id"));
    out.value("type", column(row, "type"));
    out.string("status", status_of(row));
    out.value("createdAt", column(row, "created_at"));
    out.value("updatedAt", column(row, "updated_at"));
    if !is_null(row, "title") {
        out.value("title", column(row, "title"));
    }
    if is_one(row.get("hidden")) {
        out.raw("hidden", "true");
    }
    for (name, key) in [
        ("origin_process_id", "originProcessId"),
        ("parent_group_id", "parentGroupId"),
        ("completed_at", "completedAt"),
    ] {
        if !is_null(row, name) {
            out.value(key, column(row, name));
        }
    }
    if let Some(extra) = extra_of(row) {
        out.raw("extra", &extra);
    }
}

/// A `task_groups` row as a `TaskGroupRecord`.
pub fn record_json(row: &Row) -> String {
    let mut out = Writer::new();
    write_record(&mut out, row);
    out.finish()
}

/// A `task_group_members` row as a `TaskGroupChildLink`.
pub fn link_json(row: &Row) -> String {
    let mut out = Writer::new();
    out.value("role", column(row, "role"));
    out.value("linkedAt", column(row, "linked_at"));
    for (name, key) in [
        ("task_id", "taskId"),
        ("process_id", "processId"),
        ("item_key", "itemKey"),
        ("member_index", "memberIndex"),
    ] {
        if !is_null(row, name) {
            out.value(key, column(row, name));
        }
    }
    out.finish()
}

/// A group row and its member rows as a `TaskGroupSummaryRecord`.
pub fn summary_json<'a>(row: &Row, members: impl IntoIterator<Item = &'a Row>) -> String {
    let children: Vec<String> = members.into_iter().map(link_json).collect();
    let mut out = Writer::new();
    write_record(&mut out, row);
    out.raw("childCount", &children.len().to_string());
    out.raw("children", &array(children));
    out.finish()
}

/// One group with its children, or `None` when it does not exist.
pub fn get_group_json(
    database: &Database,
    workspace_id: &str,
    group_id: &str,
) -> Result<Option<String>> {
    Ok(task_group::get_group(database, workspace_id, group_id)?
        .map(|found| summary_json(&found.group, &found.members)))
}

/// The oldest group with this id in any workspace, as a record without children.
pub fn find_group_anywhere_json(
    database: &Database,
    group_id: &str,
    group_type: Option<&str>,
) -> Result<Option<String>> {
    Ok(task_group::find_group_anywhere(database, group_id, group_type)?.as_ref().map(record_json))
}

/// A workspace's matching groups with their children, most recently updated first.
pub fn list_groups_json(
    database: &Database,
    workspace_id: &str,
    filter: &GroupFilter,
) -> Result<String> {
    let list = task_group::list_groups(database, workspace_id, filter)?;
    Ok(array(list.groups.iter().map(|group| {
        let id = column(group, "group_id");
        summary_json(group, list.members.iter().filter(|member| column(member, "group_id") == id))
    })))
}

/// A group's children as a JSON array of links.
pub fn get_children_json(
    database: &Database,
    workspace_id: &str,
    group_id: &str,
) -> Result<String> {
    Ok(array(task_group::get_member_rows(database, workspace_id, group_id)?.iter().map(link_json)))
}

/// `{ groupId, link }` for the group a process most recently joined.
pub fn find_membership_json(
    database: &Database,
    workspace_id: &str,
    process_id: &str,
    group_type: Option<&str>,
) -> Result<Option<String>> {
    Ok(task_group::find_membership(database, workspace_id, process_id, group_type)?.map(|row| {
        let mut out = Writer::new();
        out.value("groupId", column(&row, "group_id"));
        out.raw("link", &link_json(&row));
        out.finish()
    }))
}

fn invalid(message: &str) -> Error {
    Error::InvalidArgument(message.to_owned())
}

/// `field ?? null` bound as a column.
fn nullable(raw: Option<&str>, field: &str) -> Result<Value> {
    raw.map_or(Ok(Value::Null), |raw| raw_to_value(raw, field))
}

/// A string argument the record names its group by.
fn key_of(record: &Object, field: &str) -> Result<String> {
    record
        .get(field)
        .and_then(decode_string)
        .ok_or_else(|| invalid(&format!("task group {field} must be a string")))
}

/// Insert a group or update it (see [`task_group::upsert_group`]) from
/// `JSON.stringify` of a record; returns the stored group with its children.
pub fn upsert_group_json(database: &Database, record_json: &str) -> Result<Option<String>> {
    let record =
        Object::parse(record_json).ok_or_else(|| invalid("task group must be a JSON object"))?;
    let workspace_id = key_of(&record, "workspaceId")?;
    let group_id = key_of(&record, "groupId")?;
    let mut row = Row::new();
    row.insert("workspace_id".into(), Value::Text(workspace_id.clone()));
    row.insert("group_id".into(), Value::Text(group_id.clone()));
    row.insert("type".into(), nullable(record.get("type"), "type")?);
    row.insert("title".into(), nullable(record.get("title"), "title")?);
    row.insert("status".into(), nullable(record.get("status"), "status")?);
    row.insert(
        "hidden".into(),
        Value::Integer(i64::from(record.get("hidden").is_some_and(raw_truthy))),
    );
    for (name, key) in [
        ("origin_process_id", "originProcessId"),
        ("parent_group_id", "parentGroupId"),
        ("created_at", "createdAt"),
        ("updated_at", "updatedAt"),
        ("completed_at", "completedAt"),
    ] {
        row.insert(name.into(), nullable(record.get(key), key)?);
    }
    // `JSON.stringify(record.extra)` when present, `null` included.
    row.insert(
        "extra".into(),
        record.get("extra").map_or(Value::Null, |raw| Value::Text(raw.to_owned())),
    );
    task_group::upsert_group(database, &row)?;
    get_group_json(database, &workspace_id, &group_id)
}

/// Merge a partial update over a stored group and write it back; returns the
/// updated group with its children, or `None` when it does not exist.
///
/// An update field present in the JSON replaces the stored one (`null`
/// included); `extra` is merged as `{ ...stored.extra, ...update.extra }`.
/// Fields left out keep the stored record's values as read, so an unknown
/// status is written back as `draft` and readable `extra` re-encoded.
pub fn update_group_json(
    database: &Database,
    workspace_id: &str,
    group_id: &str,
    updates_json: &str,
) -> Result<Option<String>> {
    let updates = Object::parse(updates_json)
        .ok_or_else(|| invalid("task group update must be a JSON object"))?;
    let Some(existing) = task_group::get_group(database, workspace_id, group_id)? else {
        return Ok(None);
    };
    let stored = &existing.group;
    let mut row = Row::new();
    row.insert("workspace_id".into(), column(stored, "workspace_id").clone());
    row.insert("group_id".into(), column(stored, "group_id").clone());
    row.insert("type".into(), column(stored, "type").clone());
    row.insert("created_at".into(), column(stored, "created_at").clone());
    row.insert("updated_at".into(), nullable(updates.get("updatedAt"), "updatedAt")?);
    row.insert(
        "status".into(),
        match updates.get("status") {
            Some(raw) => raw_to_value(raw, "status")?,
            None => Value::Text(status_of(stored).to_owned()),
        },
    );
    let hidden = match updates.get("hidden") {
        Some(raw) => raw_truthy(raw),
        None => is_one(stored.get("hidden")),
    };
    row.insert("hidden".into(), Value::Integer(i64::from(hidden)));
    for (name, key) in [
        ("title", "title"),
        ("origin_process_id", "originProcessId"),
        ("parent_group_id", "parentGroupId"),
        ("completed_at", "completedAt"),
    ] {
        let value = match updates.get(key) {
            Some(raw) => raw_to_value(raw, key)?,
            None => column(stored, name).clone(),
        };
        row.insert(name.into(), value);
    }
    let stored_extra = extra_of(stored);
    let extra = match updates.get("extra") {
        Some(update) => {
            let mut merged = Object::default();
            for (key, value) in stored_extra.as_deref().map(spread_entries).unwrap_or_default() {
                merged.set(&key, value);
            }
            for (key, value) in spread_entries(update) {
                merged.set(&key, value);
            }
            let mut out = String::new();
            write_object(&mut out, js_key_order(merged.entries), true);
            Value::Text(out)
        }
        None => stored_extra.map_or(Value::Null, |raw| Value::Text(js_restringify(&raw))),
    };
    row.insert("extra".into(), extra);
    task_group::upsert_group(database, &row)?;
    get_group_json(database, workspace_id, group_id)
}
