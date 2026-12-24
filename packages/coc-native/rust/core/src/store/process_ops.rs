//! Process store operations that answer in domain JSON ([`domain`]): reads
//! that map rows for forge, writes from `JSON.stringify` of domain objects,
//! and the fork, reset and prompt-preview repair forge ran as SQL plus
//! JavaScript. Every call runs on the writer connection unless it says
//! otherwise, so it joins an enclosing TypeScript transaction.

use std::borrow::Cow;

use super::conversation;
use super::domain::{self, ProcessShape};
use super::process;
use super::raw_json::{array, decode_string, parse_array};
use super::sql::{positional, text, text_column};
use super::tool_output::Object;
use super::workspace;
use crate::forge_utils::preview::compute_message_preview;
use crate::ralph::json::Js;
use crate::shared_chat::{build_prompt_preview, INJECTED_PROMPT_BLOCK_TAGS};
use crate::sqlite::process_reads::{self, ProcessFilter};
use crate::sqlite::{Database, Error, Result, Row, Value};
use crate::transcripts::json::write_js_string;

/// A process without the big columns (full prompt, result; turns live in
/// their own table), as `getProcessInfo` reads it.
const PROCESS_INFO_SQL: &str =
    "SELECT id, workspace_id, type, prompt_preview, NULL AS full_prompt, status, \
    start_time, end_time, error, NULL AS result, result_file_path, \
    raw_stdout_file_path, metadata, group_metadata, NULL AS structured_result, \
    parent_process_id, sdk_session_id, active_provider_session, backend, working_directory, \
    title, custom_title, last_message_preview, token_limit, current_tokens, \
    cumulative_token_usage, stale, data_file_path, archived, pinned_at, seen_at, last_event_at \
    FROM processes WHERE id = ?";

/// Longest `last_message_preview`, in UTF-16 units.
const MESSAGE_PREVIEW_LENGTH: usize = 120;

fn record_json(record: Option<process::ProcessRecord>) -> Option<String> {
    record.map(|record| {
        domain::process_json(&record.process, Some(&record.turns), ProcessShape::default())
    })
}

/// The process and all its turns.
pub fn get_process_json(database: &Database, id: &str) -> Result<Option<String>> {
    Ok(record_json(process::get_process(database, id)?))
}

/// The first process bound to an SDK session, with its turns.
pub fn get_process_by_sdk_session_id_json(
    database: &Database,
    sdk_session_id: &str,
) -> Result<Option<String>> {
    Ok(record_json(process::get_process_by_sdk_session_id(database, sdk_session_id)?))
}

/// The process without turns. `info` leaves out the full prompt and results
/// (`getProcessInfo`); otherwise every column is read.
pub fn get_process_head_json(database: &Database, id: &str, info: bool) -> Result<Option<String>> {
    let row = if info {
        database.prepare(PROCESS_INFO_SQL).get(&positional(vec![text(id)]))?
    } else {
        process::get_process_row(database, id)?
    };
    Ok(row.map(|row| domain::process_json(&row, None, ProcessShape::default())))
}

/// A history page as `{ process, turns, hasMore, totalTurns, historyRevision }`;
/// `process` has no `conversationTurns` (the caller attaches `turns`).
pub fn get_process_history_json(
    database: &Database,
    id: &str,
    workspace_id: Option<&str>,
    limit: i64,
    before_turn_index: Option<i64>,
    light: bool,
) -> Result<Option<String>> {
    let Some(page) =
        process::get_process_history(database, id, workspace_id, limit, before_turn_index, light)?
    else {
        return Ok(None);
    };
    let mut out = String::from("{\"process\":");
    out.push_str(&domain::process_json(&page.process, None, ProcessShape::default()));
    out.push_str(",\"turns\":");
    out.push_str(&domain::turns_json(&page.turns, false));
    out.push_str(&format!(",\"hasMore\":{},\"totalTurns\":{}", page.has_more, page.total_turns));
    match page.process.get("history_revision") {
        Some(Value::Integer(revision)) => out.push_str(&format!(",\"historyRevision\":{revision}")),
        Some(Value::Real(revision)) if revision.is_finite() => {
            out.push_str(&format!(",\"historyRevision\":{revision}"))
        }
        Some(Value::Null) => out.push_str(",\"historyRevision\":null"),
        _ => {}
    }
    if let Some(seen_at) = text_column(&page.process, "seen_at") {
        out.push_str(",\"seenAt\":");
        write_js_string(&mut out, seen_at);
    }
    out.push('}');
    Ok(Some(out))
}

