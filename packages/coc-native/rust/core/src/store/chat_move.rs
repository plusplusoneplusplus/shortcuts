//! A chat's rows, written to a file on one server and stored on another under
//! the same id: the chat itself, its results, turns, latest tool inventory,
//! repeating messages, wake-ups and its request to be resolved. Turn timings stay where they were measured.
//!
//! The file has one JSON line per row, `{"table": …, "row": {…}}`, so a long
//! chat never has to fit in memory as a whole.

use std::io::{BufRead, Write};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value as Json};

use super::sql::{insert_sql, named, positional, text};
use crate::sqlite::{Database, Error, Result, Row, Value};

struct Table {
    name: &'static str,
    /// The column that names the chat.
    chat: &'static str,
    /// The column that names the row.
    key: &'static str,
    /// Holds a number of this database's own, given again on the other side.
    own: Option<&'static str>,
}

/// In the order they are stored: the others refer to the first.
const TABLES: [Table; 7] = [
    Table { name: "processes", chat: "id", key: "id", own: None },
    Table { name: "process_results", chat: "process_id", key: "process_id", own: None },
    Table { name: "conversation_turns", chat: "process_id", key: "id", own: Some("id") },
    Table { name: "conversation_tool_inventory", chat: "process_id", key: "process_id", own: None },
    Table { name: "crons", chat: "process_id", key: "id", own: None },
    Table { name: "wakeups", chat: "process_id", key: "id", own: None },
    Table { name: "thread_resolve_requests", chat: "process_id", key: "process_id", own: None },
];

/// Columns with JSON that names the chat's folder or workspace.
const PLACED_JSON: [&str; 3] = ["metadata", "group_metadata", "active_provider_session"];

/// What changes for a chat on the other server.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Rename {
    /// The workspace ids it is stored under, before and after.
    pub workspace: (String, String),
    /// The sandbox's folder, before and after.
    pub root: (String, String),
}

#[derive(Serialize, Deserialize)]
struct Line {
    table: String,
    row: Map<String, Json>,
}

fn failed(what: impl std::fmt::Display) -> Error {
    Error::InvalidArgument(what.to_string())
}

/// The chats stored under `workspace`, oldest first.
pub fn chats_of(database: &Database, workspace: &str) -> Result<Vec<String>> {
    let sql = "SELECT id FROM processes WHERE workspace_id = ? ORDER BY start_time, id";
    let rows = database.prepare(sql).all(&positional(vec![text(workspace)]))?;
    let id = |row: Row| match row.get("id") {
        Some(Value::Text(id)) => Ok(id.clone()),
        _ => Err(failed("A chat has no id")),
    };
    rows.into_iter().map(id).collect()
}

/// Writes the rows of the chat `id`; an error when there is no such chat.
pub fn write(database: &Database, id: &str, out: &mut impl Write) -> Result<()> {
    database.read_transaction(|| {
        let mut rows = 0;
        for table in &TABLES {
            if !database.has_table(table.name)? {
                continue;
            }
            let Table { name, chat, key, .. } = table;
            let listed = format!("SELECT {key} FROM {name} WHERE {chat} = ? ORDER BY {key}");
            let one = database.prepare(format!("SELECT * FROM {name} WHERE {key} = ?"));
            for at in database.prepare(listed).all(&positional(vec![text(id)]))? {
                let at = at.into_values().collect();
                let Some(mut row) = one.get(&positional(at))? else { continue };
                if let Some(own) = table.own {
                    row.remove(own);
                }
                let row = row.into_iter().map(|(column, value)| Ok((column, to_json(value)?)));
                let line = Line { table: (*name).into(), row: row.collect::<Result<_>>()? };
                serde_json::to_writer(&mut *out, &line).map_err(failed)?;
                out.write_all(b"\n").map_err(failed)?;
                rows += 1;
            }
            if rows == 0 {
                return Err(failed(format!("Chat {id} not found")));
            }
        }
        out.flush().map_err(failed)
    })
}

/// Stores the rows of the chat `id` that [`write`] wrote, in place of a copy
/// from before it moved away, all or none.
pub fn read(database: &Database, id: &str, rename: &Rename, from: impl BufRead) -> Result<()> {
    database.transaction(|| store(database, id, rename, from))
}

/// Whether [`read`] would work, without storing anything.
pub fn check(database: &Database, id: &str, rename: &Rename, from: impl BufRead) -> Result<()> {
    // An error is the only way to roll a transaction back.
    let checked = database.transaction_with(|| match store(database, id, rename, from) {
        Ok(()) => Err(None),
        Err(error) => Err::<(), _>(Some(error)),
    })?;
    checked.or_else(|error| error.map_or(Ok(()), Err))
}

