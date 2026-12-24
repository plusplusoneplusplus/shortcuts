//! The chat lists: process rows as forge's `ProcessIndexEntry` JSON
//! (summaries with reply previews, pinned chats, recent chats), and the
//! lean per-chat heads a group list reads.
//!
//! A row's reply preview is what the chat last said: a finished chat's final
//! answer, a running chat's newest finished note. Reading it needs the chat's
//! last turns, so [`ReplyPreviews`] keeps each one until the chat moves on.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Mutex, MutexGuard, PoisonError};

use serde_json::Value as JsonValue;

use super::domain;
use super::process;
use super::raw_json::{array, js_string_of, parse_raw, write_js_units, Writer};
use super::sql::{integer, placeholders, positional, text, text_column, truthy};
use crate::forge_utils::{final_reply, preview::compute_reply_preview};
use crate::repos::pr_review_state::date_parse;
use crate::schedules::{iso_from_ms, js_trim};
use crate::sqlite::process_reads::{self, ProcessFilter, RecentFilter};
use crate::sqlite::{Database, Result, Row, Value};

/// Latest turns read for a preview: the reply (or a running chat's current
/// and previous request), plus room for display-only rows.
const PREVIEW_TURNS: i64 = 8;
/// Previews kept between list reads. Must exceed the finished chats one list
/// can hold: the oldest go first, so a longer list would drop every preview
/// before it is read again and re-read each chat on every listing.
const PREVIEWS_MAX: usize = 50_000;
/// Chats read at once for one list (the read pool is small).
const PREVIEW_READERS: usize = 4;

/// Every column and both flags come from `idx_processes_ws_heads`, so no
/// `processes` row (and none of its overflow pages) is read; the flag
/// expressions must match the index's text for SQLite to use them. One JSON
/// string for the whole list, so thousands of rows cross the boundary once.
pub fn heads_sql(status_count: usize) -> String {
    let statuses = if status_count == 0 {
        String::new()
    } else {
        format!(" AND status IN ({})", vec!["?"; status_count].join(", "))
    };
    format!(
        "SELECT json_group_array(json_array(id, type, status, archived, pinned_at, start_time, end_time, last_event_at, \
            (CASE WHEN json_valid(metadata) THEN json_type(metadata, '$.dreamStep') END IS NOT NULL), \
            (CASE WHEN json_valid(metadata) THEN COALESCE(json_array_length(metadata, '$.__pendingAskUser'), 0) > 0 \
                OR json_type(metadata, '$.threadResolution') IS NOT NULL END IS 1))) AS heads \
        FROM processes WHERE workspace_id = ?{statuses}"
    )
}

/// [`heads_sql`] for Postgres.
fn postgres_heads_sql(status_count: usize) -> String {
    let statuses = if status_count == 0 {
        String::new()
    } else {
        format!(" AND status IN ({})", placeholders(status_count))
    };
    format!(
        "SELECT json_agg(json_build_array(id, type, status, archived, pinned_at, start_time, end_time, last_event_at, \
            (known AND json_type(metadata, '$.dreamStep') IS NOT NULL)::int, \
            (known AND (COALESCE(json_array_length(metadata, '$.__pendingAskUser'), 0) > 0 \
                OR json_type(metadata, '$.threadResolution') IS NOT NULL))::int))::text AS heads \
        FROM (SELECT *, COALESCE(json_valid(metadata), false) AS known FROM processes \
            WHERE workspace_id = ?{statuses}) AS chats"
    )
}

/// A workspace's chats as `[id, type, status, archived, pinnedAt, startTime,
/// endTime, lastEventAt, hasDreamStep, hasOpenMarks]` rows; all statuses when
/// `statuses` is empty.
pub fn heads_json(database: &Database, workspace_id: &str, statuses: &[String]) -> Result<String> {
    let mut values = vec![text(workspace_id)];
    values.extend(statuses.iter().map(|status| text(status)));
    let sql = if database.is_postgres() { postgres_heads_sql } else { heads_sql };
    let row = database.prepare(sql(statuses.len())).get(&positional(values))?;
    Ok(row.as_ref().and_then(|row| text_column(row, "heads")).unwrap_or("[]").to_owned())
}