/// Every turn of a process, soft-deleted ones included.
pub fn get_turns_json(database: &Database, process_id: &str) -> Result<String> {
    Ok(domain::turns_json(&process::get_turn_rows(database, process_id)?, false))
}

/// The pinned, visible turns of a process.
pub fn get_pinned_turns_json(database: &Database, process_id: &str) -> Result<String> {
    Ok(domain::turns_json(&process::get_pinned_turn_rows(database, process_id)?, false))
}

/// Rewind a conversation: hard-delete the turns at or after `from_turn_index`
/// and restamp the process's last activity and message preview from the turns
/// that stay (they keep their indexes). `{ removed, allTurns }`, or `None`
/// for a missing process.
pub fn truncate_conversation_json(
    database: &Database,
    process_id: &str,
    from_turn_index: i64,
) -> Result<Option<String>> {
    database.transaction(|| {
        if process::get_process_row(database, process_id)?.is_none() {
            return Ok(None);
        }
        let removed = conversation::truncate_turns(database, process_id, from_turn_index)?;
        let kept = process::get_turn_rows(database, process_id)?;
        let last_event_at = kept.last().and_then(|turn| text_column(turn, "timestamp"));
        let preview = kept
            .iter()
            .rev()
            .find(|turn| text_column(turn, "role") == Some("user"))
            .and_then(|turn| message_preview(text_column(turn, "content").unwrap_or_default()));
        conversation::set_last_activity(database, process_id, last_event_at, preview.as_deref())?;
        Ok(Some(format!(
            "{{\"removed\":{},\"allTurns\":{}}}",
            domain::turns_json(&removed, false),
            domain::turns_json(&kept, false)
        )))
    })
}

/// A chat row's preview of a user message.
pub fn message_preview(content: &str) -> Option<String> {
    let content: Vec<u16> = content.encode_utf16().collect();
    compute_message_preview(&content, MESSAGE_PREVIEW_LENGTH)
        .map(|preview| String::from_utf16_lossy(&preview))
}

