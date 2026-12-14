import { describe, it, expect, beforeEach, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/api/providerModels');
vi.unmock('../../../src/react/api/agentProviders');
import { agentProvidersApi } from '../../../src/react/api/agentProviders';

function connectResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const bodyText = (body: unknown) => typeof body === 'string' ? body : body ? new TextDecoder().decode(body as Uint8Array) : '{}';

describe('agentProvidersApi over ProviderService RPC', () => {
    let fetchMock: ReturnType<typeof vi.fn>;
    const client = () => ({ options: { baseUrl: 'https://remote.test', apiBasePath: '/api', fetch: ((...args: Parameters<typeof fetch>) => fetchMock(...args)) as typeof fetch } });
    const call = (i = 0) => ({ url: String(fetchMock.mock.calls[i][0]), body: JSON.parse(bodyText(fetchMock.mock.calls[i][1]?.body)) });

    beforeEach(() => { fetchMock = vi.fn(); });

    it('lists every provider status in the old shape', async () => {
        fetchMock.mockResolvedValueOnce(connectResponse({
            providers: [
                { id: 'copilot', name: 'Copilot', available: true, enabled: true, locked: true },
                { id: 'codex', name: 'Codex', unavailableReason: 'not signed in', enabled: true, installStatus: 'installed' },
                { id: 'claude', name: 'Claude', installStatus: 'not-installed' },
            ],
        }));
        const res = await agentProvidersApi(client()).list();
        expect(call()).toEqual({ url: 'https://remote.test/rpc/coc.v1.ProviderService/ListProviders', body: { includeDisabled: true, statusOnly: true } });
        expect(res.providers).toEqual([
            { id: 'copilot', label: 'Copilot', enabled: true, available: true, locked: true },
            { id: 'codex', label: 'Codex', enabled: true, available: false, reason: 'not signed in', installStatus: 'installed' },
            { id: 'claude', label: 'Claude', enabled: false, available: false, installStatus: 'not-installed' },
        ]);
    });

    it('falls back to the REST route on servers without ProviderService', async () => {
        fetchMock
            .mockResolvedValueOnce(new Response('not found', { status: 404 }))
            .mockResolvedValueOnce(connectResponse({ providers: [{ id: 'copilot', label: 'Copilot', enabled: true, available: true }] }));
        const res = await agentProvidersApi(client()).list();
        expect(String(fetchMock.mock.calls[1][0])).toBe('https://remote.test/api/agent-providers');
        expect(res.providers[0]?.id).toBe('copilot');
    });

    it('reads and replaces effort tiers', async () => {
        fetchMock.mockResolvedValueOnce(connectResponse({
            tiers: { low: { model: 'm1', effort: 'low', source: 'config' }, high: { model: 'm2', source: 'default' } },
            defaults: { high: { model: 'm2' } },
        }));
        const got = await agentProvidersApi(client()).getEffortTiers('codex');
        expect(call()).toEqual({ url: 'https://remote.test/rpc/coc.v1.ProviderService/GetEffortTiers', body: { provider: 'codex' } });
        expect(got).toEqual({
            provider: 'codex',
            effortTiers: { low: { model: 'm1', reasoningEffort: 'low', source: 'config' }, high: { model: 'm2', reasoningEffort: null, source: 'default' } },
            defaults: { high: { model: 'm2', reasoningEffort: null } },
        });

        fetchMock.mockResolvedValueOnce(connectResponse({ tiers: { low: { model: 'm1', source: 'config' } } }));
        await agentProvidersApi(client()).replaceEffortTiers('codex', { low: { model: 'm1', reasoningEffort: null }, medium: { model: 'm3', reasoningEffort: 'high' } });
        expect(call(1)).toEqual({
            url: 'https://remote.test/rpc/coc.v1.ProviderService/SetEffortTiers',
            body: { provider: 'codex', tiers: { low: { model: 'm1' }, medium: { model: 'm3', effort: 'high' } } },
        });
    });

    it('starts an install and reads its status from the provider list', async () => {
        fetchMock.mockResolvedValueOnce(connectResponse({ status: 'installing', message: 'Installing x' }));
        expect(await agentProvidersApi(client()).installProvider('claude')).toEqual({ status: 'installing', message: 'Installing x' });
        expect(call().url).toBe('https://remote.test/rpc/coc.v1.ProviderService/InstallProvider');

        fetchMock.mockResolvedValueOnce(connectResponse({ providers: [{ id: 'claude', installStatus: 'install-failed', installError: 'npm broke' }] }));
        expect(await agentProvidersApi(client()).getProviderInstallStatus('claude')).toEqual({ status: 'install-failed', error: 'npm broke' });
    });

    it('treats an install already running as installing', async () => {
        fetchMock.mockResolvedValueOnce(connectResponse({ code: 'already_exists', message: 'Install already in progress' }, 409));
        expect(await agentProvidersApi(client()).installProvider('codex')).toEqual({ status: 'installing', message: 'Install already in progress' });
    });

    it('answers a model query, and a provider error as success: false', async () => {
        fetchMock.mockResolvedValueOnce(connectResponse({ response: 'hi', model: 'm1', sessionId: 's1', durationMs: '12' }));
        expect(await agentProvidersApi(client()).queryModel('claude', { prompt: 'hello', model: 'm1', timeoutMs: 60_000 })).toEqual({
            success: true, provider: 'claude', response: 'hi', model: 'm1', sessionId: 's1', durationMs: 12,
        });
        expect(call().body).toEqual({ provider: 'claude', prompt: 'hello', model: 'm1', timeoutMs: 60000 });

        fetchMock.mockResolvedValueOnce(connectResponse({ code: 'unknown', message: 'quota exceeded' }, 500));
        const failed = await agentProvidersApi(client()).queryModel('claude', { prompt: 'hello' });
        expect(failed).toMatchObject({ success: false, provider: 'claude', error: 'quota exceeded' });
    });
});
