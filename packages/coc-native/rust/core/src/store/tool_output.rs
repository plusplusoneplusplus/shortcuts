//! Each tool call's args and result stored once per turn.
//!
//! A turn used to keep every tool result in its timeline's `tool-complete`
//! item and again in `tool_calls`, and every tool's args in the `tool-start`
//! item, the `tool-complete` item and `tool_calls`. Tool output dwarfs message
//! text, so those copies made up most of `conversation_turns`.
//!
//! On write ([`pack_turn_tool_data`]), a value byte-for-byte equal to one
//! already stored earlier in the turn is replaced by a marker that names
//! where it lives:
//!   - a timeline item's `args` equal to the first timeline item's args for
//!     the same call id → `argsFrom: "prev"`;
//!   - a `tool_calls` entry's `args` equal to the first timeline item's args
//!     for its id → `argsFrom: "timeline"`;
//!   - a `tool_calls` entry's `result` equal to the last timeline result for
//!     its id → `resultFrom: "timeline"`.
//!
//! On read ([`unpack_turn_tool_data`]) the markers are replaced by the values
//! they point to, so callers see exactly what was written. The store packs
//! every turn it inserts and unpacks every turn row it returns, so neither
//! TypeScript nor any other reader sees a marker.
//!
//! Columns are `JSON.stringify` output. Values are compared and copied as
//! their raw JSON text and never re-encoded, so lone surrogates, number
//! spellings and key order survive exactly; only objects that change are
//! rewritten. Ported from forge's `tool-output-dedupe.ts`.

use std::borrow::Cow;
use std::collections::HashMap;
use std::fmt;

use serde::de::{Deserialize, Deserializer, MapAccess, Visitor};
use serde_json::value::RawValue;

use crate::sqlite::{Database, Parameters, Result as SqliteResult, Row, Value};
use crate::transcripts::json::write_js_string;

/// Marker value: the field's value is stored on an earlier timeline item.
pub const FROM_PREV: &str = "\"prev\"";
/// Marker value: the field's value is stored on the turn's timeline.
pub const FROM_TIMELINE: &str = "\"timeline\"";

/// Fields of a chat executor result that the final assistant turn already
/// stores; the run result keeps only the rest (response, session id, usage).
const TURN_ONLY_RESULT_FIELDS: [&str; 3] = ["toolCalls", "timeline", "pendingSuggestions"];

/// One JSON object as `(key, raw value text)` pairs in order. A duplicate key
/// keeps its first position and takes the last value, as `JSON.parse` does.
#[derive(Clone, Debug)]
pub(super) struct Object<'a> {
    pub(super) entries: Vec<(String, Cow<'a, str>)>,
}

impl<'a> Object<'a> {
    /// `value` when it is a JSON object, else `None`.
    pub(super) fn parse(value: &'a str) -> Option<Self> {
        if !value.starts_with('{') {
            return None;
        }
        serde_json::from_str::<Entries<'a>>(value).ok().map(|entries| Object { entries: entries.0 })
    }

    pub(super) fn get(&self, key: &str) -> Option<&str> {
        self.entries.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_ref())
    }

    /// A value still borrowed from the parsed text, with that text's lifetime.
    fn borrowed(&self, key: &str) -> Option<&'a str> {
        match self.entries.iter().find(|(k, _)| k == key) {
            Some((_, Cow::Borrowed(value))) => Some(value),
            _ => None,
        }
    }

    pub(super) fn remove(&mut self, key: &str) {
        self.entries.retain(|(k, _)| k != key);
    }

    /// `obj[key] = value`: replaced in place, or appended when absent.
    pub(super) fn set(&mut self, key: &str, value: Cow<'a, str>) {
        match self.entries.iter_mut().find(|(k, _)| k == key) {
            Some(entry) => entry.1 = value,
            None => self.entries.push((key.to_owned(), value)),
        }
    }

    pub(super) fn write(&self) -> String {
        let size = self.entries.iter().map(|(k, v)| k.len() + v.len() + 4).sum::<usize>() + 2;
        let mut out = String::with_capacity(size);
        out.push('{');
        for (index, (key, value)) in self.entries.iter().enumerate() {
            if index > 0 {
                out.push(',');
            }
            write_js_string(&mut out, key);
            out.push(':');
            out.push_str(value);
        }
        out.push('}');
        out
    }
}

