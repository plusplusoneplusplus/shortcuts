import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CopilotSDKService, sdkServiceRegistry, SDK_PROVIDER_COPILOT } from '../../src/agents';
import { createExecutionServer } from '../../src/server/index';

describe('Admin Copilot transport at server startup', () => {
    it('tells coc-server the transport it started with, and how the CLI starts', async () => {
        const direct = new CopilotSDKService({ transformTransport: 'direct' });
        expect(await direct.transformLaunch()).toEqual({ transport: 'direct' });
        expect((await direct.transformLaunch(true)).transport).toBe('sdk');
        direct.dispose();
        const sdk = new CopilotSDKService({ transformTransport: 'sdk' });
        const launch = vi.spyOn(sdk, 'catalogLaunch').mockResolvedValue({ command: 'copilot', args: [], set: {}, unset: [] });
        expect(await sdk.transformLaunch()).toEqual({ transport: 'sdk', launch: await sdk.catalogLaunch() });
        launch.mockRejectedValue(new Error('no CLI'));
        expect(await sdk.transformLaunch()).toEqual({ transport: 'sdk', launch: { error: 'no CLI' } });
        sdk.dispose();
    });

    describe.each(['injected', 'registered'] as const)('%s Copilot service', source => {
        it.each([undefined, 'sdk', 'direct'] as const)('applies %s configuration before one-shot consumers run', async transport => {
            const dir = await mkdtemp(join(tmpdir(), 'copilot-transport-startup-'));
            const configPath = join(dir, 'config.yaml');
            await writeFile(configPath, transport ? `copilot:\n  transformTransport: ${transport}\n` : '{}\n');
            const service = new CopilotSDKService();
            const configure = vi.spyOn(service, 'configureTransformTransport');
            const listModels = vi.spyOn(service, 'listModels').mockResolvedValue([]);
            vi.spyOn(service, 'isAvailable').mockResolvedValue({ available: false });
            const lookup = source === 'registered'
                ? vi.spyOn(sdkServiceRegistry, 'getOrThrow').mockReturnValue(service)
                : undefined;
            let server: Awaited<ReturnType<typeof createExecutionServer>> | undefined;
            try {
                server = await createExecutionServer({ port: 0, host: '127.0.0.1', dataDir: dir, configPath,
                    ...(source === 'injected' ? { aiService: service } : {}) });
                expect(configure).toHaveBeenCalledWith(transport ?? 'direct');
                expect(listModels).toHaveBeenCalled();
                expect(configure.mock.invocationCallOrder[0]).toBeLessThan(listModels.mock.invocationCallOrder[0]);
                if (lookup) expect(lookup).toHaveBeenCalledWith(SDK_PROVIDER_COPILOT);
                expect(server.server.listening).toBe(true);
            } finally {
                await server?.close();
                lookup?.mockRestore();
                service.dispose();
                await rm(dir, { recursive: true, force: true });
            }
        });
    });
});
