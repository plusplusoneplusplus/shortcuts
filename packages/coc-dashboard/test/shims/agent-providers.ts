import { vi } from 'vitest';

// Agent provider status, installs, effort tiers and model queries go over
// ExtensionService providers (api/agentProviders). Component tests fake them either as
// `client.agentProviders.<op>` on the client they hand in (or a mocked
// getSpaCocClient / getCocClientFor), or as fetches to the old
// `/api/agent-providers*` routes; route `agentProvidersApi(client)` to the
// first, else to a test-only REST client (test/helpers/rest-agent-providers-client.ts).
// Tests of api/agentProviders itself call `vi.unmock` on this module.
vi.mock('../../src/react/api/agentProviders', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/agentProviders')>();
    const { restAgentProvidersFor } = await import('../helpers/rest-agent-providers-client');
    return {
        ...actual,
        agentProvidersApi: ((client: { agentProviders?: unknown; options: never }) =>
            client.agentProviders ?? restAgentProvidersFor(client)) as unknown as typeof actual.agentProvidersApi,
    };
});