struct Entries<'a>(Vec<(String, Cow<'a, str>)>);

impl<'de: 'a, 'a> Deserialize<'de> for Entries<'a> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct EntriesVisitor;
        impl<'de> Visitor<'de> for EntriesVisitor {
            type Value = Entries<'de>;

            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("a JSON object")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Entries<'de>, A::Error> {
                let mut entries: Vec<(String, Cow<'de, str>)> = Vec::new();
                while let Some((key, value)) = map.next_entry::<String, &'de RawValue>()? {
                    let value = Cow::Borrowed(value.get());
                    match entries.iter_mut().find(|(k, _)| *k == key) {
                        Some(entry) => entry.1 = value,
                        None => entries.push((key, value)),
                    }
                }
                Ok(Entries(entries))
            }
        }
        deserializer.deserialize_map(EntriesVisitor)
    }
}

/// The raw items of a JSON array, or `None` for anything else.
pub(super) fn parse_array(text: &str) -> Option<Vec<&str>> {
    if !text.trim_start().starts_with('[') {
        return None;
    }
    serde_json::from_str::<Vec<&RawValue>>(text)
        .ok()
        .map(|items| items.into_iter().map(RawValue::get).collect())
}

fn write_array(items: &[Cow<'_, str>]) -> String {
    let mut out = String::with_capacity(items.iter().map(|item| item.len() + 1).sum::<usize>() + 2);
    out.push('[');
    for (index, item) in items.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push_str(item);
    }
    out.push(']');
    out
}

/// [`call_id`], [`args_text`] and [`string_result`] of an unchanged object,
/// with the parsed text's lifetime.
fn borrowed_id<'a>(tool_call: &Object<'a>) -> Option<&'a str> {
    tool_call.borrowed("id").filter(|id| id.starts_with('"') && *id != "\"\"")
}

fn borrowed_args<'a>(tool_call: &Object<'a>) -> Option<&'a str> {
    tool_call.borrowed("args").filter(|args| *args != "null")
}

fn borrowed_result<'a>(tool_call: &Object<'a>) -> Option<&'a str> {
    tool_call.borrowed("result").filter(|result| result.starts_with('"'))
}

/// A call id as its raw text: a non-empty JSON string.
fn call_id<'o>(tool_call: &'o Object<'_>) -> Option<&'o str> {
    tool_call.get("id").filter(|id| id.starts_with('"') && *id != "\"\"")
}

/// Args worth sharing: present and not `null`.
fn args_text<'o>(tool_call: &'o Object<'_>) -> Option<&'o str> {
    tool_call.get("args").filter(|args| *args != "null")
}

/// A string result, as its raw text.
fn string_result<'o>(tool_call: &'o Object<'_>) -> Option<&'o str> {
    tool_call.get("result").filter(|result| result.starts_with('"'))
}

/// One timeline item, with its `toolCall` parsed when it is an object.
struct Item<'a> {
    raw: &'a str,
    object: Option<Object<'a>>,
    tool_call: Option<Object<'a>>,
    changed: bool,
}

impl<'a> Item<'a> {
    fn parse(raw: &'a str) -> Self {
        let object = Object::parse(raw);
        let tool_call =
            object.as_ref().and_then(|o| o.borrowed("toolCall")).and_then(Object::parse);
        Item { raw, object, tool_call, changed: false }
    }

    fn text(&self) -> Cow<'a, str> {
        match (&self.object, &self.tool_call) {
            (Some(object), Some(tool_call)) if self.changed => {
                let mut object = object.clone();
                object.set("toolCall", Cow::Owned(tool_call.write()));
                Cow::Owned(object.write())
            }
            _ => Cow::Borrowed(self.raw),
        }
    }
}

