import { NativeDatabase } from '@plusplusoneplusplus/coc-native';

export { NativeDatabase as Database };
export type DatabaseType = NativeDatabase;

export const SCHEMA_VERSION = 42;

/**
 * Read the current schema version from the database.
 */
export function getSchemaVersion(db: NativeDatabase): number {
    return db.pragma<number>('user_version', { simple: true });
}

/**
 * Run all PRAGMAs, CREATE TABLE, and CREATE INDEX statements inside a
 * transaction.  Every statement uses IF NOT EXISTS so the function is
 * idempotent — safe to call on an already-initialised database.
 *
 * For existing databases, incremental migrations are applied after the
 * idempotent schema creation, then the version is stamped.
 */
export function initializeDatabase(db: NativeDatabase): void {
    // PRAGMAs must run outside the transaction
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('foreign_keys = ON');

    const versionBefore = getSchemaVersion(db);

    const migrate = db.transaction(() => {
        // ── processes ────────────────────────────────────────────────
        db.exec(`
            CREATE TABLE IF NOT EXISTS processes (
                id                    TEXT PRIMARY KEY,
                workspace_id          TEXT NOT NULL,
                type                  TEXT,
                prompt_preview        TEXT,
                full_prompt           TEXT,
                status                TEXT NOT NULL,
                start_time            TEXT NOT NULL,
                end_time              TEXT,
                error                 TEXT,
                result                TEXT,
                result_file_path      TEXT,
                raw_stdout_file_path  TEXT,
                metadata              TEXT,
                group_metadata        TEXT,
                structured_result     TEXT,
                parent_process_id     TEXT,
                sdk_session_id        TEXT,
                active_provider_session TEXT,
                backend               TEXT,
                working_directory     TEXT,
                title                 TEXT,
                custom_title          TEXT,
                last_message_preview  TEXT,
                token_limit           INTEGER,
                current_tokens        INTEGER,
                system_tokens         INTEGER,
                tool_definitions_tokens INTEGER,
                conversation_tokens   INTEGER,
                cumulative_token_usage TEXT,
                stale                 INTEGER DEFAULT 0,
                data_file_path        TEXT,
                archived              INTEGER DEFAULT 0,
                pinned_at             TEXT,
                seen_at               TEXT,
                last_event_at         TEXT
            )
        `);

        // ── conversation_turns ───────────────────────────────────────
        db.exec(`
            CREATE TABLE IF NOT EXISTS conversation_turns (
                id                INTEGER PRIMARY KEY AUTOINCREMENT,
                process_id        TEXT NOT NULL REFERENCES processes(id) ON DELETE CASCADE,
                turn_index        INTEGER NOT NULL,
                role              TEXT NOT NULL,
                content           TEXT,
                timestamp         TEXT NOT NULL,
                streaming         INTEGER DEFAULT 0,
                interrupted       INTEGER DEFAULT 0,
                interruption_reason TEXT,
                tool_calls        TEXT,
                timeline          TEXT,
                images            TEXT,
                historical        INTEGER DEFAULT 0,
                suggestions       TEXT,
                token_usage       TEXT,
                paste_externalized INTEGER DEFAULT 0,
                deleted_at        TEXT,
                pinned_at         TEXT,
                archived          INTEGER DEFAULT 0,
                model             TEXT,
                mode              TEXT,
                sdk_event_id      TEXT,
                display_only      INTEGER DEFAULT 0,
                compaction_summary TEXT,
                repo_group_context TEXT,
                chat_mode_context TEXT,
                provider          TEXT,
                segment_id        TEXT,
                relay_request_id  TEXT,
                turn_source       TEXT,
                UNIQUE(process_id, turn_index)
            )
        `);

        // ── workspaces ───────────────────────────────────────────────
        db.exec(`
            CREATE TABLE IF NOT EXISTS workspaces (
                id                   TEXT PRIMARY KEY,
                name                 TEXT NOT NULL,
                root_path            TEXT NOT NULL,
                color                TEXT,
                remote_url           TEXT,
                description          TEXT,
                enabled_mcp_servers  TEXT,
                disabled_skills      TEXT,
                extra_skill_folders  TEXT,
                virtual              INTEGER DEFAULT 0
            )
        `);

        // ── queue_tasks ──────────────────────────────────────────────
        db.exec(`
            CREATE TABLE IF NOT EXISTS queue_tasks (
                id                TEXT PRIMARY KEY,
                repo_id           TEXT NOT NULL,
                folder_path       TEXT,
                type              TEXT NOT NULL,
                priority          TEXT NOT NULL DEFAULT 'normal',
                status            TEXT NOT NULL DEFAULT 'queued',
                created_at        INTEGER NOT NULL,
                started_at        INTEGER,
                completed_at      INTEGER,
                display_name      TEXT,
                process_id        TEXT,
                error             TEXT,
                retry_count       INTEGER DEFAULT 0,
                concurrency_mode  TEXT,
                frozen            INTEGER DEFAULT 0,
                frozen_until      INTEGER,
                admitted          INTEGER DEFAULT 0,
                kind              TEXT NOT NULL DEFAULT 'task',
                queue_position    INTEGER,
                duration_hours    INTEGER,
                scope             TEXT,
                bot_control       TEXT,
                payload           TEXT NOT NULL DEFAULT '{}',
                config            TEXT NOT NULL DEFAULT '{}',
                result            TEXT
            )
        `);
        ensureColumn(db, 'queue_tasks', 'kind', "TEXT NOT NULL DEFAULT 'task'");
        ensureColumn(db, 'queue_tasks', 'queue_position', 'INTEGER');
        ensureColumn(db, 'queue_tasks', 'duration_hours', 'INTEGER');
        ensureColumn(db, 'queue_tasks', 'scope', 'TEXT');
        ensureColumn(db, 'queue_tasks', 'frozen_until', 'INTEGER');
        ensureColumn(db, 'queue_tasks', 'bot_control', 'TEXT');

        // ── queue_repo_state ────────────────────────────────────────
        db.exec(`
            CREATE TABLE IF NOT EXISTS queue_repo_state (
                repo_id                  TEXT PRIMARY KEY,
                is_paused                INTEGER DEFAULT 0,
                pause_reason             TEXT,
                queue_paused             INTEGER DEFAULT 0,
                queue_paused_until       INTEGER,
                autopilot_paused         INTEGER DEFAULT 0,
                autopilot_paused_until   INTEGER,
                task_delay_minutes       INTEGER,
                autopilot_task_delay_minutes INTEGER,
                pr_gate                  TEXT
            )
        `);
        ensureColumn(db, 'queue_repo_state', 'queue_paused', 'INTEGER DEFAULT 0');
        ensureColumn(db, 'queue_repo_state', 'queue_paused_until', 'INTEGER');
        ensureColumn(db, 'queue_repo_state', 'autopilot_paused', 'INTEGER DEFAULT 0');
        ensureColumn(db, 'queue_repo_state', 'autopilot_paused_until', 'INTEGER');
        ensureColumn(db, 'queue_repo_state', 'task_delay_minutes', 'INTEGER');
        ensureColumn(db, 'queue_repo_state', 'autopilot_task_delay_minutes', 'INTEGER');
        ensureColumn(db, 'queue_repo_state', 'pr_gate', 'TEXT');

        // ── schedule_runs ────────────────────────────────────────────
        db.exec(`
            CREATE TABLE IF NOT EXISTS schedule_runs (
                id            TEXT PRIMARY KEY,
                schedule_id   TEXT NOT NULL,
                repo_id       TEXT NOT NULL,
                started_at    TEXT NOT NULL,
                completed_at  TEXT,
                status        TEXT NOT NULL,
                error         TEXT,
                duration_ms   INTEGER,
                process_id    TEXT,
                task_id       TEXT
            )
        `);

        // ── crons ────────────────────────────────────────────────────
        db.exec(`
            CREATE TABLE IF NOT EXISTS crons (
                id                    TEXT PRIMARY KEY,
                process_id            TEXT NOT NULL,
                description           TEXT NOT NULL DEFAULT '',
                interval_ms           INTEGER NOT NULL,
                status                TEXT NOT NULL DEFAULT 'active',
                created_at            TEXT NOT NULL,
                last_tick_at          TEXT,
                next_tick_at          TEXT,
                tick_count            INTEGER NOT NULL DEFAULT 0,
                consecutive_failures  INTEGER NOT NULL DEFAULT 0,
                expires_at            TEXT NOT NULL,
                paused_reason         TEXT,
                prompt                TEXT NOT NULL DEFAULT '',
                model                 TEXT
            )
        `);

        // ── wakeups ──────────────────────────────────────────────────
        // Durable one-shot counterpart to crons: a single future follow-up
        // that fires exactly once and is terminal afterwards.
        db.exec(`
            CREATE TABLE IF NOT EXISTS wakeups (
                id              TEXT PRIMARY KEY,
                process_id      TEXT NOT NULL,
                prompt          TEXT NOT NULL DEFAULT '',
                model           TEXT,
                status          TEXT NOT NULL DEFAULT 'pending',
                created_at      TEXT NOT NULL,
                fires_at        TEXT NOT NULL,
                fired_at        TEXT,
                failure_reason  TEXT,
                workspace_id    TEXT
            )
        `);

        // ── FTS5 full-text search index on conversation_turns ────────
        db.exec(`
            CREATE VIRTUAL TABLE IF NOT EXISTS conversation_search
            USING fts5(
                content,
                tokenize='unicode61 remove_diacritics 2'
            )
        `);

        db.exec(`
            CREATE TRIGGER IF NOT EXISTS conversation_search_ai
            AFTER INSERT ON conversation_turns BEGIN
                INSERT INTO conversation_search(rowid, content)
                VALUES (new.id, new.content);
            END
        `);

        db.exec(`
            CREATE TRIGGER IF NOT EXISTS conversation_search_ad
            AFTER DELETE ON conversation_turns BEGIN
                DELETE FROM conversation_search WHERE rowid = old.id;
            END
        `);

        db.exec(`
            CREATE TRIGGER IF NOT EXISTS conversation_search_au
            AFTER UPDATE OF content ON conversation_turns BEGIN
                DELETE FROM conversation_search WHERE rowid = old.id;
                INSERT INTO conversation_search(rowid, content)
                VALUES (new.id, new.content);
            END
        `);

        // ── indexes ──────────────────────────────────────────────────
        db.exec(`
            CREATE INDEX IF NOT EXISTS idx_processes_workspace_id
                ON processes(workspace_id);

            CREATE INDEX IF NOT EXISTS idx_processes_status
                ON processes(status);

            CREATE INDEX IF NOT EXISTS idx_processes_type
                ON processes(type);

            CREATE INDEX IF NOT EXISTS idx_processes_start_time
                ON processes(start_time);

            CREATE INDEX IF NOT EXISTS idx_processes_parent
                ON processes(parent_process_id);

            CREATE INDEX IF NOT EXISTS idx_processes_sdk_session
                ON processes(sdk_session_id);

            CREATE INDEX IF NOT EXISTS idx_processes_active
                ON processes(archived, status, start_time)
                WHERE archived = 0;

            CREATE INDEX IF NOT EXISTS idx_turns_process_id
                ON conversation_turns(process_id, turn_index);

            CREATE INDEX IF NOT EXISTS idx_turns_streaming
                ON conversation_turns(process_id)
                WHERE streaming = 1;

            CREATE INDEX IF NOT EXISTS idx_queue_tasks_repo_id
                ON queue_tasks(repo_id);

            CREATE INDEX IF NOT EXISTS idx_queue_tasks_status
                ON queue_tasks(status);

            CREATE INDEX IF NOT EXISTS idx_queue_tasks_repo_position
                ON queue_tasks(repo_id, queue_position);

            CREATE INDEX IF NOT EXISTS idx_schedule_runs_schedule_id
                ON schedule_runs(schedule_id);

            CREATE INDEX IF NOT EXISTS idx_schedule_runs_repo_id
                ON schedule_runs(repo_id);

            CREATE INDEX IF NOT EXISTS idx_schedule_runs_status
                ON schedule_runs(status);

            CREATE INDEX IF NOT EXISTS idx_crons_process_id
                ON crons(process_id);

            CREATE INDEX IF NOT EXISTS idx_crons_status
                ON crons(status);

            CREATE INDEX IF NOT EXISTS idx_wakeups_process_id
                ON wakeups(process_id);

            CREATE INDEX IF NOT EXISTS idx_wakeups_status
                ON wakeups(status);

            CREATE INDEX IF NOT EXISTS idx_wakeups_workspace_id
                ON wakeups(workspace_id);
        `);

        // ── commit_chat_bindings ─────────────────────────────────────
        db.exec(`
            CREATE TABLE IF NOT EXISTS commit_chat_bindings (
                workspace_id  TEXT NOT NULL,
                commit_hash   TEXT NOT NULL,
                task_id       TEXT NOT NULL,
                created_at    TEXT NOT NULL,
                PRIMARY KEY (workspace_id, commit_hash)
            )
        `);

        db.exec(`
            CREATE INDEX IF NOT EXISTS idx_commit_chat_bindings_workspace
                ON commit_chat_bindings(workspace_id);
        `);

        // ── note_chat_bindings ───────────────────────────────────────
        db.exec(`
            CREATE TABLE IF NOT EXISTS note_chat_bindings (
                workspace_id  TEXT NOT NULL,
                note_path     TEXT NOT NULL,
                task_id       TEXT NOT NULL,
                created_at    TEXT NOT NULL,
                PRIMARY KEY (workspace_id, note_path)
            )
        `);

        db.exec(`
            CREATE INDEX IF NOT EXISTS idx_note_chat_bindings_task
                ON note_chat_bindings(workspace_id, task_id);
        `);

        // ── pull_request_chat_bindings ───────────────────────────────
        db.exec(`
            CREATE TABLE IF NOT EXISTS pull_request_chat_bindings (
                workspace_id  TEXT NOT NULL,
                pr_id         TEXT NOT NULL,
                task_id       TEXT NOT NULL,
                created_at    TEXT NOT NULL,
                PRIMARY KEY (workspace_id, pr_id)
            )
        `);

        db.exec(`
            CREATE INDEX IF NOT EXISTS idx_pull_request_chat_bindings_workspace
                ON pull_request_chat_bindings(workspace_id);
        `);

        // ── work_item_chat_bindings ─────────────────────────────────
        db.exec(`
            CREATE TABLE IF NOT EXISTS work_item_chat_bindings (
                workspace_id  TEXT NOT NULL,
                work_item_id  TEXT NOT NULL,
                task_id       TEXT NOT NULL,
                created_at    TEXT NOT NULL,
                PRIMARY KEY (workspace_id, work_item_id)
            )
        `);

        db.exec(`
            CREATE INDEX IF NOT EXISTS idx_work_item_chat_bindings_workspace
                ON work_item_chat_bindings(workspace_id);
        `);

        // ── task_groups (generic parent/child task relationship registry) ──
        db.exec(`
            CREATE TABLE IF NOT EXISTS task_groups (
                workspace_id       TEXT NOT NULL,
                group_id           TEXT NOT NULL,
                type               TEXT NOT NULL,
                title              TEXT,
                status             TEXT NOT NULL DEFAULT 'draft',
                hidden             INTEGER DEFAULT 0,
                origin_process_id  TEXT,
                parent_group_id    TEXT,
                created_at         TEXT NOT NULL,
                updated_at         TEXT NOT NULL,
                completed_at       TEXT,
                extra              TEXT,
                PRIMARY KEY (workspace_id, group_id)
            )
        `);

        db.exec(`
            CREATE TABLE IF NOT EXISTS task_group_members (
                id            INTEGER PRIMARY KEY AUTOINCREMENT,
                workspace_id  TEXT NOT NULL,
                group_id      TEXT NOT NULL,
                role          TEXT NOT NULL,
                task_id       TEXT,
                process_id    TEXT,
                item_key      TEXT,
                member_index  INTEGER,
                linked_at     TEXT NOT NULL
            )
        `);

        db.exec(`
            CREATE INDEX IF NOT EXISTS idx_task_groups_workspace_type
                ON task_groups(workspace_id, type);

            CREATE INDEX IF NOT EXISTS idx_task_group_members_group
                ON task_group_members(workspace_id, group_id);

            CREATE INDEX IF NOT EXISTS idx_task_group_members_process
                ON task_group_members(process_id);
        `);

        // ── incremental migrations for existing databases ───────────
        // Guards use only `versionBefore < N` (not `>= 1`) so that
        // databases at version 0 with pre-existing tables still get
        // columns added by later migrations.  Every migration is
        // idempotent (checks column/table existence before ALTER).
        if (versionBefore < 2) {
            migrateV1toV2(db);
        }
        if (versionBefore < 3) {
            migrateV2toV3(db);
        }
        if (versionBefore < 4) {
            migrateV3toV4(db);
        }
        if (versionBefore < 5) {
            migrateV4toV5(db);
        }
        if (versionBefore < 6) {
            migrateV5toV6(db);
        }
        if (versionBefore < 7) {
            migrateV6toV7(db);
        }
        if (versionBefore < 8) {
            migrateV7toV8(db);
        }
        if (versionBefore < 9) {
            migrateV8toV9(db);
        }
        if (versionBefore < 10) {
            migrateV9toV10(db);
        }
        if (versionBefore < 12) {
            migrateV11toV12(db);
        }
        if (versionBefore < 13) {
            migrateV12toV13(db);
        }
        if (versionBefore < 14) {
            migrateV13toV14(db);
        }
        if (versionBefore < 15) {
            migrateV14toV15(db);
        }
        if (versionBefore < 16) {
            migrateV15toV16(db);
        }
        if (versionBefore < 17) {
            migrateV16toV17(db);
        }
        if (versionBefore < 18) {
            migrateV17toV18(db);
        }
        if (versionBefore < 19) {
            migrateV18toV19(db);
        }
        if (versionBefore < 20) {
            migrateV19toV20(db);
        }
        if (versionBefore < 21) {
            migrateV20toV21(db);
        }
        if (versionBefore < 22) {
            migrateV21toV22(db);
        }
        if (versionBefore < 23) {
            migrateV22toV23(db);
        }
        if (versionBefore < 24) {
            migrateV23toV24(db);
        }
        if (versionBefore < 25) {
            migrateV24toV25(db);
        }
        if (versionBefore < 26) {
            migrateV25toV26(db);
        }
        if (versionBefore < 27) {
            migrateV26toV27(db);
        }
        if (versionBefore < 28) {
            migrateV27toV28(db);
        }
        if (versionBefore < 29) {
            migrateV28toV29(db);
        }
        if (versionBefore < 30) {
            migrateV29toV30(db);
        }
        if (versionBefore < 31) {
            migrateV30toV31(db);
        }
        if (versionBefore < 32) {
            migrateV31toV32(db);
        }
        if (versionBefore < 33) {
            migrateV32toV33(db);
        }
        if (versionBefore < 34) {
            migrateV33toV34(db);
        }
        if (versionBefore < 35) {
            migrateV34toV35(db);
        }
        if (versionBefore < 36) {
            migrateV35toV36(db);
        }
        if (versionBefore < 37) {
            migrateV36toV37(db);
        }
        if (versionBefore < 38) {
            migrateV37toV38(db);
        }
        if (versionBefore < 39) {
            migrateV38toV39(db);
        }
        if (versionBefore < 40) {
            createRelayAndMirrorSchema(db);
        }
        if (versionBefore < 41) {
            ensureColumn(db, 'conversation_turns', 'turn_source', 'TEXT');
        }
        ensureColumn(db, 'processes', 'history_revision', 'INTEGER NOT NULL DEFAULT 0');
        createHistoryRevisionTriggers(db);
        // Additive indexes preserve the V40 table/read-pool contract.
        // idx_processes_ws_seen covers the seen-state reads (getSeenMap,
        // getUnseenCount) so they never load processes rows, whose large
        // `result` values sit in overflow pages ahead of seen_at/end_time.
        const processColumns = db.prepare('PRAGMA table_info(processes)').all() as Array<{ name: string }>;
        if (processColumns.some(column => column.name === 'end_time')) {
            db.exec(`
                CREATE INDEX IF NOT EXISTS idx_processes_ws_seen
                    ON processes(workspace_id, status, end_time, seen_at, id)
            `);
        }
        db.exec(`
            CREATE INDEX IF NOT EXISTS idx_sentinel_mirror_deliveries_sending
                ON sentinel_mirror_deliveries(seq) WHERE state = 'sending';
            CREATE INDEX IF NOT EXISTS idx_sentinel_mirror_deliveries_workspace_heads
                ON sentinel_mirror_deliveries(workspace_id, destination_key, seq)
                WHERE state NOT IN ('delivered', 'cancelled');
            CREATE INDEX IF NOT EXISTS idx_sentinel_mirror_deliveries_staged_answers
                ON sentinel_mirror_deliveries(workspace_id)
                WHERE role = 'assistant' AND state = 'admitting';
        `);

        archiveBaileysMirrors(db);
        db.pragma(`user_version = ${SCHEMA_VERSION}`);
    });

    migrate();
}

