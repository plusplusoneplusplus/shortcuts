import { vi } from 'vitest';

// Repo git summaries go over ProjectService.ListRepos (api/repoGit). Component
// tests fake them the REST-era way: as `client.workspaces.gitInfo` /
// `gitInfoBatch` on the client they hand in, or as fetches to
// `/api/workspaces/:id/git-info` and `/api/git-info/batch`. Route
// `repoGitApi(client)` / `repoGitApiAt(apiBase)` to those fakes; a client with
// neither uses the real RPC facade. Tests of api/repoGit itself call
// `vi.unmock` on this module.
vi.mock('../../src/react/api/repoGit', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/repoGit')>();
    type Opts = { refresh?: boolean; trigger?: string; signal?: AbortSignal };
    type Fake = {
        workspaces?: { gitInfo?: (id: string, o?: Opts) => Promise<any>; gitInfoBatch?: (ids: string[], o?: Opts) => Promise<any> };
        request?: (path: string, o?: Record<string, unknown>) => Promise<any>;
        options?: never;
    };
    const enc = encodeURIComponent;
    const viaFetch = (apiBase: string) => ({
        async gitInfo(id: string, o: Opts = {}) {
            const res = await fetch(`${apiBase}/workspaces/${enc(id)}/git-info${o.refresh ? '?refresh=true' : ''}`, { signal: o.signal });
            if (!res.ok) throw new Error(`API error: ${res.status}`);
            return res.json();
        },
        async gitInfoBatch(ids: string[], o: Opts = {}) {
            const res = await fetch(`${apiBase}/git-info/batch`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: o.signal,
                body: JSON.stringify({ workspaceIds: ids, ...(o.trigger ? { trigger: o.trigger } : {}), ...(o.refresh ? { refresh: true } : {}) }),
            });
            if (!res.ok) throw new Error(`API error: ${res.status}`);
            return res.json();
        },
    });
    return {
        ...actual,
        repoGitApi: ((client: Fake) => {
            const ws = client.workspaces;
            if (typeof ws?.gitInfo === 'function' || typeof ws?.gitInfoBatch === 'function') {
                return {
                    gitInfo: (id: string, o?: Opts) => ws!.gitInfo!(id, ...(o?.refresh ? [{ refresh: true }] : [])),
                    gitInfoBatch: (ids: string[], o?: Opts) => ws!.gitInfoBatch!(ids, ...(o ? [o] : [])),
                };
            }
            if (typeof client.request === 'function') {
                const request = client.request.bind(client);
                return {
                    gitInfo: (id: string, o: Opts = {}) => request(`/workspaces/${enc(id)}/git-info`, { ...(o.refresh ? { query: { refresh: true } } : {}), signal: o.signal }),
                    gitInfoBatch: (ids: string[], o: Opts = {}) => request('/git-info/batch', {
                        method: 'POST', signal: o.signal,
                        body: { workspaceIds: [...ids], ...(o.trigger ? { trigger: o.trigger } : {}), ...(o.refresh ? { refresh: true } : {}) },
                    }),
                };
            }
            return actual.repoGitApi(client as never);
        }) as typeof actual.repoGitApi,
        repoGitApiAt: ((apiBase: string) => viaFetch(apiBase)) as unknown as typeof actual.repoGitApiAt,
    };
});
