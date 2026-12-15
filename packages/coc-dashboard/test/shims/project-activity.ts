import { vi } from 'vitest';

// The project chat feed and Pull all go over ChatService.ListChats
// (project_feed) and GitService.Run (pull_all) via api/projectActivity.
// Component tests fake them the REST-era way, as `client.request` calls to
// `/repo-groups/:id/chats` and `/repo-groups/:id/git/pull-all`. Route
// `projectActivity(client)` to those fakes when the client has `request`;
// a client without it uses the real RPC facade. Tests of api/projectActivity
// itself call `vi.unmock` on this module.
vi.mock('../../src/react/api/projectActivity', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/projectActivity')>();
    type Fake = { request?: (path: string, o?: Record<string, unknown>) => Promise<any> };
    const enc = encodeURIComponent;
    return {
        ...actual,
        projectActivity: ((client: Fake) => {
            if (typeof client.request !== 'function') {return actual.projectActivity(client as never);}
            const request = client.request.bind(client);
            return {
                chats: (id: string, query: Record<string, any> = {}, o: { signal?: AbortSignal } = {}) => {
                    const params: Record<string, string | number> = {};
                    if (query.limit !== undefined) {params.limit = query.limit;}
                    if (query.cursor) {params.cursor = query.cursor;}
                    if (query.owners?.length) {params.owners = query.owners.join(',');}
                    if (query.statuses?.length) {params.statuses = query.statuses.join(',');}
                    if (query.archived) {params.archived = query.archived;}
                    if (query.type) {params.type = query.type;}
                    if (query.q) {params.q = query.q;}
                    return request(`/repo-groups/${enc(id)}/chats`, { query: params, signal: o.signal });
                },
                pullAll: (id: string) => request(`/repo-groups/${enc(id)}/git/pull-all`, { method: 'POST', body: {} }),
            };
        }) as typeof actual.projectActivity,
    };
});
