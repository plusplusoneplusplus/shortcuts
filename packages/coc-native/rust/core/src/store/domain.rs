//! Process store rows to and from the domain objects forge works with.
//!
//! Reads turn process, turn and workspace rows into the JSON of forge's
//! `AIProcess`, `ConversationTurn` and `WorkspaceInfo`: camelCase keys in the
//! order forge's mapping wrote them, JSON columns parsed (an unparsable one is
//! left out), 0/1 flags as `true` or absent, absent values left out. Date
//! fields carry the stored value as is; the TypeScript wrapper turns them into
//! `Date`s with JavaScript's own parsing (`reviveProcess` and friends), so
//! what a date string means never depends on Rust.
//!
//! Writes take `JSON.stringify` of a domain object (its `Date`s already ISO
//! strings) and build the row: the metadata envelope that folds legacy and
//! runtime fields into `metadata`, tool calls and timeline items projected to
//! their stored fields, booleans as 0/1.
//!
//! Values are copied as raw JSON text, never re-encoded, like
//! [`tool_output`](super::tool_output). Ported from forge's
//! `sqlite-process-store.ts`; `tests/fixtures/process_mapping/golden.json`
//! pins the TypeScript it replaced.

use std::borrow::Cow;

use serde_json::value::RawValue;

use super::tool_output::{parse_array, Object};
use crate::sqlite::{Error, Result, Row, Value};
use crate::transcripts::json::{write_js_number, write_js_string};

/// Metadata keys that hold fields folded into the `metadata` column.
pub const ENVELOPE_KEYS: [(&str, &str); 7] = [
    ("codeReviewMetadata", "__codeReviewMetadata"),
    ("discoveryMetadata", "__discoveryMetadata"),
    ("codeReviewGroupMetadata", "__codeReviewGroupMetadata"),
    ("pendingMessages", "__pendingMessages"),
    ("pendingAskUser", "__pendingAskUser"),
    ("pendingAskUserAnswer", "__pendingAskUserAnswer"),
    ("decisions", "__decisions"),
];

/// Update keys that change the metadata envelope (`'metadata' in updates`).
pub fn is_envelope_key(key: &str) -> bool {
    key == "metadata" || ENVELOPE_KEYS.iter().any(|(field, _)| *field == key)
}

// ---------------------------------------------------------------------------
// JSON helpers
// ---------------------------------------------------------------------------

/// A JSON object written key by key.
struct Writer {
    out: String,
    empty: bool,
}

impl Writer {
    fn new() -> Self {
        Writer { out: String::from("{"), empty: true }
    }

    fn key(&mut self, key: &str) {
        if !self.empty {
            self.out.push(',');
        }
        self.empty = false;
        write_js_string(&mut self.out, key);
        self.out.push(':');
    }

    fn raw(&mut self, key: &str, raw: &str) {
        self.key(key);
        self.out.push_str(raw);
    }

    fn value(&mut self, key: &str, value: &Value) {
        self.key(key);
        write_value(&mut self.out, value);
    }

    fn finish(mut self) -> String {
        self.out.push('}');
        self.out
    }
}

/// A column value as JSON. Blobs never occur in these columns; they read as `null`.
fn write_value(out: &mut String, value: &Value) {
    match value {
        Value::Null | Value::Blob(_) => out.push_str("null"),
        Value::Integer(n) => out.push_str(&n.to_string()),
        // `JSON.parse("1e999")` is `Infinity`, which SQLite can hold.
        Value::Real(n) if n.is_infinite() => {
            out.push_str(if *n > 0.0 { "1e999" } else { "-1e999" })
        }
        Value::Real(n) => write_js_number(out, *n),
        Value::Text(text) => write_js_string(out, text),
    }
}

fn value_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Integer(n) => *n != 0,
        Value::Real(n) => *n != 0.0 && !n.is_nan(),
        Value::Text(text) => !text.is_empty(),
        Value::Blob(_) => true,
    }
}

/// JavaScript truthiness of a raw JSON value.
pub(super) fn raw_truthy(raw: &str) -> bool {
    match raw.as_bytes().first() {
        None | Some(b'n') | Some(b'f') => false,
        Some(b'"') => raw != "\"\"",
        Some(b'{') | Some(b'[') | Some(b't') => true,
        Some(_) => raw.parse::<f64>().map(|n| n != 0.0).unwrap_or(true),
    }
}

/// `JSON.parse(text)` as raw text, or `None` where it would throw.
fn parse_raw(text: &str) -> Option<&str> {
    serde_json::from_str::<&RawValue>(text).ok().map(RawValue::get)
}

/// A JSON object, from text that may carry leading whitespace.
fn parse_object(text: &str) -> Option<Object<'_>> {
    Object::parse(text.trim_start())
}

/// `x.length > 0` for a raw value: a non-empty array or string.
fn raw_has_length(raw: &str) -> bool {
    match raw.as_bytes().first() {
        Some(b'[') => parse_array(raw).is_some_and(|items| !items.is_empty()),
        Some(b'"') => raw != "\"\"",
        _ => false,
    }
}

