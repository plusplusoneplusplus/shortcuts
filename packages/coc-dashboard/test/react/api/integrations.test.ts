import { describe, expect, it, vi } from 'vitest';

vi.unmock('../../../src/react/api/integrations');
vi.unmock('../../../src/react/api/runtimeConfig');
const { browserSitesApi, integrationCredentialsApi, repoInstructionsApi } = await import('../../../src/react/api/integrations');
const { fetchRuntimeConfig } = await import('../../../src/react/api/runtimeConfig');

type Call = { url: string; body: any };

function fake(answer: (call: Call) => { status?: number; body: unknown }) {
    const calls: Call[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
        const raw = init?.body;
        const text = typeof raw === 'string' ? raw : raw ? new TextDecoder().decode(raw as Uint8Array) : '';
        const call = { url: String(url), body: text ? JSON.parse(text) : undefined };
        calls.push(call);
        const { status = 200, body } = answer(call);
        return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    });
    return { client: { options: { baseUrl: 'https://m.test', apiBasePath: '/api', fetch } } as never, fetch, calls };
}

const RPC = 'https://m.test/rpc/coc.v1.SettingService';

describe('repoInstructionsApi', () => {
    it('reads every mode, null when unset, and writes or deletes one mode by mask', async () => {
        const { client, calls } = fake(call => ({ body: { instructions: call.url.endsWith('/GetRepoInstructions') ? { base: 'Be brief.' } : { ask: 'Ask first.' } } }));
        const api = repoInstructionsApi(client);
        expect(await api.get('repo/a')).toEqual({ base: 'Be brief.', ask: null, autopilot: null });
        expect(calls[0]).toEqual({ url: `${RPC}/GetRepoInstructions`, body: { repoId: 'repo/a' } });
        expect(await api.save('repo/a', 'ask', 'Ask first.')).toEqual({ base: null, ask: 'Ask first.', autopilot: null });
        expect(calls[1].body).toEqual({ repoId: 'repo/a', instructions: { ask: 'Ask first.' }, updateMask: 'ask' });
        await api.remove('repo/a', 'base');
        expect(calls[2].body).toEqual({ repoId: 'repo/a', instructions: {}, updateMask: 'base' });
    });
});

describe('integrationCredentialsApi', () => {
    it('reads credentials and saves one field by mask', async () => {
        const { client, calls } = fake(() => ({ body: { credentials: { adoOrgUrl: 'https://dev.azure.com/org', hasTavilyApiKey: true } } }));
        const api = integrationCredentialsApi(client);
        expect(await api.get()).toEqual({ adoOrgUrl: 'https://dev.azure.com/org', hasTavilyApiKey: true });
        await api.saveAdoOrgUrl('https://dev.azure.com/org');
        expect(calls[1]).toEqual({ url: `${RPC}/UpdateIntegrationCredentials`, body: { updateMask: 'adoOrgUrl', adoOrgUrl: 'https://dev.azure.com/org' } });
        await api.saveTavilyApiKey('tvly-key');
        expect(calls[2].body).toEqual({ updateMask: 'tavilyApiKey', tavilyApiKey: 'tvly-key' });
    });
});

describe('browserSitesApi', () => {
    it('lists, adds and removes sites; a site that is not listed answers null', async () => {
        const { client } = fake(call => {
            if (call.url.endsWith('/ListBrowserApprovedSites')) {return { body: { sites: ['example.com'] } };}
            if (call.url.endsWith('/CreateBrowserApprovedSite')) {return { body: { site: 'google.com', added: true, sites: ['example.com', 'google.com'] } };}
            return call.body.site === 'gone.com'
                ? { status: 404, body: { code: 'not_found', message: 'not listed' } }
                : { body: { sites: [] } };
        });
        const api = browserSitesApi(client);
        expect(await api.list()).toEqual(['example.com']);
        expect(await api.add('https://mail.google.com')).toEqual({ site: 'google.com', added: true, sites: ['example.com', 'google.com'] });
        expect(await api.remove('example.com')).toEqual([]);
        expect(await api.remove('gone.com')).toBeNull();
    });

    it('throws other errors with the server message', async () => {
        const { client } = fake(() => ({ status: 400, body: { code: 'invalid_argument', message: 'Enter a valid URL.' } }));
        await expect(browserSitesApi(client).add('ftp://x')).rejects.toMatchObject({ rawMessage: 'Enter a valid URL.' });
    });
});

describe('fetchRuntimeConfig', () => {
    it('reads Server.features from GetServer', async () => {
        const { fetch, calls } = fake(() => ({ body: { server: { name: 'devbox', features: { serversEnabled: true }, configRevision: '4', bindAddress: '0.0.0.0' } } }));
        expect(await fetchRuntimeConfig({ apiBase: 'https://m.test/api', fetch })).toEqual({
            revision: 4, features: { serversEnabled: true }, hostname: 'devbox', bindAddress: '0.0.0.0',
        });
        expect(calls.map(c => c.url)).toEqual(['https://m.test/rpc/coc.v1.ServerService/GetServer']);
    });

    it('falls back to the old route for servers without Server.features', async () => {
        const legacy = { revision: 2, features: { serversEnabled: false }, hostname: 'old' };
        const { fetch, calls } = fake(call => (call.url.endsWith('/GetServer') ? { body: { server: { name: 'old' } } } : { body: legacy }));
        expect(await fetchRuntimeConfig({ apiBase: 'https://m.test/api', fetch })).toEqual(legacy);
        expect(calls.map(c => c.url)).toEqual(['https://m.test/rpc/coc.v1.ServerService/GetServer', 'https://m.test/api/config/runtime']);
    });

    it('also falls back when the server has no ServerService, and throws when neither answers', async () => {
        const { fetch } = fake(() => ({ status: 404, body: {} }));
        await expect(fetchRuntimeConfig({ apiBase: 'https://m.test/api', fetch })).rejects.toThrow('HTTP 404');
    });
});
