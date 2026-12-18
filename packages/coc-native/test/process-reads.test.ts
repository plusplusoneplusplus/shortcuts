import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadNativeSqlite, NativeDatabase } from '../src/sqlite';

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('pooled native process reads', () => {
    it('exposes typed asynchronous turn and process reads with filters and version guards', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac07-native-reads-'));
        dirs.push(dir);
        const db = new NativeDatabase(path.join(dir, 'processes.db'));
        try {
            db.exec(`
                PRAGMA journal_mode=WAL; PRAGMA user_version=38;
                CREATE TABLE process_results (process_id TEXT PRIMARY KEY, result TEXT, structured_result TEXT);
                CREATE TABLE processes (
                    id TEXT, workspace_id TEXT, parent_process_id TEXT, status TEXT,
                    type TEXT, start_time TEXT, last_event_at TEXT
                );
                CREATE TABLE conversation_turns (
                    id INTEGER, process_id TEXT, turn_index INTEGER, content TEXT
                );
                INSERT INTO processes VALUES ('one', 'ws-a', NULL, 'completed', 'chat', '2026-01-01', '2026-01-02');
                INSERT INTO conversation_turns VALUES (1, 'one', 1, 'later'), (2, 'one', 0, 'first');
            `);
            const pending = db.getConversationTurns('one');
            expect(pending).toBeInstanceOf(Promise);
            expect((await pending).map(row => row.content)).toEqual(['first', 'later']);
            expect(await db.getConversationTurns('missing')).toEqual([]);
            const raw = new (loadNativeSqlite().NativeDatabaseHandle)(path.join(dir, 'processes.db'));
            try {
                expect(JSON.parse(await raw.getConversationTurnsJson('one'))).toEqual(
                    await raw.getConversationTurns('one'),
                );
            } finally {
                raw.close();
            }
            const processes = db.getAllProcesses({ workspaceId: 'ws-a', statuses: ['completed'] });
            expect(processes).toBeInstanceOf(Promise);
            expect(await processes).toEqual([{
                process: {
                    id: 'one', workspace_id: 'ws-a', parent_process_id: null,
                    status: 'completed', type: 'chat', start_time: '2026-01-01',
                    last_event_at: '2026-01-02', result: null, structured_result: null,
                },
                turns: [
                    { id: 2, process_id: 'one', turn_index: 0, content: 'first' },
                    { id: 1, process_id: 'one', turn_index: 1, content: 'later' },
                ],
            }]);
            expect(await db.getAllProcesses({ statuses: [] })).toEqual([]);
            db.exec("UPDATE conversation_turns SET content = X'00FF' WHERE turn_index = 0");
            db.prepare('UPDATE conversation_turns SET id = ? WHERE turn_index = 1').run(Infinity);
            const encodedTurns = await db.getConversationTurns('one');
            expect(encodedTurns[0].content).toEqual(Buffer.from([0, 255]));
            expect(encodedTurns[1].id).toBe(Infinity);
            db.pragma('user_version = 99');
            await expect(db.getConversationTurns('one')).rejects.toThrow('unsupported process database user_version: 99');
            await expect(db.getAllProcesses()).rejects.toThrow('unsupported process database user_version: 99');
        } finally {
            db.close();
        }
    });

    it('returns summary counts, recent rows, and rejects unsupported schema on both paths', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac07-native-index-'));
        dirs.push(dir);
        const db = new NativeDatabase(path.join(dir, 'processes.db'));
        try {
            db.exec(`
                PRAGMA journal_mode=WAL; PRAGMA user_version=38;
                CREATE TABLE process_results (process_id TEXT PRIMARY KEY, result TEXT, structured_result TEXT);
                CREATE TABLE processes (
                    id TEXT, workspace_id TEXT, parent_process_id TEXT, status TEXT, type TEXT,
                    start_time TEXT, end_time TEXT, prompt_preview TEXT, error TEXT,
                    title TEXT, custom_title TEXT, last_message_preview TEXT, last_event_at TEXT,
                    pinned_at TEXT, archived INTEGER, metadata TEXT
                );
                CREATE TABLE conversation_turns (process_id TEXT, turn_index INTEGER, role TEXT, content TEXT);
                INSERT INTO conversation_turns VALUES
                    ('one', 0, 'user', 'question'), ('one', 1, 'assistant', 'Fixed the build'),
                    ('one', 2, 'assistant', ''), ('one', 3, 'user', 'thanks');
                CREATE TABLE task_groups (workspace_id TEXT, group_id TEXT, type TEXT);
                CREATE TABLE task_group_members (
                    id INTEGER PRIMARY KEY, workspace_id TEXT, group_id TEXT, process_id TEXT, linked_at TEXT
                );
                INSERT INTO task_groups VALUES ('ws-a', 'folder', 'chat-folder');
                INSERT INTO task_group_members VALUES (1, 'ws-a', 'folder', 'one', '2026-01-01');
                INSERT INTO processes VALUES (
                    'one', 'ws-a', NULL, 'completed', 'chat',
                    '2026-01-01', NULL, 'prompt', NULL, NULL, NULL, NULL, '2026-01-02',
                    NULL, 0, '{"__pendingAskUser":[{"id":"ask","detached":true},{"id":"stale"}],"compaction":{"count":2}}'
                );
                INSERT INTO processes VALUES (
                    'two', 'ws-b', NULL, 'running', 'chat',
                    '2026-02-01', NULL, 'prompt', NULL, NULL, NULL, NULL, '2026-02-02',
                    NULL, 1, NULL
                );
            `);
            const pending = db.getProcessSummaries({ workspaceId: 'ws-a' });
            expect(pending).toBeInstanceOf(Promise);
            const page = await pending;
            expect(page.total).toBe(1);
            expect(page.rows[0]).toMatchObject({
                id: 'one', pending_ask_user_count: 1, compaction_json: '{"count":2}', folder_id: 'folder',
            });
            const control = { state: 'active', source: 'teams', controllerKey: 'teams-bridge', controllerLabel: 'Teams bridge' };
            db.prepare("UPDATE processes SET metadata = json_set(metadata, '$.botControl', json(?)) WHERE id = 'one'")
                .run(JSON.stringify(control));
            expect((await db.getProcessSummaries({ workspaceId: 'ws-a' })).rows[0].bot_control_json)
                .toBe(JSON.stringify(control));
            expect((await db.getProcessSummaries({ workspaceId: 'ws-b' })).rows[0].bot_control_json).toBeNull();
            expect((await db.getProcessSummaries({ workspaceId: 'ws-b' })).rows[0].folder_id).toBeNull();
            expect((await db.getProcessSummaries({ workspaceId: 'ws-a' })).rows[0].last_reply_preview).toBe('Fixed the build');
            expect((await db.getProcessSummaries({ workspaceId: 'ws-b' })).rows[0].last_reply_preview).toBeNull();
            expect((await db.getProcessSummaries({ workspaceId: 'ws-a' })).rows[0].thread_resolution_json).toBeNull();
            db.prepare("UPDATE processes SET metadata = json_set(metadata, '$.threadResolution', json(?)) WHERE id = 'one'")
                .run('{"resolved":true,"at":"2026-02-03T00:00:00.000Z"}');
            expect(JSON.parse((await db.getProcessSummaries({ workspaceId: 'ws-a' })).rows[0].thread_resolution_json as string))
                .toEqual({ resolved: true, at: '2026-02-03T00:00:00.000Z' });
            const raw = new (loadNativeSqlite().NativeDatabaseHandle)(path.join(dir, 'processes.db'));
            try {
                const filter = { workspaceId: 'ws-a' };
                expect(JSON.parse(await raw.getProcessSummariesJson(filter))).toEqual(
                    await raw.getProcessSummaries(filter),
                );
                db.exec("UPDATE processes SET prompt_preview = X'00FF' WHERE id = 'one'");
                const blobPage = await db.getProcessSummaries(filter);
                expect(blobPage.rows[0].prompt_preview).toEqual(Buffer.from([0, 255]));
                expect(blobPage).toEqual(await raw.getProcessSummaries(filter));
                expect(await db.listRecentProcesses(filter)).toEqual(
                    await raw.listRecentProcesses(filter),
                );
                expect((await db.listRecentProcesses(filter))[0].prompt_preview).toEqual(
                    Buffer.from([0, 255]),
                );
                expect(await db.getProcessSummaries({ statuses: [] })).toEqual({ total: 0, rows: [] });
            } finally {
                raw.close();
            }
            expect((await db.getProcessSummaries({ limit: 1 })).total).toBe(2);
            expect((await db.listRecentProcesses()).map(row => row.id)).toEqual(['one']);
            expect((await db.listRecentProcesses({ limit: 0, excludeProcessId: 'one' }))).toEqual([]);
            for (const value of ['invalid', 42, null, []]) {
                db.prepare("UPDATE processes SET metadata = json_set(metadata, '$.botControl', json(?)) WHERE id = 'one'")
                    .run(JSON.stringify(value));
                expect((await db.getProcessSummaries({ workspaceId: 'ws-a' })).rows[0].bot_control_json)
                    .toBe(JSON.stringify(value));
            }
            db.exec("UPDATE processes SET metadata = json_remove(metadata, '$.botControl') WHERE id = 'one'");
            expect((await db.getProcessSummaries({ workspaceId: 'ws-a' })).rows[0].bot_control_json).toBeNull();
            db.exec(`INSERT INTO processes (id, workspace_id, status, type, start_time, last_event_at)
                VALUES (NULL, 'ws-c', 'running', 'chat', '2026-03-01', '2026-03-02')`);
            expect(await db.getProcessSummaries({ workspaceId: 'ws-c' })).toMatchObject({
                total: 1, rows: [{ id: null }],
            });
            db.pragma('user_version = 999');
            await expect(db.getProcessSummaries()).rejects.toThrow('unsupported process database user_version: 999');
            await expect(db.listRecentProcesses()).rejects.toThrow('unsupported process database user_version: 999');
        } finally {
            db.close();
        }
    });
});