/** Additive, one-time data migration; the process reader's V42 layout stays intact. */
function archiveBaileysMirrors(db: NativeDatabase): void {
    db.exec(`CREATE TABLE IF NOT EXISTS sentinel_mirror_migrations (id TEXT PRIMARY KEY)`);
    const migration = 'native-whatsapp-v1';
    if (db.prepare('SELECT 1 FROM sentinel_mirror_migrations WHERE id = ?').get(migration)) return;

    // Called inside initializeDatabase's transaction: archive, removal and marker
    // either all commit or all roll back. Copy every column, including uncertain
    // attempt evidence and receipt ownership; archived tables are never scheduled.
    for (const suffix of ['requests', 'deliveries', 'receipts']) {
        const table = `sentinel_mirror_${suffix}`;
        db.exec(`
            CREATE TABLE ${table}_baileys_archive AS SELECT * FROM ${table} WHERE connector = 'whatsapp';
            DELETE FROM ${table} WHERE connector = 'whatsapp';
        `);
    }
    db.prepare('INSERT INTO sentinel_mirror_migrations (id) VALUES (?)').run(migration);
}

function createHistoryRevisionTriggers(db: NativeDatabase): void {
    const columns = new Set((db.prepare('PRAGMA table_info(conversation_turns)').all() as { name: string }[]).map(column => column.name));
    const fields = [
        'turn_index', 'role', 'content', 'timestamp', 'interrupted', 'interruption_reason',
        'tool_calls', 'timeline', 'images', 'historical', 'suggestions', 'token_usage',
        'paste_externalized', 'model', 'mode', 'sdk_event_id', 'display_only',
        'compaction_summary', 'repo_group_context', 'chat_mode_context', 'provider',
        'segment_id', 'relay_request_id', 'turn_source', 'pinned_at', 'archived', 'deleted_at',
    ].filter(field => columns.has(field));
    const visibilityChanges = ['deleted_at', 'archived'].filter(field => columns.has(field))
        .map(field => ` OR OLD.${field} IS NOT NEW.${field}`).join('');
    db.exec(`
        DROP TRIGGER IF EXISTS history_turn_update;
        CREATE TRIGGER history_turn_update AFTER UPDATE ON conversation_turns
        WHEN (${columns.has('streaming') ? 'COALESCE(OLD.streaming, 0) = 0' : '1'} AND (${fields.map(field => `OLD.${field} IS NOT NEW.${field}`).join(' OR ')}))
            ${visibilityChanges}
        BEGIN
            UPDATE processes SET history_revision = history_revision + 1 WHERE id = OLD.process_id;
        END;
        CREATE TRIGGER IF NOT EXISTS history_turn_delete AFTER DELETE ON conversation_turns
        BEGIN
            UPDATE processes SET history_revision = history_revision + 1 WHERE id = OLD.process_id;
        END;
        CREATE TRIGGER IF NOT EXISTS history_turn_insert AFTER INSERT ON conversation_turns
        WHEN NEW.turn_index < (SELECT MAX(turn_index) FROM conversation_turns WHERE process_id = NEW.process_id)
        BEGIN
            UPDATE processes SET history_revision = history_revision + 1 WHERE id = NEW.process_id;
        END;
        CREATE TRIGGER IF NOT EXISTS history_turn_replace BEFORE INSERT ON conversation_turns
        WHEN EXISTS (SELECT 1 FROM conversation_turns WHERE process_id = NEW.process_id AND turn_index = NEW.turn_index)
        BEGIN
            UPDATE processes SET history_revision = history_revision + 1 WHERE id = NEW.process_id;
        END;
        DROP TRIGGER IF EXISTS history_compaction_complete;
        CREATE TRIGGER history_compaction_complete AFTER UPDATE OF metadata ON processes
        WHEN CASE WHEN json_valid(NEW.metadata) THEN json_extract(NEW.metadata, '$.compaction.state') END = 'completed'
            AND CASE WHEN json_valid(OLD.metadata) THEN json_extract(OLD.metadata, '$.compaction') END
                IS NOT CASE WHEN json_valid(NEW.metadata) THEN json_extract(NEW.metadata, '$.compaction') END
        BEGIN
            UPDATE processes SET history_revision = history_revision + 1 WHERE id = NEW.id;
        END;
    `);
}