fn parse_items(text: &str) -> Option<Vec<Item<'_>>> {
    parse_array(text).map(|items| items.into_iter().map(Item::parse).collect())
}

/// True when stored turn JSON holds markers that [`pack_turn_tool_data`] wrote.
pub fn is_packed_text(text: Option<&str>) -> bool {
    text.is_some_and(|text| text.contains("\"argsFrom\"") || text.contains("\"resultFrom\""))
}

/// A turn's `timeline` and `tool_calls` with shared values stored once.
/// `tool_calls` `None` stays `None`. A timeline that is not a JSON array
/// (it always is when the store writes it) is returned as given.
pub fn pack_turn_tool_data(timeline: &str, tool_calls: Option<&str>) -> (String, Option<String>) {
    match pack(timeline, tool_calls.map(Some)) {
        Some((timeline, tool_calls)) => (timeline, tool_calls),
        None => (timeline.to_owned(), tool_calls.map(str::to_owned)),
    }
}

/// `tool_calls`: `None` is `undefined`, `Some(None)` a parsed `null`. Returns
/// `None` when the timeline is not an array.
fn pack(timeline: &str, tool_calls: Option<Option<&str>>) -> Option<(String, Option<String>)> {
    let calls = tool_calls.flatten();
    if !timeline.contains("\"toolCall\"") {
        // No timeline tool call: nothing to share in either column.
        parse_array(timeline)?;
        return Some((timeline.to_owned(), calls.map(str::to_owned)));
    }
    let mut items = parse_items(timeline)?;

    // The timeline as written: first args and last string result per call id.
    let mut first_args: HashMap<&str, &str> = HashMap::new();
    let mut last_result: HashMap<&str, &str> = HashMap::new();
    for item in &items {
        let Some(tool_call) = &item.tool_call else { continue };
        let Some(id) = borrowed_id(tool_call) else { continue };
        if let Some(args) = borrowed_args(tool_call) {
            first_args.entry(id).or_insert(args);
        }
        if let Some(result) = borrowed_result(tool_call) {
            last_result.insert(id, result);
        }
    }

    let packed_calls = calls.map(|calls| match parse_array(calls) {
        Some(entries) if !entries.is_empty() && !items.is_empty() => {
            pack_tool_calls(calls, &entries, &first_args, &last_result)
        }
        _ => calls.to_owned(),
    });

    // Timeline args after the first copy point back to it.
    let mut seen: HashMap<&str, &str> = HashMap::new();
    for item in &mut items {
        let Some(tool_call) = &mut item.tool_call else { continue };
        let Some(id) = borrowed_id(tool_call) else { continue };
        let Some(args) = borrowed_args(tool_call) else { continue };
        match seen.get(id) {
            None => {
                seen.insert(id, args);
            }
            Some(first) if *first == args => {
                tool_call.remove("args");
                tool_call.set("argsFrom", Cow::Borrowed(FROM_PREV));
                item.changed = true;
            }
            Some(_) => {}
        }
    }
    let timeline = if items.iter().any(|item| item.changed) {
        write_array(&items.iter().map(Item::text).collect::<Vec<_>>())
    } else {
        timeline.to_owned()
    };
    Some((timeline, packed_calls))
}

fn pack_tool_calls(
    text: &str,
    entries: &[&str],
    first_args: &HashMap<&str, &str>,
    last_result: &HashMap<&str, &str>,
) -> String {
    let mut changed = false;
    let items = entries
        .iter()
        .map(|raw| {
            let Some(mut tool_call) = Object::parse(raw) else { return Cow::Borrowed(*raw) };
            let Some(id) = borrowed_id(&tool_call) else { return Cow::Borrowed(*raw) };
            let mut touched = false;
            if let Some(args) = borrowed_args(&tool_call) {
                if first_args.get(id) == Some(&args) {
                    tool_call.remove("args");
                    tool_call.set("argsFrom", Cow::Borrowed(FROM_TIMELINE));
                    touched = true;
                }
            }
            if let Some(result) = borrowed_result(&tool_call) {
                if last_result.get(id) == Some(&result) {
                    tool_call.remove("result");
                    tool_call.set("resultFrom", Cow::Borrowed(FROM_TIMELINE));
                    touched = true;
                }
            }
            if touched {
                changed = true;
                Cow::Owned(tool_call.write())
            } else {
                Cow::Borrowed(*raw)
            }
        })
        .collect::<Vec<_>>();
    if changed {
        write_array(&items)
    } else {
        text.to_owned()
    }
}