/// The string a raw JSON string holds; lone surrogates become U+FFFD, as
/// they do when Node hands such a string to native code. `None` for any
/// other JSON value.
pub fn decode_string(raw: &str) -> Option<String> {
    let inner = raw.strip_prefix('"')?.strip_suffix('"')?;
    if !inner.contains('\\') {
        return Some(inner.to_owned());
    }
    let mut units: Vec<u16> = Vec::with_capacity(inner.len());
    let mut chars = inner.chars();
    while let Some(c) = chars.next() {
        if c != '\\' {
            let mut buffer = [0u16; 2];
            units.extend_from_slice(c.encode_utf16(&mut buffer));
            continue;
        }
        let unit = match chars.next()? {
            '"' => '"' as u16,
            '\\' => '\\' as u16,
            '/' => '/' as u16,
            'b' => 0x08,
            'f' => 0x0C,
            'n' => '\n' as u16,
            'r' => '\r' as u16,
            't' => '\t' as u16,
            'u' => {
                let hex: String = chars.by_ref().take(4).collect();
                u16::from_str_radix(&hex, 16).ok()?
            }
            _ => return None,
        };
        units.push(unit);
    }
    Some(String::from_utf16_lossy(&units))
}

/// A JSON value bound as a SQLite parameter, as the store's statement
/// binding takes a JavaScript value: strings, numbers (integral ones as
/// integers), booleans as 0/1, `null`. Objects and arrays are refused.
fn bind_raw(raw: &str, field: &str) -> Result<Value> {
    match raw.as_bytes().first() {
        Some(b'n') => Ok(Value::Null),
        Some(b't') => Ok(Value::Integer(1)),
        Some(b'f') => Ok(Value::Integer(0)),
        Some(b'"') => decode_string(raw).map(Value::Text).ok_or_else(|| invalid(field)),
        Some(b'{') | Some(b'[') => Err(invalid(field)),
        _ => {
            let n = raw.parse::<f64>().map_err(|_| invalid(field))?;
            Ok(if n.fract() == 0.0 { Value::Integer(n as i64) } else { Value::Real(n) })
        }
    }
}

fn invalid(field: &str) -> Error {
    Error::InvalidArgument(format!(
        "process store: `{field}` must be a string, number, boolean or null"
    ))
}

fn not_date(field: &str) -> Error {
    Error::InvalidArgument(format!("process store: `{field}` must be a Date"))
}

/// `value.toISOString()` of a field that must hold a `Date` (an ISO string
/// once stringified). A missing or invalid date throws, as it did in forge.
fn iso_required(object: &Object<'_>, key: &str, field: &str) -> Result<String> {
    object.get(key).and_then(decode_string).ok_or_else(|| not_date(field))
}

/// `dateToIso(value)`: NULL for a falsy value, else the ISO string.
fn iso_optional(raw: Option<&str>, field: &str) -> Result<Value> {
    match raw {
        Some(raw) if raw_truthy(raw) => {
            decode_string(raw).map(Value::Text).ok_or_else(|| not_date(field))
        }
        _ => Ok(Value::Null),
    }
}

/// `value ?? null` bound.
fn nullable(object: &Object<'_>, key: &str) -> Result<Value> {
    match object.get(key) {
        Some(raw) => bind_raw(raw, key),
        None => Ok(Value::Null),
    }
}

/// `jsonStringify(value)`: NULL for null or absent, else its JSON text.
fn json_text(raw: Option<&str>) -> Value {
    match raw {
        Some(raw) if raw != "null" => Value::Text(raw.to_owned()),
        _ => Value::Null,
    }
}

fn flag(raw: Option<&str>) -> Value {
    Value::Integer(i64::from(raw.is_some_and(raw_truthy)))
}

fn column<'r>(row: &'r Row, name: &str) -> Option<&'r Value> {
    row.get(name)
}

fn text<'r>(row: &'r Row, name: &str) -> Option<&'r str> {
    match row.get(name) {
        Some(Value::Text(text)) => Some(text),
        _ => None,
    }
}

/// `jsonParse(column)` as raw text; `None` for NULL or unparsable text.
fn column_json<'r>(row: &'r Row, name: &str) -> Option<Cow<'r, str>> {
    match row.get(name)? {
        Value::Text(text) => parse_raw(text).map(Cow::Borrowed),
        Value::Null => None,
        other => {
            let mut out = String::new();
            write_value(&mut out, other);
            Some(Cow::Owned(out))
        }
    }
}

// ---------------------------------------------------------------------------
// Rows to domain JSON
// ---------------------------------------------------------------------------

/// `column ?? undefined`.
fn put_present(writer: &mut Writer, key: &str, row: &Row, name: &str) {
    if let Some(value) = column(row, name).filter(|v| !matches!(v, Value::Null)) {
        writer.value(key, value);
    }
}

/// `...(column ? { key: column } : {})`.
fn put_truthy(writer: &mut Writer, key: &str, row: &Row, name: &str) {
    if let Some(value) = column(row, name).filter(|v| value_truthy(v)) {
        writer.value(key, value);
    }
}

/// `intToBool(column)`: `true`, or absent.
fn put_flag(writer: &mut Writer, key: &str, row: &Row, name: &str) {
    if column(row, name).is_some_and(value_truthy) {
        writer.raw(key, "true");
    }
}