function ensureColumn(db: NativeDatabase, table: string, column: string, definition: string): void {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (columns.some(existing => existing.name === column)) {
        return;
    }
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

/**
 * V1 → V2: add `seen_at TEXT` column to `processes`.
 */
function migrateV1toV2(db: NativeDatabase): void {
    const cols = db.prepare("PRAGMA table_info(processes)").all() as Array<{ name: string }>;
    if (!cols.some(c => c.name === 'seen_at')) {
        db.exec('ALTER TABLE processes ADD COLUMN seen_at TEXT');
    }
}

/**
 * V2 → V3: add `commit_chat_bindings` table.
 * The CREATE TABLE IF NOT EXISTS above handles fresh databases;
 * this migration is a no-op but keeps the version chain explicit.
 */
function migrateV2toV3(_db: NativeDatabase): void {
    // Table already created by the idempotent DDL above.
}

/**
 * V3 → V4: add `last_event_at TEXT` column to `processes`.
 */
function migrateV3toV4(db: NativeDatabase): void {
    const cols = db.prepare("PRAGMA table_info(processes)").all() as Array<{ name: string }>;
    if (!cols.some(c => c.name === 'last_event_at')) {
        db.exec('ALTER TABLE processes ADD COLUMN last_event_at TEXT');
    }
}

/**
 * V4 → V5: add FTS5 `conversation_search` index with triggers.
 * The CREATE VIRTUAL TABLE + triggers use IF NOT EXISTS above,
 * so this migration only needs to backfill existing data.
 */
function migrateV4toV5(db: NativeDatabase): void {
    const turnsCount = (db.prepare('SELECT COUNT(*) as cnt FROM conversation_turns').get() as any).cnt;
    if (turnsCount === 0) return;

    const ftsCount = (db.prepare('SELECT COUNT(*) as cnt FROM conversation_search').get() as any).cnt;
    if (ftsCount > 0) return;

    db.exec('INSERT INTO conversation_search(rowid, content) SELECT id, content FROM conversation_turns');
}

/**
 * V5 → V6: add `pinned_at TEXT` column to `processes`.
 */
function migrateV5toV6(db: NativeDatabase): void {
    const cols = db.prepare("PRAGMA table_info(processes)").all() as Array<{ name: string }>;
    if (!cols.some(c => c.name === 'pinned_at')) {
        db.exec('ALTER TABLE processes ADD COLUMN pinned_at TEXT');
    }
}

/**
 * V6 → V7: drop `note_chat_bindings` table (replaced by localStorage-based single-chat model).
 */
function migrateV6toV7(db: NativeDatabase): void {
    db.exec('DROP TABLE IF EXISTS note_chat_bindings');
}

/**
 * V7 → V8: add `deleted_at TEXT`, `pinned_at TEXT`, `archived INTEGER DEFAULT 0`
 * columns to `conversation_turns` for per-message delete, pin, archive.
 */
function migrateV7toV8(db: NativeDatabase): void {
    const cols = db.prepare("PRAGMA table_info(conversation_turns)").all() as Array<{ name: string }>;
    if (!cols.some(c => c.name === 'deleted_at')) {
        db.exec('ALTER TABLE conversation_turns ADD COLUMN deleted_at TEXT');
    }
    if (!cols.some(c => c.name === 'pinned_at')) {
        db.exec('ALTER TABLE conversation_turns ADD COLUMN pinned_at TEXT');
    }
    if (!cols.some(c => c.name === 'archived')) {
        db.exec('ALTER TABLE conversation_turns ADD COLUMN archived INTEGER DEFAULT 0');
    }
}

/**
 * V8 → V9: add `model TEXT` column to `conversation_turns` for model-change tracking.
 */
function migrateV8toV9(db: NativeDatabase): void {
    const cols = db.prepare("PRAGMA table_info(conversation_turns)").all() as Array<{ name: string }>;
    if (!cols.some(c => c.name === 'model')) {
        db.exec('ALTER TABLE conversation_turns ADD COLUMN model TEXT');
    }
}

/**
 * V9 → V10: ensure all columns from both branches exist on `conversation_turns`.
 *
 * Databases may have been created at v8 or v9 from different code branches
 * that each added a subset of columns.  This migration idempotently adds
 * any that are still missing.
 */
function migrateV9toV10(db: NativeDatabase): void {
    const cols = db.prepare("PRAGMA table_info(conversation_turns)").all() as Array<{ name: string }>;
    const colNames = new Set(cols.map(c => c.name));
    if (!colNames.has('deleted_at')) {
        db.exec('ALTER TABLE conversation_turns ADD COLUMN deleted_at TEXT');
    }
    if (!colNames.has('pinned_at')) {
        db.exec('ALTER TABLE conversation_turns ADD COLUMN pinned_at TEXT');
    }
    if (!colNames.has('archived')) {
        db.exec('ALTER TABLE conversation_turns ADD COLUMN archived INTEGER DEFAULT 0');
    }
    if (!colNames.has('model')) {
        db.exec('ALTER TABLE conversation_turns ADD COLUMN model TEXT');
    }
}

/**
 * V11 → V12: add `mode TEXT` column to `conversation_turns` for mode-change tracking.
 */
function migrateV11toV12(db: NativeDatabase): void {
    const cols = db.prepare("PRAGMA table_info(conversation_turns)").all() as Array<{ name: string }>;
    if (!cols.some(c => c.name === 'mode')) {
        db.exec('ALTER TABLE conversation_turns ADD COLUMN mode TEXT');
    }
}

/**
 * V12 → V13: add the recurring-follow-up subsystem table (originally named
 * `loops`; renamed to `crons` in V26). The CREATE TABLE IF NOT EXISTS above
 * handles fresh databases; this migration is a no-op but keeps the version
 * chain explicit.
 */
function migrateV12toV13(_db: NativeDatabase): void {
    // Table already created by the idempotent DDL above.
}

/**
 * V13 → V14: add `note_chat_bindings` table for the per-note chat mapping.
 * Must run AFTER migrateV6toV7 (which drops a legacy table of the same name)
 * so it cannot be relied on solely from the upfront DDL.
 */
function migrateV13toV14(db: NativeDatabase): void {
    db.exec(`
        CREATE TABLE IF NOT EXISTS note_chat_bindings (
            workspace_id  TEXT NOT NULL,
            note_path     TEXT NOT NULL,
            task_id       TEXT NOT NULL,
            created_at    TEXT NOT NULL,
            PRIMARY KEY (workspace_id, note_path)
        )
    `);
    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_note_chat_bindings_task
            ON note_chat_bindings(workspace_id, task_id);
    `);
}

/**
 * V14 → V15: add `pull_request_chat_bindings` table.
 * The CREATE TABLE IF NOT EXISTS above handles fresh databases;
 * this migration keeps the version chain explicit for existing DBs.
 */
function migrateV14toV15(db: NativeDatabase): void {
    db.exec(`
        CREATE TABLE IF NOT EXISTS pull_request_chat_bindings (
            workspace_id  TEXT NOT NULL,
            pr_id         TEXT NOT NULL,
            task_id       TEXT NOT NULL,
            created_at    TEXT NOT NULL,
            PRIMARY KEY (workspace_id, pr_id)
        )
    `);
    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_pull_request_chat_bindings_workspace
            ON pull_request_chat_bindings(workspace_id);
    `);
}