fn store(database: &Database, id: &str, rename: &Rename, from: impl BufRead) -> Result<()> {
    let mut columns = Vec::new();
    for table in &TABLES {
        columns.push(database.columns(table.name)?);
    }
    for (table, columns) in TABLES.iter().zip(&columns).rev() {
        if !columns.is_empty() {
            let delete = format!("DELETE FROM {} WHERE {} = ?", table.name, table.chat);
            database.prepare(delete).run(&positional(vec![text(id)]))?;
        }
    }
    let mut found = false;
    for line in from.lines() {
        let line: Line = serde_json::from_str(&line.map_err(failed)?).map_err(failed)?;
        let index = TABLES.iter().position(|table| table.name == line.table);
        let index = index.ok_or_else(|| failed(format!("Unknown table {}", line.table)))?;
        let table = &TABLES[index];
        let mut row = Row::new();
        for (column, value) in line.row {
            if !columns[index].contains(&column) {
                // Left out, it would be lost without a word.
                let message = "That computer runs an older CoC. Update it first";
                return Err(failed(message));
            }
            row.insert(column, from_json(value)?);
        }
        if row.get(table.chat) != Some(&text(id)) {
            return Err(failed("The packed chat holds rows of another one"));
        }
        found |= index == 0;
        rename.apply(&mut row);
        let names: Vec<&str> = row.keys().map(String::as_str).collect();
        database.prepare(insert_sql(table.name, &names)).run(&named(&names, &row))?;
    }
    match found {
        true => Ok(()),
        false => Err(failed("The packed chat is empty")),
    }
}

impl Rename {
    fn apply(&self, row: &mut Row) {
        for (column, value) in row.iter_mut() {
            let Value::Text(held) = value else { continue };
            match column.as_str() {
                "workspace_id" if *held == self.workspace.0 => *held = self.workspace.1.clone(),
                "working_directory" => {
                    if let Some(moved) = self.path(held) {
                        *held = moved;
                    }
                }
                column if PLACED_JSON.contains(&column) => {
                    if let Ok(mut json) = serde_json::from_str(held) {
                        if self.within(&mut json) {
                            *held = json.to_string();
                        }
                    }
                }
                _ => {}
            }
        }
    }

    /// Renames in every text of `json`; whether there was one.
    fn within(&self, json: &mut Json) -> bool {
        match json {
            Json::String(held) => {
                let moved = match *held == self.workspace.0 {
                    true => Some(self.workspace.1.clone()),
                    false => self.path(held),
                };
                let renamed = moved.is_some();
                if let Some(moved) = moved {
                    *held = moved;
                }
                renamed
            }
            // Counted, so that every one is looked at.
            Json::Array(items) => {
                items.iter_mut().filter_map(|item| self.within(item).then_some(())).count() > 0
            }
            Json::Object(fields) => {
                fields.values_mut().filter_map(|field| self.within(field).then_some(())).count() > 0
            }
            _ => false,
        }
    }

    /// Where a path in the sandbox's folder is on the other server.
    pub fn path(&self, path: &str) -> Option<String> {
        let (from, to) = &self.root;
        let rest = path.strip_prefix(from.as_str())?;
        if !rest.is_empty() && !rest.starts_with(['/', '\\']) {
            return None;
        }
        let separator = if to.contains('\\') { "\\" } else { "/" };
        Some(format!("{to}{}", rest.replace(['/', '\\'], separator)))
    }
}

fn to_json(value: Value) -> Result<Json> {
    Ok(match value {
        Value::Null => Json::Null,
        Value::Integer(value) => value.into(),
        Value::Real(value) => value.into(),
        Value::Text(value) => value.into(),
        Value::Blob(_) => return Err(failed("A chat's row holds binary data")),
    })
}

fn from_json(value: Json) -> Result<Value> {
    match value {
        Json::Null => Ok(Value::Null),
        Json::String(value) => Ok(Value::Text(value)),
        Json::Number(value) => match (value.as_i64(), value.as_f64()) {
            (Some(value), _) => Ok(Value::Integer(value)),
            (_, Some(value)) => Ok(Value::Real(value)),
            _ => Err(failed("The packed chat holds a number out of range")),
        },
        _ => Err(failed("The packed chat holds an unknown value")),
    }
}

#[cfg(test)]
mod tests {
    use super::super::thread_resolves::ThreadResolveRequests;
    use super::super::tool_inventory::ensure_tool_inventory_table;
    use super::super::{cron, schema};
    use super::*;

    fn server() -> Database {
        let database = Database::open(":memory:", false).unwrap();
        schema::initialize(&database).unwrap();
        ensure_tool_inventory_table(&database).unwrap();
        cron::ensure_crons_table(&database).unwrap();
        cron::ensure_wakeups_table(&database).unwrap();
        ThreadResolveRequests::new(database.clone()).unwrap();
        database
    }