/// The index after a process's last turn, read from the turn index alone.
pub fn next_turn_index(database: &Database, id: &str) -> Result<i64> {
    let row = database
        .prepare(
            "SELECT COALESCE(MAX(turn_index), -1) + 1 AS next_idx, COUNT(*) AS turn_count \
             FROM conversation_turns WHERE process_id = ?",
        )
        .get(&positional(vec![text(id)]))?;
    let column = |name| row.as_ref().and_then(|row| integer(row, name)).unwrap_or(0);
    Ok(column("next_idx").max(column("turn_count")))
}

/// A preview as UTF-16 (cutting it can split a surrogate pair), or nothing to show.
type Preview = Option<Vec<u16>>;

#[derive(Default)]
struct PreviewCache {
    by_id: HashMap<String, (u64, String, Preview)>,
    /// Ids by when they were stored, oldest first.
    order: BTreeMap<u64, String>,
    next: u64,
}

/// Reply previews by chat, each valid for one stamp of the chat's row.
#[derive(Default)]
pub struct ReplyPreviews(Mutex<PreviewCache>);

impl ReplyPreviews {
    fn cache(&self) -> MutexGuard<'_, PreviewCache> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn get(&self, id: &str, stamp: &str) -> Option<Preview> {
        let cache = self.cache();
        let (_, kept, preview) = cache.by_id.get(id)?;
        (kept == stamp).then(|| preview.clone())
    }

    fn put(&self, id: &str, stamp: &str, preview: Preview) {
        let mut cache = self.cache();
        let at = cache.next;
        cache.next += 1;
        if let Some((old, ..)) = cache.by_id.insert(id.to_owned(), (at, stamp.to_owned(), preview))
        {
            cache.order.remove(&old);
        }
        cache.order.insert(at, id.to_owned());
        if cache.by_id.len() > PREVIEWS_MAX {
            if let Some((_, oldest)) = cache.order.pop_first() {
                cache.by_id.remove(&oldest);
            }
        }
    }
}

/// `new Date(text).toISOString()`, or the text as stored when it is no date.
fn iso(stored: &str) -> String {
    iso_from_ms(date_parse(stored)).unwrap_or_else(|_| stored.to_owned())
}

/// `JSON.parse` of a JSON column's value as raw text, `None` for NULL or bad JSON.
fn json_column(row: &Row, column: &str) -> Option<String> {
    match row.get(column) {
        None | Some(Value::Null) => None,
        Some(value) => parse_raw(&js_string_of(value)).map(str::to_owned),
    }
}

fn json_field(row: &Row, column: &str) -> Option<JsonValue> {
    serde_json::from_str(&json_column(row, column)?).ok()
}

fn copy_text(out: &mut Writer, key: &str, row: &Row, column: &str) {
    if let Some(value) = text_column(row, column) {
        out.string(key, value);
    }
}

fn copy_json(out: &mut Writer, key: &str, row: &Row, column: &str) {
    if let Some(raw) = json_column(row, column) {
        out.raw(key, &raw);
    }
}

