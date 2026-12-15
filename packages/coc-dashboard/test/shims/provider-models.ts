import { vi } from 'vitest';

// Provider model settings go over ExtensionService providers (api/providerModels), but
// most tests fake them as `agentProviders` on a mocked getSpaCocClient /
// getCocClientFor, or as fetches to the old REST routes (a stubbed fetch, through
// test/helpers/rest-agent-providers-client.ts). Route each call there.
// Tests of api/providerModels itself call `vi.unmock` on this module.
vi.mock('../../src/react/api/providerModels', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/providerModels')>();
    const cocClient = await import('../../src/react/api/cocClient');
    const { restAgentProvidersFor } = await import('../helpers/rest-agent-providers-client');
    type Target = { apiBase: string } | undefined;
    const clientFor = (target: Target) => {
        const client = (target && /^https?:/.test(target.apiBase)
            ? cocClient.getCocClientFor(target.apiBase)
            : cocClient.getSpaCocClient()) as unknown as { agentProviders?: ReturnType<typeof restAgentProvidersFor>; options: never };
        return client.agentProviders ?? restAgentProvidersFor(client);
    };
    return {
        ...actual,
        providerTargetFor: (baseUrl?: string) => ({ apiBase: baseUrl || '/api' }),
        listProviderModels: (provider: string, target?: Target) => clientFor(target).listModels(provider),
        getModelEfforts: (provider: string, target?: Target) => clientFor(target).getReasoningEfforts(provider),
        setEnabledModels: (provider: string, ids: string[], target?: Target) => clientFor(target).setEnabledModels(provider, ids),
        setModelEffort: (provider: string, modelId: string, effort: string, target?: Target) => clientFor(target).setReasoningEffort(provider, modelId, effort),
    };
});
