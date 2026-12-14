import { vi } from 'vitest';

// My Work goes over WorkItemService + FileService, but component tests fake it
// as `client.myWork.<op>` (getTasks, patchTask, addTask, archiveTasks,
// getTimeline) on the client they hand in (or mock behind getSpaCocClient).
// Route `myWorkApi(client)` to that fake. Tests of api/myWork itself call
// `vi.unmock` on it.
vi.mock('../../src/react/api/myWork', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/myWork')>();
    return {
        ...actual,
        myWorkApi: ((client?: { myWork?: Record<string, unknown> }) => {
            const fake = client?.myWork;
            return new Proxy({}, {
                get: (_target, prop) => {
                    if (prop === 'then') return undefined;
                    const faked = fake?.[prop as string];
                    if (typeof faked === 'function') return faked.bind(fake);
                    return () => Promise.reject(new Error(`myWorkApi.${String(prop)} is not faked in this test`));
                },
            });
        }) as unknown as typeof actual.myWorkApi,
    };
});
