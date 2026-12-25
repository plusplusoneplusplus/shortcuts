import { describe, it, expect, beforeEach, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/api/providerModels');
vi.unmock('../../../src/react/api/agentProviders');
import { agentProvidersApi } from '../../../src/react/api/agentProviders';

function connectResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const bodyText = (body: unknown) => typeof body === 'string' ? body : body ? new TextDecoder().decode(body as Uint8Array) : '{}';
const RPC = 'https://remote.test/rpc/coc.v1.ExtensionService/';

describe('agentProvidersApi over ExtensionService providers', () => {
    let fetchMock: ReturnType<typeof vi.fn>;
    const client = () => ({ options: { baseUrl: 'https://remote.test', apiBasePath: '/api', fetch: ((...args: Parameters<typeof fetch>) => fetchMock(...args)) as typeof fetch } });
    const call = (i = 0) => ({ url: String(fetchMock.mock.calls[i][0]), body: JSON.parse(bodyText(fetchMock.mock.calls[i][1]?.body)) });

    beforeEach(() => { fetchMock = vi.fn(); });

    it('lists every provider status in the dashboard shape', async () => {
        fetchMock.mockResolvedValueOnce(connectResponse({
            extensions: [
                { id: 'provider:copilot', name: 'Copilot', enabled: true, agentProvider: { available: true, locked: true } },
                { id: 'provider:codex', name: 'Codex', enabled: true, agentProvider: { unavailableReason: 'not signed in', installStatus: 'installed', toolVersion: '0.179.0' } },
                { id: 'provider:claude', name: 'Claude', agentProvider: { installStatus: 'not-installed' } },
            ],
        }));
        const res = await agentProvidersApi(client()).list();
        expect(call()).toEqual({ url: `${RPC}ListExtensions`, body: { kinds: ['EXTENSION_KIND_PROVIDER'] } });
        expect(res.providers).toEqual([
            { id: 'copilot', label: 'Copilot', enabled: true, available: true, locked: true },
            { id: 'codex', label: 'Codex', enabled: true, available: false, reason: 'not signed in', installStatus: 'installed', toolVersion: '0.179.0' },
            { id: 'claude', label: 'Claude', enabled: false, available: false, installStatus: 'not-installed' },
        ]);
    });

    it('reads and replaces effort tiers', async () => {
        fetchMock.mockResolvedValueOnce(connectResponse({ extension: { id: 'provider:codex', agentProvider: {
            effortTiers: { low: { model: 'm1', effort: 'low', source: 'config' }, high: { model: 'm2', source: 'default' } },
            effortTierDefaults: { high: { model: 'm2' } },
        } } }));
        const got = await agentProvidersApi(client()).getEffortTiers('codex');
        expect(call()).toEqual({ url: `${RPC}GetExtension`, body: { id: 'provider:codex' } });
        expect(got).toEqual({
            provider: 'codex',
            effortTiers: { low: { model: 'm1', reasoningEffort: 'low', source: 'config' }, high: { model: 'm2', reasoningEffort: null, source: 'default' } },
            defaults: { high: { model: 'm2', reasoningEffort: null } },
        });

        fetchMock.mockResolvedValueOnce(connectResponse({ extension: { id: 'provider:codex', agentProvider: { effortTiers: { low: { model: 'm1', source: 'config' } } } } }));
        await agentProvidersApi(client()).replaceEffortTiers('codex', { low: { model: 'm1', reasoningEffort: null }, medium: { model: 'm3', reasoningEffort: 'high' } });
        expect(call(1)).toEqual({
            url: `${RPC}UpdateExtension`,
            body: {
                extension: { id: 'provider:codex', agentProvider: { effortTiers: { low: { model: 'm1' }, medium: { model: 'm3', effort: 'high' } } } },
                updateMask: 'agentProvider.effortTiers',
            },
        });
    });

    it('starts an install and reads its status from the provider list', async () => {
        fetchMock.mockResolvedValueOnce(connectResponse({ extension: { id: 'provider:claude', agentProvider: { installStatus: 'installing' } } }));
        expect(await agentProvidersApi(client()).installProvider('claude')).toEqual({ status: 'installing' });
        expect(call()).toEqual({ url: `${RPC}InstallExtension`, body: { kind: 'EXTENSION_KIND_PROVIDER', source: 'claude' } });

        fetchMock.mockResolvedValueOnce(connectResponse({ extensions: [{ id: 'provider:claude', agentProvider: { installStatus: 'install-failed', installError: 'npm broke' } }] }));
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
        expect(call()).toEqual({ url: `${RPC}QueryModel`, body: { provider: 'claude', prompt: 'hello', model: 'm1', timeoutMs: 60000 } });

        fetchMock.mockResolvedValueOnce(connectResponse({ code: 'unknown', message: 'quota exceeded' }, 500));
        const failed = await agentProvidersApi(client()).queryModel('claude', { prompt: 'hello' });
        expect(failed).toMatchObject({ success: false, provider: 'claude', error: 'quota exceeded' });
    });
});
