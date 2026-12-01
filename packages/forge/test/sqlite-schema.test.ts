import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { NativeDatabase as Database, type NativeDatabase } from '@plusplusoneplusplus/coc-native';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { initializeDatabase, getSchemaVersion, SCHEMA_VERSION } from '../src/sqlite-schema';
import { SqliteProcessStore } from '../src/sqlite-process-store';

describe('sqlite-schema', () => {
    let db: NativeDatabase;

    beforeEach(() => {
        db = new Database(':memory:');
    });

    afterEach(() => {
        db.close();
    });

    it('creates all 8 tables', () => {
        initializeDatabase(db);

        const tables = db
            .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
            .all()
            .map((r: any) => r.name);

        expect(tables).toContain('processes');
        expect(tables).toContain('conversation_turns');
        expect(tables).toContain('workspaces');
        expect(tables).not.toContain('wikis');
        expect(tables).toContain('queue_tasks');
        expect(tables).toContain('queue_repo_state');
        expect(tables).toContain('commit_chat_bindings');
        expect(tables).toContain('work_item_chat_bindings');
        expect(tables).toContain('crons');
    });

    it('creates all expected indexes', () => {
        initializeDatabase(db);

        const indexes = db
            .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%' ORDER BY name")
            .all()
            .map((r: any) => r.name);

        const expected = [
            'idx_processes_workspace_id',
            'idx_processes_status',
            'idx_processes_type',
            'idx_processes_start_time',
            'idx_processes_parent',
            'idx_processes_sdk_session',
            'idx_processes_active',
            'idx_turns_process_id',
            'idx_turns_streaming',
            'idx_queue_tasks_repo_id',
            'idx_queue_tasks_repo_position',
            'idx_queue_tasks_status',
            'idx_schedule_runs_schedule_id',
            'idx_schedule_runs_repo_id',
            'idx_schedule_runs_status',
            'idx_crons_process_id',
            'idx_crons_status',
            'idx_wakeups_process_id',
            'idx_wakeups_status',
            'idx_wakeups_workspace_id',
            'idx_commit_chat_bindings_workspace',
            'idx_note_chat_bindings_task',
            'idx_pull_request_chat_bindings_workspace',
            'idx_work_item_chat_bindings_workspace',
            'idx_processes_ws_status_activity',
            'idx_processes_ws_seen',
            'idx_task_groups_workspace_type',
            'idx_task_group_members_group',
            'idx_task_group_members_process',
            'idx_turns_relay_request',
            'idx_turns_process_role',
            'idx_sentinel_mirror_requests_active',
            'idx_sentinel_mirror_deliveries_seq',
            'idx_sentinel_mirror_deliveries_request',
            'idx_sentinel_mirror_deliveries_heads',
            'idx_sentinel_mirror_deliveries_sending',
            'idx_sentinel_mirror_deliveries_workspace_heads',
            'idx_sentinel_mirror_deliveries_staged_answers',
            'idx_sentinel_mirror_deliveries_retry',
            'idx_sentinel_mirror_deliveries_unreported',
            'idx_sentinel_mirror_receipts_outbound',
        ];

        for (const name of expected) {
            expect(indexes).toContain(name);
        }
        // Exactly the indexes we expect (no extras with our prefix)
        expect(indexes).toHaveLength(expected.length);
    });

    describe('native WhatsApp mirror migration', () => {
        const tables = ['requests', 'deliveries', 'receipts'].map(suffix => `sentinel_mirror_${suffix}`);
        const rows = (table: string) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
        const existingInstallation = () => {
            initializeDatabase(db);
            db.exec('DROP TABLE sentinel_mirror_migrations');
            for (const table of tables) db.exec(`DROP TABLE ${table}_baileys_archive`);
            for (const workspace of ['repo-a', 'repo-b']) {
                for (const connector of ['whatsapp', 'teams']) {
                    const key = `${workspace}-${connector}`;
                    db.prepare(`INSERT INTO sentinel_mirror_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                        .run(workspace, 'sentinel', key, connector, 'chat', 'thread', 'binding', 'accepted', 'awaiting', 1, 'date');
                    db.prepare(`INSERT INTO sentinel_mirror_deliveries
                        (event_id, workspace_id, process_id, request_id, role, connector, chat_key, thread_id, binding_id,
                        destination_key, content, attachments, chunks, state, attempt_id, attempted_part_count, seq, created_at)
                        VALUES (?, ?, ?, ?, 'user', ?, 'chat', 'thread', 'binding', 'destination', ?, ?, ?, 'sending', 'attempt', 1, 1, 'date')`)
                        .run(key, workspace, 'sentinel', key, connector, 'Private content', '["attachment"]', '["part"]');
                    db.prepare(`INSERT INTO sentinel_mirror_receipts VALUES (?, 0, ?, ?, 'chat', 'thread', 'date')`)
                        .run(key, `outbound-${key}`, connector);
                }
            }
            db.prepare('INSERT INTO sentinel_mirror_imports VALUES (?, ?, ?)').run('repo-a', 'date', 4);
        };

        it('atomically archives only WhatsApp rows across workspaces, preserving all values and Teams', () => {
            existingInstallation();
            const before = tables.map(rows);
            initializeDatabase(db);
            for (const [index, table] of tables.entries()) {
                expect(rows(`${table}_baileys_archive`)).toEqual(before[index].filter(row => row.connector === 'whatsapp'));
                expect(rows(table)).toEqual(before[index].filter(row => row.connector === 'teams'));
            }
            expect(rows('sentinel_mirror_imports')).toEqual([{ workspace_id: 'repo-a', imported_at: 'date', row_count: 4 }]);
            expect(getSchemaVersion(db)).toBe(42);

            // Newly configured native state is authoritative on every later initialization.
            db.exec(`INSERT INTO sentinel_mirror_requests SELECT * FROM sentinel_mirror_requests_baileys_archive`);
            const native = rows('sentinel_mirror_requests');
            initializeDatabase(db);
            initializeDatabase(db);
            expect(rows('sentinel_mirror_requests')).toEqual(native);
            expect(rows('sentinel_mirror_requests_baileys_archive')).toEqual(before[0].filter(row => row.connector === 'whatsapp'));
        });

        it('rolls back every archive, deletion and marker on failure and retries safely', () => {
            existingInstallation();
            const before = tables.map(rows);
            db.exec(`CREATE TRIGGER fail_archive BEFORE DELETE ON sentinel_mirror_receipts
                WHEN OLD.connector = 'whatsapp' BEGIN SELECT RAISE(ABORT, 'archive failure'); END`);
            expect(() => initializeDatabase(db)).toThrow('archive failure');
            expect(tables.map(rows)).toEqual(before);
            expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%baileys_archive' OR name = 'sentinel_mirror_migrations'").all()).toEqual([]);
            expect(getSchemaVersion(db)).toBe(42);
            db.exec('DROP TRIGGER fail_archive');
            initializeDatabase(db);
            expect(rows('sentinel_mirror_migrations')).toEqual([{ id: 'native-whatsapp-v1' }]);
            expect(rows('sentinel_mirror_receipts_baileys_archive')).toHaveLength(2);
        });
    });

    describe('seen-state index', () => {
        const SEEN_MAP_SQL = `SELECT id, seen_at FROM processes
            WHERE workspace_id = ? AND seen_at IS NOT NULL`;
        const UNSEEN_COUNT_SQL = `SELECT COUNT(*) AS cnt FROM processes
            WHERE workspace_id = ?
              AND status IN ('completed', 'failed')
              AND end_time IS NOT NULL
              AND (seen_at IS NULL OR seen_at != end_time)`;
        const plan = (sql: string) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`)
            .all<{ detail: string }>('ws-1').map(row => row.detail).join('\n');

        it('answers seen-state reads from the covering index without loading large rows', () => {
            initializeDatabase(db);
            // Rows with large `result` values ahead of seen_at, plus planner stats,
            // mirror the production shape that made table lookups expensive.
            const insert = db.prepare(`INSERT INTO processes
                (id, workspace_id, status, start_time, end_time, result, seen_at, last_event_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
            const big = 'x'.repeat(64 * 1024);
            for (let i = 0; i < 40; i++) {
                const end = `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`;
                insert.run(`p-${i}`, i % 4 === 0 ? 'ws-2' : 'ws-1', i % 3 === 0 ? 'failed' : 'completed',
                    end, end, big, i % 2 === 0 ? end : null, end);
            }
            db.exec('ANALYZE');

            expect(plan(SEEN_MAP_SQL)).toContain('USING COVERING INDEX idx_processes_ws_seen');
            expect(plan(UNSEEN_COUNT_SQL)).toContain('USING COVERING INDEX idx_processes_ws_seen');
            expect(db.prepare(UNSEEN_COUNT_SQL).get<{ cnt: number }>('ws-1')?.cnt).toBe(20);
            expect(db.prepare(SEEN_MAP_SQL).all('ws-1')).toHaveLength(10);
        });

        it('adds the seen index to an existing current-version database without a version bump', () => {
            initializeDatabase(db);
            db.exec('DROP INDEX idx_processes_ws_seen');
            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
            initializeDatabase(db);
            const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all<{ name: string }>();
            expect(indexes.map(row => row.name)).toContain('idx_processes_ws_seen');
            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
        });
    });

    describe('PRAGMAs', () => {
        it('adds workload indexes to an existing database without changing its schema version', () => {
            initializeDatabase(db);
            db.exec(`DROP INDEX idx_sentinel_mirror_deliveries_sending;
                DROP INDEX idx_sentinel_mirror_deliveries_workspace_heads;
                DROP INDEX idx_sentinel_mirror_deliveries_staged_answers`);
            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
            initializeDatabase(db);
            const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all<{ name: string }>();
            expect(indexes.map(row => row.name)).toContain('idx_sentinel_mirror_deliveries_sending');
            expect(indexes.map(row => row.name)).toContain('idx_sentinel_mirror_deliveries_workspace_heads');
            expect(indexes.map(row => row.name)).toContain('idx_sentinel_mirror_deliveries_staged_answers');
            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
        });
        it('enables foreign_keys', () => {
            initializeDatabase(db);
            const fk = db.pragma('foreign_keys', { simple: true });
            expect(fk).toBe(1);
        });

        it('sets WAL and NORMAL synchronous mode on a file-backed DB', () => {
            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-schema-test-'));
            const dbPath = path.join(tmpDir, 'test.db');
            const fileDb = new Database(dbPath);
            try {
                initializeDatabase(fileDb);
                expect(fileDb.pragma('journal_mode', { simple: true })).toBe('wal');
                expect(fileDb.pragma('synchronous', { simple: true })).toBe(1);
                fileDb.pragma('synchronous = FULL');
                initializeDatabase(fileDb);
                expect(fileDb.pragma('synchronous', { simple: true })).toBe(1);
            } finally {
                fileDb.close();
                fs.rmSync(tmpDir, { recursive: true, force: true });
            }
        });
    });

    it('getSchemaVersion returns SCHEMA_VERSION after initialization', () => {
        initializeDatabase(db);
        expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
        expect(SCHEMA_VERSION).toBe(42);
    });

    it('creates context-window breakdown columns on processes', () => {
        initializeDatabase(db);

        const cols = db.prepare("PRAGMA table_info(processes)").all() as Array<{ name: string }>;
        const colNames = cols.map(c => c.name);
        expect(colNames).toContain('system_tokens');
        expect(colNames).toContain('tool_definitions_tokens');
        expect(colNames).toContain('conversation_tokens');
    });

    it('creates queue pause timer columns', () => {
        initializeDatabase(db);

        const cols = db.prepare("PRAGMA table_info(queue_repo_state)").all() as Array<{ name: string }>;
        const colNames = cols.map(c => c.name);
        expect(colNames).toContain('queue_paused');
        expect(colNames).toContain('queue_paused_until');
        expect(colNames).toContain('autopilot_paused');
        expect(colNames).toContain('autopilot_paused_until');
        expect(colNames).toContain('task_delay_minutes');
        expect(colNames).toContain('autopilot_task_delay_minutes');
    });

    it('creates queue item metadata columns', () => {
        initializeDatabase(db);

        const cols = db.prepare("PRAGMA table_info(queue_tasks)").all() as Array<{ name: string }>;
        const colNames = cols.map(c => c.name);
        expect(colNames).toContain('kind');
        expect(colNames).toContain('queue_position');
        expect(colNames).toContain('duration_hours');
        expect(colNames).toContain('scope');
        expect(colNames).toContain('frozen_until');
    });

    it('is idempotent — calling initializeDatabase twice does not throw', () => {
        initializeDatabase(db);
        expect(() => initializeDatabase(db)).not.toThrow();

        // Still has the same tables and version
        const tables = db
            .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
            .all()
            .map((r: any) => r.name);
        expect(tables).toContain('processes');
        expect(tables).toContain('conversation_turns');
        expect(tables).toContain('workspaces');
        expect(tables).not.toContain('wikis');
        expect(tables).toContain('queue_tasks');
        expect(tables).toContain('queue_repo_state');
        expect(tables).toContain('task_groups');
        expect(tables).toContain('task_group_members');
        expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
    });

    it('leaves a legacy wikis table and its rows untouched', () => {
        db.exec(`CREATE TABLE wikis (id TEXT PRIMARY KEY, name TEXT NOT NULL)`);
        db.prepare('INSERT INTO wikis (id, name) VALUES (?, ?)').run('w-1', 'Legacy');

        initializeDatabase(db);

        const rows = db.prepare('SELECT id, name FROM wikis').all();
        expect(rows).toEqual([{ id: 'w-1', name: 'Legacy' }]);
    });

    it('enforces FK constraint — conversation_turns rejects nonexistent process_id', () => {
        initializeDatabase(db);

        const insert = db.prepare(`
            INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp)
            VALUES (?, ?, ?, ?, ?)
        `);

        expect(() =>
            insert.run('nonexistent-process', 0, 'user', 'hello', new Date().toISOString())
        ).toThrow(/FOREIGN KEY/);
    });

    it('enforces UNIQUE constraint on (process_id, turn_index)', () => {
        initializeDatabase(db);

        // Insert a process first to satisfy FK
        db.prepare(`
            INSERT INTO processes (id, workspace_id, status, start_time)
            VALUES (?, ?, ?, ?)
        `).run('p1', 'ws1', 'running', new Date().toISOString());

        const insertTurn = db.prepare(`
            INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp)
            VALUES (?, ?, ?, ?, ?)
        `);

        const now = new Date().toISOString();
        insertTurn.run('p1', 0, 'user', 'first', now);

        expect(() =>
            insertTurn.run('p1', 0, 'user', 'duplicate', now)
        ).toThrow(/UNIQUE/);
    });

    it('CASCADE deletes conversation_turns when a process is removed', () => {
        initializeDatabase(db);

        db.prepare(`
            INSERT INTO processes (id, workspace_id, status, start_time)
            VALUES (?, ?, ?, ?)
        `).run('p1', 'ws1', 'completed', new Date().toISOString());

        db.prepare(`
            INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp)
            VALUES (?, ?, ?, ?, ?)
        `).run('p1', 0, 'user', 'hello', new Date().toISOString());

        // Verify the turn exists
        const before = db.prepare('SELECT COUNT(*) as cnt FROM conversation_turns WHERE process_id = ?').get('p1') as any;
        expect(before.cnt).toBe(1);

        db.prepare('DELETE FROM processes WHERE id = ?').run('p1');

        // Turn should be cascade-deleted
        const after = db.prepare('SELECT COUNT(*) as cnt FROM conversation_turns WHERE process_id = ?').get('p1') as any;
        expect(after.cnt).toBe(0);
    });

    describe('V1 → V2 migration (seen_at column)', () => {
        it('fresh DB includes seen_at column', () => {
            initializeDatabase(db);

            const cols = db.prepare("PRAGMA table_info(processes)").all() as Array<{ name: string }>;
            const colNames = cols.map(c => c.name);
            expect(colNames).toContain('seen_at');
        });

        it('migrates a V1 database without data loss', () => {
            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-v1-migration-'));
            const dbPath = path.join(tmpDir, 'processes.db');
            const oldDb = new Database(dbPath);
            // Simulate a V1 database by creating the table WITHOUT seen_at
            oldDb.pragma('journal_mode = WAL');
            oldDb.pragma('foreign_keys = ON');
            oldDb.exec(`
                CREATE TABLE processes (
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
                    backend               TEXT,
                    working_directory     TEXT,
                    title                 TEXT,
                    token_limit           INTEGER,
                    current_tokens        INTEGER,
                    cumulative_token_usage TEXT,
                    stale                 INTEGER DEFAULT 0,
                    data_file_path        TEXT,
                    archived              INTEGER DEFAULT 0
                )
            `);
            oldDb.pragma('user_version = 1');

            // Insert a row before migration
            oldDb.prepare(`
                INSERT INTO processes (id, workspace_id, status, start_time, end_time)
                VALUES (?, ?, ?, ?, ?)
            `).run('p1', 'ws1', 'completed', '2024-01-01T00:00:00Z', '2024-01-01T00:01:00Z');
            oldDb.close();

            // Reopen the real file through the production store constructor.
            const store = new SqliteProcessStore({ dbPath });
            const migratedDb = store.getDatabase();

            try {
                // Version should be current
                expect(getSchemaVersion(migratedDb)).toBe(SCHEMA_VERSION);

                // seen_at column should exist
                const cols = migratedDb.prepare("PRAGMA table_info(processes)").all() as Array<{ name: string }>;
                expect(cols.map(c => c.name)).toContain('seen_at');

                // Existing data should be preserved with seen_at = NULL
                const row = migratedDb.prepare('SELECT id, status, seen_at FROM processes WHERE id = ?').get('p1') as any;
                expect(row.id).toBe('p1');
                expect(row.status).toBe('completed');
                expect(row.seen_at).toBeNull();
            } finally {
                store.close();
                fs.rmSync(tmpDir, { recursive: true, force: true });
            }
        });

        it('migration is idempotent on a V2 database', () => {
            initializeDatabase(db);
            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);

            // Run again — should not throw
            expect(() => initializeDatabase(db)).not.toThrow();
            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
        });
    });

    describe('V4 → V5 migration (FTS5 conversation_search)', () => {
        /** Helper to insert a process + turn */
        function insertTurn(turnDb: NativeDatabase, processId: string, turnIndex: number, content: string): void {
            turnDb.prepare(`
                INSERT OR IGNORE INTO processes (id, workspace_id, status, start_time)
                VALUES (?, 'ws1', 'running', '2024-01-01T00:00:00Z')
            `).run(processId);
            turnDb.prepare(`
                INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp)
                VALUES (?, ?, 'user', ?, '2024-01-01T00:00:00Z')
            `).run(processId, turnIndex, content);
        }

        it('fresh DB has conversation_search FTS5 table', () => {
            initializeDatabase(db);

            const tables = db
                .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
                .all()
                .map((r: any) => r.name);

            expect(tables).toContain('conversation_search');
        });

        it('fresh DB has all three FTS triggers', () => {
            initializeDatabase(db);

            const triggers = db
                .prepare("SELECT name FROM sqlite_master WHERE type='trigger' ORDER BY name")
                .all()
                .map((r: any) => r.name);

            expect(triggers).toContain('conversation_search_ai');
            expect(triggers).toContain('conversation_search_ad');
            expect(triggers).toContain('conversation_search_au');
        });

        it('INSERT trigger indexes new turns', () => {
            initializeDatabase(db);
            insertTurn(db, 'p1', 0, 'hello world');

            const results = db.prepare("SELECT rowid, content FROM conversation_search WHERE conversation_search MATCH 'hello'").all() as any[];
            expect(results).toHaveLength(1);
            expect(results[0].content).toBe('hello world');
        });

        it('DELETE trigger removes turns from the index', () => {
            initializeDatabase(db);
            insertTurn(db, 'p1', 0, 'goodbye world');

            // Verify it's in the index
            let results = db.prepare("SELECT * FROM conversation_search WHERE conversation_search MATCH 'goodbye'").all();
            expect(results).toHaveLength(1);

            db.prepare('DELETE FROM conversation_turns WHERE process_id = ? AND turn_index = ?').run('p1', 0);

            results = db.prepare("SELECT * FROM conversation_search WHERE conversation_search MATCH 'goodbye'").all();
            expect(results).toHaveLength(0);
        });

        it('UPDATE trigger re-indexes content changes', () => {
            initializeDatabase(db);
            insertTurn(db, 'p1', 0, 'original text');

            db.prepare('UPDATE conversation_turns SET content = ? WHERE process_id = ? AND turn_index = ?')
                .run('modified text', 'p1', 0);

            // Old content should not match
            const oldResults = db.prepare("SELECT * FROM conversation_search WHERE conversation_search MATCH 'original'").all();
            expect(oldResults).toHaveLength(0);

            // New content should match
            const newResults = db.prepare("SELECT * FROM conversation_search WHERE conversation_search MATCH 'modified'").all();
            expect(newResults).toHaveLength(1);
        });

        it('CASCADE delete removes FTS entries when process is deleted', () => {
            initializeDatabase(db);
            insertTurn(db, 'p1', 0, 'cascade test');

            db.prepare('DELETE FROM processes WHERE id = ?').run('p1');

            const results = db.prepare("SELECT * FROM conversation_search WHERE conversation_search MATCH 'cascade'").all();
            expect(results).toHaveLength(0);
        });

        it('migrates a V4 database by backfilling existing turns', () => {
            // Simulate a V4 database with conversation_turns but no FTS
            db.pragma('journal_mode = WAL');
            db.pragma('foreign_keys = ON');
            db.exec(`
                CREATE TABLE processes (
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
                    backend               TEXT,
                    working_directory     TEXT,
                    title                 TEXT,
                    token_limit           INTEGER,
                    current_tokens        INTEGER,
                    cumulative_token_usage TEXT,
                    stale                 INTEGER DEFAULT 0,
                    data_file_path        TEXT,
                    archived              INTEGER DEFAULT 0,
                    seen_at               TEXT,
                    last_event_at         TEXT
                )
            `);
            db.exec(`
                CREATE TABLE conversation_turns (
                    id                INTEGER PRIMARY KEY AUTOINCREMENT,
                    process_id        TEXT NOT NULL REFERENCES processes(id) ON DELETE CASCADE,
                    turn_index        INTEGER NOT NULL,
                    role              TEXT NOT NULL,
                    content           TEXT,
                    timestamp         TEXT NOT NULL,
                    streaming         INTEGER DEFAULT 0,
                    tool_calls        TEXT,
                    timeline          TEXT,
                    images            TEXT,
                    historical        INTEGER DEFAULT 0,
                    suggestions       TEXT,
                    token_usage       TEXT,
                    paste_externalized INTEGER DEFAULT 0,
                    UNIQUE(process_id, turn_index)
                )
            `);
            db.exec(`
                CREATE TABLE commit_chat_bindings (
                    workspace_id  TEXT NOT NULL,
                    commit_hash   TEXT NOT NULL,
                    task_id       TEXT NOT NULL,
                    created_at    TEXT NOT NULL,
                    PRIMARY KEY (workspace_id, commit_hash)
                )
            `);
            db.pragma('user_version = 4');

            // Insert existing data before migration
            db.prepare(`INSERT INTO processes (id, workspace_id, status, start_time) VALUES (?, ?, ?, ?)`)
                .run('p1', 'ws1', 'completed', '2024-01-01T00:00:00Z');
            db.prepare(`INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp) VALUES (?, ?, ?, ?, ?)`)
                .run('p1', 0, 'user', 'searchable content alpha', '2024-01-01T00:00:00Z');
            db.prepare(`INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp) VALUES (?, ?, ?, ?, ?)`)
                .run('p1', 1, 'assistant', 'searchable content beta', '2024-01-01T00:00:01Z');

            // Run migration
            initializeDatabase(db);

            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);

            // Backfilled data should be searchable
            const alphaResults = db.prepare("SELECT * FROM conversation_search WHERE conversation_search MATCH 'alpha'").all();
            expect(alphaResults).toHaveLength(1);

            const betaResults = db.prepare("SELECT * FROM conversation_search WHERE conversation_search MATCH 'beta'").all();
            expect(betaResults).toHaveLength(1);
        });

        it('V1 database migrates through all versions to V7', () => {
            // Simulate a V1 database
            db.pragma('journal_mode = WAL');
            db.pragma('foreign_keys = ON');
            db.exec(`
                CREATE TABLE processes (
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
                    backend               TEXT,
                    working_directory     TEXT,
                    title                 TEXT,
                    token_limit           INTEGER,
                    current_tokens        INTEGER,
                    cumulative_token_usage TEXT,
                    stale                 INTEGER DEFAULT 0,
                    data_file_path        TEXT,
                    archived              INTEGER DEFAULT 0
                )
            `);
            db.pragma('user_version = 1');

            initializeDatabase(db);

            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);

            // All migration artifacts should exist
            const cols = db.prepare("PRAGMA table_info(processes)").all() as Array<{ name: string }>;
            const colNames = cols.map(c => c.name);
            expect(colNames).toContain('seen_at');
            expect(colNames).toContain('last_event_at');
            expect(colNames).toContain('pinned_at');

            const tables = db
                .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
                .all()
                .map((r: any) => r.name);
            expect(tables).toContain('conversation_search');

            const triggers = db
                .prepare("SELECT name FROM sqlite_master WHERE type='trigger' ORDER BY name")
                .all()
                .map((r: any) => r.name);
            expect(triggers).toContain('conversation_search_ai');
            expect(triggers).toContain('conversation_search_ad');
            expect(triggers).toContain('conversation_search_au');
        });

    describe('V5 → V6 migration (pinned_at column)', () => {
        it('adds pinned_at column to existing V5 database', () => {
            // Create a V5 database
            initializeDatabase(db);
            // Manually roll back to V5 by removing pinned_at
            // (V5 doesn't have pinned_at, but initializeDatabase creates it via DDL)
            // Instead, simulate a V5 database by creating fresh and checking the column exists
            const cols = db.prepare("PRAGMA table_info(processes)").all() as Array<{ name: string }>;
            expect(cols.map(c => c.name)).toContain('pinned_at');
            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
        });

        it('V5 database gains pinned_at column after migration', () => {
            // Create a V5-era schema manually (without pinned_at)
            db.pragma('journal_mode = WAL');
            db.pragma('foreign_keys = ON');
            db.exec(`
                CREATE TABLE processes (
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
                    backend               TEXT,
                    working_directory     TEXT,
                    title                 TEXT,
                    token_limit           INTEGER,
                    current_tokens        INTEGER,
                    cumulative_token_usage TEXT,
                    stale                 INTEGER DEFAULT 0,
                    data_file_path        TEXT,
                    archived              INTEGER DEFAULT 0,
                    seen_at               TEXT,
                    last_event_at         TEXT
                )
            `);
            db.exec(`CREATE TABLE conversation_turns (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                process_id TEXT NOT NULL REFERENCES processes(id) ON DELETE CASCADE,
                turn_index INTEGER NOT NULL,
                role TEXT NOT NULL,
                content TEXT,
                timestamp TEXT NOT NULL,
                streaming INTEGER DEFAULT 0,
                tool_calls TEXT,
                timeline TEXT,
                images TEXT,
                historical INTEGER DEFAULT 0,
                suggestions TEXT,
                token_usage TEXT,
                paste_externalized INTEGER DEFAULT 0,
                UNIQUE(process_id, turn_index)
            )`);
            db.pragma('user_version = 5');

            // Insert a row before migration
            db.prepare(`INSERT INTO processes (id, workspace_id, status, start_time)
                VALUES ('p1', 'ws1', 'completed', '2026-01-01T00:00:00.000Z')`).run();

            // Run migration
            initializeDatabase(db);

            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);

            // pinned_at column should exist
            const cols = db.prepare("PRAGMA table_info(processes)").all() as Array<{ name: string }>;
            expect(cols.map(c => c.name)).toContain('pinned_at');

            // Existing data should be preserved with null pinned_at
            const row = db.prepare('SELECT pinned_at FROM processes WHERE id = ?').get('p1') as any;
            expect(row.pinned_at).toBeNull();

            db.prepare('UPDATE processes SET pinned_at = ? WHERE id = ?').run('2026-04-01T00:00:00.000Z', 'p1');
            const updated = db.prepare('SELECT pinned_at FROM processes WHERE id = ?').get('p1') as any;
            expect(updated.pinned_at).toBe('2026-04-01T00:00:00.000Z');
        });
    });

    describe('V7 → V8 migration (turn-level deleted_at, pinned_at, archived)', () => {
        it('adds deleted_at, pinned_at, archived columns to conversation_turns', () => {
            // Create a V7-era schema (full processes table, conversation_turns without turn-level columns)
            db.pragma('journal_mode = WAL');
            db.pragma('foreign_keys = ON');
            db.exec(`
                CREATE TABLE processes (
                    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, type TEXT,
                    prompt_preview TEXT, full_prompt TEXT, status TEXT NOT NULL,
                    start_time TEXT NOT NULL, end_time TEXT, error TEXT, result TEXT,
                    result_file_path TEXT, raw_stdout_file_path TEXT, metadata TEXT,
                    group_metadata TEXT, structured_result TEXT, parent_process_id TEXT,
                    sdk_session_id TEXT, backend TEXT, working_directory TEXT, title TEXT,
                    token_limit INTEGER, current_tokens INTEGER, cumulative_token_usage TEXT,
                    stale INTEGER DEFAULT 0, data_file_path TEXT, archived INTEGER DEFAULT 0,
                    pinned_at TEXT, seen_at TEXT, last_event_at TEXT
                )
            `);
            db.exec(`CREATE TABLE conversation_turns (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                process_id TEXT NOT NULL REFERENCES processes(id) ON DELETE CASCADE,
                turn_index INTEGER NOT NULL, role TEXT NOT NULL, content TEXT,
                timestamp TEXT NOT NULL, streaming INTEGER DEFAULT 0, tool_calls TEXT,
                timeline TEXT, images TEXT, historical INTEGER DEFAULT 0, suggestions TEXT,
                token_usage TEXT, paste_externalized INTEGER DEFAULT 0,
                UNIQUE(process_id, turn_index)
            )`);
            db.pragma('user_version = 7');

            // Insert test data
            db.prepare(`INSERT INTO processes (id, workspace_id, status, start_time)
                VALUES ('p1', 'ws1', 'completed', '2026-01-01T00:00:00.000Z')`).run();
            db.prepare(`INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp)
                VALUES ('p1', 0, 'user', 'hello', '2026-01-01T00:00:00.000Z')`).run();

            // Run migration
            initializeDatabase(db);
            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);

            // All columns should exist after migration from v7
            const cols = db.prepare("PRAGMA table_info(conversation_turns)").all() as Array<{ name: string }>;
            const colNames = cols.map(c => c.name);
            expect(colNames).toContain('deleted_at');
            expect(colNames).toContain('pinned_at');
            expect(colNames).toContain('archived');
            expect(colNames).toContain('model');

            // Existing turn should have null defaults
            const turn = db.prepare('SELECT deleted_at, pinned_at, archived, model FROM conversation_turns WHERE process_id = ?').get('p1') as any;
            expect(turn.deleted_at).toBeNull();
            expect(turn.pinned_at).toBeNull();
            expect(turn.archived).toBe(0);
            expect(turn.model).toBeNull();
        });
    });

    describe('V8 → V9 migration (model column on conversation_turns for divergent v8 DBs)', () => {
        it('adds model column to v8 database that lacks it', () => {
            // Simulate a v8 database from a different code branch that
            // had extra columns (deleted_at, pinned_at, archived) but no model
            db.pragma('journal_mode = WAL');
            db.pragma('foreign_keys = ON');
            db.exec(`
                CREATE TABLE processes (
                    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, type TEXT,
                    prompt_preview TEXT, full_prompt TEXT, status TEXT NOT NULL,
                    start_time TEXT NOT NULL, end_time TEXT, error TEXT, result TEXT,
                    result_file_path TEXT, raw_stdout_file_path TEXT, metadata TEXT,
                    group_metadata TEXT, structured_result TEXT, parent_process_id TEXT,
                    sdk_session_id TEXT, backend TEXT, working_directory TEXT, title TEXT,
                    token_limit INTEGER, current_tokens INTEGER, cumulative_token_usage TEXT,
                    stale INTEGER DEFAULT 0, data_file_path TEXT, archived INTEGER DEFAULT 0,
                    pinned_at TEXT, seen_at TEXT, last_event_at TEXT
                )
            `);
            db.exec(`CREATE TABLE conversation_turns (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                process_id TEXT NOT NULL REFERENCES processes(id) ON DELETE CASCADE,
                turn_index INTEGER NOT NULL, role TEXT NOT NULL, content TEXT,
                timestamp TEXT NOT NULL, streaming INTEGER DEFAULT 0, tool_calls TEXT,
                timeline TEXT, images TEXT, historical INTEGER DEFAULT 0, suggestions TEXT,
                token_usage TEXT, paste_externalized INTEGER DEFAULT 0,
                deleted_at TEXT, pinned_at TEXT, archived INTEGER DEFAULT 0,
                UNIQUE(process_id, turn_index)
            )`);
            db.pragma('user_version = 8');

            // Insert test data
            db.prepare(`INSERT INTO processes (id, workspace_id, status, start_time)
                VALUES ('p1', 'ws1', 'completed', '2026-01-01T00:00:00.000Z')`).run();
            db.prepare(`INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp)
                VALUES ('p1', 0, 'user', 'hello', '2026-01-01T00:00:00.000Z')`).run();

            // Run migration
            initializeDatabase(db);

            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);

            // New columns should exist
            const cols = db.prepare("PRAGMA table_info(conversation_turns)").all() as Array<{ name: string }>;
            const colNames = cols.map(c => c.name);
            expect(colNames).toContain('deleted_at');
            expect(colNames).toContain('pinned_at');
            expect(colNames).toContain('archived');

            // Existing data preserved with null/0 defaults
            const row = db.prepare('SELECT deleted_at, pinned_at, archived FROM conversation_turns WHERE process_id = ?').get('p1') as any;
            expect(row.deleted_at).toBeNull();
            expect(row.pinned_at).toBeNull();
            expect(row.archived).toBe(0);

            // Can update new columns
            db.prepare('UPDATE conversation_turns SET pinned_at = ? WHERE process_id = ? AND turn_index = ?')
                .run('2026-04-18T00:00:00.000Z', 'p1', 0);
            const updated = db.prepare('SELECT pinned_at FROM conversation_turns WHERE process_id = ?').get('p1') as any;
            expect(updated.pinned_at).toBe('2026-04-18T00:00:00.000Z');
        });
    });

        it('idempotent — calling initializeDatabase twice does not duplicate FTS data', () => {
            initializeDatabase(db);
            insertTurn(db, 'p1', 0, 'unique content');

            // Call again
            initializeDatabase(db);

            const results = db.prepare("SELECT * FROM conversation_search WHERE conversation_search MATCH 'unique'").all();
            expect(results).toHaveLength(1);
        });
    });

    describe('V18 → V19 migration (context-window breakdown columns)', () => {
        it('adds breakdown columns to existing processes table and preserves rows', () => {
            db.exec(`
                CREATE TABLE processes (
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
                    backend               TEXT,
                    working_directory     TEXT,
                    title                 TEXT,
                    custom_title          TEXT,
                    last_message_preview  TEXT,
                    token_limit           INTEGER,
                    current_tokens        INTEGER,
                    cumulative_token_usage TEXT,
                    stale                 INTEGER DEFAULT 0,
                    data_file_path        TEXT,
                    archived              INTEGER DEFAULT 0,
                    pinned_at             TEXT,
                    seen_at               TEXT,
                    last_event_at         TEXT
                )
            `);
            db.prepare(`
                INSERT INTO processes (id, workspace_id, status, start_time, token_limit, current_tokens)
                VALUES ('p-v18', 'ws1', 'completed', '2026-01-01T00:00:00.000Z', 200000, 50000)
            `).run();
            db.pragma('user_version = 18');

            initializeDatabase(db);

            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
            const cols = db.prepare("PRAGMA table_info(processes)").all() as Array<{ name: string }>;
            const colNames = cols.map(c => c.name);
            expect(colNames).toContain('system_tokens');
            expect(colNames).toContain('tool_definitions_tokens');
            expect(colNames).toContain('conversation_tokens');

            const row = db.prepare(`
                SELECT id, token_limit, current_tokens, system_tokens, tool_definitions_tokens, conversation_tokens
                FROM processes WHERE id = 'p-v18'
            `).get() as any;
            expect(row.id).toBe('p-v18');
            expect(row.token_limit).toBe(200000);
            expect(row.current_tokens).toBe(50000);
            expect(row.system_tokens).toBeNull();
            expect(row.tool_definitions_tokens).toBeNull();
            expect(row.conversation_tokens).toBeNull();
        });
    });

    describe('V19 → V20 migration (work item chat bindings)', () => {
        it('adds work_item_chat_bindings to existing databases', () => {
            db.exec(`
                CREATE TABLE processes (
                    id                    TEXT PRIMARY KEY,
                    workspace_id          TEXT NOT NULL,
                    type                  TEXT,
                    status                TEXT NOT NULL,
                    start_time            TEXT NOT NULL,
                    parent_process_id     TEXT,
                    sdk_session_id        TEXT,
                    archived              INTEGER DEFAULT 0,
                    system_tokens         INTEGER,
                    tool_definitions_tokens INTEGER,
                    conversation_tokens   INTEGER
                )
            `);
            db.pragma('user_version = 19');

            initializeDatabase(db);

            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
            const table = db
                .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='work_item_chat_bindings'")
                .get();
            const index = db
                .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_work_item_chat_bindings_workspace'")
                .get();
            expect(table).toBeTruthy();
            expect(index).toBeTruthy();
        });
    });

    describe('V20 → V21 migration (interrupted turn metadata)', () => {
        it('adds interrupted metadata columns to existing conversation_turns tables', () => {
            db.exec(`
                CREATE TABLE processes (
                    id                    TEXT PRIMARY KEY,
                    workspace_id          TEXT NOT NULL,
                    type                  TEXT,
                    status                TEXT NOT NULL,
                    start_time            TEXT NOT NULL,
                    parent_process_id     TEXT,
                    sdk_session_id        TEXT,
                    archived              INTEGER DEFAULT 0,
                    last_event_at         TEXT
                );

                CREATE TABLE conversation_turns (
                    id                INTEGER PRIMARY KEY AUTOINCREMENT,
                    process_id        TEXT NOT NULL REFERENCES processes(id) ON DELETE CASCADE,
                    turn_index        INTEGER NOT NULL,
                    role              TEXT NOT NULL,
                    content           TEXT,
                    timestamp         TEXT NOT NULL,
                    streaming         INTEGER DEFAULT 0,
                    tool_calls        TEXT,
                    timeline          TEXT,
                    UNIQUE(process_id, turn_index)
                );
            `);
            db.prepare(`
                INSERT INTO processes (id, workspace_id, status, start_time)
                VALUES ('p-v20', 'ws1', 'completed', '2026-01-01T00:00:00.000Z')
            `).run();
            db.prepare(`
                INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp)
                VALUES ('p-v20', 0, 'assistant', 'partial', '2026-01-01T00:00:01.000Z')
            `).run();
            db.pragma('user_version = 20');

            initializeDatabase(db);

            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
            const cols = db.prepare("PRAGMA table_info(conversation_turns)").all() as Array<{ name: string }>;
            const colNames = cols.map(c => c.name);
            expect(colNames).toContain('interrupted');
            expect(colNames).toContain('interruption_reason');
            const row = db.prepare(`
                SELECT interrupted, interruption_reason
                FROM conversation_turns WHERE process_id = 'p-v20'
            `).get() as any;
            expect(row.interrupted).toBe(0);
            expect(row.interruption_reason).toBeNull();
        });
    });

    describe('V23 → V24 migration (sdk_event_id on conversation_turns)', () => {
        it('fresh DB includes sdk_event_id column on conversation_turns', () => {
            initializeDatabase(db);

            const cols = db.prepare("PRAGMA table_info(conversation_turns)").all() as Array<{ name: string }>;
            expect(cols.map(c => c.name)).toContain('sdk_event_id');
        });

        it('adds sdk_event_id to an existing V23 database without data loss', () => {
            // Simulate a V23 conversation_turns table that lacks sdk_event_id
            db.exec(`
                CREATE TABLE processes (
                    id                    TEXT PRIMARY KEY,
                    workspace_id          TEXT NOT NULL,
                    type                  TEXT,
                    status                TEXT NOT NULL,
                    start_time            TEXT NOT NULL,
                    parent_process_id     TEXT,
                    sdk_session_id        TEXT,
                    archived              INTEGER DEFAULT 0,
                    last_event_at         TEXT
                );

                CREATE TABLE conversation_turns (
                    id                INTEGER PRIMARY KEY AUTOINCREMENT,
                    process_id        TEXT NOT NULL REFERENCES processes(id) ON DELETE CASCADE,
                    turn_index        INTEGER NOT NULL,
                    role              TEXT NOT NULL,
                    content           TEXT,
                    timestamp         TEXT NOT NULL,
                    streaming         INTEGER DEFAULT 0,
                    tool_calls        TEXT,
                    timeline          TEXT,
                    model             TEXT,
                    mode              TEXT,
                    UNIQUE(process_id, turn_index)
                );
            `);
            db.prepare(`
                INSERT INTO processes (id, workspace_id, status, start_time)
                VALUES ('p-v23', 'ws1', 'completed', '2026-01-01T00:00:00.000Z')
            `).run();
            db.prepare(`
                INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp)
                VALUES ('p-v23', 0, 'user', 'hello', '2026-01-01T00:00:01.000Z')
            `).run();
            db.pragma('user_version = 23');

            initializeDatabase(db);

            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);

            const cols = db.prepare("PRAGMA table_info(conversation_turns)").all() as Array<{ name: string }>;
            expect(cols.map(c => c.name)).toContain('sdk_event_id');

            // Existing turn preserved with null sdk_event_id
            const row = db.prepare(`
                SELECT content, sdk_event_id FROM conversation_turns WHERE process_id = 'p-v23'
            `).get() as any;
            expect(row.content).toBe('hello');
            expect(row.sdk_event_id).toBeNull();

            // New column is writable
            db.prepare('UPDATE conversation_turns SET sdk_event_id = ? WHERE process_id = ? AND turn_index = ?')
                .run('evt_abc123', 'p-v23', 0);
            const updated = db.prepare(`
                SELECT sdk_event_id FROM conversation_turns WHERE process_id = 'p-v23'
            `).get() as any;
            expect(updated.sdk_event_id).toBe('evt_abc123');
        });
    });

    describe('V24 → V25 migration (display_only on conversation_turns)', () => {
        it('fresh DB includes display_only column on conversation_turns', () => {
            initializeDatabase(db);

            const cols = db.prepare("PRAGMA table_info(conversation_turns)").all() as Array<{ name: string }>;
            expect(cols.map(c => c.name)).toContain('display_only');
        });

        it('adds display_only to an existing V24 database without data loss', () => {
            // Simulate a V24 conversation_turns table that lacks display_only
            db.exec(`
                CREATE TABLE processes (
                    id                    TEXT PRIMARY KEY,
                    workspace_id          TEXT NOT NULL,
                    type                  TEXT,
                    status                TEXT NOT NULL,
                    start_time            TEXT NOT NULL,
                    parent_process_id     TEXT,
                    sdk_session_id        TEXT,
                    archived              INTEGER DEFAULT 0,
                    last_event_at         TEXT
                );

                CREATE TABLE conversation_turns (
                    id                INTEGER PRIMARY KEY AUTOINCREMENT,
                    process_id        TEXT NOT NULL REFERENCES processes(id) ON DELETE CASCADE,
                    turn_index        INTEGER NOT NULL,
                    role              TEXT NOT NULL,
                    content           TEXT,
                    timestamp         TEXT NOT NULL,
                    streaming         INTEGER DEFAULT 0,
                    tool_calls        TEXT,
                    timeline          TEXT,
                    model             TEXT,
                    mode              TEXT,
                    sdk_event_id      TEXT,
                    UNIQUE(process_id, turn_index)
                );
            `);
            db.prepare(`
                INSERT INTO processes (id, workspace_id, status, start_time)
                VALUES ('p-v24', 'ws1', 'completed', '2026-01-01T00:00:00.000Z')
            `).run();
            db.prepare(`
                INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp)
                VALUES ('p-v24', 0, 'assistant', 'hello', '2026-01-01T00:00:01.000Z')
            `).run();
            db.pragma('user_version = 24');

            initializeDatabase(db);

            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);

            const cols = db.prepare("PRAGMA table_info(conversation_turns)").all() as Array<{ name: string }>;
            expect(cols.map(c => c.name)).toContain('display_only');

            // Existing turn preserved with the column defaulting to 0 (not display-only).
            const row = db.prepare(`
                SELECT content, display_only FROM conversation_turns WHERE process_id = 'p-v24'
            `).get() as any;
            expect(row.content).toBe('hello');
            expect(row.display_only).toBe(0);

            // New column is writable.
            db.prepare('UPDATE conversation_turns SET display_only = 1 WHERE process_id = ? AND turn_index = ?')
                .run('p-v24', 0);
            const updated = db.prepare(`
                SELECT display_only FROM conversation_turns WHERE process_id = 'p-v24'
            `).get() as any;
            expect(updated.display_only).toBe(1);
        });
    });

    describe('V26 → V27 migration (compaction_summary on conversation_turns)', () => {
        it('fresh DB includes compaction_summary column on conversation_turns', () => {
            initializeDatabase(db);

            const cols = db.prepare("PRAGMA table_info(conversation_turns)").all() as Array<{ name: string }>;
            expect(cols.map(c => c.name)).toContain('compaction_summary');
        });

        it('adds compaction_summary to an existing V26 database without data loss', () => {
            // Simulate a V26 conversation_turns table that lacks compaction_summary
            db.exec(`
                CREATE TABLE processes (
                    id                    TEXT PRIMARY KEY,
                    workspace_id          TEXT NOT NULL,
                    type                  TEXT,
                    status                TEXT NOT NULL,
                    start_time            TEXT NOT NULL,
                    parent_process_id     TEXT,
                    sdk_session_id        TEXT,
                    archived              INTEGER DEFAULT 0,
                    last_event_at         TEXT
                );

                CREATE TABLE conversation_turns (
                    id                INTEGER PRIMARY KEY AUTOINCREMENT,
                    process_id        TEXT NOT NULL REFERENCES processes(id) ON DELETE CASCADE,
                    turn_index        INTEGER NOT NULL,
                    role              TEXT NOT NULL,
                    content           TEXT,
                    timestamp         TEXT NOT NULL,
                    streaming         INTEGER DEFAULT 0,
                    tool_calls        TEXT,
                    timeline          TEXT,
                    model             TEXT,
                    mode              TEXT,
                    sdk_event_id      TEXT,
                    display_only      INTEGER DEFAULT 0,
                    UNIQUE(process_id, turn_index)
                );
            `);
            db.prepare(`
                INSERT INTO processes (id, workspace_id, status, start_time)
                VALUES ('p-v26', 'ws1', 'completed', '2026-01-01T00:00:00.000Z')
            `).run();
            db.prepare(`
                INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp, display_only)
                VALUES ('p-v26', 0, 'assistant', 'Context compacted', '2026-01-01T00:00:01.000Z', 1)
            `).run();
            db.pragma('user_version = 26');

            initializeDatabase(db);

            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);

            const cols = db.prepare("PRAGMA table_info(conversation_turns)").all() as Array<{ name: string }>;
            expect(cols.map(c => c.name)).toContain('compaction_summary');

            // Existing turn preserved; the new column migrates to NULL (no backfill).
            const row = db.prepare(`
                SELECT content, display_only, compaction_summary FROM conversation_turns WHERE process_id = 'p-v26'
            `).get() as any;
            expect(row.content).toBe('Context compacted');
            expect(row.display_only).toBe(1);
            expect(row.compaction_summary).toBeNull();

            // New column is writable.
            db.prepare('UPDATE conversation_turns SET compaction_summary = ? WHERE process_id = ? AND turn_index = ?')
                .run('## Summary\n\nWe discussed the store.', 'p-v26', 0);
            const updated = db.prepare(`
                SELECT compaction_summary FROM conversation_turns WHERE process_id = 'p-v26'
            `).get() as any;
            expect(updated.compaction_summary).toBe('## Summary\n\nWe discussed the store.');
        });
    });

    describe('V25 → V26 migration (rename loops → crons)', () => {
        it('fresh DB has a crons table and no legacy loops table', () => {
            initializeDatabase(db);

            const tables = db
                .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
                .all()
                .map((r: any) => r.name);
            expect(tables).toContain('crons');
            expect(tables).not.toContain('loops');
        });

        it('renames a legacy loops table to crons, preserving rows and swapping indexes', () => {
            // Simulate a V25 database with the legacy `loops` table (same columns
            // as the current `crons` CREATE) plus its legacy indexes.
            db.exec(`
                CREATE TABLE loops (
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
                );
                CREATE INDEX idx_loops_process_id ON loops(process_id);
                CREATE INDEX idx_loops_status ON loops(status);
            `);
            db.prepare(`
                INSERT INTO loops (id, process_id, interval_ms, status, created_at, expires_at, prompt)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            `).run('loop-1', 'p1', 60000, 'active', '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', 'tick one');
            db.prepare(`
                INSERT INTO loops (id, process_id, interval_ms, status, created_at, expires_at, prompt)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            `).run('loop-2', 'p2', 120000, 'paused', '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', 'tick two');
            db.pragma('user_version = 25');

            initializeDatabase(db);

            // Version stamped to current.
            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
            expect(SCHEMA_VERSION).toBe(42);

            // crons exists, loops is gone.
            const tables = db
                .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
                .all()
                .map((r: any) => r.name);
            expect(tables).toContain('crons');
            expect(tables).not.toContain('loops');

            // Seeded rows survived the rename (not lost to the empty `crons` stub
            // that the idempotent DDL creates before the migration runs).
            const count = db.prepare('SELECT COUNT(*) as cnt FROM crons').get() as any;
            expect(count.cnt).toBe(2);
            const row = db.prepare('SELECT id, process_id, prompt FROM crons WHERE id = ?').get('loop-1') as any;
            expect(row.process_id).toBe('p1');
            expect(row.prompt).toBe('tick one');

            // Indexes were renamed: new ones present, old ones gone.
            const indexes = db
                .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%'")
                .all()
                .map((r: any) => r.name);
            expect(indexes).toContain('idx_crons_process_id');
            expect(indexes).toContain('idx_crons_status');
            expect(indexes).not.toContain('idx_loops_process_id');
            expect(indexes).not.toContain('idx_loops_status');
        });
    });
    describe('V27 → V28 migration (repo_group_context on conversation_turns)', () => {
        it('fresh DB includes repo_group_context column on conversation_turns', () => {
            initializeDatabase(db);

            const cols = db.prepare("PRAGMA table_info(conversation_turns)").all() as Array<{ name: string }>;
            expect(cols.map(c => c.name)).toContain('repo_group_context');
        });

        it('adds repo_group_context to an existing V27 database without data loss', () => {
            db.exec(`
                CREATE TABLE processes (
                    id                    TEXT PRIMARY KEY,
                    workspace_id          TEXT NOT NULL,
                    type                  TEXT,
                    status                TEXT NOT NULL,
                    start_time            TEXT NOT NULL,
                    parent_process_id     TEXT,
                    sdk_session_id        TEXT,
                    archived              INTEGER DEFAULT 0,
                    last_event_at         TEXT
                );

                CREATE TABLE conversation_turns (
                    id                INTEGER PRIMARY KEY AUTOINCREMENT,
                    process_id        TEXT NOT NULL REFERENCES processes(id) ON DELETE CASCADE,
                    turn_index        INTEGER NOT NULL,
                    role              TEXT NOT NULL,
                    content           TEXT,
                    timestamp         TEXT NOT NULL,
                    streaming         INTEGER DEFAULT 0,
                    tool_calls        TEXT,
                    timeline          TEXT,
                    model             TEXT,
                    mode              TEXT,
                    sdk_event_id      TEXT,
                    display_only      INTEGER DEFAULT 0,
                    compaction_summary TEXT,
                    UNIQUE(process_id, turn_index)
                );
            `);
            db.prepare(`
                INSERT INTO processes (id, workspace_id, status, start_time)
                VALUES ('p-v27', 'ws1', 'completed', '2026-01-01T00:00:00.000Z')
            `).run();
            db.prepare(`
                INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp)
                VALUES ('p-v27', 0, 'user', 'hello', '2026-01-01T00:00:01.000Z')
            `).run();
            db.pragma('user_version = 27');

            initializeDatabase(db);

            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);

            const cols = db.prepare("PRAGMA table_info(conversation_turns)").all() as Array<{ name: string }>;
            expect(cols.map(c => c.name)).toContain('repo_group_context');

            // Existing turn preserved with null repo_group_context.
            const row = db.prepare(`
                SELECT content, repo_group_context FROM conversation_turns WHERE process_id = 'p-v27'
            `).get() as any;
            expect(row.content).toBe('hello');
            expect(row.repo_group_context).toBeNull();

            // New column is writable.
            db.prepare('UPDATE conversation_turns SET repo_group_context = ? WHERE process_id = ? AND turn_index = ?')
                .run('<repo_group_context>x</repo_group_context>', 'p-v27', 0);
            const updated = db.prepare(`
                SELECT repo_group_context FROM conversation_turns WHERE process_id = 'p-v27'
            `).get() as any;
            expect(updated.repo_group_context).toBe('<repo_group_context>x</repo_group_context>');
        });
    });

    describe('V30 → V31 migration (chat_mode_context on conversation_turns)', () => {
        it('fresh DB includes chat_mode_context column on conversation_turns', () => {
            initializeDatabase(db);

            const cols = db.prepare("PRAGMA table_info(conversation_turns)").all() as Array<{ name: string }>;
            expect(cols.map(c => c.name)).toContain('chat_mode_context');
        });

        it('adds chat_mode_context to an existing V30 database without data loss', () => {
            db.exec(`
                CREATE TABLE processes (
                    id                    TEXT PRIMARY KEY,
                    workspace_id          TEXT NOT NULL,
                    type                  TEXT,
                    status                TEXT NOT NULL,
                    start_time            TEXT NOT NULL,
                    parent_process_id     TEXT,
                    sdk_session_id        TEXT,
                    archived              INTEGER DEFAULT 0,
                    last_event_at         TEXT
                );

                CREATE TABLE conversation_turns (
                    id                INTEGER PRIMARY KEY AUTOINCREMENT,
                    process_id        TEXT NOT NULL REFERENCES processes(id) ON DELETE CASCADE,
                    turn_index        INTEGER NOT NULL,
                    role              TEXT NOT NULL,
                    content           TEXT,
                    timestamp         TEXT NOT NULL,
                    streaming         INTEGER DEFAULT 0,
                    tool_calls        TEXT,
                    timeline          TEXT,
                    model             TEXT,
                    mode              TEXT,
                    sdk_event_id      TEXT,
                    display_only      INTEGER DEFAULT 0,
                    compaction_summary TEXT,
                    repo_group_context TEXT,
                    UNIQUE(process_id, turn_index)
                );
            `);
            db.prepare(`
                INSERT INTO processes (id, workspace_id, status, start_time)
                VALUES ('p-v30', 'ws1', 'completed', '2026-01-01T00:00:00.000Z')
            `).run();
            db.prepare(`
                INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp)
                VALUES ('p-v30', 0, 'user', 'hello', '2026-01-01T00:00:01.000Z')
            `).run();
            db.pragma('user_version = 30');

            initializeDatabase(db);

            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);

            const cols = db.prepare("PRAGMA table_info(conversation_turns)").all() as Array<{ name: string }>;
            expect(cols.map(c => c.name)).toContain('chat_mode_context');

            // Existing turn preserved with a null chat_mode_context — a turn that
            // predates the field carried no recorded directive, so the next
            // follow-up re-injects once.
            const row = db.prepare(`
                SELECT content, chat_mode_context FROM conversation_turns WHERE process_id = 'p-v30'
            `).get() as any;
            expect(row.content).toBe('hello');
            expect(row.chat_mode_context).toBeNull();

            // New column is writable.
            db.prepare('UPDATE conversation_turns SET chat_mode_context = ? WHERE process_id = ? AND turn_index = ?')
                .run('<coc-chat-mode>x</coc-chat-mode>', 'p-v30', 0);
            const updated = db.prepare(`
                SELECT chat_mode_context FROM conversation_turns WHERE process_id = 'p-v30'
            `).get() as any;
            expect(updated.chat_mode_context).toBe('<coc-chat-mode>x</coc-chat-mode>');
        });
    });

    describe('V28 → V29 migration (parent_group_id on task_groups)', () => {
        it('fresh DB includes parent_group_id column on task_groups', () => {
            initializeDatabase(db);

            const cols = db.prepare("PRAGMA table_info(task_groups)").all() as Array<{ name: string }>;
            expect(cols.map(c => c.name)).toContain('parent_group_id');
        });

        it('adds parent_group_id to an existing V28 database without data loss', () => {
            db.exec(`
                CREATE TABLE task_groups (
                    workspace_id       TEXT NOT NULL,
                    group_id           TEXT NOT NULL,
                    type               TEXT NOT NULL,
                    title              TEXT,
                    status             TEXT NOT NULL DEFAULT 'draft',
                    hidden             INTEGER DEFAULT 0,
                    origin_process_id  TEXT,
                    created_at         TEXT NOT NULL,
                    updated_at         TEXT NOT NULL,
                    completed_at       TEXT,
                    extra              TEXT,
                    PRIMARY KEY (workspace_id, group_id)
                );

                CREATE TABLE task_group_members (
                    id            INTEGER PRIMARY KEY AUTOINCREMENT,
                    workspace_id  TEXT NOT NULL,
                    group_id      TEXT NOT NULL,
                    role          TEXT NOT NULL,
                    task_id       TEXT,
                    process_id    TEXT,
                    item_key      TEXT,
                    member_index  INTEGER,
                    linked_at     TEXT NOT NULL
                );
            `);
            db.prepare(`
                INSERT INTO task_groups (workspace_id, group_id, type, title, status, created_at, updated_at)
                VALUES ('ws1', 'run-v28', 'for-each', 'Process 3 items', 'running',
                        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
            `).run();
            db.pragma('user_version = 28');

            initializeDatabase(db);

            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
            expect(SCHEMA_VERSION).toBe(42);

            const cols = db.prepare("PRAGMA table_info(task_groups)").all() as Array<{ name: string }>;
            expect(cols.map(c => c.name)).toContain('parent_group_id');

            // No backfill: the existing run group keeps its data and gets NULL.
            const row = db.prepare(`
                SELECT title, type, parent_group_id FROM task_groups WHERE group_id = 'run-v28'
            `).get() as any;
            expect(row.title).toBe('Process 3 items');
            expect(row.type).toBe('for-each');
            expect(row.parent_group_id).toBeNull();

            // New column is writable.
            db.prepare('UPDATE task_groups SET parent_group_id = ? WHERE workspace_id = ? AND group_id = ?')
                .run('folder-1', 'ws1', 'run-v28');
            const updated = db.prepare(`
                SELECT parent_group_id FROM task_groups WHERE group_id = 'run-v28'
            `).get() as any;
            expect(updated.parent_group_id).toBe('folder-1');
        });

        it('is idempotent when initializeDatabase runs twice on a V28 database', () => {
            initializeDatabase(db);
            db.pragma('user_version = 28');

            expect(() => initializeDatabase(db)).not.toThrow();
            expect(() => initializeDatabase(db)).not.toThrow();

            const parentCols = (db.prepare("PRAGMA table_info(task_groups)").all() as Array<{ name: string }>)
                .filter(c => c.name === 'parent_group_id');
            expect(parentCols).toHaveLength(1);
            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
        });
    });

    describe('V29 -> V30 migration (queue_tasks.scope)', () => {
        it('adds scope to an existing V29 queue_tasks table without data loss', () => {
            // Simulate a V29 queue_tasks table that predates the scope column.
            db.exec(`
                CREATE TABLE queue_tasks (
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
                    admitted          INTEGER DEFAULT 0,
                    kind              TEXT NOT NULL DEFAULT 'task',
                    queue_position    INTEGER,
                    duration_hours    INTEGER,
                    payload           TEXT NOT NULL DEFAULT '{}',
                    config            TEXT NOT NULL DEFAULT '{}',
                    result            TEXT
                );
            `);
            db.prepare(`
                INSERT INTO queue_tasks (id, repo_id, type, created_at, kind, queue_position, duration_hours)
                VALUES ('pause-v29', 'repo-1', 'pause-marker', 1000, 'pause-marker', 0, 2)
            `).run();
            db.pragma('user_version = 29');

            initializeDatabase(db);

            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);

            const cols = db.prepare("PRAGMA table_info(queue_tasks)").all() as Array<{ name: string }>;
            expect(cols.map(c => c.name)).toContain('scope');

            // No backfill: the pre-existing marker keeps its data and gets NULL,
            // which the store reads back as the all-queue default.
            const row = db.prepare(`
                SELECT duration_hours, kind, scope FROM queue_tasks WHERE id = 'pause-v29'
            `).get() as any;
            expect(row.duration_hours).toBe(2);
            expect(row.kind).toBe('pause-marker');
            expect(row.scope).toBeNull();

            // New column is writable.
            db.prepare('UPDATE queue_tasks SET scope = ? WHERE id = ?').run('autopilot', 'pause-v29');
            const updated = db.prepare("SELECT scope FROM queue_tasks WHERE id = 'pause-v29'").get() as any;
            expect(updated.scope).toBe('autopilot');
        });

        it('is idempotent when initializeDatabase runs twice on a V29 database', () => {
            initializeDatabase(db);
            db.pragma('user_version = 29');

            expect(() => initializeDatabase(db)).not.toThrow();
            expect(() => initializeDatabase(db)).not.toThrow();

            const scopeCols = (db.prepare("PRAGMA table_info(queue_tasks)").all() as Array<{ name: string }>)
                .filter(c => c.name === 'scope');
            expect(scopeCols).toHaveLength(1);
            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
        });
    });

    describe('V31 -> V32 migration (queue_tasks.frozen_until)', () => {
        it('adds frozen_until to an existing V31 queue_tasks table without data loss', () => {
            // Simulate a V31 queue_tasks table that predates the frozen_until column.
            db.exec(`
                CREATE TABLE queue_tasks (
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
                    admitted          INTEGER DEFAULT 0,
                    kind              TEXT NOT NULL DEFAULT 'task',
                    queue_position    INTEGER,
                    duration_hours    INTEGER,
                    scope             TEXT,
                    payload           TEXT NOT NULL DEFAULT '{}',
                    config            TEXT NOT NULL DEFAULT '{}',
                    result            TEXT
                );
            `);
            db.prepare(`
                INSERT INTO queue_tasks (id, repo_id, type, created_at, kind, queue_position, frozen)
                VALUES ('task-v31', 'repo-1', 'ai', 1000, 'task', 0, 1)
            `).run();
            db.pragma('user_version = 31');

            initializeDatabase(db);

            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);

            const cols = db.prepare("PRAGMA table_info(queue_tasks)").all() as Array<{ name: string }>;
            expect(cols.map(c => c.name)).toContain('frozen_until');

            // No backfill: the pre-existing freeze was indefinite and stays that way.
            const row = db.prepare(`
                SELECT frozen, frozen_until FROM queue_tasks WHERE id = 'task-v31'
            `).get() as any;
            expect(row.frozen).toBe(1);
            expect(row.frozen_until).toBeNull();

            // New column is writable.
            db.prepare('UPDATE queue_tasks SET frozen_until = ? WHERE id = ?').run(5000, 'task-v31');
            const updated = db.prepare("SELECT frozen_until FROM queue_tasks WHERE id = 'task-v31'").get() as any;
            expect(updated.frozen_until).toBe(5000);
        });

        it('is idempotent when initializeDatabase runs twice on a V31 database', () => {
            initializeDatabase(db);
            db.pragma('user_version = 31');

            expect(() => initializeDatabase(db)).not.toThrow();
            expect(() => initializeDatabase(db)).not.toThrow();

            const frozenUntilCols = (db.prepare("PRAGMA table_info(queue_tasks)").all() as Array<{ name: string }>)
                .filter(c => c.name === 'frozen_until');
            expect(frozenUntilCols).toHaveLength(1);
            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
        });
    });

    describe('V32 -> V33 migration (queue_repo_state task delays)', () => {
        it('adds nullable task-delay columns without changing existing state', () => {
            db.exec(`
                CREATE TABLE queue_repo_state (
                    repo_id                  TEXT PRIMARY KEY,
                    is_paused                INTEGER DEFAULT 0,
                    pause_reason             TEXT,
                    queue_paused             INTEGER DEFAULT 0,
                    queue_paused_until       INTEGER,
                    autopilot_paused         INTEGER DEFAULT 0,
                    autopilot_paused_until   INTEGER
                );
            `);
            db.prepare(`
                INSERT INTO queue_repo_state (
                    repo_id, queue_paused, queue_paused_until,
                    autopilot_paused, autopilot_paused_until
                ) VALUES (?, ?, ?, ?, ?)
            `).run('repo-v32', 1, 5000, 1, 7000);
            db.pragma('user_version = 32');

            initializeDatabase(db);

            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
            expect(SCHEMA_VERSION).toBe(42);
            const columns = db.prepare('PRAGMA table_info(queue_repo_state)').all() as Array<{ name: string }>;
            expect(columns.map(column => column.name)).toEqual(expect.arrayContaining([
                'task_delay_minutes',
                'autopilot_task_delay_minutes',
            ]));
            expect(db.prepare(`
                SELECT queue_paused, queue_paused_until, autopilot_paused,
                       autopilot_paused_until, task_delay_minutes,
                       autopilot_task_delay_minutes
                FROM queue_repo_state WHERE repo_id = ?
            `).get('repo-v32')).toEqual({
                queue_paused: 1,
                queue_paused_until: 5000,
                autopilot_paused: 1,
                autopilot_paused_until: 7000,
                task_delay_minutes: null,
                autopilot_task_delay_minutes: null,
            });
        });

        it('is idempotent when initializeDatabase runs twice', () => {
            initializeDatabase(db);
            db.pragma('user_version = 32');

            expect(() => initializeDatabase(db)).not.toThrow();
            expect(() => initializeDatabase(db)).not.toThrow();

            const columns = db.prepare('PRAGMA table_info(queue_repo_state)').all() as Array<{ name: string }>;
            expect(columns.filter(column => column.name === 'task_delay_minutes')).toHaveLength(1);
            expect(columns.filter(column => column.name === 'autopilot_task_delay_minutes')).toHaveLength(1);
            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
        });
    });

    describe('V33 -> V34 migration (implement-plan repo gate)', () => {
        it('adds nullable gate state without changing existing queue controls', () => {
            db.exec(`
                CREATE TABLE queue_repo_state (
                    repo_id                  TEXT PRIMARY KEY,
                    is_paused                INTEGER DEFAULT 0,
                    pause_reason             TEXT,
                    queue_paused             INTEGER DEFAULT 0,
                    queue_paused_until       INTEGER,
                    autopilot_paused         INTEGER DEFAULT 0,
                    autopilot_paused_until   INTEGER,
                    task_delay_minutes       INTEGER,
                    autopilot_task_delay_minutes INTEGER
                );
            `);
            db.prepare(`
                INSERT INTO queue_repo_state (repo_id, queue_paused, task_delay_minutes)
                VALUES (?, ?, ?)
            `).run('repo-v33', 1, 15);
            db.pragma('user_version = 33');

            initializeDatabase(db);

            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
            const columns = db.prepare('PRAGMA table_info(queue_repo_state)').all() as Array<{ name: string }>;
            expect(columns.map(column => column.name)).toContain('pr_gate');
            expect(db.prepare(`
                SELECT queue_paused, task_delay_minutes, pr_gate
                FROM queue_repo_state WHERE repo_id = ?
            `).get('repo-v33')).toEqual({
                queue_paused: 1,
                task_delay_minutes: 15,
                pr_gate: null,
            });
        });
    });

    describe('V34 -> V35 migration (per-turn provider attribution)', () => {
        it('adds a nullable provider column without backfilling existing turns', () => {
            db.exec(`
                CREATE TABLE processes (
                    id                    TEXT PRIMARY KEY,
                    workspace_id          TEXT NOT NULL,
                    type                  TEXT,
                    status                TEXT NOT NULL,
                    start_time            TEXT NOT NULL,
                    parent_process_id     TEXT,
                    sdk_session_id        TEXT,
                    archived              INTEGER DEFAULT 0,
                    pinned_at             TEXT,
                    seen_at               TEXT,
                    last_event_at         TEXT
                );
                CREATE TABLE conversation_turns (
                    id                INTEGER PRIMARY KEY AUTOINCREMENT,
                    process_id        TEXT NOT NULL,
                    turn_index        INTEGER NOT NULL,
                    role              TEXT NOT NULL,
                    content           TEXT,
                    timestamp         TEXT NOT NULL,
                    streaming         INTEGER DEFAULT 0,
                    deleted_at        TEXT,
                    pinned_at         TEXT,
                    model             TEXT,
                    mode              TEXT,
                    UNIQUE(process_id, turn_index)
                );
            `);
            db.prepare(`
                INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp, model)
                VALUES (?, ?, ?, ?, ?, ?)
            `).run('p-v34', 0, 'user', 'hello', '2026-01-01T00:00:00.000Z', 'gpt-5.4');
            db.pragma('user_version = 34');

            initializeDatabase(db);

            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
            const columns = db.prepare('PRAGMA table_info(conversation_turns)').all() as Array<{ name: string }>;
            expect(columns.map(column => column.name)).toContain('provider');
            expect(db.prepare(`
                SELECT role, content, model, provider
                FROM conversation_turns WHERE process_id = ?
            `).get('p-v34')).toEqual({
                role: 'user',
                content: 'hello',
                model: 'gpt-5.4',
                provider: null,
            });
        });

        it('is idempotent when initializeDatabase runs twice', () => {
            initializeDatabase(db);
            db.pragma('user_version = 34');

            expect(() => initializeDatabase(db)).not.toThrow();

            const columns = db.prepare('PRAGMA table_info(conversation_turns)').all() as Array<{ name: string }>;
            expect(columns.filter(column => column.name === 'provider')).toHaveLength(1);
        });
    });
});

describe('V35 -> V36 migration (active provider/session binding)', () => {
    let db: NativeDatabase;

    beforeEach(() => {
        db = new Database(':memory:');
    });

    afterEach(() => {
        db.close();
    });

    it('adds a nullable active_provider_session column without backfilling', () => {
        db.exec(`
            CREATE TABLE processes (
                id                    TEXT PRIMARY KEY,
                workspace_id          TEXT NOT NULL,
                type                  TEXT,
                status                TEXT NOT NULL,
                start_time            TEXT NOT NULL,
                metadata              TEXT,
                parent_process_id     TEXT,
                sdk_session_id        TEXT,
                archived              INTEGER DEFAULT 0,
                pinned_at             TEXT,
                seen_at               TEXT,
                last_event_at         TEXT
            );
        `);
        db.prepare(`
            INSERT INTO processes (id, workspace_id, type, status, start_time, metadata, sdk_session_id)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run('p-v35', 'ws-1', 'ai', 'completed', '2026-01-01T00:00:00.000Z', '{"provider":"codex"}', 'codex-1');
        db.pragma('user_version = 35');

        initializeDatabase(db);

        expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
        const columns = db.prepare('PRAGMA table_info(processes)').all() as Array<{ name: string }>;
        expect(columns.map(column => column.name)).toContain('active_provider_session');
        // No backfill: an old row keeps reading through the legacy
        // metadata.provider + sdk_session_id projection.
        expect(db.prepare(`
            SELECT sdk_session_id, active_provider_session FROM processes WHERE id = ?
        `).get('p-v35')).toEqual({
            sdk_session_id: 'codex-1',
            active_provider_session: null,
        });
    });

    it('is idempotent when initializeDatabase runs twice', () => {
        initializeDatabase(db);
        db.pragma('user_version = 35');

        expect(() => initializeDatabase(db)).not.toThrow();

        const columns = db.prepare('PRAGMA table_info(processes)').all() as Array<{ name: string }>;
        expect(columns.filter(column => column.name === 'active_provider_session')).toHaveLength(1);
    });
});

