import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteProcessStore } from '../src/sqlite-process-store';
import { SqliteTaskGroupStore, CHAT_FOLDER_GROUP_TYPE } from '@plusplusoneplusplus/coc-native';
import type { ProcessFilter, ProcessIndexEntry } from '../src/process-store';
import type { AIProcess } from '../src/ai/process-types';
import { computeReplyPreview } from '../src/utils/message-preview';

const stores: SqliteProcessStore[] = [];
const dirs: string[] = [];
afterEach(() => {
    for (const store of stores.splice(0)) store.close();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function fixture(): SqliteProcessStore {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac07-index-'));
    dirs.push(dir);
    const store = new SqliteProcessStore({ dbPath: path.join(dir, 'processes.db') });
    stores.push(store);
    return store;
}

type IndexRow = {
    id: string; workspace_id: string; status: string; type: string | null; start_time: string;
    end_time: string | null; prompt_preview: string | null; error: string | null;
    parent_process_id: string | null; title: string | null; custom_title: string | null;
    last_message_preview: string | null; last_event_at: string | null; pinned_at: string | null;
    archived: number; compaction_json: string | null; bot_control_json?: string | null; thread_resolution_json?: string | null; live_status?: string | null; last_reply_preview?: string | null; pending_ask_user_count?: number | null; open_decision_count?: number | null;
    usage_limit_retry_json?: string | null;
};
const summarySelect = `id, workspace_id, status, type, start_time, end_time, prompt_preview, error,
    parent_process_id, title, custom_title, last_message_preview, last_event_at, pinned_at, archived,
    COALESCE(json_array_length(json_extract(metadata, '$.__pendingAskUser')), 0) AS pending_ask_user_count,
    (SELECT COUNT(*) FROM json_each(metadata, '$.__decisions') d WHERE json_extract(d.value, '$.state') = 'open') AS open_decision_count,
    json_extract(metadata, '$.compaction') AS compaction_json,
    metadata -> '$.botControl' AS bot_control_json,
    json_extract(metadata, '$.threadResolution') AS thread_resolution_json,
    json_extract(metadata, '$.liveStatus.text') AS live_status,
    json_extract(metadata, '$.usageLimitRetry') AS usage_limit_retry_json,
    (SELECT substr(t.content, 1, 400) FROM conversation_turns t
     WHERE t.process_id = processes.id AND t.role = 'assistant' AND trim(COALESCE(t.content, '')) <> ''
     ORDER BY t.turn_index DESC LIMIT 1) AS last_reply_preview`;
const recentSelect = `id, workspace_id, status, type, start_time, end_time,
    prompt_preview, error, parent_process_id, title, custom_title, last_message_preview,
    last_event_at, pinned_at, archived, json_extract(metadata, '$.compaction') AS compaction_json`;
const bytes = (value: unknown) => JSON.stringify(value);

function originalEntry(row: IndexRow, summary: boolean): ProcessIndexEntry {
    const startMs = new Date(row.start_time).getTime();
    const endMs = row.end_time ? new Date(row.end_time).getTime() : undefined;
    const common: ProcessIndexEntry = {
        id: row.id,
        workspaceId: row.workspace_id,
        status: row.status,
        type: (row.type || 'clarification') as ProcessIndexEntry['type'],
        startTime: new Date(row.start_time).toISOString(),
        endTime: row.end_time ? new Date(row.end_time).toISOString() : undefined,
        promptPreview: row.prompt_preview ?? '',
        error: row.error ?? undefined,
        parentProcessId: row.parent_process_id ?? undefined,
        title: row.title ?? undefined,
        customTitle: row.custom_title ?? undefined,
        lastMessagePreview: row.last_message_preview ?? undefined,
        duration: endMs !== undefined ? endMs - startMs : undefined,
        lastEventAt: row.last_event_at ? new Date(row.last_event_at).toISOString() : undefined,
        activityAt: new Date(row.last_event_at ?? row.start_time).toISOString(),
        pinnedAt: row.pinned_at ?? undefined,
        archived: row.archived !== 0 || undefined,
    };
    if (summary) {
        const count = typeof row.pending_ask_user_count === 'number' ? row.pending_ask_user_count : 0;
        common.pendingAskUserCount = count > 0 ? count : undefined;
        if (typeof row.open_decision_count === 'number' && row.open_decision_count > 0) common.openDecisionCount = row.open_decision_count;
    }
    common.compaction = row.compaction_json ? JSON.parse(row.compaction_json) : undefined;
    if (summary) common.botControl = row.bot_control_json ? JSON.parse(row.bot_control_json) : undefined;
    if (summary && row.thread_resolution_json) common.resolution = JSON.parse(row.thread_resolution_json);
    // A finished chat whose last turn is a user message has no final answer to read: its preview is the latest reply's.
    const lastReplyPreview = summary ? computeReplyPreview(row.last_reply_preview) : undefined;
    if (lastReplyPreview) common.lastReplyPreview = lastReplyPreview;
    if (summary && row.live_status?.trim()) common.liveStatus = row.live_status.trim();
    if (summary && row.usage_limit_retry_json) {
        const retry = JSON.parse(row.usage_limit_retry_json);
        if (typeof retry.firesAt === 'string') {
            common.usageLimitRetry = { firesAt: retry.firesAt, ...(typeof retry.resetsAt === 'string' ? { resetsAt: retry.resetsAt } : {}) };
        }
    }
    return common;
}

function where(filter: ProcessFilter) {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filter.workspaceId !== undefined) { conditions.push('workspace_id = ?'); params.push(filter.workspaceId); }
    if (filter.parentProcessId !== undefined) { conditions.push('parent_process_id = ?'); params.push(filter.parentProcessId); }
    if (filter.status !== undefined) {
        if (Array.isArray(filter.status)) {
            conditions.push(`status IN (${filter.status.map(() => '?').join(', ')})`);
            params.push(...filter.status);
        } else {
            conditions.push('status = ?');
            params.push(filter.status);
        }
    }
    if (filter.type !== undefined) { conditions.push('type = ?'); params.push(filter.type); }
    if (filter.since !== undefined) { conditions.push('last_event_at >= ?'); params.push(filter.since.toISOString()); }
    if (filter.until !== undefined) { conditions.push('last_event_at < ?'); params.push(filter.until.toISOString()); }
    return { clause: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '', params };
}

function originalSummaries(store: SqliteProcessStore, filter: ProcessFilter) {
    const { clause, params } = where(filter);
    const db = store.getDatabase();
    const total = (db.prepare(`SELECT COUNT(*) AS cnt FROM processes ${clause}`).get(...params) as { cnt: number }).cnt;
    const rows = db.prepare(`SELECT ${summarySelect} FROM processes ${clause} ORDER BY last_event_at DESC
        ${filter.limit !== undefined ? 'LIMIT ?' : ''} ${filter.offset !== undefined ? 'OFFSET ?' : ''}`)
        .all(...params, ...filter.limit !== undefined ? [filter.limit] : [], ...filter.offset !== undefined ? [filter.offset] : []) as IndexRow[];
    const entries = rows.map(row => originalEntry(row, true));
    for (const entry of entries) {
        const links = db.prepare(`SELECT m.group_id FROM task_group_members m
            JOIN task_groups g ON g.workspace_id = m.workspace_id AND g.group_id = m.group_id
            WHERE g.type = ? AND m.process_id = ? ORDER BY m.linked_at ASC, m.id ASC`)
            .all(CHAT_FOLDER_GROUP_TYPE, entry.id) as Array<{ group_id: string }>;
        if (links.length) entry.folderId = links[links.length - 1].group_id;
    }
    return { entries, total, rows };
}

type RecentOptions = Parameters<SqliteProcessStore['listRecentProcesses']>[0];
function originalRecent(store: SqliteProcessStore, options: RecentOptions) {
    const conditions = ['archived = 0'];
    const params: unknown[] = [];
    if (options.workspaceId) { conditions.push('workspace_id = ?'); params.push(options.workspaceId); }
    if (options.excludeProcessId) { conditions.push('id != ?'); params.push(options.excludeProcessId); }
    if (options.since) { conditions.push('last_event_at >= ?'); params.push(options.since.toISOString()); }
    if (options.until) { conditions.push('last_event_at < ?'); params.push(options.until.toISOString()); }
    const limit = Math.min(Math.max(1, options.limit ?? 10), 100);
    const offset = Math.max(0, options.offset ?? 0);
    const rows = store.getDatabase().prepare(`SELECT ${recentSelect} FROM processes
        WHERE ${conditions.join(' AND ')} ORDER BY last_event_at DESC LIMIT ? OFFSET ?`)
        .all(...params, limit, offset) as IndexRow[];
    return { entries: rows.map(row => originalEntry(row, false)), rows };
}

function compareRows(native: Array<Record<string, unknown>>, original: IndexRow[]) {
    const sorted = (rows: Array<Record<string, unknown>>) =>
        bytes(rows.map(row => Object.fromEntries(Object.entries(row).sort(([a], [b]) => a.localeCompare(b)))));
    expect(sorted(native)).toBe(sorted(original));
}

describe('AC-07 typed summary/recent reads versus original SQL', () => {
    it('preserves byte-identical entries, counts, filters, paging and folder stamps', async () => {
        const store = fixture();
        const db = store.getDatabase();
        for (const [id, workspaceId, status, startTime] of [
            ['one', 'ws-a', 'completed', '2026-01-01T00:00:00Z'],
            ['two', 'ws-a', 'running', '2026-02-01T00:00:00Z'],
            ['three', 'ws-b', 'completed', '2026-03-01T00:00:00Z'],
        ] as const) {
            const process: AIProcess = {
                id, status, type: 'chat', promptPreview: id, startTime: new Date(startTime),
                metadata: { workspaceId, type: 'chat' },
            };
            await store.addProcess(process);
        }
        await store.updateProcess('one', { customTitle: 'A title', pinnedAt: '2026-04-01T00:00:00Z' });
        await store.updateProcess('two', { pendingAskUser: [{ id: 'ask' }] } as Partial<AIProcess>);
        db.prepare(`UPDATE processes SET metadata = json_set(metadata, '$.compaction', json(?)) WHERE id = ?`)
            .run('{"count":2}', 'one');
        db.prepare(`UPDATE processes SET metadata = json_set(metadata, '$.botControl', json(?)) WHERE id = ?`)
            .run('{"state":"active","source":"teams","controllerKey":"teams-bridge","controllerLabel":"Teams bridge"}', 'one');
        db.prepare(`UPDATE processes SET metadata = json_set(metadata, '$.threadResolution', json(?)) WHERE id = ?`)
            .run('{"resolved":true,"at":"2026-03-02T00:00:00.000Z"}', 'three');
        db.prepare(`UPDATE processes SET metadata = json_set(metadata, '$.liveStatus', json(?)) WHERE id = ?`)
            .run('{"text":" Running tests ","at":"2026-03-02T00:00:00.000Z"}', 'two');
        const retry = { firesAt: '2026-12-21T09:07:00.000Z', resetsAt: '2026-12-21T09:06:00.000Z' };
        db.prepare(`UPDATE processes SET metadata = json_set(metadata, '$.usageLimitRetry', json(?)) WHERE id = ?`)
            .run(JSON.stringify({ ...retry, provider: 'codex', wakeupId: 'usage-retry_test' }), 'two');
        db.prepare(`UPDATE processes SET metadata = json_set(metadata, '$.usageLimitRetry', json(?)) WHERE id = ?`)
            .run(JSON.stringify({ firesAt: retry.firesAt }), 'three');
        // Status line: the latest assistant reply with text, skipping a later empty one and user turns.
        const turn = (role: 'user' | 'assistant', content: string, turnIndex: number) =>
            store.appendConversationTurn('one', () => ({ role, content, turnIndex, timestamp: new Date('2026-01-02T00:00:00Z') }));
        await turn('user', 'Fix the build', 0);
        await turn('assistant', 'Looking at `build.ts`', 1);
        await turn('assistant', '## Done\n\nThe **build** passes now. ' + 'x'.repeat(500), 2);
        await turn('assistant', '   ', 3);
        await turn('user', 'thanks', 4);
        const groups = new SqliteTaskGroupStore(db);
        const timestamp = '2026-01-01T00:00:00Z';
        groups.upsertGroup({ groupId: 'folder', workspaceId: 'ws-a', type: CHAT_FOLDER_GROUP_TYPE,
            title: 'Filed', status: 'draft', createdAt: timestamp, updatedAt: timestamp });
        groups.upsertGroup({ groupId: 'folder-later', workspaceId: 'ws-a', type: CHAT_FOLDER_GROUP_TYPE,
            title: 'Moved', status: 'draft', createdAt: timestamp, updatedAt: timestamp });
        groups.linkChild('ws-a', 'folder', { role: 'member', processId: 'one', linkedAt: timestamp });
        groups.linkChild('ws-a', 'folder-later', { role: 'member', processId: 'one', linkedAt: timestamp });
        const filters: ProcessFilter[] = [
            {}, { workspaceId: 'ws-a' }, { parentProcessId: 'missing' }, { status: [] },
            { status: ['completed', 'running'], type: 'chat' },
            { since: new Date('2026-02-01Z'), until: new Date('2026-04-01Z') },
            { limit: 1, offset: 1 }, { workspaceId: 'ws-a', limit: 1, offset: 1 },
        ];
        for (const filter of filters) {
            const oracle = originalSummaries(store, filter);
            expect(bytes(await store.getProcessSummaries(filter))).toBe(bytes({ entries: oracle.entries, total: oracle.total }));
            const native = await db.getProcessSummaries({
                workspaceId: filter.workspaceId, parentProcessId: filter.parentProcessId,
                statuses: filter.status === undefined ? undefined : Array.isArray(filter.status) ? filter.status : [filter.status],
                processType: filter.type, since: filter.since?.toISOString(), until: filter.until?.toISOString(),
                limit: filter.limit, offset: filter.offset,
            });
            expect(native.total).toBe(oracle.total);
            expect(native.rows.map(row => row.folder_id)).toEqual(
                oracle.entries.map(entry => entry.folderId ?? null));
            compareRows(native.rows.map(({ folder_id: _folderId, ...row }) => row), oracle.rows);
        }
        const options: RecentOptions[] = [
            {}, { workspaceId: 'ws-a' }, { excludeProcessId: 'one' },
            { since: new Date('2026-02-01Z'), until: new Date('2026-04-01Z') },
            { limit: 1, offset: 1 }, { limit: 0, offset: -4 }, { limit: 999 },
        ];
        for (const option of options) {
            const oracle = originalRecent(store, option);
            expect(bytes(await store.listRecentProcesses(option))).toBe(bytes(oracle.entries));
            compareRows(await db.listRecentProcesses({
                workspaceId: option.workspaceId, excludeProcessId: option.excludeProcessId,
                since: option.since?.toISOString(), until: option.until?.toISOString(),
                limit: option.limit, offset: option.offset,
            }), oracle.rows);
        }
        expect(originalSummaries(store, { workspaceId: 'ws-a' }).entries.find(entry => entry.id === 'one')?.folderId).toBe('folder-later');
        const one = (await store.getProcessSummaries({ workspaceId: 'ws-a' })).entries.find(entry => entry.id === 'one');
        expect(one?.lastReplyPreview).toMatch(/^The build passes now\. x+$/);
        expect(one?.lastReplyPreview).toHaveLength(200);
        expect((await store.getProcessSummaries({ workspaceId: 'ws-b' })).entries[0].lastReplyPreview).toBeUndefined();
        const all = (await store.getProcessSummaries()).entries;
        expect(all.find(entry => entry.id === 'two')?.liveStatus).toBe('Running tests');
        expect(all.find(entry => entry.id === 'one')?.liveStatus).toBeUndefined();
        expect(all.find(entry => entry.id === 'two')?.usageLimitRetry).toEqual(retry);
        expect(all.find(entry => entry.id === 'three')?.usageLimitRetry).toEqual({ firesAt: retry.firesAt });
        expect(all.find(entry => entry.id === 'one')?.usageLimitRetry).toBeUndefined();
    });

    it("shows a finished chat's final answer after its last tool call, not its opening narration", async () => {
        const store = fixture();
        const at = new Date('2026-01-02T00:00:00Z');
        for (const [id, status] of [['done', 'completed'], ['busy', 'running']] as const) {
            await store.addProcess({ id, status, type: 'chat', promptPreview: id, startTime: new Date('2026-01-01T00:00:00Z'), metadata: { workspaceId: 'ws-f', type: 'chat' } });
            await store.appendConversationTurn(id, () => ({ role: 'user', content: 'Audit refactoring plans', turnIndex: 0, timestamp: at }));
            const narration = "I'll first inventory existing refactoring plans, then check each against main.";
            const answer = '## Outcome\n\n**Two of five plans are stale.** See https://github.com/o/r/pull/1';
            const tool = (type: 'tool-start' | 'tool-complete') => ({ type, timestamp: at, toolCall: { id: 't1', name: 'Bash', status: 'completed' as const, startTime: at, args: {} } });
            await store.appendConversationTurn(id, () => ({
                role: 'assistant', content: narration + answer, turnIndex: 1, timestamp: at,
                timeline: [{ type: 'content', timestamp: at, content: narration }, tool('tool-start'), tool('tool-complete'), { type: 'content', timestamp: at, content: answer }],
            }));
        }
        const entries = (await store.getProcessSummaries({ workspaceId: 'ws-f' })).entries;
        expect(entries.find(e => e.id === 'done')?.lastReplyPreview).toBe('Two of five plans are stale. See');
        // A running chat shows its newest note, not the start of its reply.
        expect(entries.find(e => e.id === 'busy')?.lastReplyPreview).toBe('Two of five plans are stale. See');
    });

    it('reads each finished chat history once across listings of more than 2,000 finished chats', async () => {
        const store = fixture();
        const count = 2_100;
        for (let i = 0; i < count; i++) {
            await store.addProcess({ id: `f${i}`, status: 'completed', type: 'chat', promptPreview: `chat ${i}`, startTime: new Date('2026-01-01T00:00:00Z'), metadata: { workspaceId: 'ws-many', type: 'chat' } });
            await store.appendConversationTurn(`f${i}`, () => ({ role: 'assistant', content: `answer ${i}`, turnIndex: 0, timestamp: new Date('2026-01-01T00:01:00Z') }));
        }
        const native = (store as unknown as { native: { getProcessHistory: (...args: unknown[]) => unknown; getProcessHistoryAsync: (...args: unknown[]) => Promise<unknown> } }).native;
        const original = native.getProcessHistoryAsync.bind(native);
        let reads = 0;
        let syncReads = 0;
        native.getProcessHistoryAsync = (...args: unknown[]) => { reads++; return original(...args); };
        const originalSync = native.getProcessHistory.bind(native);
        native.getProcessHistory = (...args: unknown[]) => { syncReads++; return originalSync(...args); };
        const first = await store.getProcessSummaries({ workspaceId: 'ws-many', limit: count });
        expect(first.entries).toHaveLength(count);
        expect(first.entries.find(e => e.id === 'f7')?.lastReplyPreview).toBe('answer 7');
        expect(reads).toBe(count);
        // Cold previews are read on the native read pool, never on the main thread.
        expect(syncReads).toBe(0);
        reads = 0;
        await store.getProcessSummaries({ workspaceId: 'ws-many', limit: count });
        expect(reads).toBe(0);
    });

    it('rejects unsupported schema versions for both new reads', async () => {
        const store = fixture();
        store.getDatabase().pragma('user_version = 999');
        await expect(store.getDatabase().getProcessSummaries()).rejects.toThrow('unsupported process database user_version: 999');
        await expect(store.getDatabase().listRecentProcesses()).rejects.toThrow('unsupported process database user_version: 999');
    });
});
