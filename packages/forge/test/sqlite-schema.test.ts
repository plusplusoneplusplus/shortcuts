import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { NativeDatabase as Database, type NativeDatabase } from '@plusplusoneplusplus/coc-native';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { initializeDatabase, checkpointWal, getSchemaVersion, SCHEMA_VERSION, MIN_SUPPORTED_SCHEMA_VERSION, UnsupportedSchemaVersionError } from '../src/sqlite-schema';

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
            'idx_processes_ws_activity',
            'idx_processes_ws_heads',
            'idx_processes_activity',
            'idx_processes_ws_unarchived_activity',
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
            expect(getSchemaVersion(db)).toBe(47);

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
            expect(getSchemaVersion(db)).toBe(47);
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

        it('reads a workspace chat page in activity order without sorting the workspace', () => {
            initializeDatabase(db);
            const insert = db.prepare(`INSERT INTO processes
                (id, workspace_id, status, start_time, last_event_at) VALUES (?, ?, ?, ?, ?)`);
            for (let i = 0; i < 40; i++) {
                const at = `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`;
                insert.run(`p-${i}`, i % 4 === 0 ? 'ws-2' : 'ws-1', i % 3 === 0 ? 'failed' : 'completed', at, at);
            }
            db.exec('ANALYZE');
            // The inner page query of the native processes.summaries read.
            const PAGE_SQL = 'SELECT * FROM processes WHERE workspace_id = ? ORDER BY last_event_at DESC LIMIT 5';
            expect(plan(PAGE_SQL)).toContain('USING INDEX idx_processes_ws_activity');
            expect(plan(PAGE_SQL)).not.toContain('TEMP B-TREE');
            expect(db.prepare(PAGE_SQL).all<{ id: string }>('ws-1').map(row => row.id))
                .toEqual(['p-39', 'p-38', 'p-37', 'p-35', 'p-34']);
        });

        it('reads and counts unarchived workspace chats without visiting archived rows', () => {
            initializeDatabase(db);
            const insert = db.prepare(`INSERT INTO processes
                (id, workspace_id, status, start_time, last_event_at, archived) VALUES (?, ?, ?, ?, ?, ?)`);
            for (let i = 0; i < 40; i++) {
                const at = `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`;
                // Most rows archived, as in a project after cleanup.
                insert.run(`p-${i}`, i % 4 === 0 ? 'ws-2' : 'ws-1', 'completed', at, at, i % 5 === 0 ? 0 : 1);
            }
            db.exec('ANALYZE');
            // The inner page and count queries of processes.summaries with archived=false.
            const PAGE_SQL = 'SELECT * FROM processes WHERE workspace_id = ? AND archived = 0 ORDER BY last_event_at DESC LIMIT 5';
            const COUNT_SQL = 'SELECT COUNT(*) AS cnt FROM processes WHERE workspace_id = ? AND archived = 0';
            expect(plan(PAGE_SQL)).toContain('USING INDEX idx_processes_ws_unarchived_activity');
            expect(plan(PAGE_SQL)).not.toContain('TEMP B-TREE');
            expect(plan(COUNT_SQL)).toContain('USING COVERING INDEX idx_processes_ws_unarchived_activity');
            expect(db.prepare(PAGE_SQL).all<{ id: string }>('ws-1').map(row => row.id)).toEqual(['p-35', 'p-30', 'p-25', 'p-15', 'p-10']);
            expect(db.prepare(COUNT_SQL).get<{ cnt: number }>('ws-1')?.cnt).toBe(6);
        });

        it('reads a page across all workspaces as rowids from the activity index', () => {
            initializeDatabase(db);
            const insert = db.prepare(`INSERT INTO processes
                (id, workspace_id, status, start_time, last_event_at) VALUES (?, ?, ?, ?, ?)`);
            for (let i = 0; i < 40; i++) {
                const at = `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`;
                insert.run(`p-${i}`, `ws-${i % 4}`, 'completed', at, at);
            }
            db.exec('ANALYZE');
            // The inner page query of the native GET /api/processes read.
            const PAGE_SQL = 'SELECT rowid FROM processes ORDER BY last_event_at DESC LIMIT 4';
            const detail = db.prepare(`EXPLAIN QUERY PLAN ${PAGE_SQL}`).all<{ detail: string }>().map(row => row.detail).join('\n');
            expect(detail).toContain('USING COVERING INDEX idx_processes_activity');
            expect(detail).not.toContain('TEMP B-TREE');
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
                expect(fileDb.pragma('journal_size_limit', { simple: true })).toBe(64 * 1024 * 1024);
                fileDb.pragma('synchronous = FULL');
                initializeDatabase(fileDb);
                expect(fileDb.pragma('synchronous', { simple: true })).toBe(1);
            } finally {
                fileDb.close();
                fs.rmSync(tmpDir, { recursive: true, force: true });
            }
        });
    });

    describe('checkpointWal', () => {
        let tmpDir: string;
        beforeEach(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-wal-test-')); });
        afterEach(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

        function fill(fileDb: NativeDatabase): void {
            fileDb.pragma('wal_autocheckpoint = 0');
            const insert = fileDb.prepare('INSERT INTO processes (id, workspace_id, status, start_time, result) VALUES (?, ?, ?, ?, ?)');
            for (let i = 0; i < 50; i++) insert.run(`p-${i}`, 'ws', 'completed', '2026-01-01', 'x'.repeat(8 * 1024));
        }

        it('copies the WAL back and truncates it to zero bytes', () => {
            const dbPath = path.join(tmpDir, 'test.db');
            const fileDb = new Database(dbPath);
            try {
                initializeDatabase(fileDb);
                fill(fileDb);
                expect(fs.statSync(`${dbPath}-wal`).size).toBeGreaterThan(400 * 1024);
                const result = checkpointWal(fileDb);
                // A completed TRUNCATE resets the WAL, so SQLite reports 0 frames left.
                expect(result).toEqual({ busy: false, log: 0, checkpointed: 0 });
                expect(fs.statSync(`${dbPath}-wal`).size).toBe(0);
            } finally {
                fileDb.close();
            }
        });

        it('reports busy without waiting while another connection holds a read transaction', () => {
            const dbPath = path.join(tmpDir, 'test.db');
            const fileDb = new Database(dbPath);
            const reader = new Database(dbPath);
            try {
                initializeDatabase(fileDb);
                fill(fileDb);
                reader.exec('BEGIN');
                reader.prepare('SELECT COUNT(*) AS n FROM processes').get();
                fileDb.prepare('UPDATE processes SET status = ? WHERE id = ?').run('failed', 'p-1');
                const result = checkpointWal(fileDb);
                expect(result.busy).toBe(true);
                expect(result.checkpointed).toBeLessThan(result.log);
                expect(fs.statSync(`${dbPath}-wal`).size).toBeGreaterThan(0);
                reader.exec('COMMIT');
                expect(checkpointWal(fileDb)).toMatchObject({ busy: false });
                expect(fs.statSync(`${dbPath}-wal`).size).toBe(0);
            } finally {
                reader.close();
                fileDb.close();
            }
        });

        it('reports -1 frames for a database that is not in WAL mode', () => {
            expect(checkpointWal(db)).toEqual({ busy: false, log: -1, checkpointed: -1 });
        });
    });

    it('getSchemaVersion returns SCHEMA_VERSION after initialization', () => {
        initializeDatabase(db);
        expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
        expect(SCHEMA_VERSION).toBe(47);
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

    describe('supported schema floor', () => {
        it('refuses a database older than MIN_SUPPORTED_SCHEMA_VERSION without changing it', () => {
            db.exec('CREATE TABLE processes (id TEXT PRIMARY KEY)');
            db.pragma(`user_version = ${MIN_SUPPORTED_SCHEMA_VERSION - 1}`);

            expect(() => initializeDatabase(db)).toThrow(UnsupportedSchemaVersionError);
            expect(() => initializeDatabase(db)).toThrow(/v3\.5\.59/);

            const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
            expect(tables.map(table => table.name)).toEqual(['processes']);
            expect(getSchemaVersion(db)).toBe(MIN_SUPPORTED_SCHEMA_VERSION - 1);
        });

        it('refuses an unversioned database that already has process tables', () => {
            db.exec('CREATE TABLE processes (id TEXT PRIMARY KEY)');

            expect(() => initializeDatabase(db)).toThrow(UnsupportedSchemaVersionError);
        });

        it('upgrades a database at the floor to the current schema', () => {
            initializeDatabase(db);
            // Roll the fresh database back to the V39 shape: no relay/mirror ledger, no turn_source.
            db.exec(`
                DROP TRIGGER history_turn_update;
                DROP TABLE sentinel_mirror_requests;
                DROP TABLE sentinel_mirror_deliveries;
                DROP TABLE sentinel_mirror_receipts;
                DROP TABLE sentinel_mirror_imports;
                DROP TRIGGER conversation_search_ai; DROP TRIGGER conversation_search_au;
                ALTER TABLE conversation_turns DROP COLUMN turn_source;
            `);
            db.pragma(`user_version = ${MIN_SUPPORTED_SCHEMA_VERSION}`);

            initializeDatabase(db);

            expect(getSchemaVersion(db)).toBe(SCHEMA_VERSION);
            const columns = db.prepare('PRAGMA table_info(conversation_turns)').all() as Array<{ name: string }>;
            expect(columns.some(column => column.name === 'turn_source')).toBe(true);
            const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'sentinel_mirror_%'").all() as Array<{ name: string }>;
            expect(tables.map(table => table.name)).toEqual(expect.arrayContaining([
                'sentinel_mirror_requests', 'sentinel_mirror_deliveries', 'sentinel_mirror_receipts', 'sentinel_mirror_imports',
            ]));
            const trigger = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'history_turn_update'").get();
            expect(trigger).toBeTruthy();
        });

        it('creates the process activity index on fresh databases', () => {
            initializeDatabase(db);
            const index = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_processes_ws_status_activity'").get();
            expect(index).toBeTruthy();
        });
    });
});
