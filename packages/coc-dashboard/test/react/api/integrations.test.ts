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

const WS = { kind: 'SETTING_SCOPE_KIND_WORKSPACE', id: 'repo/a' };
const SERVER = { kind: 'SETTING_SCOPE_KIND_SERVER' };

describe('repoInstructionsApi', () => {
    it('reads every mode as WORKSPACE settings, null when unset, and writes or deletes one mode', async () => {
        const { client, calls } = fake(() => ({ body: { values: { 'instructions.base': 'Be brief.' } } }));
        const api = repoInstructionsApi(client);
        expect(await api.get('repo/a')).toEqual({ base: 'Be brief.', ask: null, autopilot: null });
        expect(calls[0]).toEqual({ url: `${RPC}/GetSettings`, body: { scope: WS, keys: ['instructions.base', 'instructions.ask', 'instructions.autopilot'] } });
        await api.save('repo/a', 'ask', 'Ask first.');
        expect(calls[1]).toEqual({ url: `${RPC}/UpdateSettings`, body: { scope: WS, values: { 'instructions.ask': 'Ask first.' } } });
        await api.remove('repo/a', 'base');
        expect(calls[2].body).toEqual({ scope: WS, removeKeys: ['instructions.base'] });
    });
});

describe('integrationCredentialsApi', () => {
    it('reads credentials as SERVER settings and saves one key', async () => {
        const { client, calls } = fake(() => ({ body: { values: { 'integrations.adoOrgUrl': 'https://dev.azure.com/org', 'integrations.hasTavilyApiKey': true } } }));
        const api = integrationCredentialsApi(client);
        expect(await api.get()).toEqual({ adoOrgUrl: 'https://dev.azure.com/org', hasTavilyApiKey: true });
        expect(calls[0].body).toEqual({ scope: SERVER, keys: ['integrations.adoOrgUrl', 'integrations.hasTavilyApiKey'] });
        await api.saveAdoOrgUrl('https://dev.azure.com/org');
        expect(calls[1]).toEqual({ url: `${RPC}/UpdateSettings`, body: { scope: SERVER, values: { 'integrations.adoOrgUrl': 'https://dev.azure.com/org' } } });
        await api.saveTavilyApiKey('tvly-key');
        expect(calls[2].body).toEqual({ scope: SERVER, values: { 'integrations.tavilyApiKey': 'tvly-key' } });
    });
});

describe('browserSitesApi', () => {
    it('lists, adds and removes sites through the browser.approvedSites setting; a site that is not listed answers null', async () => {
        let sites = ['example.com'];
        const { client, calls } = fake(call => {
            if (call.url.endsWith('/UpdateSettings')) {sites = call.body.values['browser.approvedSites'];}
            return { body: { values: { 'browser.approvedSites': sites } } };
        });
        const api = browserSitesApi(client);
        expect(await api.list()).toEqual(['example.com']);
        expect(await api.add('https://mail.google.com')).toEqual({ site: 'google.com', added: true, sites: ['example.com', 'google.com'] });
        expect(calls[2].body).toEqual({ scope: SERVER, values: { 'browser.approvedSites': ['example.com', 'google.com'] } });
        expect(await api.add('https://google.com/x')).toEqual({ site: 'google.com', added: false, sites: ['example.com', 'google.com'] });
        expect(await api.remove('example.com')).toEqual(['google.com']);
        expect(await api.remove('gone.com')).toBeNull();
    });

    it('rejects an invalid URL before calling the server and throws server errors with their message', async () => {
        const { client, calls } = fake(() => ({ status: 400, body: { code: 'invalid_argument', message: 'Enter a valid URL.' } }));
        await expect(browserSitesApi(client).add('ftp://x')).rejects.toThrow(/valid http/);
        expect(calls).toEqual([]);
        await expect(browserSitesApi(client).add('https://example.com')).rejects.toMatchObject({ rawMessage: 'Enter a valid URL.' });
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