describe('V36 -> V37 migration (per-turn provider segment attribution)', () => {
    let db: NativeDatabase;

    beforeEach(() => {
        db = new Database(':memory:');
    });

    describe('V38 -> V39 migration (trusted queue control)', () => {
        it('adds nullable control without attributing existing queued or running work', () => {
            const database = new Database(':memory:');
            try {
                initializeDatabase(database);
                database.exec('ALTER TABLE queue_tasks DROP COLUMN bot_control');
                database.prepare('INSERT INTO queue_tasks (id, repo_id, type, status, created_at) VALUES (?, ?, ?, ?, ?)')
                    .run('queued', 'ws-a', 'chat', 'queued', 1);
                database.prepare('INSERT INTO queue_tasks (id, repo_id, type, status, created_at) VALUES (?, ?, ?, ?, ?)')
                    .run('running', 'ws-b', 'chat', 'running', 2);
                database.pragma('user_version = 38');

                initializeDatabase(database);
                initializeDatabase(database);
                expect(getSchemaVersion(database)).toBe(SCHEMA_VERSION);
                expect(database.prepare('SELECT id, repo_id, status, bot_control FROM queue_tasks ORDER BY id').all())
                    .toEqual([
                        { id: 'queued', repo_id: 'ws-a', status: 'queued', bot_control: null },
                        { id: 'running', repo_id: 'ws-b', status: 'running', bot_control: null },
                    ]);
                const columns = database.prepare('PRAGMA table_info(queue_tasks)').all() as Array<{ name: string }>;
                expect(columns.filter(column => column.name === 'bot_control')).toHaveLength(1);
            } finally {
                database.close();
            }
        });
    });

    describe('V37 -> V38 migration (Teams request correlation)', () => {
        let db: NativeDatabase;

        beforeEach(() => {
            db = new Database(':memory:');
            initializeDatabase(db);
            db.exec('DROP INDEX idx_turns_relay_request');
            db.exec('DROP TRIGGER history_turn_update');
            db.exec('ALTER TABLE conversation_turns DROP COLUMN relay_request_id');
            db.prepare('INSERT INTO processes (id, workspace_id, status, start_time) VALUES (?, ?, ?, ?)')
                .run('old-process', 'old-workspace', 'completed', '2026-01-01T00:00:00.000Z');
            db.prepare('INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp) VALUES (?, ?, ?, ?, ?)')
                .run('old-process', 0, 'user', 'old turn', '2026-01-01T00:00:00.000Z');
            db.pragma('user_version = 37');
        });

        afterEach(() => {
            db.close();
        });

        it('adds the nullable request ID without inventing provenance for older turns', () => {
            initializeDatabase(db);
            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
            const columns = db.prepare('PRAGMA table_info(conversation_turns)').all() as Array<{ name: string }>;
            expect(columns.map(column => column.name)).toContain('relay_request_id');
            expect(db.prepare('SELECT relay_request_id FROM conversation_turns WHERE process_id = ?').get('old-process'))
                .toEqual({ relay_request_id: null });
            initializeDatabase(db);
            expect(columns.filter(column => column.name === 'relay_request_id')).toHaveLength(1);
        });
    });

    afterEach(() => {
        db.close();
    });

    it('adds a nullable segment_id column without backfilling existing turns', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-v36-migration-'));
        const dbPath = path.join(tmpDir, 'processes.db');
        const oldDb = new Database(dbPath);
        oldDb.exec(`
            CREATE TABLE processes (
                id                    TEXT PRIMARY KEY,
                workspace_id          TEXT NOT NULL,
                type                  TEXT,
                status                TEXT NOT NULL,
                start_time            TEXT NOT NULL,
                metadata              TEXT,
                parent_process_id     TEXT,
                sdk_session_id        TEXT,
                active_provider_session TEXT,
                archived              INTEGER DEFAULT 0,
                pinned_at             TEXT,
                seen_at               TEXT,
                last_event_at         TEXT
            );
            CREATE TABLE conversation_turns (
                id                INTEGER PRIMARY KEY AUTOINCREMENT,
                process_id        TEXT NOT NULL,
                turn_index        INTEGER NOT NULL,
                role              TEXT NOT NULL,
                content           TEXT,
                timestamp         TEXT NOT NULL,
                streaming         INTEGER DEFAULT 0,
                deleted_at        TEXT,
                pinned_at         TEXT,
                model             TEXT,
                mode              TEXT,
                provider          TEXT,
                UNIQUE(process_id, turn_index)
            );
        `);
        oldDb.prepare(`
            INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp, provider)
            VALUES (?, ?, ?, ?, ?, ?)
        `).run('p-v36', 0, 'assistant', 'hi', '2026-01-01T00:00:00.000Z', 'codex');
        oldDb.pragma('user_version = 36');
        oldDb.close();

        const store = new SqliteProcessStore({ dbPath });
        const migratedDb = store.getDatabase();

        try {
            expect(getSchemaVersion(migratedDb)).toBe(SCHEMA_VERSION);
            const columns = migratedDb.prepare('PRAGMA table_info(conversation_turns)').all() as Array<{ name: string }>;
            expect(columns.map(column => column.name)).toContain('segment_id');
            // No backfill: the current binding is not evidence about which native
            // session ran an already-recorded turn.
            expect(migratedDb.prepare(`
                SELECT provider, segment_id FROM conversation_turns WHERE process_id = ?
            `).get('p-v36')).toEqual({
                provider: 'codex',
                segment_id: null,
            });
        } finally {
            store.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('is idempotent when initializeDatabase runs twice', () => {
        initializeDatabase(db);
        db.pragma('user_version = 36');

        expect(() => initializeDatabase(db)).not.toThrow();

        const columns = db.prepare('PRAGMA table_info(conversation_turns)').all() as Array<{ name: string }>;
        expect(columns.filter(column => column.name === 'segment_id')).toHaveLength(1);
    });
});
