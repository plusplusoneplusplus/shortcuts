import { vi } from 'vitest';

// Notes files go over FileService (NOTES root), but component tests fake it as
// `client.notes.<op>` (getTree, getContent, saveContent, ...) on the client they hand
// in. Route `notesFiles(client)` to that fake. Tests of api/notesFiles itself call
// `vi.unmock` on it.
vi.mock('../../src/react/features/notes/notesFiles', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/features/notes/notesFiles')>();
    return {
        ...actual,
        // A test that fakes a method on client.notes gets its fake; anything the
        // fake lacks (or a real client with no notes git methods) uses the
        // real GitService client, which fails like an unreachable server.
        notesFiles: ((client: { notes?: Record<string, unknown> }) => {
            const fake = client.notes;
            let real: Record<PropertyKey, unknown> | undefined;
            const realApi = () => {
                try { real ??= actual.notesFiles(client as never) as unknown as Record<PropertyKey, unknown>; } catch { real = {}; }
                return real;
            };
            return new Proxy({}, {
                get: (_target, prop) => {
                    if (prop === 'then') return undefined;
                    const faked = fake?.[prop as string];
                    if (typeof faked === 'function') return faked.bind(fake);
                    const value = realApi()[prop];
                    return value ?? (() => Promise.reject(new Error(`notesFiles.${String(prop)} is not faked in this test`)));
                },
            });
        }) as unknown as typeof actual.notesFiles,
    };
});
