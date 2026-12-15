import { vi } from 'vitest';

// The workspace list and edits go over ProjectService (api/workspaces). Component
// tests fake them the REST-era way: as `client.workspaces.list/register/update/
// delete/discover/reportActiveWorkspace` on the client they hand in, or as
// fetches to `/api/workspaces`, `/api/workspaces/:id`, `/api/workspaces/discover`
// and `/api/workspaces/active`. Route `workspacesApi(client)` to those fakes
// (a fake method wins, else the old route through `client.request`); a client
// with neither uses the real RPC facade. Tests of api/workspaces itself call
// `vi.unmock` on this module.
vi.mock('../../src/react/api/workspaces', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/workspaces')>();
    type Fn = (...args: any[]) => Promise<any>;
    type Fake = {
        workspaces?: Partial<Record<'list' | 'register' | 'update' | 'delete' | 'discover' | 'reportActiveWorkspace', Fn>>;
        request?: (path: string, o?: Record<string, unknown>) => Promise<any>;
    };
    const enc = encodeURIComponent;
    return {
        ...actual,
        workspacesApi: ((client: Fake) => {
            const ws = client.workspaces ?? {};
            const hasFake = (['list', 'register', 'update', 'delete', 'discover', 'reportActiveWorkspace'] as const).some(m => typeof ws[m] === 'function');
            if (!hasFake && typeof client.request !== 'function') {return actual.workspacesApi(client as never);}
            const request = (path: string, o?: Record<string, unknown>) => {
                if (typeof client.request !== 'function') {return Promise.reject(new Error(`no fake for ${path}`));}
                return client.request(path, o);
            };
            return {
                list: (o?: { signal?: AbortSignal }) => ws.list ? ws.list() : request('/workspaces', o?.signal ? { signal: o.signal } : undefined),
                register: (req: unknown) => ws.register ? ws.register(req) : request('/workspaces', { method: 'POST', body: req }),
                update: (id: string, updates: unknown) => ws.update ? ws.update(id, updates) : request(`/workspaces/${enc(id)}`, { method: 'PATCH', body: updates }),
                delete: (id: string) => ws.delete ? ws.delete(id) : request(`/workspaces/${enc(id)}`, { method: 'DELETE' }),
                discover: (path: string) => ws.discover ? ws.discover(path) : request('/workspaces/discover', { query: { path } }),
                reportActiveWorkspace: (req: unknown) => ws.reportActiveWorkspace ? ws.reportActiveWorkspace(req) : request('/workspaces/active', { method: 'POST', body: req }),
            };
        }) as typeof actual.workspacesApi,
    };
});
