//! The tools the latest turn of each chat really had
//! (`conversation_tool_inventory`): one row per process, replaced when a turn
//! begins, filled once when its provider reports its catalog.
//!
//! Ported from coc's `ConversationToolInventoryStore`. The row belongs to the
//! process row, so it follows workspace re-keying and goes with the process.
//! What is stored and what is read back both pass [`sanitize`]: known fields
//! only, within the inventory rule's limits.

use super::sql::{integer, positional, text, text_column};
use crate::agent_rules;
use crate::devtunnel::js::utf16_len;
use crate::ralph::json::Js;
use crate::repo_groups::values::date_parse;
use crate::sqlite::{Database, Error, Parameters, Result, Value};

/// Largest snapshot stored or read, in UTF-8 bytes.
pub const MAX_SNAPSHOT_BYTES: usize = 1024 * 1024;

const SOURCES: [&str; 3] = ["builtin", "coc", "mcp"];
const PROVIDERS: [&str; 4] = ["copilot", "codex", "claude", "freehand"];
const STATUSES: [&str; 3] = ["complete", "partial", "unavailable"];
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

const TABLE: &str = "
    CREATE TABLE IF NOT EXISTS conversation_tool_inventory (
        process_id TEXT PRIMARY KEY REFERENCES processes(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        turn_index INTEGER NOT NULL,
        provider TEXT NOT NULL,
        started_at TEXT NOT NULL,
        snapshot TEXT
    )";

/// The turn a capture belongs to.
#[derive(Clone, Debug, PartialEq)]
pub struct InventoryTurn {
    pub workspace_id: String,
    pub process_id: String,
    pub turn_id: String,
    pub turn_index: f64,
    pub provider: String,
    pub started_at: String,
}

/// What is known about a chat's tools.
#[derive(Clone, Debug, PartialEq)]
pub enum Inventory {
    /// No turn has been captured since the table exists.
    Unavailable,
    /// The latest turn began and its catalog has not arrived.
    Pending(InventoryTurn),
    /// The latest turn's snapshot, as JSON text.
    Captured(InventoryTurn, String),
}

fn invalid(what: &str) -> Error {
    Error::InvalidArgument(what.to_owned())
}

/// Create the table. Idempotent.
pub fn ensure_tool_inventory_table(database: &Database) -> Result<()> {
    database.exec(TABLE)
}

fn named(values: Vec<(&str, Value)>) -> Parameters {
    Parameters::Named(values.into_iter().map(|(name, value)| (name.to_owned(), value)).collect())
}

/// Start a turn: the chat's row becomes pending, which revokes the turn
/// before it. Called before the provider starts.
pub fn begin_turn(database: &Database, turn: &InventoryTurn) -> Result<()> {
    let index = turn.turn_index;
    if turn.workspace_id.is_empty()
        || turn.process_id.is_empty()
        || !PROVIDERS.contains(&turn.provider.as_str())
        || index.fract() != 0.0
        || !(0.0..=MAX_SAFE_INTEGER).contains(&index)
    {
        return Err(invalid("Invalid conversation tool inventory turn"));
    }
    let done = database
        .prepare(
            "INSERT INTO conversation_tool_inventory
                (process_id, turn_id, turn_index, provider, started_at, snapshot)
            SELECT id, @turnId, @turnIndex, @provider, @startedAt, NULL
            FROM processes WHERE id = @processId AND workspace_id = @workspaceId
            ON CONFLICT(process_id) DO UPDATE SET
                turn_id = excluded.turn_id, turn_index = excluded.turn_index,
                provider = excluded.provider, started_at = excluded.started_at, snapshot = NULL",
        )
        .run(&named(vec![
            ("turnId", text(&turn.turn_id)),
            ("turnIndex", Value::Integer(index as i64)),
            ("provider", text(&turn.provider)),
            ("startedAt", text(&turn.started_at)),
            ("processId", text(&turn.process_id)),
            ("workspaceId", text(&turn.workspace_id)),
        ]))?;
    if done.changes != 1 {
        return Err(invalid("Conversation tool inventory owner not found"));
    }
    Ok(())
}

/// Store the turn's inventory. `Ok(false)` for a superseded, deleted,
/// wrong-owner or already captured turn. `unsafe_schemas` are the positions
/// of tools whose schema is an object that is not plain JSON; the inventory
/// rule leaves those tools out and marks their source partial.
pub fn record_inventory(
    database: &Database,
    turn: &InventoryTurn,
    inventory: &str,
    unsafe_schemas: &[u32],
) -> Result<bool> {
    let value = Js::parse(inventory)
        .ok_or_else(|| invalid("Invalid conversation tool inventory snapshot"))?;
    let snapshot = sanitize(&value, unsafe_schemas)?;
    if snapshot.prop("provider") != Js::str(&turn.provider) {
        return Err(invalid("Conversation tool inventory provider mismatch"));
    }
    let done = database
        .prepare(
            "UPDATE conversation_tool_inventory SET snapshot = @snapshot
            WHERE process_id = @processId AND turn_id = @turnId AND provider = @provider
                AND snapshot IS NULL
                AND EXISTS (
                    SELECT 1 FROM processes
                    WHERE id = @processId AND workspace_id = @workspaceId
                )",
        )
        .run(&named(vec![
            ("snapshot", Value::Text(snapshot.to_json())),
            ("processId", text(&turn.process_id)),
            ("workspaceId", text(&turn.workspace_id)),
            ("turnId", text(&turn.turn_id)),
            ("provider", text(&turn.provider)),
        ]))?;
    Ok(done.changes == 1)
}

/// The chat's inventory; `None` when the process is missing or belongs to
/// another workspace.
pub fn read_inventory(
    database: &Database,
    workspace_id: &str,
    process_id: &str,
) -> Result<Option<Inventory>> {
    let row = database
        .prepare(format!(
            "SELECT i.turn_id, i.turn_index, i.provider, i.started_at,
                CASE WHEN length(CAST(i.snapshot AS BLOB)) <= {MAX_SNAPSHOT_BYTES}
                    THEN i.snapshot ELSE NULL END AS snapshot,
                length(CAST(i.snapshot AS BLOB)) AS snapshot_bytes
            FROM processes p LEFT JOIN conversation_tool_inventory i ON p.id = i.process_id
            WHERE p.id = ? AND p.workspace_id = ?"
        ))
        .get(&positional(vec![text(process_id), text(workspace_id)]))?;
    let Some(row) = row else { return Ok(None) };
    let Some(turn_id) = text_column(&row, "turn_id") else {
        return Ok(Some(Inventory::Unavailable));
    };
    if integer(&row, "snapshot_bytes").is_some_and(|bytes| bytes > MAX_SNAPSHOT_BYTES as i64) {
        return Err(invalid("Stored conversation tool inventory exceeds safety limits"));
    }
    let turn = InventoryTurn {
        workspace_id: workspace_id.to_owned(),
        process_id: process_id.to_owned(),
        turn_id: turn_id.to_owned(),
        turn_index: integer(&row, "turn_index").unwrap_or_default() as f64,
        provider: text_column(&row, "provider").unwrap_or_default().to_owned(),
        started_at: text_column(&row, "started_at").unwrap_or_default().to_owned(),
    };
    let Some(stored) = text_column(&row, "snapshot") else {
        return Ok(Some(Inventory::Pending(turn)));
    };
    let value = Js::parse(stored)
        .ok_or_else(|| invalid("Stored conversation tool inventory is not valid JSON"))?;
    let snapshot = sanitize(&value, &[])?;
    if snapshot.prop("provider") != Js::str(&turn.provider) {
        return Err(invalid("Stored conversation tool inventory provider mismatch"));
    }
    Ok(Some(Inventory::Captured(turn, snapshot.to_json())))
}

fn as_str(value: &Js) -> Option<&str> {
    match value {
        Js::Str(text) => Some(text),
        _ => None,
    }
}

fn one_of(value: &Js, allowed: &[&str]) -> bool {
    as_str(value).is_some_and(|value| allowed.contains(&value))
}

fn valid_envelope(value: &Js) -> bool {
    let captured_at = value.prop("capturedAt");
    matches!(value, Js::Obj(_))
        && value.prop("version") == Js::Num(1.0)
        && one_of(&value.prop("provider"), &PROVIDERS)
        && as_str(&captured_at).is_some_and(|at| date_parse(at).is_finite() && utf16_len(at) <= 64)
        && matches!(value.prop("truncated"), Js::Bool(_))
        && matches!(value.prop("tools"), Js::Arr(tools) if tools.len() <= 10_000)
        && matches!(value.prop("categories"), Js::Arr(list) if list.len() == SOURCES.len())
}

fn valid_category(category: &Js) -> bool {
    one_of(&category.prop("source"), &SOURCES)
        && one_of(&category.prop("status"), &STATUSES)
        && match category.prop("reason") {
            Js::Undef => true,
            Js::Str(reason) => utf16_len(&reason) <= 2048,
            _ => false,
        }
}

fn valid_descriptor(tool: &Js) -> bool {
    let optional_string = |value: Js| matches!(value, Js::Undef | Js::Str(_));
    one_of(&tool.prop("source"), &SOURCES)
        && as_str(&tool.prop("name")).is_some()
        && optional_string(tool.prop("description"))
        && (tool.prop("source") != Js::str("mcp") || as_str(&tool.prop("serverName")).is_some())
        && matches!(tool.prop("inputSchema"), Js::Undef | Js::Bool(_) | Js::Obj(_))
}

/// Check the metadata and rebuild the inventory with the inventory rule, so
/// only its bounded, known fields remain.
fn sanitize(value: &Js, unsafe_schemas: &[u32]) -> Result<Js> {
    if !valid_envelope(value) {
        return Err(invalid("Invalid conversation tool inventory snapshot"));
    }
    let (Js::Arr(mut tools), Js::Arr(categories)) = (value.prop("tools"), value.prop("categories"))
    else {
        return Err(invalid("Invalid conversation tool inventory snapshot"));
    };
    if !categories.iter().all(valid_category) {
        return Err(invalid("Invalid conversation tool inventory category"));
    }
    let truncated = value.prop("truncated") == Js::Bool(true);
    let covers = |source: &&str| categories.iter().any(|c| c.prop("source") == Js::str(*source));
    if !SOURCES.iter().all(covers)
        || (truncated && categories.iter().all(|c| c.prop("status") == Js::str("complete")))
    {
        return Err(invalid("Invalid conversation tool inventory completeness"));
    }
    if !tools.iter().all(valid_descriptor) {
        return Err(invalid("Invalid conversation tool inventory descriptor"));
    }
    for index in unsafe_schemas {
        if let Some(tool) = tools.get_mut(*index as usize) {
            *tool = tool.spread(vec![("inputSchema", Js::Null)]);
        }
    }
    let mut snapshot = agent_rules::run(
        "inventory.create",
        &Js::obj(vec![
            ("provider", value.prop("provider")),
            ("capturedAt", value.prop("capturedAt")),
            ("tools", Js::Arr(tools)),
            ("categories", Js::Arr(categories)),
        ]),
    )
    .map_err(Error::InvalidArgument)?;
    if truncated {
        snapshot = snapshot.spread(vec![("truncated", Js::Bool(true))]);
    }
    if snapshot.to_json().len() > MAX_SNAPSHOT_BYTES {
        return Err(invalid("Conversation tool inventory exceeds safety limits"));
    }
    Ok(snapshot)
}