/**
 * V15 → V16: add `custom_title TEXT` and `last_message_preview TEXT` columns to
 * `processes`. `custom_title` holds a user-set session name (orthogonal to the
 * AI-generated `title`). `last_message_preview` is a denormalized snapshot of
 * the most recent conversation turn's cleaned content, used as a sidebar
 * fallback label when no `custom_title` is set.
 */
function migrateV15toV16(db: NativeDatabase): void {
    ensureColumn(db, 'processes', 'custom_title', 'TEXT');
    ensureColumn(db, 'processes', 'last_message_preview', 'TEXT');
}

/**
 * V16 → V17: backfill `last_message_preview` from the most recent USER turn for
 * processes where the column is NULL. V16 also wrote previews from assistant
 * turns; from V17 onwards only user turns refresh the preview so the sidebar
 * always shows the latest user prompt as a fallback label.
 */
function migrateV16toV17(db: NativeDatabase): void {
    // Pull processes that have no preview yet but at least one user turn.
    const rows = db.prepare(`
        SELECT p.id AS pid,
               (SELECT ct.content FROM conversation_turns ct
                WHERE ct.process_id = p.id AND ct.role = 'user'
                ORDER BY ct.turn_index DESC LIMIT 1) AS content
        FROM processes p
        WHERE p.last_message_preview IS NULL
    `).all() as Array<{ pid: string; content: string | null }>;

    if (rows.length === 0) return;

    const update = db.prepare('UPDATE processes SET last_message_preview = ? WHERE id = ?');
    for (const r of rows) {
        const preview = computeMessagePreviewSync(r.content);
        if (preview !== undefined) {
            update.run(preview, r.pid);
        }
    }
}