/// A change to a process's buffered messages.
pub enum PendingMessageEdit<'a> {
    /// The message as JSON.
    Append(&'a str),
    /// The message's id.
    Remove(&'a str),
}

/// Edit a process's `pendingMessages` in one transaction; the messages left,
/// or `None` for a missing process.
pub fn edit_pending_messages(
    database: &Database,
    process_id: &str,
    edit: PendingMessageEdit<'_>,
) -> Result<Option<String>> {
    database.transaction(|| {
        let Some(row) = process::get_process_row(database, process_id)? else { return Ok(None) };
        let metadata = metadata_object(&row);
        let mut messages =
            metadata.get("__pendingMessages").and_then(parse_array).unwrap_or_default();
        match edit {
            PendingMessageEdit::Append(message) => messages.push(message),
            PendingMessageEdit::Remove(id) => messages.retain(|message| {
                let stored =
                    Object::parse(message).and_then(|m| m.get("id").and_then(decode_string));
                stored.as_deref() != Some(id)
            }),
        }
        let messages = array(messages.into_iter().map(str::to_owned));
        let updates = format!("{{\"pendingMessages\":{messages}}}");
        update_process_json(database, process_id, &updates, &["pendingMessages".to_owned()])?;
        Ok(Some(messages))
    })
}

/// A process's turns on a read connection.
pub fn get_conversation_turns_json(database: &Database, process_id: &str) -> Result<String> {
    Ok(domain::turns_json(&process_reads::get_conversation_turns(database, process_id)?, false))
}

/// `getAllProcesses` on a read connection: `filter.exclude_conversation`
/// drops turns, `fullPrompt` and `result`; `without_tool_calls` drops each
/// turn's `toolCalls`.
pub fn get_all_processes_json(
    database: &Database,
    filter: &ProcessFilter,
    without_tool_calls: bool,
) -> Result<String> {
    let processes = process_reads::get_all_processes(database, filter)?;
    let shape =
        ProcessShape { without_conversation: filter.exclude_conversation, without_tool_calls };
    Ok(domain::array_json(&processes, |entry| {
        domain::process_json(&entry.process, entry.turns.as_deref(), shape)
    }))
}

/// Every process with its turns, and how many there are.
pub fn export_processes_json(database: &Database) -> Result<(String, usize)> {
    let processes = process_reads::get_all_processes(database, &ProcessFilter::default())?;
    let json = domain::array_json(&processes, |entry| {
        domain::process_json(&entry.process, entry.turns.as_deref(), ProcessShape::default())
    });
    Ok((json, processes.len()))
}

/// Every workspace.
pub fn get_workspaces_json(database: &Database) -> Result<String> {
    Ok(domain::array_json(&workspace::get_workspace_rows(database)?, domain::workspace_json))
}

/// Insert a process (`JSON.stringify` without its turns) and its turns.
pub fn insert_process_json(
    database: &Database,
    process_json: &str,
    turns_json: &str,
) -> Result<()> {
    let row = domain::process_insert_row(process_json)?;
    let id = text_column(&row, "id").unwrap_or_default().to_owned();
    let turns = domain::turn_insert_rows(turns_json, &id)?;
    process::insert_process(database, &row, &turns)
}

/// Insert one turn (`JSON.stringify(turn)`) of a process.
pub fn insert_turn_json(database: &Database, process_id: &str, turn_json: &str) -> Result<()> {
    process::insert_turns(database, &[domain::turn_insert_row(turn_json, process_id)?])
}

/// Append `turn` to a process as its next one, as forge's
/// `appendConversationTurn`; a user's turn also becomes the preview. Returns
/// false when the process is gone.
pub fn append_turn(database: &Database, process_id: &str, turn: Js, now: &str) -> Result<bool> {
    Ok(append_turn_at(database, process_id, turn, now)?.is_some())
}

/// [`append_turn`], answering the index the turn got; `None` when the process
/// is gone.
pub fn append_turn_at(
    database: &Database,
    process_id: &str,
    mut turn: Js,
    now: &str,
) -> Result<Option<i64>> {
    database.transaction(|| {
        if process::get_process_row(database, process_id)?.is_none() {
            return Ok(None);
        }
        let index = conversation::claim_turn_index(database, process_id, false)?;
        turn.set("turnIndex", Js::Num(index as f64));
        insert_turn_json(database, process_id, &turn.stringify().unwrap_or_default())?;
        let preview = match turn.prop("role") == Js::str("user") {
            true => message_preview(&turn.prop("content").js_string()),
            false => None,
        };
        conversation::touch_process(database, process_id, now, preview.as_deref())?;
        Ok(Some(index))
    })
}

/// Apply a partial update (`JSON.stringify(updates)`, `Object.keys(updates)`).
/// Envelope fields merge into the stored metadata. Returns false when there
/// was nothing to write (no statement ran).
///
/// New `metadata` replaces the stored one, so the caller must have read that in
/// the same transaction; otherwise see [`change_process_json`].
pub fn update_process_json(
    database: &Database,
    id: &str,
    updates_json: &str,
    present_keys: &[String],
) -> Result<bool> {
    write_process_update(database, id, updates_json, present_keys, None)
}

/// [`update_process_json`] with metadata made from `made_from` (JSON), which was
/// read before: only the fields that differ between the two are written, so what
/// coc-server or Node changed in others since then stays.
pub fn change_process_json(
    database: &Database,
    id: &str,
    updates_json: &str,
    present_keys: &[String],
    made_from: &str,
) -> Result<bool> {
    write_process_update(database, id, updates_json, present_keys, Some(made_from))
}

fn write_process_update(
    database: &Database,
    id: &str,
    updates_json: &str,
    present_keys: &[String],
    made_from: Option<&str>,
) -> Result<bool> {
    if !present_keys.iter().any(|key| domain::is_envelope_key(key)) {
        return apply_process_update(database, id, updates_json, present_keys, None, None);
    }
    // One step with the read, or a change another process makes to the
    // metadata in between would be lost.
    database.transaction(|| {
        let existing = process::get_process_row(database, id)?;
        apply_process_update(database, id, updates_json, present_keys, made_from, existing.as_ref())
    })
}

fn apply_process_update(
    database: &Database,
    id: &str,
    updates_json: &str,
    present_keys: &[String],
    made_from: Option<&str>,
    existing: Option<&Row>,
) -> Result<bool> {
    let existing_metadata = existing.map(|row| text_column(row, "metadata"));
    let update = domain::process_update(updates_json, present_keys, made_from, existing_metadata)?;
    if update.assignments.is_empty() && update.sync_session_id.is_none() {
        return Ok(false);
    }
    process::update_process(database, id, &update.assignments, update.sync_session_id.as_deref())?;
    Ok(true)
}

/// Register a workspace (`JSON.stringify(workspace)`).
pub fn register_workspace_json(database: &Database, workspace_json: &str) -> Result<()> {
    workspace::register_workspace(database, &domain::workspace_insert_row(workspace_json)?)
}

/// Apply a workspace update and return the workspace, or `None` when it does
/// not exist.
pub fn update_workspace_json(
    database: &Database,
    id: &str,
    updates_json: &str,
    present_keys: &[String],
) -> Result<Option<String>> {
    let assignments = domain::workspace_update(updates_json, present_keys)?;
    workspace::update_workspace(database, id, &assignments)?;
    Ok(workspace::get_workspace_row(database, id)?.map(|row| domain::workspace_json(&row)))
}

/// Options of [`fork_process`].
#[derive(Clone, Debug, Default)]
pub struct ForkOptions {
    pub workspace_id: Option<String>,
    pub working_directory: Option<String>,
    pub keep_title: bool,
}

fn metadata_object(row: &Row) -> Object<'_> {
    text_column(row, "metadata")
        .and_then(|metadata| Object::parse(metadata.trim_start()))
        .unwrap_or(Object { entries: Vec::new() })
}

