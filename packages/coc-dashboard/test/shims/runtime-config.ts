import { vi } from 'vitest';

// Runtime config (feature flags) comes from ServerService.GetServer
// (api/runtimeConfig). Component tests fake it the REST-era way: as fetches to
// `/api/config/runtime` (also what fetchRuntimeConfig falls back to for servers
// without Server.features), or as `client.request('/config/runtime')` on a
// client fake without `options`. Route there. Tests of api/runtimeConfig
// itself call `vi.unmock` on this module.
vi.mock('../../src/react/api/runtimeConfig', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/runtimeConfig')>();
    type Request = (path: string, init?: { signal?: AbortSignal }) => Promise<unknown>;
    type Target = { apiBase: string; fetch?: typeof fetch; request?: Request };
    return {
        ...actual,
        runtimeTargetOf: ((client: { options?: never; request?: Request }) =>
            client.options ? actual.runtimeTargetOf(client as never) : { apiBase: '', request: client.request?.bind(client) }) as unknown as typeof actual.runtimeTargetOf,
        fetchRuntimeConfig: (async (target: Target, options: { signal?: AbortSignal } = {}) => {
            if (target.request) {return options.signal ? target.request('/config/runtime', { signal: options.signal }) : target.request('/config/runtime');}
            const url = `${target.apiBase.replace(/\/+$/, '')}/config/runtime`;
            const doFetch = target.fetch ?? fetch;
            const response = await (options.signal ? doFetch(url, { signal: options.signal }) : doFetch(url));
            if (!response.ok) {throw new Error(`HTTP ${response.status}`);}
            return response.json();
        }) as unknown as typeof actual.fetchRuntimeConfig,
    };
});
