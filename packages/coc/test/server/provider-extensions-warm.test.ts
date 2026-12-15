import { afterEach, describe, expect, it, vi } from 'vitest';
import { RuntimeConfigService } from '../../src/config/runtime-config-service';
import { clearProviderModelCache, type AgentProvidersRouteContext } from '../../src/server/agent-providers/agent-providers-routes';
import * as providerInstall from '../../src/server/providers/provider-install';
import { createProviderExtensions } from '../../src/server/rpc/provider-extensions';

function ctxWith(listModels: () => Promise<unknown[]>): AgentProvidersRouteContext {
    return {
        runtimeConfigService: new RuntimeConfigService({ fileConfig: { claude: { enabled: true } } as never }),
        getCodexAvailability: async () => ({ available: false }),
        getClaudeAvailability: async () => ({ available: true }),
        getOpenCodeAvailability: async () => ({ available: false }),
        getClaudeSdkService: () => ({ listModels }) as never,
        loadConfigFile: () => ({}),
        writeConfigFile: () => {},
        getConfigFilePath: () => '/fake/config.yaml',
    };
}

describe('provider extensions model warm-up', () => {
    afterEach(() => { clearProviderModelCache(); vi.restoreAllMocks(); });

    it('loads the provider model lists at creation, so the first list call does not start the CLI', async () => {
        const listModels = vi.fn(async () => [{ id: 'opus', name: 'Opus' }]);
        const providers = createProviderExtensions({ agentProviders: ctxWith(listModels), getDefaultProvider: () => 'copilot', warmModels: true });
        await vi.waitFor(() => expect(listModels).toHaveBeenCalledTimes(1));
        const { extensions } = await providers.list({ providerModels: true } as never);
        const claude = extensions.find(e => e.id === 'provider:claude');
        expect(claude?.agentProvider?.models.map(m => m.id)).toEqual(['opus']);
        expect(listModels).toHaveBeenCalledTimes(1);
    });

    it('does not warm without the flag, and a refresh drops the old list', async () => {
        const listModels = vi.fn(async () => [{ id: 'opus' }]);
        const providers = createProviderExtensions({ agentProviders: ctxWith(listModels), getDefaultProvider: () => 'copilot' });
        await new Promise(r => setTimeout(r, 10));
        expect(listModels).not.toHaveBeenCalled();
        await providers.list({ providerModels: true } as never);
        await providers.list({ providerModels: true, refresh: true } as never);
        expect(listModels).toHaveBeenCalledTimes(2);
    });
    it('revokes a startup build during account refresh and shares the replacement build', async () => {
        let release!: (models: unknown[]) => void;
        const listModels = vi.fn()
            .mockImplementationOnce(() => new Promise<unknown[]>(resolve => { release = resolve; }))
            .mockResolvedValue([{ id: 'signed-in-account' }]);
        const providers = createProviderExtensions({ agentProviders: ctxWith(listModels), getDefaultProvider: () => 'copilot', warmModels: true });
        await vi.waitFor(() => expect(listModels).toHaveBeenCalledTimes(1));
        const oldRead = providers.list({ providerModels: true } as never);
        const refreshed = await providers.list({ providerModels: true, refresh: true } as never);
        release([{ id: 'signed-out-account' }]);
        const modelIds = (value: typeof refreshed) => value.extensions?.find(e => e.id === 'provider:claude')?.agentProvider?.models?.map(m => m.id);
        expect(modelIds(refreshed)).toEqual(['signed-in-account']);
        expect(modelIds(await oldRead)).toEqual(['signed-in-account']);
        expect(modelIds(await providers.list({ providerModels: true } as never))).toEqual(['signed-in-account']);
        expect(listModels).toHaveBeenCalledTimes(2);
    });

    it('invalidates models at install start and completion, including pending builds', async () => {
        let settled!: () => void;
        vi.spyOn(providerInstall, 'installProviderSdk').mockImplementation((_provider, _dir, onSettled) => {
            settled = onSettled!;
            return { status: 'installing', message: 'Installing' };
        });
        let release!: (models: unknown[]) => void;
        const listModels = vi.fn().mockResolvedValueOnce([{ id: 'before-install' }])
            .mockImplementationOnce(() => new Promise<unknown[]>(resolve => { release = resolve; }))
            .mockResolvedValue([{ id: 'after-install' }]);
        const providers = createProviderExtensions({ agentProviders: ctxWith(listModels), getDefaultProvider: () => 'copilot', cocInstallDir: '/fake/install' });
        await providers.list({ providerModels: true } as never);
        await providers.install('claude');
        const duringInstall = providers.list({ providerModels: true } as never);
        await vi.waitFor(() => expect(listModels).toHaveBeenCalledTimes(2));
        settled();
        const afterInstall = await providers.list({ providerModels: true } as never);
        release([{ id: 'during-install' }]);
        for (const result of [afterInstall, await duringInstall, await providers.list({ providerModels: true } as never)]) {
            expect(result.extensions?.find(e => e.id === 'provider:claude')?.agentProvider?.models?.map(m => m.id)).toEqual(['after-install']);
        }
        expect(listModels).toHaveBeenCalledTimes(3);
    });

});
