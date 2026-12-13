import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
export type DatabaseType = NativeDatabase;

export const SCHEMA_VERSION = 42;

/**
 * Oldest schema this build can upgrade: databases written by CoC releases from
 * 1 October 2026 (v3.5.x) onward. Older steps were squashed into the CREATE
 * statements below; raise this floor, and delete the steps under it, about
 * once a quarter.
 */
export const MIN_SUPPORTED_SCHEMA_VERSION = 39;

/** Thrown when a database is older than {@link MIN_SUPPORTED_SCHEMA_VERSION}. */
export class UnsupportedSchemaVersionError extends Error {
    constructor(readonly version: number) {
        super(
            `This CoC database uses schema v${version}, written by a CoC release older than October 2026. ` +
            `Start CoC v3.5.59 once to upgrade it, then start this version again.`,
        );
        this.name = 'UnsupportedSchemaVersionError';
    }
}

/**
 * Read the current schema version from the database.
 */
export function getSchemaVersion(db: NativeDatabase): number {
    return db.pragma<number>('user_version', { simple: true });
}

/** Result of `PRAGMA wal_checkpoint`: frames in the WAL and how many were copied back. */
export interface WalCheckpointResult {
    /** True when another connection blocked the checkpoint (a reader or writer). */
    busy: boolean;
    /** Frames in the WAL (0 after a completed TRUNCATE), or -1 when not in WAL mode. */
    log: number;
    /** Frames copied into the database file, or -1 when not in WAL mode. */
    checkpointed: number;
}

/**
 * Copy the WAL back into the database file and, in TRUNCATE mode (the
 * default), truncate it to zero bytes. PASSIVE only copies what it can.
 * Auto-checkpoints never shrink the file, and a WAL left large by a past run
 * makes every read slower, so the process store runs this once when it opens.
 * Without a busy timeout it never waits: when another connection (usually
 * another process) holds an old read transaction, it returns `busy` and copies
 * what it can. Copying a large WAL takes as long as writing those pages.
 */
export function checkpointWal(db: NativeDatabase, mode: 'PASSIVE' | 'TRUNCATE' = 'TRUNCATE'): WalCheckpointResult {
    const rows = db.pragma<Array<Record<string, unknown>>>(`wal_checkpoint(${mode})`);
    const row = rows[0] ?? {};
    return {
        busy: Number(row.busy ?? 0) !== 0,
        log: Number(row.log ?? -1),
        checkpointed: Number(row.checkpointed ?? -1),
    };
}

/**
 * Run all PRAGMAs, CREATE TABLE, and CREATE INDEX statements inside a
 * transaction.  Every statement uses IF NOT EXISTS so the function is
 * idempotent — safe to call on an already-initialised database.
 *
 * For existing databases at or above {@link MIN_SUPPORTED_SCHEMA_VERSION},
 * incremental migrations are applied after the idempotent schema creation,
 * then the version is stamped. Older databases are refused with
 * {@link UnsupportedSchemaVersionError} before anything is written.
 */
export function initializeDatabase(db: NativeDatabase): void {
    // PRAGMAs must run outside the transaction
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    // Truncate the WAL back to 64 MB after a checkpoint resets it. Without a
    // limit the file stays at its high-water mark (1.4 GB seen in the field).
    db.pragma('journal_size_limit = 67108864');
    db.pragma('foreign_keys = ON');

    const versionBefore = getSchemaVersion(db);
    if (versionBefore < MIN_SUPPORTED_SCHEMA_VERSION && (versionBefore > 0 || hasTable(db, 'processes'))) {
        throw new UnsupportedSchemaVersionError(versionBefore);
    }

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
                trigger       TEXT NOT NULL DEFAULT 'cron',
                summary       TEXT,
                error         TEXT,
                duration_ms   INTEGER,
                process_id    TEXT,
                task_id       TEXT
            )
        `);
        ensureColumn(db, 'schedule_runs', 'trigger', "TEXT NOT NULL DEFAULT 'cron'");
        ensureColumn(db, 'schedule_runs', 'summary', 'TEXT');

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

            CREATE INDEX IF NOT EXISTS idx_processes_ws_status_activity
                ON processes(workspace_id, status, last_event_at DESC);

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

        // ── incremental migrations above the supported floor ────────
        // Each step is idempotent so fresh databases and upgrades share it.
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
        // idx_processes_ws_activity serves the chat list page (newest activity
        // first within a workspace, any status) without sorting the workspace.
        // idx_processes_activity serves the same page across all workspaces
        // (GET /api/processes with no workspace), read as rowids before rows.
        db.exec(`
            CREATE INDEX IF NOT EXISTS idx_processes_ws_activity
                ON processes(workspace_id, last_event_at DESC);
            CREATE INDEX IF NOT EXISTS idx_processes_activity
                ON processes(last_event_at DESC);
        `);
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

function hasTable(db: NativeDatabase, name: string): boolean {
    return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

function ensureColumn(db: NativeDatabase, table: string, column: string, definition: string): void {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (columns.some(existing => existing.name === column)) {
        return;
    }
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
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