fn put_json(writer: &mut Writer, key: &str, row: &Row, name: &str) {
    if let Some(raw) = column_json(row, name) {
        writer.raw(key, &raw);
    }
}

/// A tool call as forge's `deserializeToolCall` built it. `object` is `None`
/// for a truthy value that is not an object (it has none of the fields).
fn write_tool_call(out: &mut String, object: Option<&Object<'_>>) {
    let get = |key: &str| object.and_then(|o| o.get(key));
    let or = |key: &str, default: &'static str| {
        get(key).filter(|raw| *raw != "null").unwrap_or(default).to_owned()
    };
    let mut writer = Writer::new();
    writer.raw("id", &or("id", "\"\""));
    writer.raw("name", &or("name", "\"\""));
    writer.raw("status", &or("status", "\"completed\""));
    writer.raw("startTime", get("startTime").unwrap_or("null"));
    if let Some(end) = get("endTime").filter(|raw| raw_truthy(raw)) {
        writer.raw("endTime", end);
    }
    writer.raw("args", &or("args", "{}"));
    for key in ["result", "error", "parentToolCallId", "progressMessage", "approvalOutcome"] {
        if let Some(raw) = get(key) {
            writer.raw(key, raw);
        }
    }
    for (key, fields) in [
        ("permissionRequest", ["kind", "timestamp", "resource", "operation"]),
        ("permissionResult", ["approved", "timestamp", "reason", ""]),
    ] {
        let Some(raw) = get(key).filter(|raw| raw_truthy(raw)) else { continue };
        let inner = Object::parse(raw);
        let mut nested = Writer::new();
        for field in fields.into_iter().filter(|f| !f.is_empty()) {
            match inner.as_ref().and_then(|o| o.get(field)) {
                Some(value) => nested.raw(field, value),
                None if field == "timestamp" => nested.raw(field, "null"),
                None => {}
            }
        }
        writer.raw(key, &nested.finish());
    }
    out.push_str(&writer.finish());
}

/// Raw array items that are objects or arrays, as forge kept them
/// (`!raw || typeof raw !== 'object'` is skipped). Arrays have none of the
/// fields, so they read as `None`.
fn object_items(raw: &str) -> Option<Vec<Option<Object<'_>>>> {
    let items = parse_array(raw)?;
    Some(
        items
            .into_iter()
            .filter(|item| item.starts_with('{') || item.starts_with('['))
            .map(Object::parse)
            .collect(),
    )
}

/// One conversation turn row as a `ConversationTurn`.
pub fn turn_json(row: &Row) -> String {
    let mut out = String::new();
    write_turn(&mut out, row, false);
    out
}

fn write_turn(out: &mut String, row: &Row, without_tool_calls: bool) {
    let mut writer = Writer::new();
    put_present(&mut writer, "role", row, "role");
    match column(row, "content").filter(|v| !matches!(v, Value::Null)) {
        Some(value) => writer.value("content", value),
        None => writer.raw("content", "\"\""),
    }
    put_present(&mut writer, "timestamp", row, "timestamp");
    put_present(&mut writer, "turnIndex", row, "turn_index");
    put_flag(&mut writer, "streaming", row, "streaming");
    put_flag(&mut writer, "interrupted", row, "interrupted");
    put_present(&mut writer, "interruptionReason", row, "interruption_reason");

    if !without_tool_calls {
        let tool_calls = column_json(row, "tool_calls");
        if let Some(items) =
            tool_calls.as_deref().and_then(object_items).filter(|items| !items.is_empty())
        {
            writer.key("toolCalls");
            writer.out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    writer.out.push(',');
                }
                write_tool_call(&mut writer.out, item.as_ref());
            }
            writer.out.push(']');
        }
    }

    let timeline = column_json(row, "timeline");
    let items = timeline.as_deref().and_then(object_items).unwrap_or_default();
    writer.key("timeline");
    writer.out.push('[');
    for (index, item) in items.iter().enumerate() {
        if index > 0 {
            writer.out.push(',');
        }
        write_timeline_item(&mut writer.out, item.as_ref());
    }
    writer.out.push(']');

    if text(row, "role") == Some("user") {
        let steering = items.iter().flatten().find(|item| {
            item.get("type").and_then(decode_string).as_deref() == Some("steering")
                && item.get("steeringId").is_some_and(raw_truthy)
        });
        if let Some(id) = steering.and_then(|item| item.get("steeringId")) {
            writer.raw("optimisticId", id);
            writer.raw("steered", "true");
        }
    }

    put_json(&mut writer, "images", row, "images");
    put_flag(&mut writer, "historical", row, "historical");
    put_json(&mut writer, "suggestions", row, "suggestions");
    put_json(&mut writer, "tokenUsage", row, "token_usage");
    put_flag(&mut writer, "pasteExternalized", row, "paste_externalized");
    put_flag(&mut writer, "displayOnly", row, "display_only");
    put_truthy(&mut writer, "compactionSummary", row, "compaction_summary");
    put_truthy(&mut writer, "repoGroupContext", row, "repo_group_context");
    put_truthy(&mut writer, "chatModeContext", row, "chat_mode_context");
    put_truthy(&mut writer, "attachmentContext", row, "attachment_context");
    put_truthy(&mut writer, "model", row, "model");
    put_truthy(&mut writer, "mode", row, "mode");
    put_truthy(&mut writer, "provider", row, "provider");
    put_truthy(&mut writer, "segmentId", row, "segment_id");
    put_present(&mut writer, "relayRequestId", row, "relay_request_id");
    if column(row, "turn_source").is_some_and(value_truthy) {
        put_json(&mut writer, "turnSource", row, "turn_source");
    }
    put_truthy(&mut writer, "sdkEventId", row, "sdk_event_id");
    put_truthy(&mut writer, "deletedAt", row, "deleted_at");
    put_truthy(&mut writer, "pinnedAt", row, "pinned_at");
    put_flag(&mut writer, "archived", row, "archived");
    out.push_str(&writer.finish());
}

