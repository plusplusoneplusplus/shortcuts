//! Conversation appends and truncation: the turn-index claim an append makes,
//! the activity stamp it leaves on the process, and the destructive rewind.
//!
//! An append runs as several calls inside one TypeScript `db.transaction`,
//! because the turn itself is built by a JavaScript callback from the index
//! claimed here. Each call runs on the writer connection, so the whole
//! sequence commits or rolls back together.

use super::sql::{integer, optional_text, positional, text};
use crate::sqlite::{Database, Result, Row, Value};

fn max_turn_index(database: &Database, process_id: &str) -> Result<i64> {
    Ok(database
        .prepare(
            "SELECT COALESCE(MAX(turn_index), -1) AS max_idx FROM conversation_turns WHERE process_id = ?",
        )
        .get(&positional(vec![text(process_id)]))?
        .and_then(|row| integer(&row, "max_idx"))
        .unwrap_or(-1))
}

/// The index for a turn about to be appended.
///
/// With `filter_streaming`, live streaming placeholders are deleted first,
/// without counting as a history edit, and the assistant placeholder's index
/// is reused unless a later turn already exists. Otherwise the next index
/// after the highest one.
pub fn claim_turn_index(
    database: &Database,
    process_id: &str,
    filter_streaming: bool,
) -> Result<i64> {
    database.transaction(|| {
        let mut stable = None;
        if filter_streaming {
            stable = database
                .prepare(
                    "SELECT turn_index FROM conversation_turns WHERE process_id = ? AND streaming = 1 AND role = 'assistant'",
                )
                .get(&positional(vec![text(process_id)]))?
                .and_then(|row| integer(&row, "turn_index"));
            let removed = database
                .prepare("DELETE FROM conversation_turns WHERE process_id = ? AND streaming = 1")
                .run(&positional(vec![text(process_id)]))?
                .changes;
            // Placeholder replacement is not a destructive history edit.
            database
                .prepare("UPDATE processes SET history_revision = history_revision - ? WHERE id = ?")
                .run(&positional(vec![Value::Integer(removed as i64), text(process_id)]))?;
            if let Some(index) = stable {
                if index <= max_turn_index(database, process_id)? {
                    stable = None;
                }
            }
        }
        match stable {
            Some(index) => Ok(index),
            None => Ok(database
                .prepare(
                    "SELECT COALESCE(MAX(turn_index), -1) + 1 AS next_idx FROM conversation_turns WHERE process_id = ?",
                )
                .get(&positional(vec![text(process_id)]))?
                .and_then(|row| integer(&row, "next_idx"))
                .unwrap_or(0)),
        }
    })
}

/// Stamp `last_event_at` after an append; `preview`, when given, also
/// replaces `last_message_preview` (a user turn's preview).
pub fn touch_process(
    database: &Database,
    process_id: &str,
    last_event_at: &str,
    preview: Option<&str>,
) -> Result<u64> {
    let run = match preview {
        Some(preview) => database
            .prepare(
                "UPDATE processes SET last_event_at = ?, last_message_preview = ? WHERE id = ?",
            )
            .run(&positional(vec![text(last_event_at), text(preview), text(process_id)]))?,
        None => database
            .prepare("UPDATE processes SET last_event_at = ? WHERE id = ?")
            .run(&positional(vec![text(last_event_at), text(process_id)]))?,
    };
    Ok(run.changes)
}

/// Assign both `last_event_at` and `last_message_preview`, NULL included,
/// as recomputed from the turns that survived a truncation.
pub fn set_last_activity(
    database: &Database,
    process_id: &str,
    last_event_at: Option<&str>,
    preview: Option<&str>,
) -> Result<u64> {
    Ok(database
        .prepare("UPDATE processes SET last_event_at = ?, last_message_preview = ? WHERE id = ?")
        .run(&positional(vec![
            optional_text(last_event_at),
            optional_text(preview),
            text(process_id),
        ]))?
        .changes)
}

/// Hard-delete the turns at or after `from_turn_index` and return them in
/// order. Surviving turns keep their indexes.
pub fn truncate_turns(
    database: &Database,
    process_id: &str,
    from_turn_index: i64,
) -> Result<Vec<Row>> {
    database.transaction(|| {
        let values = positional(vec![text(process_id), Value::Integer(from_turn_index)]);
        let removed = database
            .prepare(
                "SELECT * FROM conversation_turns WHERE process_id = ? AND turn_index >= ? ORDER BY turn_index",
            )
            .all(&values)?;
        database
            .prepare("DELETE FROM conversation_turns WHERE process_id = ? AND turn_index >= ?")
            .run(&values)?;
        Ok(super::tool_output::unpack_turn_rows(removed))
    })
}
