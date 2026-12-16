import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/api/providerModels');
import {
    getModelEfforts,
    listProviderModels,
    providerTargetFor,
    setEnabledModels,
    setModelEffort,
} from '../../../src/react/api/providerModels';

/** A Connect unary JSON answer (or a Connect error when status is not 2xx). */
function connectResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const bodyText = (body: unknown) => typeof body === 'string' ? body : body ? new TextDecoder().decode(body as Uint8Array) : '{}';

describe('providerModels over ExtensionService providers', () => {
    let fetchMock: ReturnType<typeof vi.fn>;
    const target = { apiBase: 'https://remote.test/api', fetch: (...args: Parameters<typeof fetch>) => fetchMock(...args) };

    beforeEach(() => {
        fetchMock = vi.fn();
    });
    afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

    it('relays a model probe from a non-loopback page without nesting an existing relay', async () => {
        vi.stubGlobal('location', { origin: 'http://100.64.0.2:4000' });
        const remote = 'http://localhost:4996';
        const relayed = 'http://100.64.0.2:4000/remote/http%3A%2F%2Flocalhost%3A4996';
        expect(providerTargetFor(remote).apiBase).toBe(relayed);
        expect(providerTargetFor(relayed).apiBase).toBe(relayed);
        fetchMock.mockResolvedValueOnce(connectResponse({ extension: { agentProvider: { models: [] } } }));
        await listProviderModels('copilot', { ...providerTargetFor(remote), fetch: target.fetch });
        expect(String(fetchMock.mock.calls[0][0])).toBe(`${relayed}/rpc/coc.v1.ExtensionService/GetExtension`);
    });

    it('maps the provider catalog to the dashboard catalog shape', async () => {
        fetchMock.mockResolvedValueOnce(connectResponse({ extension: { id: 'provider:copilot', agentProvider: {
            models: [
                {
                    id: 'gpt-5', name: 'GPT-5', efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'high',
                    enabled: true, contextWindowTokens: '400000', maxPromptTokens: '272000', vision: true,
                    billingMultiplier: 2, longContextMaxTokens: '1000000',
                },
                { id: 'mini', name: 'mini' },
            ],
        } } }));
        const res = await listProviderModels('copilot', target);
        expect(String(fetchMock.mock.calls[0][0])).toBe('https://remote.test/rpc/coc.v1.ExtensionService/GetExtension');
        expect(JSON.parse(bodyText(fetchMock.mock.calls[0][1]?.body))).toEqual({ id: 'provider:copilot' });
        expect(res).toEqual({
            provider: 'copilot',
            models: [
                {
                    id: 'gpt-5', name: 'GPT-5', enabled: true,
                    supportedReasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high',
                    capabilities: {
                        supports: { vision: true, reasoningEffort: true },
                        limits: { max_context_window_tokens: 400000, max_prompt_tokens: 272000 },
                    },
                    billing: { multiplier: 2, tokenPrices: { longContext: { contextMax: 1000000 } } },
                },
                {
                    id: 'mini', enabled: false, supportedReasoningEfforts: [],
                    capabilities: {
                        supports: { vision: false, reasoningEffort: false },
                        limits: { max_context_window_tokens: undefined, max_prompt_tokens: undefined },
                    },
                },
            ],
        });
    });

    it('saves enabled models and efforts', async () => {
        const answer = (agentProvider: object) => connectResponse({ extension: { id: 'provider:codex', agentProvider } });
        fetchMock
            .mockResolvedValueOnce(answer({ enabledModels: ['a'] }))
            .mockResolvedValueOnce(answer({ modelEfforts: { a: 'low', b: 'low' } }))
            .mockResolvedValueOnce(answer({ modelEfforts: { a: 'low', b: 'low' } }))
            .mockResolvedValueOnce(answer({ modelEfforts: { a: 'high', b: 'low' } }));
        expect(await setEnabledModels('codex', ['a'], target)).toEqual({ provider: 'codex', enabledModels: ['a'] });
        expect(await getModelEfforts('codex', target)).toEqual({ provider: 'codex', reasoningEfforts: { a: 'low', b: 'low' } });
        expect(await setModelEffort('codex', 'a', 'high', target)).toEqual({ provider: 'codex', reasoningEfforts: { a: 'high', b: 'low' } });
        const calls = fetchMock.mock.calls.map(([url, init]) => [String(url).replace(/^.*ExtensionService\//, ''), JSON.parse(bodyText(init?.body))]);
        expect(calls).toEqual([
            ['UpdateExtension', { extension: { id: 'provider:codex', agentProvider: { enabledModels: ['a'] } }, updateMask: 'agentProvider.enabledModels' }],
            ['GetExtension', { id: 'provider:codex' }],
            ['GetExtension', { id: 'provider:codex' }],
            ['UpdateExtension', { extension: { id: 'provider:codex', agentProvider: { modelEfforts: { a: 'high', b: 'low' } } }, updateMask: 'agentProvider.modelEfforts' }],
        ]);
    });

    it('turns a Connect error into a plain Error with the server message', async () => {
        fetchMock.mockResolvedValueOnce(connectResponse({ code: 'invalid_argument', message: 'unknown provider nope' }, 404));
        await expect(listProviderModels('nope', target)).rejects.toThrow('unknown provider nope');
    });
});