fn write_timeline_item(out: &mut String, object: Option<&Object<'_>>) {
    let get = |key: &str| object.and_then(|o| o.get(key));
    let mut writer = Writer::new();
    if let Some(raw) = get("type") {
        writer.raw("type", raw);
    }
    writer.raw("timestamp", get("timestamp").unwrap_or("null"));
    for key in ["content", "steeringId", "contentOffset", "timelineIndex", "eventOffset"] {
        if let Some(raw) = get(key) {
            writer.raw(key, raw);
        }
    }
    for key in ["compaction", "goalCheck"] {
        if let Some(raw) = get(key).filter(|raw| raw_truthy(raw)) {
            writer.raw(key, raw);
        }
    }
    if let Some(raw) = get("toolCall").filter(|raw| raw_truthy(raw)) {
        writer.key("toolCall");
        write_tool_call(&mut writer.out, Object::parse(raw).as_ref());
    }
    out.push_str(&writer.finish());
}

/// Turn rows as a JSON array of `ConversationTurn`s; `without_tool_calls`
/// leaves each turn's `toolCalls` out.
pub fn turns_json(rows: &[Row], without_tool_calls: bool) -> String {
    let mut out = String::from("[");
    for (index, row) in rows.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        write_turn(&mut out, row, without_tool_calls);
    }
    out.push(']');
    out
}

/// Which process fields a read leaves out.
#[derive(Clone, Copy, Debug, Default)]
pub struct ProcessShape {
    /// `getAllProcesses({ exclude: ['conversation'] })`: no `fullPrompt`,
    /// `result` or turns.
    pub without_conversation: bool,
    /// `exclude: ['toolCalls']`: turns without `toolCalls`.
    pub without_tool_calls: bool,
}

/// One process row as an `AIProcess`, with `turns` as its
/// `conversationTurns` when given.
pub fn process_json(row: &Row, turns: Option<&[Row]>, shape: ProcessShape) -> String {
    let envelope = text(row, "metadata").and_then(parse_object);
    let folded = |key: &str| envelope.as_ref().and_then(|e| e.get(key));
    let metadata = envelope.as_ref().map(|envelope| {
        let mut rest = envelope.clone();
        for (_, key) in ENVELOPE_KEYS {
            rest.remove(key);
        }
        rest
    });

    let mut writer = Writer::new();
    put_present(&mut writer, "id", row, "id");
    match column(row, "type").filter(|v| !matches!(v, Value::Null)) {
        Some(value) => writer.value("type", value),
        None => writer.raw("type", "\"clarification\""),
    }
    for (key, name) in [("promptPreview", "prompt_preview"), ("fullPrompt", "full_prompt")] {
        if shape.without_conversation && key == "fullPrompt" {
            continue;
        }
        match column(row, name).filter(|v| !matches!(v, Value::Null)) {
            Some(value) => writer.value(key, value),
            None => writer.raw(key, "\"\""),
        }
    }
    put_present(&mut writer, "status", row, "status");
    match column(row, "start_time") {
        Some(value) => writer.value("startTime", value),
        None => writer.raw("startTime", "null"),
    }
    put_truthy(&mut writer, "endTime", row, "end_time");
    put_present(&mut writer, "error", row, "error");
    if !shape.without_conversation {
        put_present(&mut writer, "result", row, "result");
    }
    put_present(&mut writer, "resultFilePath", row, "result_file_path");
    put_present(&mut writer, "rawStdoutFilePath", row, "raw_stdout_file_path");
    if let Some(rest) = metadata.filter(|rest| !rest.entries.is_empty()) {
        writer.raw("metadata", &rest.write());
    }
    put_json(&mut writer, "groupMetadata", row, "group_metadata");
    for (field, key) in &ENVELOPE_KEYS[..3] {
        if let Some(raw) = folded(key) {
            writer.raw(field, raw);
        }
    }
    put_present(&mut writer, "structuredResult", row, "structured_result");
    put_present(&mut writer, "parentProcessId", row, "parent_process_id");
    put_present(&mut writer, "sdkSessionId", row, "sdk_session_id");
    put_json(&mut writer, "activeProviderSession", row, "active_provider_session");
    put_present(&mut writer, "backend", row, "backend");
    put_present(&mut writer, "workingDirectory", row, "working_directory");
    put_present(&mut writer, "title", row, "title");
    put_present(&mut writer, "customTitle", row, "custom_title");
    put_present(&mut writer, "lastMessagePreview", row, "last_message_preview");
    put_present(&mut writer, "tokenLimit", row, "token_limit");
    put_present(&mut writer, "currentTokens", row, "current_tokens");
    put_present(&mut writer, "systemTokens", row, "system_tokens");
    put_present(&mut writer, "toolDefinitionsTokens", row, "tool_definitions_tokens");
    put_present(&mut writer, "conversationTokens", row, "conversation_tokens");
    put_json(&mut writer, "cumulativeTokenUsage", row, "cumulative_token_usage");
    put_flag(&mut writer, "stale", row, "stale");
    put_present(&mut writer, "dataFilePath", row, "data_file_path");
    for (field, key) in &ENVELOPE_KEYS[3..6] {
        if let Some(raw) = folded(key) {
            writer.raw(field, raw);
        }
    }
    if let Some(raw) =
        folded("__decisions").filter(|raw| raw.starts_with('[') && raw_has_length(raw))
    {
        writer.raw("decisions", raw);
    }
    put_truthy(&mut writer, "lastEventAt", row, "last_event_at");
    put_present(&mut writer, "pinnedAt", row, "pinned_at");
    put_flag(&mut writer, "archived", row, "archived");
    if let (Some(turns), false) = (turns, shape.without_conversation) {
        writer.raw("conversationTurns", &turns_json(turns, shape.without_tool_calls));
    }
    writer.finish()
}