    fn add(database: &Database, id: &str) {
        let sql = format!(
            "INSERT INTO processes (id, workspace_id, status, start_time, metadata, \
             working_directory, cumulative_token_usage) VALUES ('{id}', 'ws-a', 'completed', 't', \
             '{{\"workspaceId\":\"ws-a\",\"cwd\":\"/a/sb1/app\",\"note\":\"/a/sb10/x\",\"n\":1}}', \
             '/a/sb1/app', '{{}}');
             INSERT INTO process_results (process_id, result) VALUES ('{id}', 'done');
             INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp) \
             VALUES ('{id}', 0, 'user', 'look in /a/sb1/app', 't'), ('{id}', 1, 'assistant', 'ünï', 't');
             INSERT INTO wakeups (id, process_id, created_at, fires_at, workspace_id) \
             VALUES ('w-{id}', '{id}', 't', 'later', 'ws-a');"
        );
        database.exec(&sql).unwrap();
    }

    fn rename() -> Rename {
        let pair = |from: &str, to: &str| (from.to_owned(), to.to_owned());
        Rename { workspace: pair("ws-a", "ws-b"), root: pair("/a/sb1", "C:\\b\\sb2") }
    }

    fn written(database: &Database, id: &str) -> Vec<u8> {
        let mut out = Vec::new();
        write(database, id, &mut out).unwrap();
        out
    }

    fn all(database: &Database, sql: &str) -> Vec<Row> {
        database.prepare(sql).all(&positional(vec![])).unwrap()
    }

    #[test]
    fn a_chat_arrives_with_its_turns_and_wake_ups() {
        let (from, to) = (server(), server());
        add(&from, "other");
        add(&from, "c1");
        add(&to, "here");
        let packed = written(&from, "c1");
        check(&to, "c1", &rename(), &packed[..]).unwrap();
        assert_eq!(all(&to, "SELECT id FROM processes").len(), 1);
        // The second time it replaces the first.
        assert_eq!(chats_of(&from, "ws-a").unwrap(), ["c1", "other"]);
        for _ in 0..2 {
            read(&to, "c1", &rename(), &packed[..]).unwrap();
        }

        let chat = &all(&to, "SELECT * FROM processes WHERE id = 'c1'")[0];
        assert_eq!(chat["workspace_id"], text("ws-b"));
        assert_eq!(chat["working_directory"], text("C:\\b\\sb2\\app"));
        let Value::Text(metadata) = &chat["metadata"] else { panic!() };
        let metadata: Json = serde_json::from_str(metadata).unwrap();
        let expected = serde_json::json!({
            "workspaceId": "ws-b", "cwd": "C:\\b\\sb2\\app", "note": "/a/sb10/x", "n": 1
        });
        assert_eq!(metadata, expected);
        let turns = |database| {
            let sql = "SELECT turn_index, role, content FROM conversation_turns \
                       WHERE process_id = 'c1' ORDER BY turn_index";
            all(database, sql)
        };
        // What was said is left as it was.
        assert_eq!(turns(&to), turns(&from));
        assert_eq!(turns(&to).len(), 2);
        let result = all(&to, "SELECT result FROM process_results WHERE process_id = 'c1'");
        assert_eq!(result[0]["result"], text("done"));
        let waiting = all(&to, "SELECT workspace_id FROM wakeups WHERE process_id = 'c1'");
        assert_eq!(waiting.len(), 1);
        assert_eq!(waiting[0]["workspace_id"], text("ws-b"));
        assert_eq!(all(&to, "SELECT id FROM processes").len(), 2);
    }

    #[test]
    fn a_chat_that_can_not_be_stored_changes_nothing() {
        let (from, to) = (server(), server());
        add(&from, "c1");
        add(&to, "c1");
        let packed = written(&from, "c1");
        let broken = |line: &str| [&packed[..], line.as_bytes()].concat();
        let newer = broken("{\"table\":\"crons\",\"row\":{\"process_id\":\"c1\",\"new\":1}}\n");
        let foreign = broken("{\"table\":\"process_results\",\"row\":{\"process_id\":\"x\"}}\n");
        let before = written(&to, "c1");
        for (packed, expected) in [
            (newer, "That computer runs an older CoC. Update it first"),
            (foreign, "The packed chat holds rows of another one"),
            (Vec::new(), "The packed chat is empty"),
        ] {
            let error = read(&to, "c1", &rename(), &packed[..]).unwrap_err().to_string();
            assert!(error.contains(expected), "{error}");
            assert!(check(&to, "c1", &rename(), &packed[..]).is_err());
        }
        assert_eq!(written(&to, "c1"), before);
        assert!(write(&to, "gone", &mut Vec::new()).is_err());
    }

    #[test]
    fn every_table_that_names_a_chat_is_known_here() {
        let database = server();
        // Not a chat's own: they stay, or move with what they belong to.
        let left = ["queue_tasks", "schedule_runs", "task_group_members", "turn_performance"];
        for row in all(&database, "SELECT name FROM sqlite_master WHERE type = 'table'") {
            let Value::Text(name) = &row["name"] else { panic!() };
            let names_chat =
                database.columns(name).unwrap().iter().any(|column| column == "process_id");
            let known = TABLES.iter().any(|table| table.name == name)
                || left.contains(&&**name)
                || name.starts_with("sentinel_mirror_");
            assert!(!names_chat || known, "{name}: does it move with its chat?");
        }
    }
}