/**
 * V17 → V18: backfill `last_event_at` from `start_time` for any legacy rows
 * where it is NULL, then create a composite index on
 * (workspace_id, status, last_event_at DESC). After backfill the hot history
 * sort can drop `COALESCE(last_event_at, start_time)` and rely on the column
 * directly, so this index satisfies both the WHERE and the ORDER BY.
 */
function migrateV17toV18(db: NativeDatabase): void {
    db.exec(`UPDATE processes SET last_event_at = start_time WHERE last_event_at IS NULL`);
    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_processes_ws_status_activity
            ON processes(workspace_id, status, last_event_at DESC)
    `);
}

/**
 * V18 -> V19: add persisted context-window breakdown columns to `processes`.
 */
function migrateV18toV19(db: NativeDatabase): void {
    ensureColumn(db, 'processes', 'system_tokens', 'INTEGER');
    ensureColumn(db, 'processes', 'tool_definitions_tokens', 'INTEGER');
    ensureColumn(db, 'processes', 'conversation_tokens', 'INTEGER');
}

/**
 * V19 -> V20: add `work_item_chat_bindings` table for one remembered chat per
 * workspace + work item.
 */
function migrateV19toV20(db: NativeDatabase): void {
    db.exec(`
        CREATE TABLE IF NOT EXISTS work_item_chat_bindings (
            workspace_id  TEXT NOT NULL,
            work_item_id  TEXT NOT NULL,
            task_id       TEXT NOT NULL,
            created_at    TEXT NOT NULL,
            PRIMARY KEY (workspace_id, work_item_id)
        )
    `);
    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_work_item_chat_bindings_workspace
            ON work_item_chat_bindings(workspace_id);
    `);
}