fn json_string(value: &str) -> Cow<'static, str> {
    let mut out = String::new();
    write_js_string(&mut out, value);
    Cow::Owned(out)
}

fn copied(row: &Row, column: &str) -> Value {
    row.get(column).cloned().unwrap_or(Value::Null)
}

/// Copy a process (turns up to `up_to_turn_index`, all when `None`) under
/// `new_id` as a finished chat stamped `now`, and return the copy with its
/// turns. Its metadata names the source (`forkSourceId`) and drops the
/// per-chat state that must not carry over.
pub fn fork_process(
    database: &Database,
    source_id: &str,
    new_id: &str,
    up_to_turn_index: Option<i64>,
    options: &ForkOptions,
    now: &str,
) -> Result<String> {
    database.transaction(|| {
        let source = process::get_process_row(database, source_id)?.ok_or_else(|| {
            Error::InvalidArgument(format!("Source process not found: {source_id}"))
        })?;
        let title = text_column(&source, "title").filter(|t| !t.is_empty());
        let preview = text_column(&source, "prompt_preview").filter(|p| !p.is_empty());
        let fork_title = if options.keep_title {
            text_column(&source, "title").map(|t| Value::Text(t.to_owned())).unwrap_or(Value::Null)
        } else {
            Value::Text(format!("[Fork] {}", title.or(preview).unwrap_or("")))
        };

        let mut metadata = metadata_object(&source);
        metadata.set("forkSourceId", json_string(source_id));
        if let Some(workspace) = options.workspace_id.as_deref().filter(|w| !w.is_empty()) {
            metadata.set("workspaceId", json_string(workspace));
        }
        for key in ["stoppedChatResume", "rewindHistory", "botControl", "additionalInstructions"] {
            metadata.remove(key);
        }

        let now_value = || Value::Text(now.to_owned());
        let mut row = Row::new();
        row.insert("id".into(), Value::Text(new_id.to_owned()));
        row.insert(
            "workspace_id".into(),
            match &options.workspace_id {
                Some(workspace) => Value::Text(workspace.clone()),
                None => copied(&source, "workspace_id"),
            },
        );
        row.insert("type".into(), copied(&source, "type"));
        row.insert(
            "prompt_preview".into(),
            match preview {
                Some(preview) if options.keep_title => Value::Text(preview.to_owned()),
                Some(preview) => Value::Text(format!("[Fork] {preview}")),
                None => Value::Null,
            },
        );
        row.insert("full_prompt".into(), copied(&source, "full_prompt"));
        row.insert("status".into(), Value::Text("completed".into()));
        row.insert("start_time".into(), now_value());
        row.insert("end_time".into(), now_value());
        row.insert("metadata".into(), Value::Text(metadata.write()));
        row.insert("backend".into(), copied(&source, "backend"));
        row.insert(
            "working_directory".into(),
            match &options.working_directory {
                Some(directory) => Value::Text(directory.clone()),
                None => copied(&source, "working_directory"),
            },
        );
        row.insert("title".into(), fork_title);
        row.insert("custom_title".into(), copied(&source, "custom_title"));
        row.insert("last_message_preview".into(), copied(&source, "last_message_preview"));
        row.insert("stale".into(), Value::Integer(0));
        row.insert("archived".into(), Value::Integer(0));
        row.insert("last_event_at".into(), now_value());
        process::insert_process(database, &row, &[])?;
        process::copy_turns(database, new_id, source_id, up_to_turn_index)?;
        get_process_json(database, new_id)?
            .ok_or_else(|| Error::InvalidArgument(format!("Forked process not found: {new_id}")))
    })
}

