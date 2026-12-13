import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/api/providerModels');
import {
    getModelEfforts,
    listProviderModels,
    setEnabledModels,
    setModelEffort,
} from '../../../src/react/api/providerModels';

/** A Connect unary JSON answer (or a Connect error when status is not 2xx). */
function connectResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const bodyText = (body: unknown) => typeof body === 'string' ? body : body ? new TextDecoder().decode(body as Uint8Array) : '{}';

describe('providerModels over ProviderService RPC', () => {
    let fetchMock: ReturnType<typeof vi.fn>;
    const target = { apiBase: 'https://remote.test/api', fetch: (...args: Parameters<typeof fetch>) => fetchMock(...args) };

    beforeEach(() => {
        fetchMock = vi.fn();
    });
    afterEach(() => vi.restoreAllMocks());

    it('maps ListModels to the old catalog shape', async () => {
        fetchMock.mockResolvedValueOnce(connectResponse({
            models: [
                {
                    id: 'gpt-5', name: 'GPT-5', efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'high',
                    enabled: true, contextWindowTokens: '400000', maxPromptTokens: '272000', vision: true,
                    billingMultiplier: 2, longContextMaxTokens: '1000000',
                },
                { id: 'mini', name: 'mini' },
            ],
        }));
        const res = await listProviderModels('copilot', target);
        expect(String(fetchMock.mock.calls[0][0])).toBe('https://remote.test/rpc/coc.v1.ProviderService/ListModels');
        expect(JSON.parse(bodyText(fetchMock.mock.calls[0][1]?.body))).toEqual({ provider: 'copilot' });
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
        fetchMock
            .mockResolvedValueOnce(connectResponse({ modelIds: ['a'] }))
            .mockResolvedValueOnce(connectResponse({ efforts: { a: 'low' } }))
            .mockResolvedValueOnce(connectResponse({ efforts: { a: 'high' } }));
        expect(await setEnabledModels('codex', ['a'], target)).toEqual({ provider: 'codex', enabledModels: ['a'] });
        expect(await getModelEfforts('codex', target)).toEqual({ provider: 'codex', reasoningEfforts: { a: 'low' } });
        expect(await setModelEffort('codex', 'a', 'high', target)).toEqual({ provider: 'codex', reasoningEfforts: { a: 'high' } });
        const calls = fetchMock.mock.calls.map(([url, init]) => [String(url).replace(/^.*ProviderService\//, ''), JSON.parse(bodyText(init?.body))]);
        expect(calls).toEqual([
            ['SetEnabledModels', { provider: 'codex', modelIds: ['a'] }],
            ['ListModelEfforts', { provider: 'codex' }],
            ['SetModelEffort', { provider: 'codex', modelId: 'a', effort: 'high' }],
        ]);
    });

    it('quietly uses the REST route on a server too old for the RPC', async () => {
        fetchMock
            .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
            .mockResolvedValueOnce(connectResponse({ provider: 'copilot', models: [{ id: 'old', enabled: true }] }));
        const res = await listProviderModels('copilot', target);
        expect(res.models.map(m => m.id)).toEqual(['old']);
        expect(String(fetchMock.mock.calls[1][0])).toBe('https://remote.test/api/agent-providers/copilot/models');

        fetchMock
            .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
            .mockResolvedValueOnce(connectResponse({ provider: 'copilot', reasoningEfforts: { old: 'low' } }));
        await setModelEffort('copilot', 'old', 'low', target);
        expect(String(fetchMock.mock.calls[3][0])).toBe('https://remote.test/api/agent-providers/copilot/models/reasoning-efforts');
        expect(JSON.parse(String(fetchMock.mock.calls[3][1]?.body))).toEqual({ modelId: 'old', effort: 'low' });
    });

    it('turns a Connect error into a plain Error with the server message', async () => {
        fetchMock.mockResolvedValueOnce(connectResponse({ code: 'invalid_argument', message: 'Unknown provider: nope' }, 400));
        await expect(listProviderModels('nope', target)).rejects.toThrow('Unknown provider: nope');
    });
});
