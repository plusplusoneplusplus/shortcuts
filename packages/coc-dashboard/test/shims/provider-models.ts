import { vi } from 'vitest';

// Provider model settings go over ProviderService RPC (api/providerModels), but
// most tests fake them on the CoC client's agentProviders domain (mocked
// getSpaCocClient / getCocClientFor, or a stubbed fetch). Route each call there.
// Tests of api/providerModels itself call `vi.unmock` on this module.
vi.mock('../../src/react/api/providerModels', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/providerModels')>();
    const cocClient = await import('../../src/react/api/cocClient');
    type Target = { apiBase: string } | undefined;
    const clientFor = (target: Target) => (target && /^https?:/.test(target.apiBase)
        ? cocClient.getCocClientFor(target.apiBase)
        : cocClient.getSpaCocClient()).agentProviders;
    return {
        ...actual,
        providerTargetFor: (baseUrl?: string) => ({ apiBase: baseUrl || '/api' }),
        listProviderModels: (provider: string, target?: Target) => clientFor(target).listModels(provider),
        getModelEfforts: (provider: string, target?: Target) => clientFor(target).getReasoningEfforts(provider),
        setEnabledModels: (provider: string, ids: string[], target?: Target) => clientFor(target).setEnabledModels(provider, ids),
        setModelEffort: (provider: string, modelId: string, effort: string, target?: Target) => clientFor(target).setReasoningEffort(provider, modelId, effort),
    };
});
