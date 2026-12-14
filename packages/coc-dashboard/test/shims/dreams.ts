import { vi } from 'vitest';

// Dream cards go over AutomationService (api/dreams). Component tests fake it
// as `client.dreams.<op>` on the client they hand in; route `dreamsApi(client)`
// to that fake when present, else to the real RPC client. Tests of
// api/dreams itself call `vi.unmock` on this module.
vi.mock('../../src/react/api/dreams', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/dreams')>();
    return {
        ...actual,
        dreamsApi: ((client: { dreams?: unknown; options: never }) => client.dreams ?? actual.dreamsApi(client)) as unknown as typeof actual.dreamsApi,
    };
});
