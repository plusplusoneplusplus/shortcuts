/**
 * GET /api/processes asks getProcessSummaries for its total with limit 0: the
 * store must return the full count and build no summary rows.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore } from '../src/sqlite-process-store';

describe('SqliteProcessStore.getProcessSummaries with limit 0', () => {
    let tmpDir: string | undefined;
    afterEach(() => { if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true }); });

    it('returns the total and no entries', async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-count-only-'));
        const store = new SqliteProcessStore({ dbPath: path.join(tmpDir, 'processes.db') });
        try {
            for (let i = 0; i < 7; i++) {
                await store.addProcess({
                    id: `p-${i}`, status: i % 2 ? 'completed' : 'running', type: 'chat', promptPreview: 'x',
                    startTime: new Date(Date.UTC(2026, 0, i + 1)), metadata: { workspaceId: i < 5 ? 'ws-a' : 'ws-b', type: 'chat' },
                });
            }
            expect(await store.getProcessSummaries({ limit: 0 })).toEqual({ entries: [], total: 7 });
            expect(await store.getProcessSummaries({ workspaceId: 'ws-a', limit: 0 })).toEqual({ entries: [], total: 5 });
            expect(await store.getProcessSummaries({ status: 'completed', limit: 0 })).toEqual({ entries: [], total: 3 });
        } finally {
            store.close();
        }
    });
});
