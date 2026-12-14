import { vi } from 'vitest';

// Chat reads go over ChatService, but component tests fake them as
// `client.processes.<op>` (get, listTurns, list, summaries, search) or answer
// the old `/api/processes` REST paths through a fetch fake. Route
// `chatReads(client)` to the client's own processes methods, which do both.
// Tests of api/chatReads itself call `vi.unmock` on it.
vi.mock('../../src/react/api/chatReads', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/chatReads')>();
    return {
        ...actual,
        chatReads: ((client: { processes?: Record<string, unknown> }) => {
            const fake = client.processes;
            return new Proxy({}, {
                get: (_target, prop) => {
                    if (prop === 'then') return undefined;
                    const faked = fake?.[prop as string];
                    if (typeof faked === 'function') return faked.bind(fake);
                    return () => Promise.reject(new Error(`chatReads.${String(prop)} is not faked in this test`));
                },
            });
        }) as unknown as typeof actual.chatReads,
    };
});
