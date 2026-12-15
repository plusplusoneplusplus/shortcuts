import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteProcessStore } from '../src/sqlite-process-store';

describe('SqliteProcessStore archived filters', () => {
    let dir: string;
    let store: SqliteProcessStore;

    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archived-filter-'));
        store = new SqliteProcessStore({ dbPath: path.join(dir, 'processes.db') });
        for (const [id, workspaceId, day] of [['live-1', 'ws-a', 1], ['old-1', 'ws-a', 2], ['live-2', 'ws-a', 3], ['other', 'ws-b', 4]] as const) {
            await store.addProcess({
                id, type: 'chat', status: 'completed', promptPreview: id,
                startTime: new Date(`2026-01-0${day}T00:00:00Z`),
                metadata: { type: 'chat', workspaceId },
            });
            await store.appendConversationTurn(id, index => ({
                turnIndex: index, role: 'assistant', content: `needle ${id}`,
                timestamp: new Date(`2026-01-0${day}T00:00:00Z`), timeline: [],
            }));
        }
        // Appending stamps last_event_at from the real clock, which can tie on a fast machine.
        store.getDatabase().exec(`UPDATE processes SET last_event_at = '2026-01-0' || CASE id
            WHEN 'live-1' THEN '1' WHEN 'old-1' THEN '2' WHEN 'live-2' THEN '3' ELSE '4' END || 'T00:00:00.000Z'`);
        store.archiveProcesses(['old-1']);
    });

    afterEach(() => {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('filters summaries, counts and process reads by archived state', async () => {
        const ids = async (archived?: boolean) => (await store.getProcessSummaries({ workspaceId: 'ws-a', archived })).entries.map(e => e.id);
        expect(await ids()).toEqual(['live-2', 'old-1', 'live-1']);
        expect(await ids(false)).toEqual(['live-2', 'live-1']);
        expect(await ids(true)).toEqual(['old-1']);
        expect((await store.getProcessSummaries({ workspaceId: 'ws-a', archived: false, limit: 0 })).total).toBe(2);
        expect(await store.getProcessCount({ workspaceId: 'ws-a', archived: true })).toBe(1);
        expect((await store.getAllProcesses({ workspaceId: 'ws-a', archived: false })).map(p => p.id).sort()).toEqual(['live-1', 'live-2']);
    });

    it('keeps archived chats out of search and recent lists unless asked for', async () => {
        const hits = async (includeArchived?: boolean) =>
            (await store.searchConversations('needle', { workspaceId: 'ws-a', includeArchived })).results.map(r => r.processId).sort();
        expect(await hits()).toEqual(['live-1', 'live-2']);
        expect(await hits(true)).toEqual(['live-1', 'live-2', 'old-1']);

        const recent = async (includeArchived?: boolean) =>
            (await store.listRecentProcesses({ workspaceId: 'ws-a', limit: 10, includeArchived })).map(e => e.id);
        expect(await recent()).toEqual(['live-2', 'live-1']);
        expect(await recent(true)).toEqual(['live-2', 'old-1', 'live-1']);
    });
});
