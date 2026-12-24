//! Process database schema and migrations.
//!
//! Ported from forge's `sqlite-schema.ts`, statement for statement and in the
//! same order, so a database initialized here has the same `sqlite_master` and
//! `user_version` as one the TypeScript initialized. Every statement is
//! idempotent: initializing twice, or initializing a database another build
//! already upgraded, changes nothing.

use super::schema_sql as sql;
use super::search_index;
use crate::sqlite::{Database, Error, Parameters, Result, Value};

/// The schema every database is stamped with after [`initialize`].
pub const SCHEMA_VERSION: i64 = 49;

/// Oldest schema this build upgrades: databases written by CoC releases from
/// 1 October 2026 (v3.5.x) onward. Older steps were squashed into the CREATE
/// statements; raise this floor, and delete the steps under it, about once a
/// quarter.
pub const MIN_SUPPORTED_SCHEMA_VERSION: i64 = 39;

/// Turn columns whose change is a history edit, in trigger order.
const HISTORY_FIELDS: [&str; 28] = [
    "turn_index",
    "role",
    "content",
    "timestamp",
    "interrupted",
    "interruption_reason",
    "tool_calls",
    "timeline",
    "images",
    "historical",
    "suggestions",
    "token_usage",
    "paste_externalized",
    "model",
    "mode",
    "sdk_event_id",
    "display_only",
    "compaction_summary",
    "repo_group_context",
    "chat_mode_context",
    "provider",
    "segment_id",
    "relay_request_id",
    "turn_source",
    "attachment_context",
    "pinned_at",
    "archived",
    "deleted_at",
];

const BAILEYS_MIGRATION: &str = "native-whatsapp-v1";

/// `PRAGMA user_version`.
pub fn schema_version(database: &Database) -> Result<i64> {
    let rows = database.pragma("user_version")?;
    match rows.first().and_then(|row| row.get("user_version")) {
        Some(Value::Integer(version)) => Ok(*version),
        _ => Ok(0),
    }
}

/// How often the background thread checkpoints the process database's WAL.
const WAL_CHECKPOINT_INTERVAL: std::time::Duration = std::time::Duration::from_secs(2);

/// Apply PRAGMAs, create every table, index and trigger, run the migrations
/// above [`MIN_SUPPORTED_SCHEMA_VERSION`], and stamp [`SCHEMA_VERSION`].
///
/// A database below the floor (or unversioned but already holding
/// `processes`) is refused with [`Error::SchemaTooOld`] before anything is
/// written. Everything after the PRAGMAs runs in one transaction.
pub fn initialize(database: &Database) -> Result<()> {
    initialize_with(database, |version| migrate(database, version))
}

/// [`initialize`], but an upgrade that adds or loses a chat, message, repo or
/// queued task is rolled back and refused.
pub fn initialize_keeping_rows(database: &Database) -> Result<()> {
    initialize_with(database, |version| {
        let before = row_counts(database)?;
        migrate(database, version)?;
        let after = row_counts(database)?;
        match before.iter().find(|row| !after.contains(row)) {
            Some((table, _)) => Err(Error::RowsChanged(table)),
            None => Ok(()),
        }
    })
}

fn row_counts(database: &Database) -> Result<Vec<(&'static str, Option<Value>)>> {
    let mut counts = Vec::new();
    for table in ["processes", "conversation_turns", "workspaces", "queue_tasks"] {
        if has_table(database, table)? {
            let row = database
                .prepare(format!("SELECT count(*) AS n FROM {table}"))
                .get(&Parameters::None)?;
            counts.push((table, row.and_then(|row| row.get("n").cloned())));
        }
    }
    Ok(counts)
}

fn initialize_with(database: &Database, upgrade: impl FnOnce(i64) -> Result<()>) -> Result<()> {
    // PRAGMAs must run outside the transaction.
    database.pragma("journal_mode = WAL")?;
    database.pragma("synchronous = NORMAL")?;
    // Truncate the WAL back to 64 MB after a checkpoint resets it. Without a
    // limit the file stays at its high-water mark (1.4 GB seen in the field).
    database.pragma("journal_size_limit = 67108864")?;
    database.pragma("foreign_keys = ON")?;
    // Checkpoints run on their own thread, never inside a commit that holds
    // the writer the Node main thread's statements wait on.
    database.checkpoint_in_background(WAL_CHECKPOINT_INTERVAL)?;

    let version_before = schema_version(database)?;
    if version_before < MIN_SUPPORTED_SCHEMA_VERSION
        && (version_before > 0 || has_table(database, "processes")?)
    {
        return Err(Error::SchemaTooOld(version_before));
    }

    database.transaction(|| upgrade(version_before))
}

