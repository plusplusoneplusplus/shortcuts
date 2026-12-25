import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
    let server: Awaited<ReturnType<typeof createExecutionServer>> | undefined;

    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), 'injected-models-'));
        const configPath = join(root, 'config.yaml');
        await writeFile(configPath, '');
        store = new SqliteProcessStore({ dbPath: join(root, 'processes.db') });
        service = new CopilotSDKService();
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

    it('reads model catalogs from the injected Copilot service without starting the global SDK', async () => {
        const globalModels = vi.spyOn(CopilotSDKService.getInstance(), 'listModels')
            .mockRejectedValue(new Error('The global SDK must not discover models'));
        vi.mocked(service.listModels).mockResolvedValue([{
            id: 'injected-model', name: 'Injected model',
            capabilities: { supports: { vision: false, reasoningEffort: false }, limits: {} },
        }]);
        const response = await fetch(`${server!.url}/rpc/coc.v1.ExtensionService/ListExtensions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ kinds: ['EXTENSION_KIND_PROVIDER'], providerModels: true, refresh: true }),
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
            extensions: expect.arrayContaining([expect.objectContaining({
                id: 'provider:copilot',
                agentProvider: expect.objectContaining({ models: [expect.objectContaining({ id: 'injected-model' })] }),
            })]),
        });
        expect(globalModels).not.toHaveBeenCalled();
    });
});
