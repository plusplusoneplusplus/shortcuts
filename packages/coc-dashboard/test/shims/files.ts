import { vi } from 'vitest';

// Repo files go over FileService (api/files `repoFiles(client)`), but component
// tests fake them as `client.explorer.<op>` (tree, readBlob, searchFiles, ...)
// on the client they hand in or that getCocClientForWorkspace returns. Route
// `repoFiles(client)` to that fake; anything the fake lacks uses the real
// FileService client (which fails like an unreachable server). Tests of
// api/files itself call `vi.unmock` on it.
vi.mock('../../src/react/api/files', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/files')>();
    return {
        ...actual,
        repoFiles: ((client: { explorer?: Record<string, unknown> }) => {
            const fake = client.explorer;
            let real: Record<PropertyKey, unknown> | undefined;
            const realApi = () => {
                try { real ??= actual.repoFiles(client as never) as unknown as Record<PropertyKey, unknown>; } catch { real = {}; }
                return real;
            };
            return new Proxy({}, {
                get: (_target, prop) => {
                    if (prop === 'then') return undefined;
                    const faked = fake?.[prop as string];
                    if (typeof faked === 'function') return faked.bind(fake);
                    const value = realApi()[prop];
                    return value ?? (() => Promise.reject(new Error(`repoFiles.${String(prop)} is not faked in this test`)));
                },
            });
        }) as unknown as typeof actual.repoFiles,
    };
});
