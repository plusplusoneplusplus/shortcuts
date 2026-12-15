import { vi } from 'vitest';

// Repo group CRUD, thread marks and the access snapshot go over ProjectService
// (api/repoGroups). Component tests fake them the REST-era way: as
// `client.request` calls to `/repo-groups`, `/repo-groups/:id` (GET, PATCH,
// DELETE), `/repo-groups/:id/threads` and `/repo-groups/access`, or as
// fetches to those `/api` URLs. Route `repoGroupsApi(client)` through
// `client.request` with the old arguments; a client without one uses the real
// RPC facade. Tests of api/repoGroups itself call `vi.unmock` on this module.
vi.mock('../../src/react/api/repoGroups', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/repoGroups')>();
    type Fake = { request?: (path: string, o?: Record<string, unknown>) => Promise<any> };
    const enc = encodeURIComponent;
    return {
        ...actual,
        repoGroupsApi: ((client: Fake) => {
            if (typeof client.request !== 'function') {return actual.repoGroupsApi(client as never);}
            const request = client.request.bind(client);
            return {
                get: (id: string) => request(`/repo-groups/${enc(id)}`),
                update: (id: string, updates: unknown) => request(`/repo-groups/${enc(id)}`, { method: 'PATCH', body: updates }),
                create: (body: unknown) => request('/repo-groups', { method: 'POST', body }),
                delete: (id: string) => request(`/repo-groups/${enc(id)}`, { method: 'DELETE' }),
                updateThreads: (id: string, body: unknown) => request(`/repo-groups/${enc(id)}/threads`, { method: 'POST', body }),
                access: (groupId?: string) => request(`/repo-groups/access${groupId ? `?groupId=${enc(groupId)}` : ''}`),
            };
        }) as unknown as typeof actual.repoGroupsApi,
    };
});
