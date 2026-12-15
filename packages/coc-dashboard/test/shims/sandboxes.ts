import { afterEach, vi } from 'vitest';

// Sandboxes and project sandbox threads go over SandboxService, but component
// tests fake them as `request(path, init)` on the client `getCocClientFor`
// hands out, with the old `/repo-groups/:id/remote-chats` and `/sandboxes/:id`
// paths and answers. Route `sandboxesApi(target)` to those fakes. Tests of
// api/sandboxes itself call `vi.unmock` on it.
vi.mock('../../src/react/api/sandboxes', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/sandboxes')>();
    type Requester = { request: <T>(path: string, init?: { method?: string; body?: unknown }) => Promise<T> };
    const sandboxesApi = (target?: unknown) => {
        // Resolved per call: test mocks of cocClient may export only one of the two getters.
        const pick = async (spa: boolean): Promise<Requester> => {
            const mod = await import('../../src/react/api/cocClient') as Record<string, unknown>;
            const get = (name: string) => { try { return mod[name] as ((base?: string) => Requester) | undefined; } catch { return undefined; } };
            const forBase = get('getCocClientFor');
            const spaClient = get('getSpaCocClient');
            return (spa && spaClient ? spaClient() : forBase ? forBase(typeof target === 'string' ? target : undefined) : spaClient!());
        };
        const client: Requester = { request: async (path, init) => (init ? (await pick(false)).request(path, init) : (await pick(false)).request(path)) };
        const spa: Requester = { request: async (path, init) => (init ? (await pick(true)).request(path, init) : (await pick(true)).request(path)) };
        const thread = (projectId: string, id?: string) =>
            `/repo-groups/${encodeURIComponent(projectId)}/remote-chats${id ? `/${encodeURIComponent(id)}` : ''}`;
        const sandbox = (id: string) => `/sandboxes/${encodeURIComponent(id)}`;
        return {
            listThreads: async (projectId: string) => (await client.request<{ chats?: unknown[] }>(thread(projectId)))?.chats ?? [],
            startThread: async (projectId: string, body: unknown) =>
                (await spa.request<{ chat: unknown }>(thread(projectId), { method: 'POST', body })).chat,
            deleteThread: (projectId: string, id: string) => spa.request<void>(thread(projectId, id), { method: 'DELETE' }),
            applyThread: async (projectId: string, id: string, mode: 'squash' | 'merge' = 'squash') =>
                (await spa.request<{ results: unknown[] }>(`${thread(projectId, id)}/apply`, { method: 'POST', body: { mode } })).results,
            restore: async (id: string) => (await client.request<{ sandbox?: unknown }>(`${sandbox(id)}/restore`, { method: 'POST' }))?.sandbox,
            createPullRequests: async (id: string) =>
                (await client.request<{ results: unknown[] }>(`${sandbox(id)}/pr`, { method: 'POST', body: {} })).results,
            addRepo: (id: string, repo: string) => client.request(`${sandbox(id)}/repos`, { method: 'POST', body: { repo } }),
            closeCheck: (id: string) => client.request(`${sandbox(id)}/close-check`),
            park: async (id: string, stopChats = false) =>
                (await client.request<{ sandbox?: unknown }>(`${sandbox(id)}/park`, { method: 'POST', body: stopChats ? { stopChats: true } : {} }))?.sandbox,
            status: () => actual.sandboxesApi(target as never).status(),
        };
    };
    return { ...actual, sandboxesApi: sandboxesApi as unknown as typeof actual.sandboxesApi };
});

// Sandbox thread listings are shared for a moment across callers; start each test fresh.
afterEach(async () => {
    // Tests that mock repoGroupService may leave this export out.
    try {
        const mod = await import('../../src/react/repos/repoGroupService') as { resetSandboxThreadReads?: () => void };
        mod.resetSandboxThreadReads?.();
    } catch { /* mocked without it */ }
});
