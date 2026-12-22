//! Pooled process and conversation reads; TypeScript owns JSON/date conversion.

use std::collections::HashMap;

use rusqlite::{params_from_iter, types::ValueRef, Connection, Row as SqliteRow};

use super::{check_process_schema, query, Database, Error, Parameters, Result, Row, Value};
use crate::store::tool_output;

const TURN_QUERY: &str =
    "SELECT * FROM conversation_turns WHERE process_id = ? ORDER BY turn_index";

#[derive(Clone, Debug, Default)]
pub struct ProcessFilter {
    pub workspace_id: Option<String>,
    pub parent_process_id: Option<String>,
    /// `Some([])` must retain SQL's empty-IN behavior.
    pub statuses: Option<Vec<String>>,
    pub process_type: Option<String>,
    /// Only these processes. `Some([])` matches none, like `statuses`.
    pub ids: Option<Vec<String>>,
    pub since: Option<String>,
    pub until: Option<String>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
    pub exclude_conversation: bool,
    /// `Some(false)`: unarchived rows only; `Some(true)`: archived only. Written
    /// as a literal so `idx_processes_ws_unarchived_activity` (partial on
    /// `archived = 0`) serves unarchived chat lists without visiting archived rows.
    pub archived: Option<bool>,
}

pub struct ProcessWithTurns {
    pub process: Row,
    pub turns: Option<Vec<Row>>,
}

pub struct SummaryPage {
    pub rows: Vec<Row>,
    pub total: i64,
}

#[derive(Clone, Debug, Default)]
pub struct RecentFilter {
    pub workspace_id: Option<String>,
    pub since: Option<String>,
    pub until: Option<String>,
    pub exclude_process_id: Option<String>,
    pub limit: i64,
    pub offset: i64,
    pub include_archived: bool,
}

pub(crate) fn where_clause(filter: &ProcessFilter, activity_time: bool) -> (String, Vec<Value>) {
    let mut conditions = Vec::new();
    let mut values = Vec::new();
    if let Some(workspace_id) = &filter.workspace_id {
        conditions.push("workspace_id = ?".to_owned());
        values.push(Value::Text(workspace_id.clone()));
    }
    if let Some(parent_process_id) = &filter.parent_process_id {
        conditions.push("parent_process_id = ?".to_owned());
        values.push(Value::Text(parent_process_id.clone()));
    }
    if let Some(statuses) = &filter.statuses {
        // `status = ?` and `IN (?)` return identical results, including NULL.
        conditions.push(format!("status IN ({})", vec!["?"; statuses.len()].join(", ")));
        values.extend(statuses.iter().cloned().map(Value::Text));
    }
    if let Some(process_type) = &filter.process_type {
        conditions.push("type = ?".to_owned());
        values.push(Value::Text(process_type.clone()));
    }
    if let Some(archived) = filter.archived {
        conditions.push(if archived { "archived = 1" } else { "archived = 0" }.to_owned());
    }
    if let Some(ids) = &filter.ids {
        conditions.push(format!("id IN ({})", vec!["?"; ids.len()].join(", ")));
        values.extend(ids.iter().cloned().map(Value::Text));
    }
    let time_column = if activity_time { "last_event_at" } else { "start_time" };
    if let Some(since) = &filter.since {
        conditions.push(format!("{time_column} >= ?"));
        values.push(Value::Text(since.clone()));
    }
    if let Some(until) = &filter.until {
        conditions.push(format!("{time_column} < ?"));
        values.push(Value::Text(until.clone()));
    }
    let sql = if conditions.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", conditions.join(" AND "))
    };
    (sql, values)
}

fn load_turns(connection: &Connection, process_id: &str) -> Result<Vec<Row>> {
    let rows = query(
        connection,
        TURN_QUERY,
        &Parameters::Positional(vec![Value::Text(process_id.to_owned())]),
    )?;
    Ok(tool_output::unpack_turn_rows(rows))
}

pub fn get_conversation_turns(database: &Database, process_id: &str) -> Result<Vec<Row>> {
    database.with_read_connection(|connection| {
        check_process_schema(connection)?;
        load_turns(connection, process_id)
    })
}

pub fn get_conversation_turns_json(database: &Database, process_id: &str) -> Result<String> {
    database.with_read_connection(|connection| {
        check_process_schema(connection)?;
        let parameters = [Value::Text(process_id.to_owned())];
        let mut statement = connection.prepare(TURN_QUERY)?;
        let columns = json_columns(&statement);
        let mut cursor = statement.query(params_from_iter(&parameters))?;
        let mut output = vec![b'['];
        while let Some(row) = cursor.next()? {
            if output.len() > 1 {
                output.push(b',');
            }
            append_turn_json_row(&mut output, row, &columns)?;
        }
        output.push(b']');
        Ok(String::from_utf8(output).expect("SQLite JSON rows are UTF-8"))
    })
}

