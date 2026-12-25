import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { CopilotSDKService } from '../../src/agents';
import { createExecutionServer } from '../../src/server/index';

describe('model catalogs of a server with its own Copilot service', () => {
    let root: string;
    let store: SqliteProcessStore;
    let service: CopilotSDKService;
    let globalModels: MockInstance;
    let server: Awaited<ReturnType<typeof createExecutionServer>> | undefined;

    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), 'injected-models-'));
        const configPath = join(root, 'config.yaml');
        await writeFile(configPath, '');
        store = new SqliteProcessStore({ dbPath: join(root, 'processes.db') });
        service = new CopilotSDKService();
        globalModels = vi.spyOn(CopilotSDKService.getInstance(), 'listModels').mockRejectedValue(new Error('The global SDK must not discover models'));
        vi.spyOn(service, 'listModels').mockResolvedValue([]);
        vi.spyOn(service, 'isAvailable').mockResolvedValue({ available: false });
        server = await createExecutionServer({ port: 0, host: '127.0.0.1', dataDir: root, configPath,
            aiService: service, store, queue: { autoStart: false } });
    });

    afterEach(async () => {
        await server?.close();
        service?.dispose();
        store?.close();
        vi.restoreAllMocks();
        await rm(root, { recursive: true, force: true });
    });

    it('are read at its start, without starting the global SDK', async () => {
        await vi.waitFor(() => expect(service.listModels).toHaveBeenCalled());
        expect(globalModels).not.toHaveBeenCalled();
    });
});
