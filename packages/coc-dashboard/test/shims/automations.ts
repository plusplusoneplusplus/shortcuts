import { vi } from 'vitest';

// Schedule list/create/update/delete/run/history go over AutomationService
// (api/automations), but component tests fake them as `client.schedules.<op>`
// on the clone-aware client they hand in. Route `schedulesApi(client)` there.
// Tests of api/automations itself call `vi.unmock` on this module.
vi.mock('../../src/react/api/automations', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/automations')>();
    return {
        ...actual,
        schedulesApi: ((client: { schedules: unknown }) => client.schedules) as unknown as typeof actual.schedulesApi,
    };
});
