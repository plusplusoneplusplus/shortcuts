import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NativeProcessStore } from '../src/process-store';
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

    it('lists chats and recent chats, and rejects an unsupported schema', async () => {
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
                CREATE TABLE conversation_turns (process_id TEXT, turn_index INTEGER, role TEXT, content TEXT,
                    deleted_at TEXT);
                INSERT INTO conversation_turns VALUES
                    ('one', 0, 'user', 'question', NULL), ('one', 1, 'assistant', 'Fixed the build', NULL),
                    ('one', 2, 'assistant', '', NULL), ('one', 3, 'user', 'thanks', NULL),
                    ('one', 4, 'assistant', 'deleted', '2026-01-02');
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
            const store = new NativeProcessStore(db);
            const list = (filter: object) => store.getProcessSummaries(filter, { two: '2026-02-03T00:00:00.000Z' });
            const pending = list({ workspaceId: 'ws-a' });
            expect(pending).toBeInstanceOf(Promise);
            expect(await pending).toEqual({
                total: 1,
                entries: [{
                    id: 'one', workspaceId: 'ws-a', status: 'completed', type: 'chat', startTime: '2026-01-01T00:00:00.000Z', promptPreview: 'prompt',
                    lastEventAt: '2026-01-02T00:00:00.000Z', activityAt: '2026-01-02T00:00:00.000Z', pendingAskUserCount: 1,
                    compaction: { count: 2 }, lastReplyPreview: 'Fixed the build', folderId: 'folder',
                }],
            });
            const [two] = (await list({ workspaceId: 'ws-b' })).entries;
            expect(two).toMatchObject({ archived: true, lastOutputAt: '2026-02-03T00:00:00.000Z' });
            for (const absent of ['botControl', 'folderId', 'lastReplyPreview', 'resolution']) expect(two).not.toHaveProperty(absent);
            db.prepare("UPDATE processes SET metadata = json_set(metadata, '$.threadResolution', json(?)) WHERE id = 'one'")
                .run('{"resolved":true,"at":"2026-02-03T00:00:00.000Z"}');
            expect((await list({ workspaceId: 'ws-a' })).entries[0].resolution).toEqual({ resolved: true, at: '2026-02-03T00:00:00.000Z' });
            const control = { state: 'active', source: 'teams', controllerKey: 'teams-bridge', controllerLabel: 'Teams bridge' };
            for (const value of [control, 'invalid', 42, null, []]) {
                db.prepare("UPDATE processes SET metadata = json_set(metadata, '$.botControl', json(?)) WHERE id = 'one'")
                    .run(JSON.stringify(value));
                expect((await list({ workspaceId: 'ws-a' })).entries[0].botControl).toEqual(value);
            }
            expect(await list({ statuses: [] })).toEqual({ total: 0, entries: [] });
            expect((await list({ limit: 1 })).total).toBe(2);
            expect((await store.listRecentProcesses({})).map(entry => entry.id)).toEqual(['one']);
            expect(await store.listRecentProcesses({ limit: 0, excludeProcessId: 'one' })).toEqual([]);
            db.pragma('user_version = 999');
            await expect(list({})).rejects.toThrow('unsupported process database user_version: 999');
            await expect(store.listRecentProcesses({})).rejects.toThrow('unsupported process database user_version: 999');
        } finally {
            db.close();
        }
    });
});
