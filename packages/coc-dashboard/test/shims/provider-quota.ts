import { vi } from 'vitest';

// Provider quota goes over ExtensionService.ListExtensions `provider_quota`
// (api/providerQuota). Component tests fake it either as
// `client.admin.getAgentProvidersQuota` on the client they hand in (or a
// mocked getSpaCocClient / getCocClientFor), or as fetches to the old
// `/api/agent-providers/quota` route; route `providerQuotaApi(client)` to the
// first, else to that route. Tests of api/providerQuota itself call
// `vi.unmock` on this module.
vi.mock('../../src/react/api/providerQuota', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/providerQuota')>();
    type Client = {
        admin?: { getAgentProvidersQuota?: (options?: unknown) => Promise<unknown> };
        options?: { baseUrl?: string; apiBasePath?: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> };
    };
    return {
        ...actual,
        providerQuotaApi: ((client: Client) => {
            const fake = client.admin?.getAgentProvidersQuota;
            if (typeof fake === 'function') {
                return { getAgentProvidersQuota: (options?: unknown) => fake.call(client.admin, options) };
            }
            return {
                async getAgentProvidersQuota(options: { force?: boolean } = {}) {
                    const base = `${client.options?.baseUrl ?? ''}${client.options?.apiBasePath ?? '/api'}`;
                    const doFetch = client.options?.fetch ?? ((url: string, init?: RequestInit) => fetch(url, init));
                    const res = await doFetch(`${base}/agent-providers/quota${options.force ? '?force=1' : ''}`);
                    if (!res.ok) {throw new Error(`HTTP ${res.status}`);}
                    return res.json();
                },
            };
        }) as unknown as typeof actual.providerQuotaApi,
    };
});
