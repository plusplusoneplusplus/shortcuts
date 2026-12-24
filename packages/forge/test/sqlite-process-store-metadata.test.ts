/** New metadata is written field by field, so changes made since it was read stay. */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore, type AIProcess } from '../src/index';

let dir: string;
let store: SqliteProcessStore;

beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sqlite-store-metadata-'));
    store = new SqliteProcessStore({ dbPath: path.join(dir, 'test.db') });
    await store.addProcess({
        id: 'p', type: 'chat', promptPreview: '', fullPrompt: '', status: 'running', startTime: new Date(),
        metadata: { type: 'chat', mode: 'ask', liveStatus: { text: 'Reading' } },
    } as AIProcess);
});

afterEach(async () => {
    store.close();
    await fs.rm(dir, { recursive: true, force: true });
});

const metadata = async () => (await store.getProcess('p'))!.metadata;

describe('updateProcess with metadata made from an earlier read', () => {
    it('keeps what was added, changed and removed since then', async () => {
        const read = await metadata();
        const { liveStatus: _, ...rest } = read as Record<string, unknown>;
        await store.updateProcess('p', { metadata: { ...rest, type: 'chat', mode: 'plan', guard: { decisions: [1] } } }, read);
        await store.updateProcess('p', { metadata: { ...read!, systemPrompt: 'Be kind' } }, read);
        expect(await metadata()).toEqual({ type: 'chat', mode: 'plan', guard: { decisions: [1] }, systemPrompt: 'Be kind' });
    });

    it('changes and removes its own fields', async () => {
        const read = await metadata();
        await store.updateProcess('p', { metadata: { type: 'chat', mode: 'plan' } }, read);
        expect(await metadata()).toEqual({ type: 'chat', mode: 'plan' });
    });

    it('sets every field when there was no metadata to read', async () => {
        await store.updateProcess('p', { metadata: { type: 'chat', model: 'm' } }, undefined);
        expect(await metadata()).toEqual({ type: 'chat', mode: 'ask', liveStatus: { text: 'Reading' }, model: 'm' });
    });

    it('leaves the fields that are stored beside it alone', async () => {
        const read = await metadata();
        await store.appendPendingMessage('p', { id: 'm1', content: 'next', createdAt: '2026-01-01T00:00:00.000Z' } as never);
        await store.updateProcess('p', { metadata: { ...read!, mode: 'plan' }, status: 'completed' }, read);
        expect(await store.getProcess('p')).toMatchObject({ status: 'completed', metadata: { mode: 'plan' }, pendingMessages: [{ id: 'm1' }] });
    });
});