/// One workspace row as a `WorkspaceInfo`.
pub fn workspace_json(row: &Row) -> String {
    let mut writer = Writer::new();
    put_present(&mut writer, "id", row, "id");
    put_present(&mut writer, "name", row, "name");
    put_present(&mut writer, "rootPath", row, "root_path");
    put_present(&mut writer, "color", row, "color");
    put_present(&mut writer, "remoteUrl", row, "remote_url");
    put_present(&mut writer, "description", row, "description");
    put_flag(&mut writer, "virtual", row, "virtual");
    put_json(&mut writer, "enabledMcpServers", row, "enabled_mcp_servers");
    put_json(&mut writer, "disabledSkills", row, "disabled_skills");
    put_json(&mut writer, "extraSkillFolders", row, "extra_skill_folders");
    writer.finish()
}

/// Rows as a JSON array, each mapped by `map`.
pub fn array_json<T>(items: &[T], map: impl Fn(&T) -> String) -> String {
    let mut out = String::from("[");
    for (index, item) in items.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push_str(&map(item));
    }
    out.push(']');
    out
}

// ---------------------------------------------------------------------------
// Domain JSON to rows
// ---------------------------------------------------------------------------

fn object_arg<'a>(json: &'a str, what: &str) -> Result<Object<'a>> {
    parse_object(json).ok_or_else(|| {
        Error::InvalidArgument(format!("process store: {what} must be a JSON object"))
    })
}

/// The `metadata` column for a new process: its metadata with the folded
/// fields added, or NULL when there is nothing to keep.
fn insert_metadata(process: &Object<'_>) -> Value {
    let get = |key: &str| process.get(key).filter(|raw| raw_truthy(raw));
    let mut envelope =
        process.get("metadata").and_then(Object::parse).unwrap_or(Object { entries: Vec::new() });
    let mut has_content = get("metadata").is_some();
    for (field, key) in ENVELOPE_KEYS {
        let raw = match field {
            "pendingMessages" | "decisions" => process.get(field).filter(|raw| raw_has_length(raw)),
            _ => get(field),
        };
        if let Some(raw) = raw {
            envelope.set(key, Cow::Borrowed(raw));
            has_content = true;
        }
    }
    if has_content {
        Value::Text(envelope.write())
    } else {
        Value::Null
    }
}

/// The `processes` row for `JSON.stringify(process)` (turns aside).
pub fn process_insert_row(process_json: &str) -> Result<Row> {
    let process = object_arg(process_json, "process")?;
    let get = |key: &str| process.get(key);
    let mut row = Row::new();
    let workspace = get("metadata")
        .and_then(Object::parse)
        .and_then(|m| m.get("workspaceId").filter(|raw| *raw != "null").map(str::to_owned));
    row.insert(
        "workspace_id".into(),
        match workspace {
            Some(raw) => bind_raw(&raw, "metadata.workspaceId")?,
            None => Value::Text(String::new()),
        },
    );
    for (name, key) in [
        ("id", "id"),
        ("type", "type"),
        ("prompt_preview", "promptPreview"),
        ("full_prompt", "fullPrompt"),
        ("status", "status"),
        ("error", "error"),
        ("result", "result"),
        ("result_file_path", "resultFilePath"),
        ("raw_stdout_file_path", "rawStdoutFilePath"),
        ("structured_result", "structuredResult"),
        ("parent_process_id", "parentProcessId"),
        ("sdk_session_id", "sdkSessionId"),
        ("backend", "backend"),
        ("working_directory", "workingDirectory"),
        ("title", "title"),
        ("custom_title", "customTitle"),
        ("last_message_preview", "lastMessagePreview"),
        ("token_limit", "tokenLimit"),
        ("current_tokens", "currentTokens"),
        ("system_tokens", "systemTokens"),
        ("tool_definitions_tokens", "toolDefinitionsTokens"),
        ("conversation_tokens", "conversationTokens"),
        ("data_file_path", "dataFilePath"),
        ("pinned_at", "pinnedAt"),
    ] {
        row.insert(name.into(), nullable(&process, key)?);
    }
    row.insert("start_time".into(), Value::Text(iso_required(&process, "startTime", "startTime")?));
    row.insert("end_time".into(), iso_optional(get("endTime"), "endTime")?);
    row.insert("metadata".into(), insert_metadata(&process));
    row.insert("group_metadata".into(), json_text(get("groupMetadata")));
    row.insert("active_provider_session".into(), json_text(get("activeProviderSession")));
    row.insert("cumulative_token_usage".into(), json_text(get("cumulativeTokenUsage")));
    row.insert("stale".into(), flag(get("stale")));
    row.insert("archived".into(), flag(get("archived")));
    let last_event = get("lastEventAt").filter(|raw| *raw != "null").or(get("startTime"));
    row.insert("last_event_at".into(), iso_optional(last_event, "lastEventAt")?);
    Ok(row)
}

