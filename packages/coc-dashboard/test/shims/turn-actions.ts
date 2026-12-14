import { vi } from 'vitest';
import { restTurnActions } from '../helpers/rest-turn-actions';

// Turn pin/archive, rewind and ask-user answers go over ChatService, but
// component tests fake them as `client.processes.<method>` on the client they
// hand in, or fake the old REST routes on fetch. Route `turnActions(client)` to
// the fake method when there is one, else to the old REST call through the
// client. Tests of api/turnActions itself call `vi.unmock` on it.
vi.mock('../../src/react/api/turnActions', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/turnActions')>();
    return {
        ...actual,
        turnActions: ((client: { processes?: Record<string, unknown>; request?: unknown }) => {
            const fake = client.processes;
            const rest = typeof client.request === 'function' ? restTurnActions(client as never) as Record<string, unknown> : {};
            return new Proxy({}, {
                get: (_target, prop) => {
                    if (prop === 'then') return undefined;
                    const faked = fake?.[prop as string];
                    if (typeof faked === 'function') return faked.bind(fake);
                    const value = rest[prop as string];
                    return value ?? (() => Promise.reject(new Error(`turnActions.${String(prop)} is not faked in this test`)));
                },
            });
        }) as unknown as typeof actual.turnActions,
    };
});