/// A packed turn's columns with every marker resolved, or `None` when
/// neither column holds a marker (or the timeline is not an array) and both
/// read back as stored. `Some` carries the new `tool_calls` and `timeline`;
/// a column that did not change comes back as given.
pub fn unpack_turn_tool_data(
    tool_calls: Option<&str>,
    timeline: Option<&str>,
) -> Option<(Option<String>, Option<String>)> {
    if !is_packed_text(timeline) && !is_packed_text(tool_calls) {
        return None;
    }
    let timeline_text = timeline?;
    let mut items = parse_items(timeline_text)?;

    // Timeline `argsFrom: "prev"` → the first args for the id.
    let mut first: HashMap<String, String> = HashMap::new();
    for item in &mut items {
        let Some(tool_call) = &mut item.tool_call else { continue };
        let Some(id) = call_id(tool_call).map(str::to_owned) else { continue };
        if tool_call.get("argsFrom") == Some(FROM_PREV) {
            if let Some(args) = first.get(&id) {
                tool_call.set("args", Cow::Owned(args.clone()));
            }
            tool_call.remove("argsFrom");
            item.changed = true;
        } else if let Some(args) = args_text(tool_call) {
            first.entry(id).or_insert_with(|| args.to_owned());
        }
    }

    let calls = match tool_calls.and_then(|text| parse_array(text).map(|entries| (text, entries))) {
        Some((text, entries)) => Some(unpack_tool_calls(text, &entries, &items)),
        None => tool_calls.map(str::to_owned),
    };
    let timeline = if items.iter().any(|item| item.changed) {
        write_array(&items.iter().map(Item::text).collect::<Vec<_>>())
    } else {
        timeline_text.to_owned()
    };
    Some((calls, Some(timeline)))
}