/// The fields every list entry shares, in forge's key order.
fn entry(row: &Row, with_activity: bool) -> Writer {
    let column = |name| text_column(row, name);
    let non_empty = |name| column(name).filter(|value: &&str| !value.is_empty());
    let start = column("start_time").unwrap_or_default();
    let end = non_empty("end_time");
    let mut out = Writer::new();
    out.string("id", column("id").unwrap_or_default());
    copy_text(&mut out, "workspaceId", row, "workspace_id");
    copy_text(&mut out, "status", row, "status");
    out.string("type", non_empty("type").unwrap_or("clarification"));
    out.string("startTime", &iso(start));
    if let Some(end) = end {
        out.string("endTime", &iso(end));
    }
    out.string("promptPreview", column("prompt_preview").unwrap_or_default());
    copy_text(&mut out, "error", row, "error");
    copy_text(&mut out, "parentProcessId", row, "parent_process_id");
    copy_text(&mut out, "title", row, "title");
    copy_text(&mut out, "customTitle", row, "custom_title");
    copy_text(&mut out, "lastMessagePreview", row, "last_message_preview");
    if let Some(duration) =
        end.map(|end| date_parse(end) - date_parse(start)).filter(|ms| ms.is_finite())
    {
        out.value("duration", &Value::Real(duration));
    }
    if let Some(last) = non_empty("last_event_at") {
        out.string("lastEventAt", &iso(last));
    }
    if with_activity {
        out.string("activityAt", &iso(column("last_event_at").unwrap_or(start)));
    }
    copy_text(&mut out, "pinnedAt", row, "pinned_at");
    if truthy(row, "archived") {
        out.raw("archived", "true");
    }
    out
}

/// A workspace's pinned chats, most recently pinned first.
pub fn pinned_json(database: &Database, workspace_id: &str) -> Result<String> {
    let rows = process::get_pinned_process_rows(database, workspace_id)?;
    Ok(array(rows.iter().map(|row| {
        let mut out = entry(row, false);
        copy_text(&mut out, "mode", row, "mode_json");
        copy_text(&mut out, "workItemId", row, "work_item_id_json");
        copy_text(&mut out, "sessionCategory", row, "session_category_json");
        copy_json(&mut out, "compaction", row, "compaction_json");
        copy_json(&mut out, "botControl", row, "bot_control_json");
        out.finish()
    })))
}

/// Recently active chats, newest first.
pub fn recent_json(database: &Database, filter: &RecentFilter) -> Result<String> {
    let rows = process_reads::list_recent_processes(database, filter)?;
    Ok(array(rows.iter().map(|row| {
        let mut out = entry(row, true);
        copy_json(&mut out, "compaction", row, "compaction_json");
        out.finish()
    })))
}

/// How a row's preview is read from the chat's last turns.
#[derive(Clone, Copy, PartialEq)]
enum PreviewKind {
    /// A finished chat's final answer; its opening when those turns hold none.
    FinalReply,
    /// A running chat's newest finished note. Its newest turn may be
    /// mid-stream, so its opening is no fallback.
    LatestNote,
}

/// A chat whose preview must be read from its turns.
struct Miss<'a> {
    index: usize,
    id: &'a str,
    stamp: String,
    opening: &'a str,
    kind: PreviewKind,
}

fn units(value: &str) -> Vec<u16> {
    value.encode_utf16().collect()
}

/// Valid JSON with every lone surrogate escape as `\ufffd`: JavaScript can
/// store half of an emoji a stream cut in two, which `serde_json` refuses.
fn without_lone_surrogates(json: &str) -> String {
    let unit = |at: usize| {
        json.get(at..at + 6)
            .and_then(|escape| escape.strip_prefix("\\u"))
            .and_then(|hex| u16::from_str_radix(hex, 16).ok())
    };
    let mut out = String::with_capacity(json.len());
    let (mut copied, mut from) = (0, 0);
    while let Some(at) = json[from..].find('\\').map(|offset| from + offset) {
        from = at + 2;
        match unit(at) {
            Some(0xD800..=0xDBFF) if matches!(unit(at + 6), Some(0xDC00..=0xDFFF)) => {
                from = at + 12
            }
            Some(0xD800..=0xDFFF) => {
                out.push_str(&json[copied..at]);
                out.push_str("\\ufffd");
                from = at + 6;
                copied = from;
            }
            _ => {}
        }
    }
    out.push_str(&json[copied..]);
    out
}

fn latest_turns(database: &Database, id: &str) -> Result<Vec<JsonValue>> {
    let Some(page) = process::get_process_history(database, id, None, PREVIEW_TURNS, None, true)?
    else {
        return Ok(Vec::new());
    };
    Ok(parse_turns(&domain::turns_json(&page.turns, false)))
}