/// Use a process database that another process owns: it ran [`initialize`] and
/// does the checkpoints. Refuses a database it has not upgraded to
/// [`SCHEMA_VERSION`], and never changes the schema or checkpoints here.
pub fn join(database: &Database) -> Result<()> {
    let version = schema_version(database)?;
    if version != SCHEMA_VERSION {
        return Err(Error::NotUpgraded(version));
    }
    database.pragma("synchronous = NORMAL")?;
    database.pragma("foreign_keys = ON")?;
    database.pragma("wal_autocheckpoint = 0")?;
    database.share();
    Ok(())
}

fn migrate(database: &Database, version_before: i64) -> Result<()> {
    database.exec(sql::PROCESSES)?;
    database.exec(sql::CONVERSATION_TURNS)?;
    database.exec(sql::CONVERSATION_FILE_DATA)?;
    database.exec(sql::WORKSPACES)?;

    database.exec(sql::QUEUE_TASKS)?;
    ensure_column(database, "queue_tasks", "kind", "TEXT NOT NULL DEFAULT 'task'")?;
    ensure_column(database, "queue_tasks", "queue_position", "INTEGER")?;
    ensure_column(database, "queue_tasks", "duration_hours", "INTEGER")?;
    ensure_column(database, "queue_tasks", "scope", "TEXT")?;
    ensure_column(database, "queue_tasks", "frozen_until", "INTEGER")?;
    ensure_column(database, "queue_tasks", "bot_control", "TEXT")?;

    database.exec(sql::QUEUE_REPO_STATE)?;
    ensure_column(database, "queue_repo_state", "queue_paused", "INTEGER DEFAULT 0")?;
    ensure_column(database, "queue_repo_state", "queue_paused_until", "INTEGER")?;
    ensure_column(database, "queue_repo_state", "autopilot_paused", "INTEGER DEFAULT 0")?;
    ensure_column(database, "queue_repo_state", "autopilot_paused_until", "INTEGER")?;
    ensure_column(database, "queue_repo_state", "task_delay_minutes", "INTEGER")?;
    ensure_column(database, "queue_repo_state", "autopilot_task_delay_minutes", "INTEGER")?;
    ensure_column(database, "queue_repo_state", "pr_gate", "TEXT")?;

    database.exec(sql::SCHEDULE_RUNS)?;
    ensure_column(database, "schedule_runs", "trigger", "TEXT NOT NULL DEFAULT 'cron'")?;
    ensure_column(database, "schedule_runs", "summary", "TEXT")?;

    // Before v44 the search triggers indexed the hidden blocks of user turns;
    // before v45, the instructions and raw JSON of thread result turns;
    // before v46, the <coc-ask-user-resume> block; before v47, the repair
    // prompt of PR auto-fix turns; before v48, the <coc-ralph-instructions> block.
    if version_before < 48 {
        database.exec(search_index::DROP_RAW_CONTENT_TRIGGERS)?;
    }
    for statement in [
        sql::CRONS,
        sql::WAKEUPS,
        sql::CONVERSATION_SEARCH,
        sql::CONVERSATION_SEARCH_AD,
        sql::BASE_INDEXES,
        sql::COMMIT_CHAT_BINDINGS,
        sql::COMMIT_CHAT_BINDINGS_INDEX,
        sql::NOTE_CHAT_BINDINGS,
        sql::NOTE_CHAT_BINDINGS_INDEX,
        sql::PULL_REQUEST_CHAT_BINDINGS,
        sql::PULL_REQUEST_CHAT_BINDINGS_INDEX,
        sql::WORK_ITEM_CHAT_BINDINGS,
        sql::WORK_ITEM_CHAT_BINDINGS_INDEX,
        sql::TASK_GROUPS,
        sql::TASK_GROUP_MEMBERS,
        sql::TASK_GROUP_INDEXES,
    ] {
        database.exec(statement)?;
    }
    database.exec(&search_index::conversation_search_insert_trigger())?;
    database.exec(&search_index::conversation_search_update_trigger())?;

    // Incremental migrations above the supported floor. Each step is
    // idempotent so fresh databases and upgrades share it.
    if version_before < 40 {
        create_relay_and_mirror_schema(database)?;
    }
    if version_before < 41 {
        ensure_column(database, "conversation_turns", "turn_source", "TEXT")?;
    }
    if version_before < 49 {
        ensure_column(database, "conversation_turns", "attachment_context", "TEXT")?;
    }
    ensure_column(database, "processes", "history_revision", "INTEGER NOT NULL DEFAULT 0")?;
    create_history_revision_triggers(database)?;
    // idx_processes_ws_seen covers the seen-state reads so they never load
    // processes rows, whose large `result` values sit in overflow pages.
    if table_columns(database, "processes")?.iter().any(|column| column == "end_time") {
        database.exec(sql::PROCESSES_WS_SEEN_INDEX)?;
    }
    // Chat list pages, within one workspace and across all of them.
    database.exec(sql::PROCESSES_ACTIVITY_INDEXES)?;
    database.exec(sql::PROCESSES_HEADS_INDEX)?;
    database.exec(sql::SENTINEL_MIRROR_DELIVERY_INDEXES)?;
    database.exec(sql::PROCESS_RESULTS)?;
    // Runs inside this transaction: an interrupted start rolls the whole move
    // back and the next start does it again.
    if version_before < 43 {
        database.exec(sql::MOVE_PROCESS_RESULTS)?;
    }
    if version_before < 48 {
        database.exec(&search_index::reindex_user_turns_with_injected_blocks())?;
    }
    if version_before < 45 {
        database.exec(&search_index::reindex_thread_result_turns())?;
    }
    if version_before < 47 {
        database.exec(&search_index::reindex_pr_auto_fix_turns())?;
    }

    archive_baileys_mirrors(database)?;
    database.pragma(&format!("user_version = {SCHEMA_VERSION}"))?;
    Ok(())
}