/// Fields of a stored tool call, in `serializeToolCall`'s order.
fn serialize_tool_call(raw: &str) -> Result<String> {
    let call = Object::parse(raw).ok_or_else(|| not_date("toolCall.startTime"))?;
    let mut writer = Writer::new();
    for key in ["id", "name", "status"] {
        if let Some(value) = call.get(key) {
            writer.raw(key, value);
        }
    }
    iso_required(&call, "startTime", "toolCall.startTime")?;
    writer.raw("startTime", call.get("startTime").unwrap_or("null"));
    if let Some(end) = call.get("endTime").filter(|raw| *raw != "null") {
        iso_required(&call, "endTime", "toolCall.endTime")?;
        writer.raw("endTime", end);
    }
    for key in ["args", "result", "error", "parentToolCallId", "progressMessage", "approvalOutcome"]
    {
        if let Some(value) = call.get(key) {
            writer.raw(key, value);
        }
    }
    for (key, fields) in [
        ("permissionRequest", &["kind", "timestamp", "resource", "operation"][..]),
        ("permissionResult", &["approved", "timestamp", "reason"][..]),
    ] {
        let Some(raw) = call.get(key).filter(|raw| raw_truthy(raw)) else { continue };
        let inner = Object::parse(raw).ok_or_else(|| not_date("permission timestamp"))?;
        iso_required(&inner, "timestamp", "permission timestamp")?;
        let mut nested = Writer::new();
        for field in fields {
            if let Some(value) = inner.get(field) {
                nested.raw(field, value);
            }
        }
        writer.raw(key, &nested.finish());
    }
    Ok(writer.finish())
}

/// Fields of a stored timeline item, in `serializeTimelineItem`'s order.
fn serialize_timeline_item(raw: &str) -> Result<String> {
    let item = Object::parse(raw).ok_or_else(|| not_date("timeline timestamp"))?;
    let mut writer = Writer::new();
    if let Some(value) = item.get("type") {
        writer.raw("type", value);
    }
    iso_required(&item, "timestamp", "timeline timestamp")?;
    writer.raw("timestamp", item.get("timestamp").unwrap_or("null"));
    for key in [
        "content",
        "steeringId",
        "contentOffset",
        "timelineIndex",
        "eventOffset",
        "compaction",
        "goalCheck",
    ] {
        if let Some(value) = item.get(key) {
            writer.raw(key, value);
        }
    }
    if let Some(raw) = item.get("toolCall").filter(|raw| raw_truthy(raw)) {
        writer.raw("toolCall", &serialize_tool_call(raw)?);
    }
    Ok(writer.finish())
}

fn serialize_items(raw: &str, what: &str, serialize: fn(&str) -> Result<String>) -> Result<String> {
    let items = parse_array(raw)
        .ok_or_else(|| Error::InvalidArgument(format!("process store: {what} must be an array")))?;
    let mut out = String::from("[");
    for (index, item) in items.into_iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push_str(&serialize(item)?);
    }
    out.push(']');
    Ok(out)
}

