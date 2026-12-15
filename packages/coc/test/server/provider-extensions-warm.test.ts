import { afterEach, describe, expect, it, vi } from 'vitest';
import { RuntimeConfigService } from '../../src/config/runtime-config-service';
import { clearProviderModelCache, type AgentProvidersRouteContext } from '../../src/server/agent-providers/agent-providers-routes';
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
    afterEach(() => clearProviderModelCache());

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
});
