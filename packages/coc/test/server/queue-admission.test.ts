import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { RepoQueueRegistry, SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { createMockSDKService } from '../helpers/mock-sdk-service';
import { registerQueueRoutes } from '../../src/server/queue/queue-handler';
import { MultiRepoQueueRouter } from '../../src/server/queue/multi-repo-queue-router';

describe('queue chat admission', () => {
    it('stores the first prompt and preview before a prepared task is returned', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-queue-admission-'));
        const store = new SqliteProcessStore({ dbPath: path.join(dir, 'processes.db') });
        const router = new MultiRepoQueueRouter(new RepoQueueRegistry(), store, {
            dataDir: dir, aiService: createMockSDKService().service, autoStart: false,
        });
        try {
            await store.registerWorkspace({ id: 'sandbox-test', name: 'Sandbox', rootPath: dir });
            router.registerRepoId('sandbox-test', dir);
            const queue = registerQueueRoutes([], router, store, dir, { getDefaultProvider: () => 'copilot' });
            const id = await queue.add({
                id: 'first-test', type: 'chat', priority: 'normal', config: {},
                payload: { kind: 'chat', mode: 'ask', prompt: 'Do `work` now', workspaceId: 'sandbox-test' },
            });
            expect(id).toBe('first-test');
            expect(await store.getProcess(`queue_${id}`)).toMatchObject({
                status: 'queued',
                fullPrompt: 'Do `work` now',
                lastMessagePreview: 'Do now',
                metadata: { workspaceId: 'sandbox-test', initialTurnPending: true },
            });
        } finally {
            router.dispose();
            store.close();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