fn unpack_tool_calls(text: &str, entries: &[&str], items: &[Item<'_>]) -> String {
    // From the restored timeline: first non-null args and last string result.
    let mut first_args: HashMap<&str, &str> = HashMap::new();
    let mut last_result: HashMap<&str, &str> = HashMap::new();
    for item in items {
        let Some(tool_call) = &item.tool_call else { continue };
        let Some(id) = call_id(tool_call) else { continue };
        if let Some(args) = args_text(tool_call) {
            first_args.entry(id).or_insert(args);
        }
        if let Some(result) = string_result(tool_call) {
            last_result.insert(id, result);
        }
    }
    let mut changed = false;
    let restored = entries
        .iter()
        .map(|raw| {
            let Some(mut tool_call) = Object::parse(raw) else { return Cow::Borrowed(*raw) };
            let id = call_id(&tool_call).map(str::to_owned);
            let mut touched = false;
            if tool_call.get("argsFrom") == Some(FROM_TIMELINE) {
                if let Some(args) = id.as_deref().and_then(|id| first_args.get(id)) {
                    tool_call.set("args", Cow::Owned((*args).to_owned()));
                }
                tool_call.remove("argsFrom");
                touched = true;
            }
            if tool_call.get("resultFrom") == Some(FROM_TIMELINE) {
                if let Some(result) = id.as_deref().and_then(|id| last_result.get(id)) {
                    tool_call.set("result", Cow::Owned((*result).to_owned()));
                }
                tool_call.remove("resultFrom");
                touched = true;
            }
            if touched {
                changed = true;
                Cow::Owned(tool_call.write())
            } else {
                Cow::Borrowed(*raw)
            }
        })
        .collect::<Vec<_>>();
    if changed {
        write_array(&restored)
    } else {
        text.to_owned()
    }
}

/// UTF-16 length, as JavaScript's `String.prototype.length` counts.
pub fn js_length(text: &str) -> usize {
    text.encode_utf16().count()
}

/// [`pack_turn_tool_data`] for already stored columns: `Some((tool_calls,
/// timeline))` when packing makes the row shorter, `None` when the row has
/// nothing to share, is already packed or does not parse. A stored `null`
/// `tool_calls` text comes back as SQL NULL.
pub fn compact_stored_turn(
    tool_calls: Option<&str>,
    timeline: Option<&str>,
) -> Option<(Option<String>, String)> {
    let timeline = timeline.filter(|text| !text.is_empty() && text.contains("\"toolCall\""))?;
    if is_packed_text(Some(timeline)) || is_packed_text(tool_calls) {
        return None;
    }
    // JSON.parse must accept the timeline; only an array is packed.
    serde_json::from_str::<&RawValue>(timeline).ok()?;
    let calls = match tool_calls.filter(|text| !text.is_empty()) {
        None => None,
        Some(text) => {
            let raw = serde_json::from_str::<&RawValue>(text).ok()?.get();
            match raw.as_bytes()[0] {
                b'n' => Some(None),
                b'[' => Some(Some(text)),
                _ => return None,
            }
        }
    };
    let (packed_timeline, packed_calls) = pack(timeline, calls)?;
    let before = js_length(timeline) + tool_calls.map_or(0, js_length);
    let after = js_length(&packed_timeline) + packed_calls.as_deref().map_or(0, js_length);
    (after < before).then_some((packed_calls, packed_timeline))
}

/// The process `result` text for a result object's JSON: the object without
/// the fields its final turn already holds. Text that is not a JSON object
/// comes back as given.
pub fn process_result_text(json: &str) -> String {
    match drop_turn_only_fields(json) {
        Some(text) => text,
        None => json.to_owned(),
    }
}

fn drop_turn_only_fields(json: &str) -> Option<String> {
    let mut object = Object::parse(json)?;
    if !TURN_ONLY_RESULT_FIELDS.iter().any(|key| object.get(key).is_some()) {
        return None;
    }
    for key in TURN_ONLY_RESULT_FIELDS {
        object.remove(key);
    }
    Some(object.write())
}

/// [`process_result_text`] for an already stored result: `None` when the
/// text is not a JSON object or has nothing to drop.
pub fn compact_stored_process_result(text: Option<&str>) -> Option<String> {
    let text = text.filter(|text| text.starts_with('{'))?;
    if !TURN_ONLY_RESULT_FIELDS.iter().any(|key| text.contains(&format!("\"{key}\""))) {
        return None;
    }
    drop_turn_only_fields(text)
}

fn row_text<'r>(row: &'r Row, column: &str) -> Option<&'r str> {
    match row.get(column) {
        Some(Value::Text(text)) => Some(text),
        _ => None,
    }
}

/// Pack a turn row's `tool_calls` and `timeline` text columns in place
/// before it is inserted.
pub fn pack_turn_row(row: &mut Row) {
    let Some(timeline) = row_text(row, "timeline") else { return };
    if !timeline.contains("\"toolCall\"") {
        return;
    }
    let (timeline, tool_calls) = pack_turn_tool_data(timeline, row_text(row, "tool_calls"));
    row.insert("timeline".to_owned(), Value::Text(timeline));
    if let Some(tool_calls) = tool_calls {
        row.insert("tool_calls".to_owned(), Value::Text(tool_calls));
    }
}

/// Resolve the markers of a turn row read from `conversation_turns`, in
/// place. Rows without markers are left untouched.
pub fn unpack_turn_row(row: &mut Row) {
    let Some((tool_calls, timeline)) =
        unpack_turn_tool_data(row_text(row, "tool_calls"), row_text(row, "timeline"))
    else {
        return;
    };
    if let Some(tool_calls) = tool_calls {
        row.insert("tool_calls".to_owned(), Value::Text(tool_calls));
    }
    if let Some(timeline) = timeline {
        row.insert("timeline".to_owned(), Value::Text(timeline));
    }
}

