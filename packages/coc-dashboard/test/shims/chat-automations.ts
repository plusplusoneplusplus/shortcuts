import { vi } from 'vitest';

// A chat's loops, wake-ups and PR watches go over AutomationService (api/chatAutomations),
// but component tests fake them as `client.crons.<op>`, `client.triggers.<op>` and `client.wakeups.<op>`
// on the client they hand in. Route `cronsApi`, `triggersApi` and `wakeupsApi`
// there. Tests of api/chatAutomations itself call `vi.unmock` on this module.
vi.mock('../../src/react/api/chatAutomations', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/chatAutomations')>();
    return {
        ...actual,
        cronsApi: ((client: { crons: unknown }) => client.crons) as unknown as typeof actual.cronsApi,
        triggersApi: ((client: { triggers: unknown }) => client.triggers) as unknown as typeof actual.triggersApi,
        wakeupsApi: ((client: { wakeups: unknown }) => client.wakeups) as unknown as typeof actual.wakeupsApi,
    };
});