/// Every `processes` column plus the result columns kept in
/// `process_results`. The joined columns come last and share the row's names,
/// so they replace the row's own copies (NULL since schema v43, whose
/// migration moves them): rows are maps, so the last column of a name wins.
pub(crate) const FULL_PROCESS_COLUMNS: &str = "processes.*, process_results.result AS result, \
     process_results.structured_result AS structured_result";

/// `processes` with its results joined; see [`FULL_PROCESS_COLUMNS`].
pub(crate) const FULL_PROCESS_FROM: &str =
    "processes LEFT JOIN process_results ON process_results.process_id = processes.id";

fn process_query(filter: &ProcessFilter) -> (String, Vec<Value>) {
    let (where_clause, mut values) = where_clause(filter, false);
    let select = if filter.exclude_conversation {
        "id, workspace_id, type, prompt_preview, NULL AS full_prompt, status, \
             start_time, end_time, error, NULL AS result, result_file_path, \
             raw_stdout_file_path, metadata, group_metadata, NULL AS structured_result, \
             parent_process_id, sdk_session_id, active_provider_session, backend, working_directory, \
             title, custom_title, last_message_preview, token_limit, current_tokens, \
             cumulative_token_usage, stale, data_file_path, archived, pinned_at, seen_at, last_event_at"
    } else {
        FULL_PROCESS_COLUMNS
    };
    if filter.limit.is_none() && filter.offset.is_none() {
        let sql = format!(
            "SELECT {select} FROM {FULL_PROCESS_FROM} {where_clause} ORDER BY last_event_at DESC"
        );
        return (sql, values);
    }
    // Pick the page by rowid first, then read only those rows. Sorting the
    // full select made SQLite carry every matching row (prompts, results:
    // megabytes each) through the sorter before LIMIT applied: minutes on a
    // 7 GB database for `limit=4`.
    let mut page =
        format!("SELECT rowid FROM processes {where_clause} ORDER BY last_event_at DESC");
    page.push_str(" LIMIT ?");
    values.push(Value::Integer(filter.limit.unwrap_or(-1)));
    if let Some(offset) = filter.offset {
        page.push_str(" OFFSET ?");
        values.push(Value::Integer(offset));
    }
    let sql = format!(
        "SELECT {select} FROM {FULL_PROCESS_FROM} WHERE processes.rowid IN ({page}) ORDER BY last_event_at DESC"
    );
    (sql, values)
}

fn process_id(row: &Row, column: &str) -> Result<String> {
    match row.get(column) {
        Some(Value::Text(id)) => Ok(id.clone()),
        _ => Err(Error::Sqlite(rusqlite::Error::InvalidColumnName(column.into()))),
    }
}

fn turn_batch_query(ids: &[Value]) -> String {
    let placeholders = vec!["?"; ids.len()].join(", ");
    format!(
        "SELECT * FROM conversation_turns WHERE process_id IN ({placeholders}) \
         ORDER BY process_id, turn_index"
    )
}

pub fn get_all_processes(
    database: &Database,
    filter: &ProcessFilter,
) -> Result<Vec<ProcessWithTurns>> {
    database.with_read_connection(|connection| {
        check_process_schema(connection)?;
        let (sql, values) = process_query(filter);
        let rows = query(connection, &sql, &Parameters::Positional(values))?;
        if filter.exclude_conversation {
            return Ok(rows
                .into_iter()
                .map(|process| ProcessWithTurns { process, turns: None })
                .collect());
        }

        let mut turns_by_process: HashMap<String, Vec<Row>> = HashMap::new();
        for chunk in rows.chunks(500) {
            let ids = chunk
                .iter()
                .map(|row| process_id(row, "id").map(Value::Text))
                .collect::<Result<Vec<_>>>()?;
            for mut turn in
                query(connection, &turn_batch_query(&ids), &Parameters::Positional(ids))?
            {
                tool_output::unpack_turn_row(&mut turn);
                let id = process_id(&turn, "process_id")?;
                turns_by_process.entry(id).or_default().push(turn);
            }
        }
        rows.into_iter()
            .map(|process| {
                let id = process_id(&process, "id")?;
                let turns = Some(turns_by_process.remove(&id).unwrap_or_default());
                Ok(ProcessWithTurns { process, turns })
            })
            .collect()
    })
}

