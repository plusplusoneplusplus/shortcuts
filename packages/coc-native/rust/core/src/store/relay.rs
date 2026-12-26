//! Bounded, transcript-free reads for relays and ownership checks.

use super::search_index::THREAD_RESULT_PREFIX;
use super::sql::{integer, positional, text, text_column, truthy};
use crate::ralph::json::Js;
use crate::repo_groups::values::date_parse;
use crate::sqlite::{Database, Result, Row, Value};

/// `id`, `status`, `error`, and the metadata's `owner` (`$.workspaceId`) and
/// `mode`, NULL when the metadata is not valid JSON.
pub fn get_process_owner_row(database: &Database, id: &str) -> Result<Option<Row>> {
    database
        .prepare(
            "SELECT id, status, error, \
                    CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.workspaceId') END AS owner, \
                    CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.mode') END AS mode \
             FROM processes WHERE id = ?",
        )
        .get(&positional(vec![text(id)]))
}

fn exists(database: &Database, sql: &str, values: Vec<Value>) -> Result<bool> {
    Ok(database.prepare(sql).get(&positional(values))?.is_some())
}

/// A user turn carries the relay request.
pub fn has_relay_user_turn(
    database: &Database,
    process_id: &str,
    request_id: &str,
) -> Result<bool> {
    exists(
        database,
        "SELECT 1 FROM conversation_turns \
         WHERE process_id = ? AND relay_request_id = ? AND role = 'user' LIMIT 1",
        vec![text(process_id), text(request_id)],
    )
}

/// The index of the user turn that carries the relay request.
pub fn relay_turn_index(
    database: &Database,
    process_id: &str,
    request_id: &str,
) -> Result<Option<i64>> {
    let row = database
        .prepare(
            "SELECT turn_index FROM conversation_turns \
             WHERE process_id = ? AND relay_request_id = ? AND role = 'user' LIMIT 1",
        )
        .get(&positional(vec![text(process_id), text(request_id)]))?;
    Ok(row.and_then(|row| integer(&row, "turn_index")))
}

/// Whether a turn of the chat was started by the delivery `delivery_id`.
pub fn has_delivery_turn(database: &Database, process_id: &str, delivery_id: &str) -> Result<bool> {
    exists(
        database,
        "SELECT 1 FROM conversation_turns WHERE process_id = ? AND role = 'user' \
         AND json_extract(turn_source, '$.deliveryId') = ? LIMIT 1",
        vec![text(process_id), text(delivery_id)],
    )
}

/// The chat's user turns, oldest first, as `{at, turnSource, relayRequestId,
/// content}`: the text only of those that hold `marker`, since it can be long.
pub fn user_turns(database: &Database, process_id: &str, marker: &str) -> Result<Vec<Js>> {
    let rows = database
        .prepare(
            "SELECT timestamp, turn_source, relay_request_id, \
                CASE WHEN instr(content, ?) > 0 THEN content END AS content \
             FROM conversation_turns WHERE process_id = ? AND role = 'user' ORDER BY turn_index",
        )
        .all(&positional(vec![text(marker), text(process_id)]))?;
    let column = |row: &Row, name: &str| match row.get(name) {
        Some(Value::Text(text)) => Js::str(&**text),
        _ => Js::Undef,
    };
    let turn = |row: &Row| {
        let at = date_parse(&column(row, "timestamp").js_string());
        Js::obj(vec![
            ("at", Js::Num(at)),
            ("turnSource", column(row, "turn_source")),
            ("relayRequestId", column(row, "relay_request_id")),
            ("content", column(row, "content")),
        ])
    };
    Ok(rows.iter().map(turn).collect())
}

/// Whether a person wrote the chat's last message: no timer, trigger or other
/// chat did, and it is no thread's result, whose request starts with `receipt`.
pub fn person_wrote_last(database: &Database, process_id: &str, receipt: &str) -> Result<bool> {
    let row = database
        .prepare(
            "SELECT turn_source IS NULL AND instr(COALESCE(relay_request_id, ''), ?) <> 1 AS person \
             FROM conversation_turns WHERE process_id = ? AND role = 'user' \
             ORDER BY turn_index DESC LIMIT 1",
        )
        .get(&positional(vec![text(receipt), text(process_id)]))?;
    Ok(row.and_then(|row| integer(&row, "person")) == Some(1))
}

/// A queued pending message carries the relay request.
pub fn has_relay_pending_message(
    database: &Database,
    process_id: &str,
    request_id: &str,
) -> Result<bool> {
    exists(
        database,
        "SELECT 1 FROM processes p, \
            json_each(CASE WHEN json_valid(p.metadata) THEN p.metadata ELSE '{}' END, '$.__pendingMessages') pending \
         WHERE p.id = ? AND json_extract(pending.value, '$.relayRequestId') = ? LIMIT 1",
        vec![text(process_id), text(request_id)],
    )
}

/// The relay request was admitted: as a user turn or a pending message.
pub fn has_relay_request_admission(
    database: &Database,
    process_id: &str,
    request_id: &str,
) -> Result<bool> {
    Ok(has_relay_user_turn(database, process_id, request_id)?
        || has_relay_pending_message(database, process_id, request_id)?)
}

