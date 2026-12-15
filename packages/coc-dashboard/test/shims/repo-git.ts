import { vi } from 'vitest';

// Repo git summaries go over ProjectService.ListRepos (repos/repoGitRead).
// Component tests fake them the REST-era way: as `client.workspaces.gitInfo` /
// `gitInfoBatch` on the client they hand in, or as fetches to
// `/api/workspaces/:id/git-info` and `/api/git-info/batch`. Route
// `getRepoGit` / `listRepoGit` to those fakes and turn their answers into
// `RepoGit` (empty strings for none); a client with neither uses the real RPC
// read. Tests of repoGitRead itself call `vi.unmock` on this module.
vi.mock('../../src/react/repos/repoGitRead', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/repos/repoGitRead')>();
    type Opts = { refresh?: boolean; trigger?: string; signal?: AbortSignal };
    type Fake = {
        workspaces?: { gitInfo?: (id: string, o?: Opts) => Promise<any>; gitInfoBatch?: (ids: string[], o?: Opts) => Promise<any> };
        request?: (path: string, o?: Record<string, unknown>) => Promise<any>;
        options?: never;
    };
    const enc = encodeURIComponent;
    const repoGit = (info: any) => (info ? {
        isGitRepo: info.isGitRepo ?? false, branch: info.branch ?? '', detached: info.detached ?? false, dirty: info.dirty ?? false,
        upstream: info.upstream ?? '', ahead: info.ahead ?? 0, behind: info.behind ?? 0, remoteUrl: info.remoteUrl ?? '', error: false,
    } : null);
    const fakeOf = (client: Fake) => {
        const ws = client.workspaces;
        if (typeof ws?.gitInfo === 'function' || typeof ws?.gitInfoBatch === 'function') {
            return {
                one: (id: string, o?: Opts) => ws!.gitInfo
                    ? ws!.gitInfo(id, ...(o?.refresh ? [{ refresh: true }] : []))
                    : ws!.gitInfoBatch!([id], ...(o ? [o] : [])).then((r: any) => r?.results?.[id] ?? null),
                batch: (ids: string[], o?: Opts) => ws!.gitInfoBatch
                    ? ws!.gitInfoBatch(ids, ...(o ? [o] : []))
                    : Promise.all(ids.map(id => ws!.gitInfo!(id).catch(() => null))).then(all => ({ results: Object.fromEntries(ids.map((id, i) => [id, all[i]])) })),
            };
        }
        if (typeof client.request === 'function') {
            const request = client.request.bind(client);
            return {
                one: (id: string, o: Opts = {}) => request(`/workspaces/${enc(id)}/git-info`, { ...(o.refresh ? { query: { refresh: true } } : {}), signal: o.signal }),
                batch: (ids: string[], o: Opts = {}) => request('/git-info/batch', {
                    method: 'POST', signal: o.signal,
                    body: { workspaceIds: [...ids], ...(o.trigger ? { trigger: o.trigger } : {}), ...(o.refresh ? { refresh: true } : {}) },
                }),
            };
        }
        return undefined;
    };
    return {
        ...actual,
        getRepoGit: (async (client: Fake, id: string, o?: Opts) => {
            const fake = fakeOf(client);
            if (!fake) {return actual.getRepoGit(client as never, id, o);}
            const info = repoGit(await fake.one(id, o));
            if (!info) {throw new Error('Could not read Git status.');}
            return info;
        }) as unknown as typeof actual.getRepoGit,
        listRepoGit: (async (client: Fake, ids: string[], o?: Opts) => {
            const fake = fakeOf(client);
            if (!fake) {return actual.listRepoGit(client as never, ids, o);}
            if (!ids.length) {return {};}
            const results = (await fake.batch(ids, o))?.results ?? {};
            return Object.fromEntries(ids.map(id => [id, repoGit(results[id])]));
        }) as unknown as typeof actual.listRepoGit,
    };
});