/// Where a reset conversation's next turn starts.
#[derive(Clone, Debug, Default)]
pub struct ResetStart {
    pub provider: String,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
}

/// Clear a process's transcript, results and native-session binding in one
/// transaction, keeping its settings (provider, model, auto-compact). False
/// for a missing process.
pub fn reset_conversation(
    database: &Database,
    id: &str,
    start: Option<&ResetStart>,
) -> Result<bool> {
    database.transaction(|| {
        let Some(row) = process::get_process_row(database, id)? else { return Ok(false) };
        let mut metadata = metadata_object(&row);
        let auto_compact = metadata.get("autoCompact").and_then(Object::parse).and_then(|auto| {
            let enabled =
                auto.get("enabled").filter(|raw| *raw == "true" || *raw == "false")?.to_owned();
            let threshold = auto
                .get("thresholdTokens")
                .filter(|raw| raw.starts_with(|c: char| c == '-' || c.is_ascii_digit()))?
                .to_owned();
            Some(format!("{{\"enabled\":{enabled},\"thresholdTokens\":{threshold}}}"))
        });
        for key in [
            "compaction",
            "autoCompact",
            "rewind",
            "rewindHistory",
            "stoppedChatResume",
            "__pendingMessages",
            "__pendingAskUser",
            "__pendingAskUserAnswer",
            "__decisions",
        ] {
            metadata.remove(key);
        }
        if let Some(auto_compact) = auto_compact {
            metadata.set("autoCompact", Cow::Owned(auto_compact));
        }
        // Keep the selected provider even after a provider switch.
        let binding = text_column(&row, "active_provider_session")
            .and_then(|text| serde_json::from_str::<&serde_json::value::RawValue>(text).ok())
            .map(|raw| raw.get().to_owned());
        if let Some(binding) = binding.filter(|raw| domain::raw_truthy(raw)) {
            match Object::parse(&binding).and_then(|b| b.get("provider").map(str::to_owned)) {
                Some(provider) => metadata.set("provider", Cow::Owned(provider)),
                None => metadata.remove("provider"),
            }
        }
        if let Some(start) = start.filter(|start| !start.provider.is_empty()) {
            // A model or effort of the old provider may not exist on the new one.
            metadata.set("provider", json_string(&start.provider));
            for (key, value) in
                [("model", &start.model), ("reasoningEffort", &start.reasoning_effort)]
            {
                match value.as_deref().filter(|v| !v.is_empty()) {
                    Some(value) => metadata.set(key, json_string(value)),
                    None => metadata.remove(key),
                }
            }
        }
        conversation::truncate_turns(database, id, 0)?;
        let null = || Value::Null;
        let assignments: Vec<(String, Value)> = vec![
            ("metadata".into(), Value::Text(metadata.write())),
            ("sdk_session_id".into(), null()),
            ("active_provider_session".into(), null()),
            ("prompt_preview".into(), Value::Text(String::new())),
            ("full_prompt".into(), Value::Text(String::new())),
            ("result".into(), null()),
            ("error".into(), null()),
            ("title".into(), null()),
            ("result_file_path".into(), null()),
            ("raw_stdout_file_path".into(), null()),
            ("structured_result".into(), null()),
            ("token_limit".into(), null()),
            ("current_tokens".into(), null()),
            ("system_tokens".into(), null()),
            ("tool_definitions_tokens".into(), null()),
            ("conversation_tokens".into(), null()),
            ("cumulative_token_usage".into(), null()),
            ("status".into(), Value::Text("completed".into())),
            ("stale".into(), Value::Integer(0)),
        ];
        process::update_process(database, id, &assignments, None)?;
        conversation::set_last_activity(database, id, None, None)?;
        Ok(true)
    })
}