/// The `conversation_turns` row for `JSON.stringify(turn)` of `process_id`.
/// Tool columns are not packed yet; the insert packs them.
pub fn turn_insert_row(turn_json: &str, process_id: &str) -> Result<Row> {
    let turn = &object_arg(turn_json, "turn")?;
    let get = |key: &str| turn.get(key);
    let mut row = Row::new();
    row.insert("process_id".into(), Value::Text(process_id.to_owned()));
    for (name, key) in [
        ("turn_index", "turnIndex"),
        ("role", "role"),
        ("content", "content"),
        ("interruption_reason", "interruptionReason"),
        ("model", "model"),
        ("mode", "mode"),
        ("sdk_event_id", "sdkEventId"),
        ("compaction_summary", "compactionSummary"),
        ("repo_group_context", "repoGroupContext"),
        ("chat_mode_context", "chatModeContext"),
        ("attachment_context", "attachmentContext"),
        ("provider", "provider"),
        ("segment_id", "segmentId"),
        ("relay_request_id", "relayRequestId"),
    ] {
        row.insert(name.into(), nullable(turn, key)?);
    }
    row.insert("timestamp".into(), Value::Text(iso_required(turn, "timestamp", "turn.timestamp")?));
    for (name, key) in [
        ("streaming", "streaming"),
        ("interrupted", "interrupted"),
        ("historical", "historical"),
        ("paste_externalized", "pasteExternalized"),
        ("display_only", "displayOnly"),
        ("archived", "archived"),
    ] {
        row.insert(name.into(), flag(get(key)));
    }
    let tool_calls = match get("toolCalls").filter(|raw| raw_truthy(raw)) {
        Some(raw) => Value::Text(serialize_items(raw, "toolCalls", serialize_tool_call)?),
        None => Value::Null,
    };
    row.insert("tool_calls".into(), tool_calls);
    let timeline = match get("timeline").filter(|raw| *raw != "null") {
        Some(raw) => serialize_items(raw, "timeline", serialize_timeline_item)?,
        None => "[]".to_owned(),
    };
    row.insert("timeline".into(), Value::Text(timeline));
    for (name, key) in [("images", "images"), ("suggestions", "suggestions")] {
        let value = get(key).filter(|raw| raw_truthy(raw)).map(|raw| Value::Text(raw.to_owned()));
        row.insert(name.into(), value.unwrap_or(Value::Null));
    }
    row.insert("token_usage".into(), json_text(get("tokenUsage")));
    row.insert("turn_source".into(), json_text(get("turnSource")));
    row.insert("attachment_paths".into(), json_text(get("attachmentPaths")));
    row.insert("deleted_at".into(), iso_optional(get("deletedAt"), "turn.deletedAt")?);
    row.insert("pinned_at".into(), iso_optional(get("pinnedAt"), "turn.pinnedAt")?);
    Ok(row)
}

/// The stored `timeline` column for `JSON.stringify(timeline)` (not packed).
pub fn timeline_column(timeline_json: &str) -> Result<String> {
    serialize_items(timeline_json.trim_start(), "timeline", serialize_timeline_item)
}

/// Turn rows for `JSON.stringify(turns)`.
pub fn turn_insert_rows(turns_json: &str, process_id: &str) -> Result<Vec<Row>> {
    let items = parse_array(turns_json.trim_start()).ok_or_else(|| {
        Error::InvalidArgument("process store: turns must be a JSON array".into())
    })?;
    items.into_iter().map(|item| turn_insert_row(item, process_id)).collect()
}

/// Column assignments for a partial process update, as forge's
/// `processUpdateAssignments` made them.
pub struct ProcessUpdate {
    pub assignments: Vec<(String, Value)>,
    /// A bare `sdkSessionId` also moves the active binding's session id.
    pub sync_session_id: Option<String>,
}

/// Makes in `stored` the changes, field by field, that led from `before` to `after`.
fn apply_changes<'a>(stored: &mut Object<'a>, before: &Object<'_>, after: Object<'a>) {
    if stored.entries == before.entries {
        *stored = after;
        return;
    }
    for (key, _) in &before.entries {
        if after.get(key).is_none() {
            stored.remove(key);
        }
    }
    for (key, value) in after.entries {
        if before.get(&key) != Some(value.as_ref()) {
            stored.set(&key, value);
        }
    }
}

