import { vi } from 'vitest';

// Queue reads and controls go over ChatService (api/queue). Component tests
// fake them either as `client.queue.<op>` on the client they hand in, or as
// fetches to the old `/api/queue/*` routes; route each `queueApi(client)`
// method to the first, else to a test-only REST client
// (test/helpers/rest-queue-client.ts). Tests of api/queue itself call
// `vi.unmock` on this module.
vi.mock('../../src/react/api/queue', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/queue')>();
    const { restQueueFor } = await import('../helpers/rest-queue-client');
    return {
        ...actual,
        queueApi: ((client: { queue?: Record<string, unknown>; options?: never }) => {
            let rest: Record<PropertyKey, unknown> | undefined;
            const restApi = () => {
                try { rest ??= restQueueFor(client as never) as unknown as Record<PropertyKey, unknown>; } catch { rest = {}; }
                return rest;
            };
            return new Proxy({}, {
                get: (_target, prop) => {
                    if (prop === 'then') return undefined;
                    const faked = client?.queue?.[prop as string];
                    if (typeof faked === 'function') return faked.bind(client.queue);
                    const viaRest = restApi()[prop];
                    if (typeof viaRest === 'function') return viaRest.bind(rest);
                    return () => Promise.reject(new Error(`queue.${String(prop)} is not faked in this test`));
                },
            });
        }) as unknown as typeof actual.queueApi,
    };
});
