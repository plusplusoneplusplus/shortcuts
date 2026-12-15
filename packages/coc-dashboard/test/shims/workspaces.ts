import { vi } from 'vitest';

// The workspace registry goes over ProjectService (repos/projectRepos). Many
// component tests fake it on the client they hand in: as
// `client.workspaces.list/register/update/delete/discover/reportActiveWorkspace`,
// or as `client.request('/workspaces' …)` answers, in workspace-row shapes.
// Route `repoClient(client)` and `listWorkspaceRows(client)` to those fakes (a
// fake method wins, else `client.request`); a client with neither uses the
// real RPC. Tests of projectRepos itself call `vi.unmock` on it.
vi.mock('../../src/react/repos/projectRepos', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/repos/projectRepos')>();
    const { create } = await import('@bufbuild/protobuf');
    const { RepoSchema } = await import('@plusplusoneplusplus/coc-api');
    type Fn = (...args: any[]) => Promise<any>;
    type Fake = {
        workspaces?: Partial<Record<'list' | 'register' | 'update' | 'delete' | 'discover' | 'reportActiveWorkspace', Fn>>;
        request?: (path: string, o?: Record<string, unknown>) => Promise<any>;
    };
    const enc = encodeURIComponent;
    const MASK: Record<string, string> = { name: 'name', color: 'color', root_path: 'rootPath', remote_url: 'remoteUrl', description: 'description' };
    const KEEP = ['id', 'name', 'rootPath', 'remoteUrl', 'description', 'color', 'copyPath', 'virtual', 'isGitRepo', 'projectIcon', 'projectColor'];
    const repo = (row: Record<string, any>) => create(RepoSchema, {
        ...Object.fromEntries(KEEP.filter(k => row[k] !== undefined && row[k] !== null).map(k => [k, row[k]])),
        ...(row.wsl ? { wsl: { distro: row.wsl.distro ?? '' } } : {}),
    });
    const faked = (client: Fake) => {
        const ws = client?.workspaces ?? {};
        const hasFake = (['list', 'register', 'update', 'delete', 'discover', 'reportActiveWorkspace'] as const).some(m => typeof ws[m] === 'function');
        if (!hasFake && typeof client?.request !== 'function') {return null;}
        const request = (path: string, o?: Record<string, unknown>) => {
            if (typeof client.request !== 'function') {return Promise.reject(new Error(`no fake for ${path}`));}
            return client.request(path, o);
        };
        return {
            list: (signal?: AbortSignal) => (ws.list ? ws.list() : request('/workspaces', signal ? { signal } : undefined))
                .then((body: any) => (Array.isArray(body) ? body : Array.isArray(body?.workspaces) ? body.workspaces : []) as Record<string, unknown>[]),
            register: (req: unknown) => ws.register ? ws.register(req) : request('/workspaces', { method: 'POST', body: req }),
            update: (id: string, updates: unknown) => ws.update ? ws.update(id, updates) : request(`/workspaces/${enc(id)}`, { method: 'PATCH', body: updates }),
            delete: (id: string) => ws.delete ? ws.delete(id) : request(`/workspaces/${enc(id)}`, { method: 'DELETE' }),
            discover: (path: string) => ws.discover ? ws.discover(path) : request('/workspaces/discover', { query: { path } }),
            report: (req: unknown) => ws.reportActiveWorkspace ? ws.reportActiveWorkspace(req) : request('/workspaces/active', { method: 'POST', body: req }),
        };
    };
    return {
        ...actual,
        listWorkspaceRows: (async (client: Fake, signal?: AbortSignal) => {
            const fake = faked(client);
            return fake ? fake.list(signal) : actual.listWorkspaceRows(client as never, signal);
        }) as unknown as typeof actual.listWorkspaceRows,
        repoClient: ((client: Fake) => {
            const fake = faked(client);
            if (!fake) {return actual.repoClient(client as never);}
            return {
                listRepos: async (req: { all?: boolean; discoverPath?: string }) => req.discoverPath
                    ? { repos: ((await fake.discover(req.discoverPath))?.repos ?? []).map((r: { path: string; name: string }) => repo({ rootPath: r.path, name: r.name })) }
                    : { repos: (await fake.list()).map(repo) },
                createRepo: async (req: Record<string, string>) => {
                    const body = Object.fromEntries(Object.entries(req).filter(([k, v]) => k !== '$typeName' && v));
                    return { repo: repo(await fake.register(body) ?? {}) };
                },
                updateRepo: async (req: { repo: Record<string, unknown>; updateMask: { paths: string[] } }) => {
                    const updates = Object.fromEntries(req.updateMask.paths.map(p => [MASK[p] ?? p, req.repo[MASK[p] ?? p]]));
                    const answer = await fake.update(String(req.repo.id), updates);
                    return { repo: repo(answer?.workspace ?? answer ?? { id: req.repo.id }) };
                },
                deleteRepo: async (req: { id: string }) => { await fake.delete(req.id); return {}; },
                reportActiveRepo: async (req: { clientId: string; repoId: string }) => {
                    const answer = await fake.report({ clientId: req.clientId, workspaceId: req.repoId || null });
                    return { activeRepoIds: answer?.activeWorkspaceIds ?? [] };
                },
            } as unknown as ReturnType<typeof actual.repoClient>;
        }) as typeof actual.repoClient,
    };
});
