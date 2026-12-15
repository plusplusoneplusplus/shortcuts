import { vi } from 'vitest';

// Project file and text search go over FileService on a project root
// (api/projectSearch). Component tests fake them the REST-era way: as
// `client.explorer.searchRepoGroupFiles` / `searchRepoGroupContent` on the
// client they hand in, or as fetches to `/api/repo-groups/:id/search` and
// `/api/repo-groups/:id/search/content`. Route `projectSearch(client)` to those
// fakes (a fake method wins, else the old route through `client.request`); a
// client with neither uses the real RPC facade. Tests of api/projectSearch
// itself call `vi.unmock` on this module.
vi.mock('../../src/react/api/projectSearch', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/projectSearch')>();
    type Fn = (...args: any[]) => Promise<any>;
    type Fake = {
        explorer?: Partial<Record<'searchRepoGroupFiles' | 'searchRepoGroupContent', Fn>>;
        request?: (path: string, o?: Record<string, unknown>) => Promise<any>;
    };
    const enc = encodeURIComponent;
    return {
        ...actual,
        projectSearch: ((client: Fake) => {
            const ex = client.explorer ?? {};
            const hasFake = typeof ex.searchRepoGroupFiles === 'function' || typeof ex.searchRepoGroupContent === 'function';
            if (!hasFake && typeof client.request !== 'function') {return actual.projectSearch(client as never);}
            const request = (path: string, o?: Record<string, unknown>) => {
                if (typeof client.request !== 'function') {return Promise.reject(new Error(`no fake for ${path}`));}
                return client.request(path, o);
            };
            return {
                searchFiles: (id: string, q: string, o: Record<string, any> = {}) => ex.searchRepoGroupFiles
                    ? ex.searchRepoGroupFiles(id, q, o)
                    : request(`/repo-groups/${enc(id)}/search`, { query: { q, limit: o.limit, showIgnored: o.showIgnored }, signal: o.signal }),
                searchContent: (id: string, q: string, o: Record<string, any> = {}) => ex.searchRepoGroupContent
                    ? ex.searchRepoGroupContent(id, q, o)
                    : request(`/repo-groups/${enc(id)}/search/content`, {
                        query: {
                            q, path: o.path, caseSensitive: o.caseSensitive, wholeWord: o.wholeWord, regex: o.regex, showIgnored: o.showIgnored,
                            fileScope: o.fileScope, includeUntracked: o.includeUntracked, include: o.include, exclude: o.exclude, limit: o.limit,
                        },
                        signal: o.signal,
                    }),
            };
        }) as typeof actual.projectSearch,
    };
});
