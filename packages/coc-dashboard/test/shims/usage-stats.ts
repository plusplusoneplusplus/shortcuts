import { vi } from 'vitest';

// Token usage and turn performance go over ServerService (api/usageStats). Component tests fake it
// as `client.stats.<op>` on the client they hand in; route `usageStatsApi(client)`
// to that fake when present, else to the real RPC client. Tests of
// api/usageStats itself call `vi.unmock` on this module.
vi.mock('../../src/react/api/usageStats', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/usageStats')>();
    return {
        ...actual,
        usageStatsApi: ((client: { stats?: unknown; options: never }) => client.stats ?? actual.usageStatsApi(client)) as unknown as typeof actual.usageStatsApi,
    };
});