fn parse_turns(turns: &str) -> Vec<JsonValue> {
    serde_json::from_str(turns)
        .or_else(|_| serde_json::from_str(&without_lone_surrogates(turns)))
        .unwrap_or_default()
}

fn read_preview(database: &Database, miss: &Miss<'_>) -> Preview {
    let opening = match miss.kind {
        PreviewKind::FinalReply => miss.opening,
        PreviewKind::LatestNote => "",
    };
    let said = latest_turns(database, miss.id).ok().and_then(|turns| match miss.kind {
        PreviewKind::FinalReply => final_reply::final_reply_text(&turns),
        PreviewKind::LatestNote => Some(final_reply::latest_note_text(&turns)),
    });
    compute_reply_preview(&units(said.as_deref().unwrap_or(opening)))
}

/// The preview of a finished chat's final answer, `None` when its latest run
/// ended without one. Unlike a list row's preview this reads back as far as
/// the request it answers, and never shows the reply's opening instead.
/// `stamp` changes when the chat runs again; `cache` is for this function only.
pub fn final_reply_preview(
    database: &Database,
    cache: &ReplyPreviews,
    id: &str,
    workspace_id: Option<&str>,
    stamp: &str,
) -> Result<Option<String>> {
    let shown = |preview: Preview| preview.map(|units| String::from_utf16_lossy(&units));
    if let Some(preview) = cache.get(id, stamp) {
        return Ok(shown(preview));
    }
    let mut before = None;
    let answer = loop {
        let page = process::get_process_history(database, id, workspace_id, 4, before, true)?;
        let Some(page) = page else { return Ok(None) };
        let turns = parse_turns(&domain::turns_json(&page.turns, false));
        let answer = final_reply::final_reply_text(&turns);
        let asked = |turn: &JsonValue| {
            string_field(turn, "role") == Some("user")
                && turn.get("steered").and_then(JsonValue::as_bool) != Some(true)
        };
        // Display-only and earlier turns do not answer the latest request.
        let oldest = turns.first().and_then(|turn| turn.get("turnIndex")?.as_i64());
        if answer.is_some() || turns.iter().any(asked) || !page.has_more || oldest.is_none() {
            break answer;
        }
        before = oldest;
    };
    let preview = answer.and_then(|answer| compute_reply_preview(&units(&answer)));
    cache.put(id, stamp, preview.clone());
    Ok(shown(preview))
}

/// Byte sizes of a chat's newest assistant turn, which change whenever a
/// streamed note lands: `last_event_at` does not move while a turn streams.
fn streaming_turn_size(database: &Database, id: &str) -> String {
    let size = database.read(|reader| {
        reader.all(
            "SELECT octet_length(content) AS content, \
             octet_length(timeline) AS timeline \
             FROM conversation_turns WHERE process_id = ? AND role = 'assistant' \
             ORDER BY turn_index DESC LIMIT 1",
            &positional(vec![text(id)]),
        )
    });
    match size {
        Ok(rows) => {
            let length = |column| rows.first().and_then(|row| integer(row, column)).unwrap_or(0);
            format!("{}/{}", length("content"), length("timeline"))
        }
        Err(_) => "x".to_owned(),
    }
}