/// Rebuild `prompt_preview` from `full_prompt` for chats saved before
/// previews dropped injected blocks (their preview starts with a block's
/// opening tag). Returns how many were repaired; a repaired row no longer
/// matches, so later runs find nothing.
pub fn repair_injected_prompt_previews(database: &Database) -> Result<usize> {
    let tags = INJECTED_PROMPT_BLOCK_TAGS.map(|tag| format!("<{tag}>"));
    let condition =
        tags.iter().map(|_| "substr(prompt_preview, 1, ?) = ?").collect::<Vec<_>>().join(" OR ");
    let values = tags
        .iter()
        .flat_map(|tag| {
            [Value::Integer(tag.encode_utf16().count() as i64), Value::Text(tag.clone())]
        })
        .collect();
    let rows = database
        .prepare(format!("SELECT id, full_prompt FROM processes WHERE {condition}"))
        .all(&positional(values))?;
    if rows.is_empty() {
        return Ok(0);
    }
    database.transaction(|| {
        let update = database.prepare("UPDATE processes SET prompt_preview = ? WHERE id = ?");
        for row in &rows {
            let full: Vec<u16> =
                text_column(row, "full_prompt").unwrap_or_default().encode_utf16().collect();
            let preview = String::from_utf16_lossy(&build_prompt_preview(&full));
            let preview = if preview.is_empty() { Value::Null } else { Value::Text(preview) };
            update.run(&positional(vec![preview, copied(row, "id")]))?;
        }
        Ok(rows.len())
    })
}
