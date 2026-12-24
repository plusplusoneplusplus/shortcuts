import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteProcessStore } from '../src/sqlite-process-store';
import type { SearchFilter, ConversationSearchResult } from '../src/process-store';

const dirs: string[] = [];
const stores: SqliteProcessStore[] = [];

afterEach(() => {
    for (const store of stores.splice(0)) store.close();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function createStore(): SqliteProcessStore {
    const dir = fs.mkdtempSync(path.join(process.cwd(), '.ac07-search-'));
    dirs.push(dir);
    const store = new SqliteProcessStore({ dbPath: path.join(dir, 'processes.db') });
    stores.push(store);
    return store;
}

// The SQL oracle receives the expected literal FTS expression explicitly.
function sqlOracle(store: SqliteProcessStore, sanitized: string, filter: SearchFilter = {}) {
    const empty = { results: [] as ConversationSearchResult[], total: 0 };
    if (!sanitized) return empty;
    const params: unknown[] = [sanitized];
    const conditions = ['conversation_search MATCH ?', 'p.archived = 0'];
    if (filter.workspaceId) { conditions.push('p.workspace_id = ?'); params.push(filter.workspaceId); }
    if (filter.status) {
        const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
        conditions.push(`p.status IN (${statuses.map(() => '?').join(', ')})`);
        params.push(...statuses);
    }
    if (filter.type) { conditions.push('p.type = ?'); params.push(filter.type); }
    if (filter.since) { conditions.push('p.last_event_at >= ?'); params.push(filter.since.toISOString()); }
    if (filter.until) { conditions.push('p.last_event_at < ?'); params.push(filter.until.toISOString()); }
    const from = `FROM conversation_search cs JOIN conversation_turns ct ON ct.id = cs.rowid
        JOIN processes p ON ct.process_id = p.id WHERE ${conditions.join(' AND ')}`;
    const total = (store.getDatabase().prepare(`SELECT COUNT(*) AS cnt ${from}`).get(...params) as { cnt: number }).cnt;
    if (!total) return empty;
    const rows = store.getDatabase().prepare(`SELECT ct.process_id, ct.turn_index, ct.role,
        snippet(conversation_search, 0, '<mark>', '</mark>', '…', 48) AS snippet,
        cs.rank, p.title AS process_title, p.prompt_preview, p.status AS process_status,
        p.type AS process_type, p.workspace_id, p.start_time, ct.timestamp
        ${from} ORDER BY cs.rank LIMIT ? OFFSET ?`
    ).all(...params, filter.limit ?? 50, filter.offset ?? 0) as Array<{
        process_id: string; turn_index: number; role: string; snippet: string; rank: number;
        process_title: string | null; prompt_preview: string | null; process_status: string;
        process_type: string; workspace_id: string; start_time: string; timestamp: string;
    }>;
    return {
        results: rows.map(row => ({
            processId: row.process_id,
            turnIndex: row.turn_index,
            role: row.role,
            snippet: row.snippet,
            rank: row.rank,
            processTitle: row.process_title ?? undefined,
            promptPreview: row.prompt_preview ?? '',
            processStatus: row.process_status,
            processType: row.process_type,
            workspaceId: row.workspace_id,
            startTime: row.start_time,
            timestamp: row.timestamp,
        })),
        total,
    };
}

describe('AC-07 native FTS search parity', () => {
    it('matches SQL bytes across literal queries, BM25, snippets, paging and filters', async () => {
        const store = createStore();
        const long = Array.from({ length: 90 }, (_, i) => i === 60 ? 'typescript' : `word${i}`).join(' ');
        for (const [id, workspace, status, content] of [
            ['one', 'ws-a', 'completed', 'typescript typescript typescript ' + long],
            ['two', 'ws-a', 'running', 'typescript rust'],
            ['four', 'ws-b', 'completed', 'typescript archived'],
        ] as const) {
            await store.addProcess({
                id, type: 'chat', status, promptPreview: id, startTime: new Date('2026-01-01T00:00:00Z'),
                metadata: { type: 'chat', workspaceId: workspace },
            });
            await store.appendConversationTurn(id, index => ({
                turnIndex: index, role: 'assistant', content,
                timestamp: new Date('2026-01-02T00:00:00Z'), timeline: [],
            }));
        }
        store.getDatabase().prepare('UPDATE processes SET archived = 1 WHERE id = ?').run('four');
        const cases: Array<[string, string, SearchFilter]> = [
            ['typescript', '"typescript"', {}],
            ['"typescript*" (rust)^:', '"typescript*" "(rust)^:"', {}],
            ['\uFEFFtypescript\u00A0\u2028rust\uFEFF', '"typescript" "rust"', {}],
            ['typescript', '"typescript"', { workspaceId: 'ws-a', status: ['completed'], type: 'chat' }],
            ['typescript', '"typescript"', { limit: 1, offset: 1 }],
            ['typescript', '"typescript"', { since: new Date('2020-01-01Z'), until: new Date('2030-01-01Z') }],
            ['   ', '', {}],
        ];
        for (const [query, expression, filter] of cases) {
            expect(JSON.stringify(await store.searchConversations(query, filter)))
                .toBe(JSON.stringify(sqlOracle(store, expression, filter)));
        }
        expect((await store.searchConversations('\uFEFFtypescript\u00A0\u2028rust\uFEFF'))
            .results.map(hit => hit.processId)).toEqual(['two']);
        const page = await store.searchConversations('typescript');
        expect(page.total).toBe(2);
        expect(page.results.map(result => result.processId).sort()).toEqual(['one', 'two']);
        expect(page.results[0].snippet).toContain('<mark>typescript</mark>');
        expect(page.results.find(result => result.processId === 'one')!.snippet).toContain('…');
        expect(page.results[0].rank).toBeLessThan(page.results[1].rank);
    });

    it('excludes interrupted turns as a deliberate change from original SQL', async () => {
        const store = createStore();
        await store.addProcess({
            id: 'one', type: 'chat', status: 'completed', promptPreview: 'search',
            startTime: new Date('2026-01-01T00:00:00Z'),
            metadata: { type: 'chat', workspaceId: 'ws-a' },
        });
        await store.appendConversationTurn('one', index => ({
            turnIndex: index, role: 'assistant', content: 'typescript finished',
            timestamp: new Date('2026-01-01T00:00:00Z'), timeline: [],
        }));
        await store.appendConversationTurn('one', index => ({
            turnIndex: index, role: 'assistant', content: 'typescript interrupted',
            interrupted: true, timestamp: new Date('2026-01-01T00:00:00Z'), timeline: [],
        }));
        expect(sqlOracle(store, '"typescript"').total).toBe(2);
        expect((await store.searchConversations('typescript')).results.map(hit => hit.turnIndex)).toEqual([0]);
        expect((await store.searchConversations('typescript')).total).toBe(1);
    });

    it('treats operators as text and propagates database failures', async () => {
        const store = createStore();
        await store.addProcess({
            id: 'one', type: 'chat', status: 'completed', promptPreview: 'search',
            startTime: new Date('2026-01-01T00:00:00Z'),
            metadata: { type: 'chat', workspaceId: 'ws-a' },
        });
        await store.appendConversationTurn('one', index => ({
            turnIndex: index, role: 'user', content: 'search AND node.js 100% C++',
            timestamp: new Date('2026-01-01T00:00:00Z'), timeline: [],
        }));
        for (const query of ['search AND', 'node.js', '100%', 'C++']) {
            expect((await store.searchConversations(query)).total).toBe(1);
        }
        const failure = vi.spyOn(store.getDatabase(), 'searchConversations')
            .mockRejectedValueOnce(new Error('[sqlite:1] fts5: syntax error near "x"'));
        await expect(store.searchConversations('search')).rejects.toThrow('fts5: syntax error');
        failure.mockRestore();
        store.getDatabase().exec('DROP TABLE conversation_search');
        await expect(store.searchConversations('search')).rejects.toThrow('no such table: conversation_search');
    });

    it('finds literal punctuation in earlier messages with their timestamps', async () => {
        const store = createStore();
        await store.addProcess({
            id: 'one', type: 'chat', status: 'completed', promptPreview: 'search',
            startTime: new Date('2026-01-01T00:00:00Z'),
            metadata: { type: 'chat', workspaceId: 'ws-a' },
        });
        for (const [content, timestamp] of [
            ['node.js earlier', '2026-01-01T00:00:00Z'],
            ['node.js current', '2026-01-02T00:00:00Z'],
        ]) {
            await store.appendConversationTurn('one', index => ({
                turnIndex: index, role: 'user', content, timestamp: new Date(timestamp), timeline: [],
            }));
        }
        const page = await store.searchConversations('node.js', { earlierIn: 'one' });
        expect(page.total).toBe(1);
        expect(page.results[0]).toMatchObject({
            processId: 'one', turnIndex: 0, timestamp: '2026-01-01T00:00:00.000Z',
        });
        expect((await store.searchConversations('node.js', { earlierIn: 'other' })).total).toBe(0);
    });

    it('rejects unsupported schema versions without swallowing the error', async () => {
        const store = createStore();
        store.getDatabase().pragma('user_version = 999');
        await expect(store.searchConversations('typescript')).rejects.toThrow('unsupported process database user_version: 999');
    });
});
