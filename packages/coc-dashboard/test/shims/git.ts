import { vi } from 'vitest';

// Git reads go over GitService, but component tests fake them as
// `client.git.<op>` (listCommits, getWorkingTreeChanges, ...) on the client they
// hand in, or as fetches to the old `/api/workspaces/:ws/git/...` routes. Route
// `gitApi(client)` to that fake; a real client without one gets the test-only
// REST client (test/helpers/rest-git-client.ts); anything else uses the real
// GitService client, which fails like an unreachable server. Tests of api/git
// itself call `vi.unmock` on it.
vi.mock('../../src/react/api/git', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/git')>();
    const { restGitFor } = await import('../helpers/rest-git-client');
    return {
        ...actual,
        gitApi: ((client: { git?: Record<string, unknown>; options?: unknown }) => {
            const fake = client.git ?? (client.options ? restGitFor(client as never) as unknown as Record<string, unknown> : undefined);
            let real: Record<PropertyKey, unknown> | undefined;
            const realApi = () => {
                try { real ??= actual.gitApi(client as never) as unknown as Record<PropertyKey, unknown>; } catch { real = {}; }
                return real;
            };
            return new Proxy({}, {
                get: (_target, prop) => {
                    if (prop === 'then') return undefined;
                    const faked = fake?.[prop as string];
                    if (typeof faked === 'function') return faked.bind(fake);
                    const value = realApi()[prop];
                    return value ?? (() => Promise.reject(new Error(`gitApi.${String(prop)} is not faked in this test`)));
                },
            });
        }) as unknown as typeof actual.gitApi,
    };
});
