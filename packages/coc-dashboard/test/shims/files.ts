import { vi } from 'vitest';

// Repo files go over FileService (api/files `repoFiles(client)`), but component
// tests fake them as `client.explorer.<op>` (tree, readBlob, searchFiles, ...)
// on the client they hand in or that getCocClientForWorkspace returns. Route
// `repoFiles(client)` to that fake; anything the fake lacks uses the real
// FileService client (which fails like an unreachable server).
//
// The server root (folder picker, trusted reads) and the repo file actions
// added later (replace, reveal, file identity) used to be REST routes, and
// component tests still fake them that way: as `client.explorer.readTrustedBlob`
// / `client.workspaces.browseFolders` / `client.explorer.<action>`, or as
// fetches to `/api/fs/browse`, `/api/fs/blob`, `/api/repos/:id/search/replace`,
// `/api/repos/:id/reveal` and `/api/repos/:id/file-identity`. Route them to
// those fakes (a fake method wins, else the old route through `client.request`
// or the global fetch). Tests of api/files itself call `vi.unmock` on it.
vi.mock('../../src/react/api/files', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/files')>();
    type Fn = (...args: any[]) => Promise<any>;
    type Fake = {
        explorer?: Record<string, unknown>;
        workspaces?: Record<string, unknown>;
        request?: (path: string, o?: Record<string, unknown>) => Promise<any>;
    };
    const enc = encodeURIComponent;
    const fakeOf = (obj: Record<string, unknown> | undefined, name: string): Fn | undefined =>
        typeof obj?.[name] === 'function' ? (obj[name] as Fn).bind(obj) : undefined;

    /** The old REST answer over the global fetch, for callers that only hold an API base. */
    const restGet = async (url: string, signal?: AbortSignal) => {
        const res = signal ? await fetch(url, { signal }) : await fetch(url);
        if (!res.ok) {throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });}
        return res.json();
    };

    const legacyRepoActions = (client: Fake) => {
        const request = client.request?.bind(client);
        return {
            replaceContent: fakeOf(client.explorer, 'replaceContent') ?? (request && ((repoId: string, query: string, replacement: string, files: unknown, o: Record<string, unknown> = {}) =>
                request(`/repos/${enc(repoId)}/search/replace`, { method: 'POST', body: { query, replacement, files, caseSensitive: o.caseSensitive ?? false, wholeWord: o.wholeWord ?? false, regex: o.regex ?? false, preserveCase: o.preserveCase ?? false } }))),
            reveal: fakeOf(client.explorer, 'reveal') ?? (request && ((repoId: string, path: string) => request(`/repos/${enc(repoId)}/reveal`, { query: { path } }))),
            fileIdentity: fakeOf(client.explorer, 'fileIdentity') ?? (request && ((repoId: string, path: string, o: { signal?: AbortSignal; timeoutMs?: number } = {}) =>
                request(`/repos/${enc(repoId)}/file-identity`, { query: { path }, ...(o.signal ? { signal: o.signal } : {}), ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}) }))),
        };
    };

    return {
        ...actual,
        repoFiles: ((client: Fake) => {
            const legacy = legacyRepoActions(client);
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
                    const old = (legacy as Record<string, Fn | undefined>)[prop as string];
                    if (old) return old;
                    const value = realApi()[prop];
                    return value ?? (() => Promise.reject(new Error(`repoFiles.${String(prop)} is not faked in this test`)));
                },
            });
        }) as unknown as typeof actual.repoFiles,
        serverFiles: ((client: Fake) => {
            const request = client.request?.bind(client);
            const browse = fakeOf(client.workspaces, 'browseFolders');
            const blob = fakeOf(client.explorer, 'readTrustedBlob');
            if (!browse && !blob && !request) {return actual.serverFiles(client as never);}
            return {
                browseFolders: browse ?? ((path: string, o: { showHidden?: boolean } = {}) =>
                    request!('/fs/browse', { query: { path, ...(o.showHidden !== undefined ? { showHidden: o.showHidden } : {}) } })),
                readTrustedBlob: blob ?? ((path: string, o: { signal?: AbortSignal } = {}) =>
                    request!('/fs/blob', { query: { path }, ...(o.signal ? { signal: o.signal } : {}) })),
            };
        }) as unknown as typeof actual.serverFiles,
        serverFilesAt: ((target: { apiBase: string }) => ({
            browseFolders: (path: string) => restGet(`${target.apiBase}/fs/browse?path=${enc(path)}`),
            readTrustedBlob: (path: string, o: { signal?: AbortSignal } = {}) => restGet(`${target.apiBase}/fs/blob?path=${enc(path)}`, o.signal),
        })) as unknown as typeof actual.serverFilesAt,
    };
});
