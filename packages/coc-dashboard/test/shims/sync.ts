import { vi } from 'vitest';

// The notes mirror (My Work git sync) goes over GitService (api/notesMirror).
// Component tests fake it the REST-era way: as `client.sync.getStatus/trigger`
// on the client they hand in, or as fetches to
// `/api/workspaces/:id/sync/status` and `/api/workspaces/:id/sync/trigger`.
// Route `notesMirrorApi(client)` to those fakes (a fake method wins, else the
// old route through `client.request`); a client with neither uses the real
// RPC facade. Tests of api/notesMirror itself call `vi.unmock` on this module.
vi.mock('../../src/react/api/notesMirror', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/notesMirror')>();
    type Fn = (...args: any[]) => Promise<any>;
    type Fake = {
        sync?: Partial<Record<'getStatus' | 'trigger', Fn>>;
        request?: (path: string, o?: Record<string, unknown>) => Promise<any>;
    };
    const enc = encodeURIComponent;
    return {
        ...actual,
        notesMirrorApi: ((client: Fake) => {
            const fake = client.sync ?? {};
            const hasFake = typeof fake.getStatus === 'function' || typeof fake.trigger === 'function';
            if (!hasFake && typeof client.request !== 'function') {return actual.notesMirrorApi(client as never);}
            const request = (path: string, o?: Record<string, unknown>) => {
                if (typeof client.request !== 'function') {return Promise.reject(new Error(`no fake for ${path}`));}
                return client.request(path, o);
            };
            return {
                getStatus: (id: string) => fake.getStatus ? fake.getStatus(id) : request(`/workspaces/${enc(id)}/sync/status`),
                trigger: (id: string) => fake.trigger ? fake.trigger(id) : request(`/workspaces/${enc(id)}/sync/trigger`, { method: 'POST' }),
            };
        }) as typeof actual.notesMirrorApi,
    };
});