/// Any turn carries the relay request.
pub fn has_relay_receipt_turn(
    database: &Database,
    process_id: &str,
    request_id: &str,
) -> Result<bool> {
    exists(
        database,
        "SELECT 1 FROM conversation_turns WHERE process_id = ? AND relay_request_id = ? LIMIT 1",
        vec![text(process_id), text(request_id)],
    )
}

/// The last settled assistant turn of a relay exchange, when it failed.
#[derive(Clone, Debug, PartialEq)]
pub struct RelayFailure {
    pub interrupted: bool,
    pub interruption_reason: Option<String>,
    pub content: String,
}

/// Where a relay request stands, from one consistent snapshot.
#[derive(Clone, Debug, PartialEq)]
pub struct RelayProjection {
    /// A user turn carries the request.
    pub found: bool,
    /// A pending message carries the request.
    pub pending: bool,
    /// A later user turn closed the exchange.
    pub closed: bool,
    /// The latest settled, uninterrupted assistant answer (NULL content as "").
    pub answer: Option<String>,
    pub failure: Option<RelayFailure>,
}

/// Project a relay request's exchange: the user turn that carries it up to
/// the next user turn, and its settled (finished, not display-only)
/// assistant turns.
pub fn get_relay_request_projection(
    database: &Database,
    process_id: &str,
    request_id: &str,
) -> Result<RelayProjection> {
    database.transaction(|| {
        let pending = has_relay_pending_message(database, process_id, request_id)?;
        let start = database
            .prepare(
                "SELECT turn_index FROM conversation_turns \
                 WHERE process_id = ? AND relay_request_id = ? AND role = 'user' \
                 ORDER BY turn_index LIMIT 1",
            )
            .get(&positional(vec![text(process_id), text(request_id)]))?
            .and_then(|row| integer(&row, "turn_index"));
        let Some(start) = start else {
            return Ok(RelayProjection {
                found: false,
                pending,
                closed: false,
                answer: None,
                failure: None,
            });
        };
        let next = database
            .prepare(
                "SELECT turn_index FROM conversation_turns \
                 WHERE process_id = ? AND role = 'user' AND turn_index > ? \
                 ORDER BY turn_index LIMIT 1",
            )
            .get(&positional(vec![text(process_id), Value::Integer(start)]))?
            .and_then(|row| integer(&row, "turn_index"));
        let end = next.unwrap_or(i64::MAX);
        let settled =
            "process_id = ? AND turn_index > ? AND turn_index < ? AND role = 'assistant' \
                       AND COALESCE(streaming, 0) = 0 AND COALESCE(display_only, 0) = 0";
        let window =
            || positional(vec![text(process_id), Value::Integer(start), Value::Integer(end)]);
        let answer = database
            .prepare(format!(
                "SELECT content FROM conversation_turns \
                 WHERE {settled} AND COALESCE(interrupted, 0) = 0 \
                 ORDER BY turn_index DESC LIMIT 1"
            ))
            .get(&window())?
            .map(|row| text_column(&row, "content").unwrap_or_default().to_owned());
        let last = database
            .prepare(format!(
                "SELECT interrupted, interruption_reason, content FROM conversation_turns \
                 WHERE {settled} \
                 ORDER BY turn_index DESC LIMIT 1"
            ))
            .get(&window())?;
        let failure = last.and_then(|row| {
            let interrupted = truthy(&row, "interrupted");
            let reason = text_column(&row, "interruption_reason").map(str::to_owned);
            let content = text_column(&row, "content").unwrap_or_default().to_owned();
            (interrupted || reason.is_some() || content.starts_with("Error: "))
                .then_some(RelayFailure { interrupted, interruption_reason: reason, content })
        });
        Ok(RelayProjection { found: true, pending, closed: next.is_some(), answer, failure })
    })
}

/// A thread's report as its project chat holds it.
pub struct ThreadReport {
    pub content: String,
    pub receipt: String,
    pub timestamp: String,
}

/// The messages of a project's chat that hold results of its threads.
pub fn thread_reports(
    database: &Database,
    workspace_id: &str,
    process_id: &str,
) -> Result<Vec<ThreadReport>> {
    let rows = database
        .prepare(
            "SELECT t.content, t.relay_request_id AS receipt, t.timestamp \
             FROM conversation_turns t JOIN processes p ON p.id = t.process_id \
             WHERE p.workspace_id = ? AND t.process_id = ? AND t.role = 'user' \
               AND t.relay_request_id LIKE 'thread-report-%' AND t.content LIKE ?",
        )
        .all(&positional(vec![
            text(workspace_id),
            text(process_id),
            text(&format!("%{THREAD_RESULT_PREFIX}%")),
        ]))?;
    let column = |row: &Row, name| text_column(row, name).unwrap_or_default().to_owned();
    Ok(rows
        .iter()
        .map(|row| ThreadReport {
            content: column(row, "content"),
            receipt: column(row, "receipt"),
            timestamp: column(row, "timestamp"),
        })
        .collect())
}