/// Every row's reply preview: cached, read (a few chats at once), or the
/// opening of its latest reply.
fn reply_previews(database: &Database, cache: &ReplyPreviews, rows: &[Row]) -> Vec<Preview> {
    let mut previews: Vec<Preview> = vec![None; rows.len()];
    let mut misses = Vec::new();
    for (index, row) in rows.iter().enumerate() {
        let Some(opening) = text_column(row, "last_reply_preview").filter(|t| !t.is_empty()) else {
            continue;
        };
        let column = |name| text_column(row, name).unwrap_or_default();
        let (id, status) = (column("id"), column("status"));
        let kind = match status {
            "completed" | "failed" | "cancelled" => PreviewKind::FinalReply,
            "running" => PreviewKind::LatestNote,
            _ => {
                previews[index] = compute_reply_preview(&units(opening));
                continue;
            }
        };
        let mut stamp = format!("{status}|{}|{}", column("last_event_at"), column("end_time"));
        if kind == PreviewKind::LatestNote {
            stamp.push('|');
            stamp.push_str(&streaming_turn_size(database, id));
        }
        match cache.get(id, &stamp) {
            Some(preview) => previews[index] = preview,
            None => misses.push(Miss { index, id, stamp, opening, kind }),
        }
    }
    let read = |miss: &Miss<'_>, database: &Database| {
        let preview = read_preview(database, miss);
        cache.put(miss.id, &miss.stamp, preview.clone());
        (miss.index, preview)
    };
    if misses.len() < 2 {
        for miss in &misses {
            previews[miss.index] = read(miss, database).1;
        }
        return previews;
    }
    let share = misses.len().div_ceil(PREVIEW_READERS);
    std::thread::scope(|scope| {
        let readers: Vec<_> = misses
            .chunks(share)
            .map(|part| {
                let (database, read) = (database.clone(), &read);
                scope.spawn(move || {
                    part.iter().map(|miss| read(miss, &database)).collect::<Vec<_>>()
                })
            })
            .collect();
        for reader in readers {
            for (index, preview) in reader.join().unwrap_or_default() {
                previews[index] = preview;
            }
        }
    });
    previews
}

fn string_field<'a>(value: &'a JsonValue, key: &str) -> Option<&'a str> {
    value.get(key).and_then(JsonValue::as_str)
}

/// The chats matching `filter` as `{ entries, total }`, most recently active
/// first. `last_output` holds when each streaming chat last produced output.
pub fn summaries_json(
    database: &Database,
    cache: &ReplyPreviews,
    filter: &ProcessFilter,
    last_output: &HashMap<String, String>,
) -> Result<String> {
    let page = process_reads::get_process_summaries(database, filter)?;
    let previews = reply_previews(database, cache, &page.rows);
    let entries = page.rows.iter().zip(previews).map(|(row, preview)| {
        let mut out = entry(row, true);
        for (key, column) in [
            ("pendingAskUserCount", "pending_ask_user_count"),
            ("openDecisionCount", "open_decision_count"),
        ] {
            if let Some(count) = integer(row, column).filter(|count| *count > 0) {
                out.value(key, &Value::Integer(count));
            }
        }
        copy_json(&mut out, "compaction", row, "compaction_json");
        copy_json(&mut out, "botControl", row, "bot_control_json");
        if let Some(resolution) = json_field(row, "thread_resolution_json") {
            let resolved = resolution.get("resolved").and_then(JsonValue::as_bool);
            if let (Some(resolved), Some(at)) = (resolved, string_field(&resolution, "at")) {
                let mut nested = Writer::new();
                nested.raw("resolved", if resolved { "true" } else { "false" });
                nested.string("at", at);
                out.raw("resolution", &nested.finish());
            }
        }
        if let Some(preview) = preview {
            let mut raw = String::new();
            write_js_units(&mut raw, &preview);
            out.raw("lastReplyPreview", &raw);
        }
        let live = text_column(row, "live_status").map(js_trim).filter(|live| !live.is_empty());
        if let Some(live) = live {
            out.string("liveStatus", live);
        }
        if text_column(row, "status") == Some("running") {
            if let Some(at) = text_column(row, "id").and_then(|id| last_output.get(id)) {
                out.string("lastOutputAt", at);
            }
        }
        if let Some(retry) = json_field(row, "usage_limit_retry_json") {
            if let Some(fires_at) = string_field(&retry, "firesAt") {
                let mut nested = Writer::new();
                nested.string("firesAt", fires_at);
                if let Some(resets_at) = string_field(&retry, "resetsAt") {
                    nested.string("resetsAt", resets_at);
                }
                out.raw("usageLimitRetry", &nested.finish());
            }
        }
        copy_text(&mut out, "folderId", row, "folder_id");
        out.finish()
    });
    Ok(format!("{{\"entries\":{},\"total\":{}}}", array(entries), page.total))
}