/// [`unpack_turn_row`] for each row.
pub fn unpack_turn_rows(mut rows: Vec<Row>) -> Vec<Row> {
    rows.iter_mut().for_each(unpack_turn_row);
    rows
}

/// What one compaction batch read and rewrote. Bytes are UTF-16 code units
/// of the rewritten columns, before and after.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct CompactionBatch {
    /// Rows read; 0 when nothing is left after the cursor.
    pub scanned: u64,
    pub rewritten: u64,
    pub bytes_before: u64,
    pub bytes_after: u64,
    /// The cursor for the next batch: the last row id read.
    pub last_id: i64,
}

/// Pack up to `batch_size` finished turns after row id `after_id` that were
/// stored before turns were packed, in one write transaction.
pub fn compact_turn_batch(
    database: &Database,
    after_id: i64,
    batch_size: i64,
) -> SqliteResult<CompactionBatch> {
    database.transaction(|| {
        let rows = database
            .prepare(
                "SELECT id, tool_calls, timeline FROM conversation_turns \
                 WHERE id > ? AND streaming = 0 ORDER BY id LIMIT ?",
            )
            .all(&Parameters::Positional(vec![
                Value::Integer(after_id),
                Value::Integer(batch_size.max(1)),
            ]))?;
        let update = database
            .prepare("UPDATE conversation_turns SET tool_calls = ?, timeline = ? WHERE id = ?");
        let mut batch = CompactionBatch { last_id: after_id, ..CompactionBatch::default() };
        for row in &rows {
            batch.scanned += 1;
            let id = match row.get("id") {
                Some(Value::Integer(id)) => *id,
                _ => continue,
            };
            batch.last_id = id;
            let tool_calls = row_text(row, "tool_calls");
            let timeline = row_text(row, "timeline");
            let Some((packed_calls, packed_timeline)) = compact_stored_turn(tool_calls, timeline)
            else {
                continue;
            };
            batch.bytes_before +=
                (tool_calls.map_or(0, js_length) + timeline.map_or(0, js_length)) as u64;
            batch.bytes_after +=
                (packed_calls.as_deref().map_or(0, js_length) + js_length(&packed_timeline)) as u64;
            update.run(&Parameters::Positional(vec![
                packed_calls.map_or(Value::Null, Value::Text),
                Value::Text(packed_timeline),
                Value::Integer(id),
            ]))?;
            batch.rewritten += 1;
        }
        Ok(batch)
    })
}

/// Drop the turn-only fields from up to `batch_size` stored process results
/// after `process_results` rowid `after_rowid`, in one write transaction.
pub fn compact_result_batch(
    database: &Database,
    after_rowid: i64,
    batch_size: i64,
) -> SqliteResult<CompactionBatch> {
    database.transaction(|| {
        let rows = database
            .prepare("SELECT rowid AS rid, result FROM process_results WHERE rowid > ? ORDER BY rowid LIMIT ?")
            .all(&Parameters::Positional(vec![
                Value::Integer(after_rowid),
                Value::Integer(batch_size.max(1)),
            ]))?;
        let update = database.prepare("UPDATE process_results SET result = ? WHERE rowid = ?");
        let mut batch = CompactionBatch { last_id: after_rowid, ..CompactionBatch::default() };
        for row in &rows {
            batch.scanned += 1;
            let rid = match row.get("rid") {
                Some(Value::Integer(rid)) => *rid,
                _ => continue,
            };
            batch.last_id = rid;
            let result = row_text(row, "result");
            let Some(compacted) = compact_stored_process_result(result) else { continue };
            batch.bytes_before += result.map_or(0, js_length) as u64;
            batch.bytes_after += js_length(&compacted) as u64;
            update.run(&Parameters::Positional(vec![Value::Text(compacted), Value::Integer(rid)]))?;
            batch.rewritten += 1;
        }
        Ok(batch)
    })
}
