/**
 * getProcessInfo: one small row (no turns, full prompt or result) with the
 * same status, title, metadata and pending questions as getProcess.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { SqliteProcessStore, getProcessInfo, type AIProcess } from '../src/index';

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
