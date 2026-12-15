import { vi } from 'vitest';

// Ralph sessions go over AutomationService (api/ralphSessions), but
// component tests fake them as `client.workspaces.<op>` (ralphSession,
// ralphAttention, continueRalphSession, submitRalphInput, ...) on the client
// they hand in, and the iteration cap as `client.request(...)` to the old
// max-iterations route. Route `ralphSessions(client)` to those fakes. Tests of
// api/ralphSessions itself call `vi.unmock` on it.
vi.mock('../../src/react/api/ralphSessions', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/ralphSessions')>();
    return {
        ...actual,
        ralphSessions: ((client: { workspaces?: Record<string, unknown>; request?: (path: string, init?: unknown) => Promise<unknown> }) => {
            const fake = client.workspaces;
            let real: Record<PropertyKey, unknown> | undefined;
            const realApi = () => {
                try { real ??= actual.ralphSessions(client as never) as unknown as Record<PropertyKey, unknown>; } catch { real = {}; }
                return real;
            };
            return new Proxy({}, {
                get: (_target, prop) => {
                    if (prop === 'then') return undefined;
                    if (prop === 'setRalphMaxIterations' && typeof client.request === 'function') {
                        return (ws: string, id: string, maxIterations: number) => client.request!(
                            `/workspaces/${encodeURIComponent(ws)}/ralph-sessions/${encodeURIComponent(id)}/max-iterations`,
                            { method: 'POST', body: { maxIterations } },
                        );
                    }
                    if (prop === 'ralphAttentionBatch' && typeof fake?.ralphAttentionBatch !== 'function' && typeof fake?.ralphAttention === 'function') {
                        const one = fake.ralphAttention as (id: string) => Promise<{ count: number }>;
                        return async (ids: string[]) => Object.fromEntries(await Promise.all(ids.map(async id => [id, (await one.call(fake, id)).count])));
                    }
                    const faked = fake?.[prop as string];
                    if (typeof faked === 'function') return faked.bind(fake);
                    const value = realApi()[prop];
                    return value ?? (() => Promise.reject(new Error(`ralphSessions.${String(prop)} is not faked in this test`)));
                },
            });
        }) as unknown as typeof actual.ralphSessions,
    };
});