fn write_json_value(output: &mut Vec<u8>, value: ValueRef<'_>, column_index: usize) -> Result<()> {
    match value {
        ValueRef::Null => output.extend_from_slice(b"null"),
        ValueRef::Integer(value) => {
            serde_json::to_writer(output, &value).expect("SQLite integer serializes");
        }
        ValueRef::Real(value) if value.is_finite() => {
            serde_json::to_writer(output, &value).expect("finite real serializes");
        }
        ValueRef::Real(value) => {
            let number = if value.is_nan() {
                "NaN"
            } else if value.is_sign_positive() {
                "Infinity"
            } else {
                "-Infinity"
            };
            output.extend_from_slice(br#"{"$sqliteNumber":""#);
            output.extend_from_slice(number.as_bytes());
            output.extend_from_slice(br#""}"#);
        }
        ValueRef::Text(value) => {
            let text = std::str::from_utf8(value)
                .map_err(|error| rusqlite::Error::Utf8Error(column_index, error))?;
            serde_json::to_writer(output, text).expect("SQLite text serializes");
        }
        ValueRef::Blob(bytes) => {
            output.extend_from_slice(br#"{"$sqliteBlob":"#);
            serde_json::to_writer(&mut *output, bytes).expect("SQLite blob serializes");
            output.push(b'}');
        }
    }
    Ok(())
}

fn json_row_id(row: &SqliteRow<'_>, column: &str) -> Result<String> {
    match row.get::<_, rusqlite::types::Value>(column)? {
        rusqlite::types::Value::Text(id) => Ok(id),
        _ => Err(Error::Sqlite(rusqlite::Error::InvalidColumnName(column.into()))),
    }
}

fn json_columns(statement: &rusqlite::Statement<'_>) -> Vec<(usize, String)> {
    let mut columns: Vec<(usize, String)> = statement
        .column_names()
        .enumerate()
        .map(|(index, name)| (index, name.to_owned()))
        .collect();
    columns.sort_unstable_by(|left, right| left.1.cmp(&right.1));
    for (_, name) in &mut columns {
        *name = format!("{}:", serde_json::to_string(name).expect("SQLite column names serialize"));
    }
    columns
}

fn append_json_row(
    output: &mut Vec<u8>,
    row: &SqliteRow<'_>,
    columns: &[(usize, String)],
) -> Result<()> {
    output.push(b'{');
    for (index, (column_index, name)) in columns.iter().enumerate() {
        if index != 0 {
            output.push(b',');
        }
        output.extend_from_slice(name.as_bytes());
        write_json_value(output, row.get_ref(*column_index)?, *column_index)?;
    }
    output.push(b'}');
    Ok(())
}

/// The text of a column found by its [`json_columns`] name, if any.
fn text_column_ref<'r>(
    row: &'r SqliteRow<'_>,
    columns: &[(usize, String)],
    name: &str,
) -> Result<Option<(usize, &'r str)>> {
    let Some((index, _)) = columns.iter().find(|(_, column)| column == name) else {
        return Ok(None);
    };
    match row.get_ref(*index)? {
        ValueRef::Text(bytes) => std::str::from_utf8(bytes)
            .map(|text| Some((*index, text)))
            .map_err(|error| rusqlite::Error::Utf8Error(*index, error).into()),
        _ => Ok(None),
    }
}

/// [`append_json_row`] for a `conversation_turns` row, with the tool args and
/// results its packed columns share resolved ([`tool_output`]).
fn append_turn_json_row(
    output: &mut Vec<u8>,
    row: &SqliteRow<'_>,
    columns: &[(usize, String)],
) -> Result<()> {
    let tool_calls = text_column_ref(row, columns, "\"tool_calls\":")?;
    let timeline = text_column_ref(row, columns, "\"timeline\":")?;
    let Some((new_tool_calls, new_timeline)) =
        tool_output::unpack_turn_tool_data(tool_calls.map(|(_, t)| t), timeline.map(|(_, t)| t))
    else {
        return append_json_row(output, row, columns);
    };
    let replacement = |column_index: usize| -> Option<&str> {
        match (tool_calls, timeline) {
            (Some((index, _)), _) if index == column_index => new_tool_calls.as_deref(),
            (_, Some((index, _))) if index == column_index => new_timeline.as_deref(),
            _ => None,
        }
    };
    output.push(b'{');
    for (index, (column_index, name)) in columns.iter().enumerate() {
        if index != 0 {
            output.push(b',');
        }
        output.extend_from_slice(name.as_bytes());
        match replacement(*column_index) {
            Some(text) => serde_json::to_writer(&mut *output, text).expect("text serializes"),
            None => write_json_value(output, row.get_ref(*column_index)?, *column_index)?,
        }
    }
    output.push(b'}');
    Ok(())
}

fn query_json_array(connection: &Connection, sql: &str, parameters: &[Value]) -> Result<String> {
    let mut statement = connection.prepare(sql)?;
    let columns = json_columns(&statement);
    let mut cursor = statement.query(params_from_iter(parameters))?;
    let mut output = vec![b'['];
    let mut first = true;
    while let Some(row) = cursor.next()? {
        if !first {
            output.push(b',');
        }
        first = false;
        append_json_row(&mut output, row, &columns)?;
    }
    output.push(b']');
    Ok(String::from_utf8(output).expect("SQLite JSON rows are UTF-8"))
}

fn query_json_rows<Key>(
    connection: &Connection,
    sql: &str,
    parameters: &[Value],
    key: impl Fn(&SqliteRow<'_>) -> Result<Key>,
) -> Result<Vec<(Key, String)>> {
    let mut statement = connection.prepare(sql)?;
    let columns = json_columns(&statement);
    let mut cursor = statement.query(params_from_iter(parameters))?;
    let mut rows = Vec::new();
    while let Some(row) = cursor.next()? {
        let id = key(row)?;
        let mut json = Vec::new();
        append_json_row(&mut json, row, &columns)?;
        rows.push((id, String::from_utf8(json).expect("SQLite JSON rows are UTF-8")));
    }
    Ok(rows)
}

pub fn get_all_processes_json(database: &Database, filter: &ProcessFilter) -> Result<String> {
    database.with_read_connection(|connection| {
        check_process_schema(connection)?;
        let (sql, values) = process_query(filter);
        let processes = query_json_rows(connection, &sql, &values, |row| json_row_id(row, "id"))?;
        let mut turns_by_process: HashMap<String, Vec<u8>> = HashMap::new();
        if !filter.exclude_conversation {
            for chunk in processes.chunks(500) {
                let ids = chunk.iter().map(|(id, _)| Value::Text(id.clone())).collect::<Vec<_>>();
                let sql = turn_batch_query(&ids);
                let mut statement = connection.prepare(&sql)?;
                let columns = json_columns(&statement);
                let mut cursor = statement.query(params_from_iter(&ids))?;
                while let Some(row) = cursor.next()? {
                    let turns = turns_by_process
                        .entry(json_row_id(row, "process_id")?)
                        .or_insert_with(|| vec![b'[']);
                    if turns.len() > 1 {
                        turns.push(b',');
                    }
                    append_turn_json_row(turns, row, &columns)?;
                }
            }
        }
        let mut output = vec![b'['];
        for (index, (id, process)) in processes.iter().enumerate() {
            if index != 0 {
                output.push(b',');
            }
            output.extend_from_slice(br#"{"process":"#);
            output.extend_from_slice(process.as_bytes());
            if !filter.exclude_conversation {
                output.extend_from_slice(br#","turns":"#);
                if let Some(mut turns) = turns_by_process.remove(id) {
                    turns.push(b']');
                    output.extend_from_slice(&turns);
                } else {
                    output.extend_from_slice(b"[]");
                }
            }
            output.push(b'}');
        }
        output.push(b']');
        Ok(String::from_utf8(output).expect("SQLite JSON rows are UTF-8"))
    })
}

fn with_summary_page<T>(
    database: &Database,
    filter: &ProcessFilter,
    read: impl FnOnce(&Connection, &str, &[Value]) -> Result<T>,
) -> Result<(i64, T)> {
    database.with_read_connection(|connection| {
        check_process_schema(connection)?;
        let snapshot = connection.unchecked_transaction()?;
        let (where_clause, mut values) = where_clause(filter, true);
        let total = snapshot.query_row(
            &format!("SELECT COUNT(*) FROM processes {where_clause}"),
            params_from_iter(&values),
            |row| row.get(0),
        )?;
        // Pick the page first, then compute the per-row columns for it alone.
        // Sorting the full SELECT made SQLite evaluate the correlated
        // last-reply and folder subqueries (and the metadata JSON) for every
        // matching process before LIMIT applied: 20-40 s on a large database.
        let mut page = format!("SELECT * FROM processes {where_clause} ORDER BY last_event_at DESC");
        if let Some(limit) = filter.limit {
            page.push_str(" LIMIT ?");
            values.push(Value::Integer(limit));
        } else if filter.offset.is_some() {
            page.push_str(" LIMIT -1");
        }
        if let Some(offset) = filter.offset {
            page.push_str(" OFFSET ?");
            values.push(Value::Integer(offset));
        }
        let sql = format!(
            "SELECT id, workspace_id, status, type, start_time, end_time, prompt_preview, error, \
             parent_process_id, title, custom_title, last_message_preview, last_event_at, pinned_at, archived, \
             (SELECT COUNT(*) FROM json_each(metadata, '$.__pendingAskUser') q \
              WHERE status IN ('running', 'cancelling') OR json_extract(q.value, '$.detached') = 1) AS pending_ask_user_count, \
             (SELECT COUNT(*) FROM json_each(metadata, '$.__decisions') d \
              WHERE json_extract(d.value, '$.state') = 'open') AS open_decision_count, \
             json_extract(metadata, '$.compaction') AS compaction_json, \
             metadata -> '$.botControl' AS bot_control_json, \
             json_extract(metadata, '$.threadResolution') AS thread_resolution_json, \
             json_extract(metadata, '$.liveStatus.text') AS live_status, \
             json_extract(metadata, '$.usageLimitRetry') AS usage_limit_retry_json, \
             (SELECT substr(t.content, 1, 400) FROM conversation_turns t \
              WHERE t.process_id = processes.id AND t.role = 'assistant' AND trim(COALESCE(t.content, '')) <> '' \
              ORDER BY t.turn_index DESC LIMIT 1) AS last_reply_preview, \
             (SELECT m.group_id FROM task_group_members m \
              JOIN task_groups g ON g.workspace_id = m.workspace_id AND g.group_id = m.group_id \
              WHERE g.type = 'chat-folder' AND m.process_id = processes.id \
              ORDER BY m.linked_at DESC, m.id DESC LIMIT 1) AS folder_id \
             FROM ({page}) processes ORDER BY last_event_at DESC"
        );
        let rows = read(&snapshot, &sql, &values)?;
        snapshot.commit()?;
        Ok((total, rows))
    })
}

pub fn get_process_summaries(database: &Database, filter: &ProcessFilter) -> Result<SummaryPage> {
    let (total, rows) = with_summary_page(database, filter, |connection, sql, values| {
        query(connection, sql, &Parameters::Positional(values.to_vec()))
    })?;
    Ok(SummaryPage { rows, total })
}

pub fn get_process_summaries_json(database: &Database, filter: &ProcessFilter) -> Result<String> {
    let (total, rows) = with_summary_page(database, filter, |connection, sql, values| {
        query_json_array(connection, sql, values)
    })?;
    Ok(format!(r#"{{"total":{total},"rows":{rows}}}"#))
}

fn recent_query(filter: &RecentFilter) -> (String, Vec<Value>) {
    let mut conditions =
        if filter.include_archived { vec![] } else { vec!["archived = 0".to_owned()] };
    let mut values = Vec::new();
    if let Some(workspace_id) = &filter.workspace_id {
        conditions.push("workspace_id = ?".into());
        values.push(Value::Text(workspace_id.clone()));
    }
    if let Some(process_id) = &filter.exclude_process_id {
        conditions.push("id != ?".into());
        values.push(Value::Text(process_id.clone()));
    }
    if let Some(since) = &filter.since {
        conditions.push("last_event_at >= ?".into());
        values.push(Value::Text(since.clone()));
    }
    if let Some(until) = &filter.until {
        conditions.push("last_event_at < ?".into());
        values.push(Value::Text(until.clone()));
    }
    let sql = format!(
        "SELECT id, workspace_id, status, type, start_time, end_time, \
         prompt_preview, error, parent_process_id, title, custom_title, last_message_preview, \
         last_event_at, pinned_at, archived, \
         json_extract(metadata, '$.compaction') AS compaction_json \
         FROM processes {} ORDER BY last_event_at DESC LIMIT ? OFFSET ?",
        if conditions.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", conditions.join(" AND "))
        }
    );
    values.push(Value::Integer(filter.limit));
    values.push(Value::Integer(filter.offset));
    (sql, values)
}

pub fn list_recent_processes(database: &Database, filter: &RecentFilter) -> Result<Vec<Row>> {
    database.with_read_connection(|connection| {
        check_process_schema(connection)?;
        let (sql, values) = recent_query(filter);
        query(connection, &sql, &Parameters::Positional(values))
    })
}

pub fn list_recent_processes_json(database: &Database, filter: &RecentFilter) -> Result<String> {
    database.with_read_connection(|connection| {
        check_process_schema(connection)?;
        let (sql, values) = recent_query(filter);
        query_json_array(connection, &sql, &values)
    })
}