/// `updates_json` is `JSON.stringify(updates)`; `present_keys` is
/// `Object.keys(updates)`, which tells an `undefined` metadata field (it
/// clears) from an absent one. `existing_metadata` is the row's `metadata`
/// column, read only when an envelope key is present (`None` when the
/// process does not exist, so the envelope is left alone). `made_from` is the
/// metadata (JSON) the caller read and made its new metadata from: only what
/// differs between the two is changed in the stored one. Without it, the new
/// metadata replaces the stored one.
pub fn process_update(
    updates_json: &str,
    present_keys: &[String],
    made_from: Option<&str>,
    existing_metadata: Option<Option<&str>>,
) -> Result<ProcessUpdate> {
    let updates = object_arg(updates_json, "updates")?;
    let get = |key: &str| updates.get(key);
    let mut assignments: Vec<(String, Value)> = Vec::new();
    let mut assign = |name: &str, value: Value| assignments.push((name.to_owned(), value));

    for (name, key) in [
        ("type", "type"),
        ("prompt_preview", "promptPreview"),
        ("full_prompt", "fullPrompt"),
        ("status", "status"),
    ] {
        if let Some(raw) = get(key) {
            assign(name, bind_raw(raw, key)?);
        }
    }
    if get("startTime").is_some() {
        assign("start_time", Value::Text(iso_required(&updates, "startTime", "startTime")?));
    }
    if let Some(raw) = get("endTime") {
        assign("end_time", iso_optional(Some(raw), "endTime")?);
    }
    for (name, key) in [
        ("error", "error"),
        ("result", "result"),
        ("result_file_path", "resultFilePath"),
        ("raw_stdout_file_path", "rawStdoutFilePath"),
        ("structured_result", "structuredResult"),
        ("parent_process_id", "parentProcessId"),
        ("sdk_session_id", "sdkSessionId"),
    ] {
        if let Some(raw) = get(key) {
            assign(name, bind_raw(raw, key)?);
        }
    }
    if let Some(raw) = get("activeProviderSession") {
        assign("active_provider_session", json_text(Some(raw)));
    }
    let sync_session_id = match (get("sdkSessionId"), get("activeProviderSession")) {
        (Some(raw), None) => decode_string(raw),
        _ => None,
    };
    for (name, key) in
        [("backend", "backend"), ("working_directory", "workingDirectory"), ("title", "title")]
    {
        if let Some(raw) = get(key) {
            assign(name, bind_raw(raw, key)?);
        }
    }
    for (name, key) in
        [("custom_title", "customTitle"), ("last_message_preview", "lastMessagePreview")]
    {
        if let Some(raw) = get(key) {
            assign(name, if raw == "\"\"" { Value::Null } else { bind_raw(raw, key)? });
        }
    }
    for (name, key) in [
        ("token_limit", "tokenLimit"),
        ("current_tokens", "currentTokens"),
        ("system_tokens", "systemTokens"),
        ("tool_definitions_tokens", "toolDefinitionsTokens"),
        ("conversation_tokens", "conversationTokens"),
    ] {
        if let Some(raw) = get(key) {
            assign(name, bind_raw(raw, key)?);
        }
    }
    for (name, key) in
        [("cumulative_token_usage", "cumulativeTokenUsage"), ("group_metadata", "groupMetadata")]
    {
        if let Some(raw) = get(key) {
            assign(name, json_text(Some(raw)));
        }
    }
    if let Some(raw) = get("stale") {
        assign("stale", flag(Some(raw)));
    }
    for (name, key) in [("data_file_path", "dataFilePath"), ("pinned_at", "pinnedAt")] {
        if let Some(raw) = get(key) {
            assign(name, bind_raw(raw, key)?);
        }
    }
    if let Some(raw) = get("archived") {
        assign("archived", flag(Some(raw)));
    }

    let present = |key: &str| present_keys.iter().any(|k| k == key);
    if let Some(existing) =
        existing_metadata.filter(|_| present_keys.iter().any(|k| is_envelope_key(k)))
    {
        let existing = existing.and_then(parse_object).unwrap_or(Object { entries: Vec::new() });
        let empty = || Object { entries: Vec::new() };
        let next = || get("metadata").and_then(Object::parse).unwrap_or_else(empty);
        let mut envelope = if present("metadata") && made_from.is_none() {
            next()
        } else {
            let mut rest = existing.clone();
            for (_, key) in ENVELOPE_KEYS {
                rest.remove(key);
            }
            if present("metadata") {
                let made_from = made_from.and_then(Object::parse).unwrap_or_else(empty);
                apply_changes(&mut rest, &made_from, next());
            }
            rest
        };
        for (field, key) in ENVELOPE_KEYS {
            let value = if present(field) { get(field) } else { existing.get(key) };
            let keep = match field {
                "pendingMessages" => value.is_some_and(raw_has_length),
                "decisions" => value.is_some_and(|raw| raw.starts_with('[') && raw_has_length(raw)),
                _ => value.is_some_and(raw_truthy),
            };
            if let (true, Some(value)) = (keep, value) {
                envelope.set(key, Cow::Owned(value.to_owned()));
            }
        }
        assign(
            "metadata",
            if envelope.entries.is_empty() { Value::Null } else { Value::Text(envelope.write()) },
        );
    }
    Ok(ProcessUpdate { assignments, sync_session_id })
}

/// The `workspaces` row for `JSON.stringify(workspace)`.
pub fn workspace_insert_row(workspace_json: &str) -> Result<Row> {
    let workspace = object_arg(workspace_json, "workspace")?;
    let mut row = Row::new();
    for (name, key) in [
        ("id", "id"),
        ("name", "name"),
        ("root_path", "rootPath"),
        ("color", "color"),
        ("remote_url", "remoteUrl"),
        ("description", "description"),
    ] {
        row.insert(name.into(), nullable(&workspace, key)?);
    }
    for (name, key) in [
        ("enabled_mcp_servers", "enabledMcpServers"),
        ("disabled_skills", "disabledSkills"),
        ("extra_skill_folders", "extraSkillFolders"),
    ] {
        row.insert(name.into(), json_text(workspace.get(key)));
    }
    row.insert("virtual".into(), flag(workspace.get("virtual")));
    Ok(row)
}

/// Column assignments for `updateWorkspace(id, updates)`.
pub fn workspace_update(
    updates_json: &str,
    present_keys: &[String],
) -> Result<Vec<(String, Value)>> {
    let updates = object_arg(updates_json, "updates")?;
    let mut assignments = Vec::new();
    for (name, key) in [
        ("name", "name"),
        ("root_path", "rootPath"),
        ("color", "color"),
        ("remote_url", "remoteUrl"),
        ("description", "description"),
    ] {
        if let Some(raw) = updates.get(key) {
            assignments.push((name.to_owned(), bind_raw(raw, key)?));
        }
    }
    for (name, key) in [
        ("enabled_mcp_servers", "enabledMcpServers"),
        ("disabled_skills", "disabledSkills"),
        ("extra_skill_folders", "extraSkillFolders"),
    ] {
        if present_keys.iter().any(|k| k == key) {
            assignments.push((name.to_owned(), json_text(updates.get(key))));
        }
    }
    if let Some(raw) = updates.get("virtual") {
        assignments.push(("virtual".to_owned(), flag(Some(raw))));
    }
    Ok(assignments)
}
