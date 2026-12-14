import { vi } from 'vitest';

// Work items go over WorkItemService (api/workItems). Component tests fake
// them either as `client.workItems.<op>` on the client they hand in, or as
// fetches to the old `/api/origins/:originId/work-items` routes; route
// `workItemsApi(client)` to the first, else to a test-only REST client
// (test/helpers/rest-work-items-client.ts). Tests of api/workItems itself
// call `vi.unmock` on this module.
vi.mock('../../src/react/api/workItems', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/workItems')>();
    const { restWorkItemsFor } = await import('../helpers/rest-work-items-client');
    return {
        ...actual,
        workItemsApi: ((client: { workItems?: unknown; options: never }) => client.workItems ?? restWorkItemsFor(client)) as unknown as typeof actual.workItemsApi,
    };
});