/// Additive, one-time data migration: move WhatsApp (Baileys) mirror rows into
/// `*_baileys_archive` tables. Runs inside [`initialize`]'s transaction, so
/// archive, removal and marker all commit or all roll back.
fn archive_baileys_mirrors(database: &Database) -> Result<()> {
    database.exec(sql::SENTINEL_MIRROR_MIGRATIONS)?;
    let marker = Parameters::Positional(vec![Value::Text(BAILEYS_MIGRATION.to_owned())]);
    if database
        .prepare("SELECT 1 FROM sentinel_mirror_migrations WHERE id = ?")
        .get(&marker)?
        .is_some()
    {
        return Ok(());
    }
    for suffix in ["requests", "deliveries", "receipts"] {
        let table = format!("sentinel_mirror_{suffix}");
        database.exec(&sql::BAILEYS_ARCHIVE.replace("{table}", &table))?;
    }
    database.prepare("INSERT INTO sentinel_mirror_migrations (id) VALUES (?)").run(&marker)?;
    Ok(())
}

fn create_history_revision_triggers(database: &Database) -> Result<()> {
    let columns = table_columns(database, "conversation_turns")?;
    let has = |name: &str| columns.iter().any(|column| column == name);
    let fields = HISTORY_FIELDS
        .iter()
        .filter(|field| has(field))
        .map(|field| format!("OLD.{field} IS NOT NEW.{field}"))
        .collect::<Vec<_>>()
        .join(" OR ");
    let visibility = ["deleted_at", "archived"]
        .iter()
        .filter(|field| has(field))
        .map(|field| format!(" OR OLD.{field} IS NOT NEW.{field}"))
        .collect::<String>();
    let streaming = if has("streaming") { "COALESCE(OLD.streaming, 0) = 0" } else { "1" };
    database.exec(
        &sql::HISTORY_REVISION_TRIGGERS
            .replace("{streaming}", streaming)
            .replace("{fields}", &fields)
            .replace("{visibility}", &visibility),
    )
}

/// V39 -> V40: indexed relay lookups plus the desktop Sentinel mirror ledger.
/// Runs after `relay_request_id` exists (V38).
fn create_relay_and_mirror_schema(database: &Database) -> Result<()> {
    if table_columns(database, "conversation_turns")?.iter().any(|c| c == "relay_request_id") {
        database.exec(sql::TURNS_RELAY_REQUEST_INDEX)?;
    }
    database.exec(sql::RELAY_AND_MIRROR_SCHEMA)
}

fn has_table(database: &Database, name: &str) -> Result<bool> {
    Ok(database
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(&Parameters::Positional(vec![Value::Text(name.to_owned())]))?
        .is_some())
}

/// Column names, in table order; empty for a missing table.
pub fn table_columns(database: &Database, table: &str) -> Result<Vec<String>> {
    Ok(database
        .prepare(format!("PRAGMA table_info({table})"))
        .all(&Parameters::None)?
        .into_iter()
        .filter_map(|mut row| match row.remove("name") {
            Some(Value::Text(name)) => Some(name),
            _ => None,
        })
        .collect())
}

fn ensure_column(database: &Database, table: &str, column: &str, definition: &str) -> Result<()> {
    if table_columns(database, table)?.iter().any(|existing| existing == column) {
        return Ok(());
    }
    database.exec(&format!("ALTER TABLE {table} ADD COLUMN {column} {definition}"))
}
