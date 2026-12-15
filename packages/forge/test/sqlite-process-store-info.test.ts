/**
 * getProcessInfo: one small row (no turns, full prompt or result) with the
 * same status, title, metadata and pending questions as getProcess.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { SqliteProcessStore, getProcessInfo, type AIProcess } from '../src/index';
import { processHeadsSql } from '../src/sqlite-process-store';

let tmpDir: string;
let store: SqliteProcessStore;

beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sqlite-info-test-'));
    store = new SqliteProcessStore({ dbPath: path.join(tmpDir, 'test.db') });
});

afterEach(async () => {
    store.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('SqliteProcessStore.getProcessInfo', () => {
    it('matches getProcess without turns, prompt or result', async () => {
        const process: AIProcess = {
            id: 'p1', type: 'chat', promptPreview: 'hi', fullPrompt: 'x'.repeat(10_000),
            status: 'completed', startTime: new Date(), endTime: new Date(), title: 'Title', customTitle: 'Custom',
            result: 'r'.repeat(10_000), workingDirectory: '/repo',
            metadata: { type: 'chat', workspaceId: 'ws1', mode: 'ask' },
            pendingAskUser: [{ id: 'q1', question: 'Go?' }] as AIProcess['pendingAskUser'],
            conversationTurns: [{ role: 'user', content: 'hi', timestamp: new Date(), turnIndex: 0, timeline: [] }],
        };
        await store.addProcess(process);
        const full = await store.getProcess('p1');
        const info = await store.getProcessInfo('p1');
        expect(info).toBeDefined();
        expect(info!.conversationTurns).toBeUndefined();
        expect(info!.fullPrompt).toBeFalsy();
        expect(info!.result).toBeFalsy();
        for (const key of ['id', 'type', 'status', 'title', 'customTitle', 'workingDirectory', 'metadata', 'pendingAskUser'] as const) {
            expect(info![key]).toEqual(full![key]);
        }
        expect(await store.getProcessInfo('missing')).toBeUndefined();
    });

    it('getProcessInfo() falls back to getProcess for stores without it', async () => {
        const fallback = { getProcess: async (id: string) => ({ id } as AIProcess) };
        expect(await getProcessInfo(fallback, 'a')).toEqual({ id: 'a' });
        await store.addProcess({ id: 'p2', type: 'chat', promptPreview: '', fullPrompt: '', status: 'running', startTime: new Date() });
        expect((await getProcessInfo(store, 'p2'))?.status).toBe('running');
    });
});

describe('SqliteProcessStore.getNextTurnIndex', () => {
    it('is one past the highest turn index, matching the next append', async () => {
        const turn = (turnIndex: number) => ({ role: 'user' as const, content: 'x', timestamp: new Date(), turnIndex, timeline: [] });
        await store.addProcess({ id: 'empty', type: 'chat', promptPreview: '', fullPrompt: '', status: 'completed', startTime: new Date() });
        expect(await store.getNextTurnIndex('empty')).toBe(0);
        expect(await store.getNextTurnIndex('missing')).toBe(0);
        // A gap (a purged turn) must not make the prediction point at an older turn.
        await store.addProcess({ id: 'gap', type: 'chat', promptPreview: '', fullPrompt: '', status: 'completed', startTime: new Date(),
            conversationTurns: [turn(0), turn(1), turn(5)] });
        expect(await store.getNextTurnIndex('gap')).toBe(6);
        const appended = await store.appendConversationTurn('gap', index => turn(index));
        expect(appended?.turn.turnIndex).toBe(6);
        expect(await store.getNextTurnIndex('gap')).toBe(7);
    });
});

describe('SqliteProcessStore.listProcessHeads', () => {
    it('returns the slim columns of one workspace, filtered by status, flagging dream steps', async () => {
        const base = { type: 'chat' as const, promptPreview: '', fullPrompt: 'big', startTime: new Date('2026-01-01T00:00:00Z') };
        await store.addProcess({ ...base, id: 'a', status: 'completed', endTime: new Date('2026-01-01T00:01:00Z'), pinnedAt: '2026-01-02T00:00:00Z', metadata: { type: 'chat', workspaceId: 'ws1' } } as AIProcess);
        await store.addProcess({ ...base, id: 'b', status: 'running', archived: true, metadata: { type: 'chat', workspaceId: 'ws1', dreamStep: { kind: 'x' } } } as AIProcess);
        await store.addProcess({ ...base, id: 'c', status: 'completed', metadata: { type: 'chat', workspaceId: 'ws2' } } as AIProcess);
        const all = await store.listProcessHeads({ workspaceId: 'ws1' });
        expect(all.map(h => h.id).sort()).toEqual(['a', 'b']);
        const a = all.find(h => h.id === 'a')!;
        expect(a).toMatchObject({ status: 'completed', archived: false, pinnedAt: '2026-01-02T00:00:00Z', hasDreamStep: false });
        expect(a.endTime?.toISOString()).toBe('2026-01-01T00:01:00.000Z');
        expect(all.find(h => h.id === 'b')).toMatchObject({ archived: true, hasDreamStep: true });
        expect((await store.listProcessHeads({ workspaceId: 'ws1', status: ['completed'] })).map(h => h.id)).toEqual(['a']);
    });
});

describe('listProcessHeads open marks and index', () => {
    const base = { type: 'chat' as const, promptPreview: '', fullPrompt: 'big', status: 'completed' as const, startTime: new Date('2026-01-01T00:00:00Z') };

    it('flags chats with a waiting question or a resolution mark', async () => {
        await store.addProcess({ ...base, id: 'plain', metadata: { type: 'chat', workspaceId: 'ws1' } } as AIProcess);
        await store.addProcess({ ...base, id: 'asks', metadata: { type: 'chat', workspaceId: 'ws1' }, pendingAskUser: [{ id: 'q', question: 'Go?' }] } as unknown as AIProcess);
        await store.addProcess({ ...base, id: 'asked', metadata: { type: 'chat', workspaceId: 'ws1' }, pendingAskUser: [] } as unknown as AIProcess);
        await store.addProcess({ ...base, id: 'marked', metadata: { type: 'chat', workspaceId: 'ws1', threadResolution: { resolved: false, at: '2026-01-02T00:00:00Z' } } } as AIProcess);
        const heads = await store.listProcessHeads({ workspaceId: 'ws1' });
        const open = Object.fromEntries(heads.map(h => [h.id, h.hasOpenMarks]));
        expect(open).toEqual({ plain: false, asks: true, asked: false, marked: true });
    });

    it('reads heads from the covering index, never the processes rows', () => {
        const db = store.getDatabase();
        for (const statusCount of [0, 2]) {
            const plan = db.prepare(`EXPLAIN QUERY PLAN ${processHeadsSql(statusCount)}`)
                .all<{ detail: string }>('ws1', ...Array(statusCount).fill('completed')).map(row => row.detail).join(' | ');
            expect(plan).toContain('USING COVERING INDEX idx_processes_ws_heads');
        }
    });

    it('getProcessSummaries reads only the given ids', async () => {
        for (const id of ['a', 'b', 'c']) {
            await store.addProcess({ ...base, id, metadata: { type: 'chat', workspaceId: 'ws1' } } as AIProcess);
        }
        expect((await store.getProcessSummaries({ workspaceId: 'ws1', ids: ['a', 'c', 'missing'] })).entries.map(e => e.id).sort()).toEqual(['a', 'c']);
        expect((await store.getProcessSummaries({ workspaceId: 'ws1', ids: [] })).entries).toEqual([]);
    });
});