/**
 * V20 -> V21: add turn-level interruption metadata for preserved partial
 * assistant output after mid-stream failures/timeouts.
 */
function migrateV20toV21(db: NativeDatabase): void {
    ensureColumn(db, 'conversation_turns', 'interrupted', 'INTEGER DEFAULT 0');
    ensureColumn(db, 'conversation_turns', 'interruption_reason', 'TEXT');
}

/**
 * V21 -> V22: add `task_groups` + `task_group_members` tables for the generic
 * parent/child task relationship registry.
 * The CREATE TABLE IF NOT EXISTS above handles fresh and existing databases;
 * this migration keeps the version chain explicit.
 */
function migrateV21toV22(_db: NativeDatabase): void {
    // Tables already created by the idempotent DDL above.
}

/**
 * V22 -> V23: add queue item metadata so pause markers and queue ordering can
 * be persisted in the existing queue_tasks store.
 */
function migrateV22toV23(db: NativeDatabase): void {
    ensureColumn(db, 'queue_tasks', 'kind', "TEXT NOT NULL DEFAULT 'task'");
    ensureColumn(db, 'queue_tasks', 'queue_position', 'INTEGER');
    ensureColumn(db, 'queue_tasks', 'duration_hours', 'INTEGER');
    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_queue_tasks_repo_position
            ON queue_tasks(repo_id, queue_position);
    `);
}

/**
 * V23 -> V24: add `sdk_event_id` to `conversation_turns` — the copilot-sdk
 * `user.message` event id captured on user turns, used as the durable anchor
 * for in-place history rewind/truncation.
 */
function migrateV23toV24(db: NativeDatabase): void {
    ensureColumn(db, 'conversation_turns', 'sdk_event_id', 'TEXT');
}

/**
 * V24 -> V25: add `display_only` to `conversation_turns` — marks turns
 * synthesized for display only (e.g. the `/compact` result notice) that are
 * shown in the transcript but excluded from the model's prompt history.
 */
function migrateV24toV25(db: NativeDatabase): void {
    ensureColumn(db, 'conversation_turns', 'display_only', 'INTEGER DEFAULT 0');
}

/**
 * V25 → V26: rename the recurring-follow-up table `loops` → `crons`.
 *
 * The idempotent DDL above already created an (empty) `crons` table for every
 * database. On an installation carrying the legacy `loops` table we drop that
 * empty stub and rename the real table into place — this preserves the row data
 * plus any columns added at runtime (e.g. `workspace_id`, added by the store's
 * `ensureTable`). Fresh installs have no `loops` table, so this is a no-op.
 */
function migrateV25toV26(db: NativeDatabase): void {
    const hasLoops = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'loops'")
        .get();
    if (!hasLoops) return;

    // Discard the empty `crons` stub the DDL just created, then rename the
    // legacy table (with its data + runtime-added columns) into its place.
    db.exec('DROP TABLE IF EXISTS crons');
    db.exec('ALTER TABLE loops RENAME TO crons');

    // Indexes survive the table rename but keep their old names — replace them.
    db.exec('DROP INDEX IF EXISTS idx_loops_process_id');
    db.exec('DROP INDEX IF EXISTS idx_loops_status');
    db.exec('CREATE INDEX IF NOT EXISTS idx_crons_process_id ON crons(process_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_crons_status ON crons(status)');
}

/**
 * V26 -> V27: add `compaction_summary` to `conversation_turns` — the full
 * provider-generated summary text recorded on a `/compact` result turn so the
 * chat can reveal it behind a disclosure. Existing rows stay NULL.
 */
function migrateV26toV27(db: NativeDatabase): void {
    ensureColumn(db, 'conversation_turns', 'compaction_summary', 'TEXT');
}

/**
 * V27 -> V28: add `repo_group_context` to `conversation_turns` — the verbatim
 * repo-group member listing injected into that user turn's prompt, so the chat
 * can reveal it behind a disclosure. Existing rows stay NULL.
 */
function migrateV27toV28(db: NativeDatabase): void {
    ensureColumn(db, 'conversation_turns', 'repo_group_context', 'TEXT');
}

/**
 * V28 -> V29: add `parent_group_id` to `task_groups`, so a group can name
 * another group as its container. Chat folders ship flat (always NULL), but
 * persisting the column now means nesting later is a UI-and-validation change
 * rather than a migration. No backfill — NULL is correct for every existing
 * group type.
 */
function migrateV28toV29(db: NativeDatabase): void {
    ensureColumn(db, 'task_groups', 'parent_group_id', 'TEXT');
}

/**
 * V29 -> V30: add `scope` to `queue_tasks` so a pause marker can record what it
 * holds back — the whole queue (`'all'`, and what NULL means for every existing
 * marker) or autopilot only (`'autopilot'`). No backfill needed.
 */
function migrateV29toV30(db: NativeDatabase): void {
    ensureColumn(db, 'queue_tasks', 'scope', 'TEXT');
}

/**
 * V30 -> V31: add `chat_mode_context` to `conversation_turns` — the verbatim
 * `<coc-chat-mode>` directive injected into that user turn's prompt. Doubles as
 * the marker that decides whether a later follow-up needs the directive again,
 * so existing rows staying NULL is correct: they predate the field and the
 * first follow-up after the upgrade re-injects once.
 */
function migrateV30toV31(db: NativeDatabase): void {
    ensureColumn(db, 'conversation_turns', 'chat_mode_context', 'TEXT');
}

/**
 * V31 -> V32: add `frozen_until` to `queue_tasks` so a freeze can carry an
 * expiry instead of only being indefinite. NULL is right for every existing
 * row — those freezes were indefinite and stay that way.
 */
function migrateV31toV32(db: NativeDatabase): void {
    ensureColumn(db, 'queue_tasks', 'frozen_until', 'INTEGER');
}

/**
 * V32 -> V33: add the repeating task-delay settings to per-repo queue control
 * state. NULL means the delay is off. The last-task-end timestamp stays
 * in-memory, so a restored setting does not delay the first task after restart.
 */
function migrateV32toV33(db: NativeDatabase): void {
    ensureColumn(db, 'queue_repo_state', 'task_delay_minutes', 'INTEGER');
    ensureColumn(db, 'queue_repo_state', 'autopilot_task_delay_minutes', 'INTEGER');
}

/** V33 -> V34: persist the active implement-plan chain gate per repository. */
function migrateV33toV34(db: NativeDatabase): void {
    ensureColumn(db, 'queue_repo_state', 'pr_gate', 'TEXT');
}

/**
 * V34 -> V35: add `provider` to `conversation_turns` — the concrete AI provider
 * that ran the turn. Existing rows stay NULL rather than being backfilled from
 * the process: a conversation can change provider, so the current metadata is
 * not evidence of what ran an old turn. NULL turns fall back to the process
 * provider for display only.
 */
function migrateV34toV35(db: NativeDatabase): void {
    ensureColumn(db, 'conversation_turns', 'provider', 'TEXT');
}

/**
 * V35 -> V36: add `active_provider_session` to `processes` — the authoritative
 * provider/native-session binding, stored as one JSON value so provider,
 * session id, segment id and segment start can only ever be written together.
 * Existing rows stay NULL and keep reading through the legacy
 * `metadata.provider` + `sdk_session_id` projection.
 */
function migrateV35toV36(db: NativeDatabase): void {
    ensureColumn(db, 'processes', 'active_provider_session', 'TEXT');
}

/**
 * V36 -> V37: add `segment_id` to `conversation_turns` — which provider
 * segment the turn belongs to. Existing rows stay NULL for the same reason
 * `provider` is not backfilled: the current binding is not evidence about
 * which session ran an old turn.
 */
function migrateV36toV37(db: NativeDatabase): void {
    ensureColumn(db, 'conversation_turns', 'segment_id', 'TEXT');
}

function migrateV37toV38(db: NativeDatabase): void {
    ensureColumn(db, 'conversation_turns', 'relay_request_id', 'TEXT');
}

function migrateV38toV39(db: NativeDatabase): void {
    ensureColumn(db, 'queue_tasks', 'bot_control', 'TEXT');
}

/**
 * V39 -> V40: indexed relay lookups plus the desktop Sentinel mirror ledger.
 *
 * - `idx_turns_relay_request` / `idx_turns_process_role` answer request
 *   admission, receipt-notice and next-user-boundary questions without
 *   reading transcripts.
 * - `sentinel_mirror_requests` tracks one admitted request until its answer
 *   is materialized or suppressed; finished requests leave the active index.
 * - `sentinel_mirror_deliveries` tracks physical message delivery per role.
 *   Partial indexes cover unfinished destination heads, retry deadlines and
 *   unreported failures only.
 * - `sentinel_mirror_receipts` keeps compact confirmed outbound IDs for
 *   replay prevention and echo suppression.
 * - `sentinel_mirror_imports` marks completed one-time JSON ledger imports.
 *
 * Runs after the `relay_request_id` column exists (V38); every statement is
 * idempotent so fresh databases and upgrades share it.
 */
function createRelayAndMirrorSchema(db: NativeDatabase): void {
    const turnColumns = db.prepare('PRAGMA table_info(conversation_turns)').all() as Array<{ name: string }>;
    if (turnColumns.some(column => column.name === 'relay_request_id')) {
        db.exec(`
            CREATE INDEX IF NOT EXISTS idx_turns_relay_request
                ON conversation_turns(process_id, relay_request_id)
                WHERE relay_request_id IS NOT NULL;
        `);
    }
    db.exec(`
        CREATE INDEX IF NOT EXISTS idx_turns_process_role
            ON conversation_turns(process_id, role, turn_index);

        CREATE TABLE IF NOT EXISTS sentinel_mirror_requests (
            workspace_id  TEXT NOT NULL,
            process_id    TEXT NOT NULL,
            request_id    TEXT NOT NULL,
            connector     TEXT NOT NULL,
            chat_key      TEXT NOT NULL,
            thread_id     TEXT,
            binding_id    TEXT NOT NULL,
            admission     TEXT NOT NULL CHECK (admission IN ('staged', 'accepted', 'rejected')),
            answer        TEXT NOT NULL CHECK (answer IN ('awaiting', 'materialized', 'suppressed')),
            seq           INTEGER NOT NULL,
            created_at    TEXT NOT NULL,
            PRIMARY KEY (workspace_id, process_id, request_id)
        );

        CREATE INDEX IF NOT EXISTS idx_sentinel_mirror_requests_active
            ON sentinel_mirror_requests(seq)
            WHERE admission = 'staged' OR (admission = 'accepted' AND answer = 'awaiting');

        CREATE TABLE IF NOT EXISTS sentinel_mirror_deliveries (
            event_id              TEXT PRIMARY KEY,
            workspace_id          TEXT NOT NULL,
            process_id            TEXT NOT NULL,
            request_id            TEXT NOT NULL,
            role                  TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
            connector             TEXT NOT NULL,
            chat_key              TEXT NOT NULL,
            thread_id             TEXT,
            binding_id            TEXT NOT NULL,
            destination_key       TEXT NOT NULL,
            content               TEXT NOT NULL,
            attachments           TEXT,
            chunks                TEXT NOT NULL DEFAULT '[]',
            state                 TEXT NOT NULL,
            next_part             INTEGER NOT NULL DEFAULT 0,
            attempt_id            TEXT,
            attempted_part_count  INTEGER NOT NULL DEFAULT 0,
            cancel_requested      INTEGER NOT NULL DEFAULT 0,
            failure               TEXT,
            reported_failure      TEXT,
            retry_count           INTEGER,
            next_attempt_at       TEXT,
            seq                   INTEGER NOT NULL,
            created_at            TEXT NOT NULL,
            UNIQUE (workspace_id, process_id, request_id, role)
        );

        CREATE INDEX IF NOT EXISTS idx_sentinel_mirror_deliveries_seq
            ON sentinel_mirror_deliveries(seq);

        CREATE INDEX IF NOT EXISTS idx_sentinel_mirror_deliveries_request
            ON sentinel_mirror_deliveries(request_id, role);

        CREATE INDEX IF NOT EXISTS idx_sentinel_mirror_deliveries_heads
            ON sentinel_mirror_deliveries(destination_key, seq)
            WHERE state NOT IN ('delivered', 'cancelled');

        CREATE INDEX IF NOT EXISTS idx_sentinel_mirror_deliveries_retry
            ON sentinel_mirror_deliveries(next_attempt_at)
            WHERE state = 'retryable' AND next_attempt_at IS NOT NULL;

        CREATE INDEX IF NOT EXISTS idx_sentinel_mirror_deliveries_unreported
            ON sentinel_mirror_deliveries(seq)
            WHERE failure IS NOT NULL AND failure <> 'admission-rejected'
                AND (reported_failure IS NULL OR reported_failure <> failure);

        CREATE TABLE IF NOT EXISTS sentinel_mirror_receipts (
            event_id         TEXT NOT NULL,
            part_index       INTEGER NOT NULL,
            outbound_id      TEXT NOT NULL,
            connector        TEXT NOT NULL,
            chat_key         TEXT NOT NULL,
            thread_id        TEXT,
            acknowledged_at  TEXT NOT NULL,
            PRIMARY KEY (event_id, part_index)
        );

        CREATE INDEX IF NOT EXISTS idx_sentinel_mirror_receipts_outbound
            ON sentinel_mirror_receipts(connector, chat_key, thread_id, outbound_id);

        CREATE TABLE IF NOT EXISTS sentinel_mirror_imports (
            workspace_id  TEXT PRIMARY KEY,
            imported_at   TEXT NOT NULL,
            row_count     INTEGER NOT NULL
        );
    `);
}

/**
 * Local copy of computeMessagePreview kept here to avoid a circular import
 * (`sqlite-schema` is a leaf module). Behaviour must stay in sync with
 * `utils/message-preview.ts` — both strip markdown, collapse whitespace, and
 * truncate to 120 chars.
 */
function computeMessagePreviewSync(content: string | null | undefined, maxLength: number = 120): string | undefined {
    if (!content) return undefined;
    let text = content;
    text = text.replace(/```[\s\S]*?```/g, ' ');
    text = text.replace(/`[^`\n]*`/g, ' ');
    text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
    text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    text = text.replace(/<[^>]+>/g, ' ');
    text = text.replace(/\s+/g, ' ').trim();
    if (text.length === 0) return undefined;
    if (text.length <= maxLength) return text;
    return text.slice(0, maxLength).trimEnd();
}
