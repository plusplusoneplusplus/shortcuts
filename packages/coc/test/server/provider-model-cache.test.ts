import { afterEach, describe, expect, it, vi } from 'vitest';
import { modelMetadataStore } from '../../src/agents';
import {
    clearProviderModelCache,
    listProviderModels,
    warmProviders,
    PROVIDER_MODELS_RETRY_MS,
    PROVIDER_MODELS_TTL_MS,
    type AgentProvidersRouteContext,
} from '../../src/server/agent-providers/agent-providers-routes';

function ctxWith(listModels: () => Promise<unknown[]>): AgentProvidersRouteContext {
    return {
        getClaudeSdkService: () => ({ listModels }),
        getCopilotSdkService: () => ({ listModels }),
    } as unknown as AgentProvidersRouteContext;
}

describe('provider SDK model list cache', () => {
    afterEach(() => {
        clearProviderModelCache();
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    it('discovers Copilot models from the SDK rather than an old startup snapshot', async () => {
        vi.spyOn(modelMetadataStore, 'getAll').mockReturnValue([{
            id: 'claude-sonnet-4.6', name: 'Claude Sonnet 4.6',
            capabilities: { supports: { vision: false, reasoningEffort: false }, limits: {} },
        }]);
        const models = [
            { id: 'claude-opus-5.5', name: 'Claude Opus 5.5' },
            { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' },
            { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        ];
        const listModels = vi.fn(async () => models);
        const ctx = ctxWith(listModels);
        const [a, b] = await Promise.all([listProviderModels(ctx, 'copilot'), listProviderModels(ctx, 'copilot')]);
        expect(a).toEqual(models);
        expect(b).toEqual(models);
        await listProviderModels(ctx, 'copilot');
        expect(listModels).toHaveBeenCalledTimes(1);
    });

    it('has no models of its own for a provider that cannot be asked', async () => {
        vi.spyOn(modelMetadataStore, 'getAll').mockReturnValue([{ id: 'known' }] as never);
        const ctx = {} as AgentProvidersRouteContext;
        expect(await listProviderModels(ctx, 'codex')).toEqual([]);
        expect(await listProviderModels(ctx, 'copilot')).toEqual([{ id: 'known' }]);
    });

    it('is filled at the start for the providers that are on', async () => {
        const asked: string[] = [];
        const service = (id: string) => () => ({ listModels: async () => { asked.push(id); return [{ id }]; } });
        const ctx = {
            runtimeConfigService: { config: { claude: { enabled: true }, codex: { enabled: false } } },
            getCodexAvailability: async () => ({ available: true }), getClaudeAvailability: async () => ({ available: true }),
            getCopilotSdkService: service('copilot'), getClaudeSdkService: service('claude'), getCodexSdkService: service('codex'),
        } as unknown as AgentProvidersRouteContext;
        warmProviders(ctx);
        await vi.waitFor(() => expect(asked.sort()).toEqual(['claude', 'copilot']));
        expect(await listProviderModels(ctx, 'claude')).toEqual([{ id: 'claude' }]);
        expect(asked).toHaveLength(2);
    });

    it('retries Copilot discovery after startup failed without serving static models', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const listModels = vi.fn()
            .mockRejectedValueOnce(new Error('CLI not signed in'))
            .mockResolvedValue([{ id: 'new-model', name: 'New model' }]);
        const ctx = ctxWith(listModels);
        expect(await listProviderModels(ctx, 'copilot')).toEqual([]);
        expect(await listProviderModels(ctx, 'copilot')).toEqual([]);
        expect(listModels).toHaveBeenCalledTimes(1);
        vi.setSystemTime(Date.now() + PROVIDER_MODELS_RETRY_MS + 1);
        expect(await listProviderModels(ctx, 'copilot')).toEqual([{ id: 'new-model', name: 'New model' }]);
    });

    it('refreshes Copilot catalogs automatically and when explicitly cleared', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const listModels = vi.fn()
            .mockResolvedValueOnce([{ id: 'old' }])
            .mockResolvedValueOnce([{ id: 'current' }])
            .mockResolvedValue([{ id: 'latest' }]);
        const ctx = ctxWith(listModels);
        await listProviderModels(ctx, 'copilot');
        vi.setSystemTime(Date.now() + PROVIDER_MODELS_TTL_MS + 1);
        expect(await listProviderModels(ctx, 'copilot')).toEqual([{ id: 'old' }]);
        await vi.waitFor(async () => expect(await listProviderModels(ctx, 'copilot')).toEqual([{ id: 'current' }]));
        clearProviderModelCache('copilot');
        expect(await listProviderModels(ctx, 'copilot')).toEqual([{ id: 'latest' }]);
        expect(listModels).toHaveBeenCalledTimes(3);
    });

    it('asks the SDK once for concurrent and repeated fresh reads', async () => {
        const listModels = vi.fn(async () => [{ id: 'opus' }]);
        const ctx = ctxWith(listModels);
        const [a, b] = await Promise.all([listProviderModels(ctx, 'claude'), listProviderModels(ctx, 'claude')]);
        expect(a).toEqual([{ id: 'opus' }]);
        expect(b).toEqual([{ id: 'opus' }]);
        await listProviderModels(ctx, 'claude');
        expect(listModels).toHaveBeenCalledTimes(1);
    });

    it('answers an expired list at once and refreshes it in the background', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        let release!: () => void;
        const gate = new Promise<void>(r => { release = r; });
        let calls = 0;
        const ctx = ctxWith(async () => {
            if (++calls === 1) return [{ id: 'old' }];
            await gate;
            return [{ id: 'new' }];
        });
        await listProviderModels(ctx, 'claude');
        vi.setSystemTime(Date.now() + PROVIDER_MODELS_TTL_MS + 1);
        expect(await listProviderModels(ctx, 'claude')).toEqual([{ id: 'old' }]);
        expect(await listProviderModels(ctx, 'claude')).toEqual([{ id: 'old' }]);
        expect(calls).toBe(2);
        release();
        await vi.waitFor(async () => expect(await listProviderModels(ctx, 'claude')).toEqual([{ id: 'new' }]));
        expect(calls).toBe(2);
    });

    it('after a restart (no list yet) waits once, and a warm-up shares that request', async () => {
        const listModels = vi.fn(async () => [{ id: 'opus' }]);
        const ctx = ctxWith(listModels);
        const warm = listProviderModels(ctx, 'claude');
        expect(await listProviderModels(ctx, 'claude')).toEqual([{ id: 'opus' }]);
        await warm;
        expect(listModels).toHaveBeenCalledTimes(1);
    });

    it.each(['claude', 'copilot'])('keeps %s\'s last good list when a refresh fails, and retries after the wait', async provider => {
        vi.useFakeTimers({ toFake: ['Date'] });
        let calls = 0;
        const ctx = ctxWith(async () => {
            if (++calls === 1) return [{ id: 'good' }];
            if (calls === 2) throw new Error('CLI not signed in');
            return [{ id: 'better' }];
        });
        await listProviderModels(ctx, provider);
        vi.setSystemTime(Date.now() + PROVIDER_MODELS_TTL_MS + 1);
        expect(await listProviderModels(ctx, provider)).toEqual([{ id: 'good' }]);
        await vi.waitFor(() => expect(calls).toBe(2));
        await Promise.resolve();
        expect(await listProviderModels(ctx, provider)).toEqual([{ id: 'good' }]);
        expect(calls).toBe(2);
        vi.setSystemTime(Date.now() + PROVIDER_MODELS_RETRY_MS + 1);
        await listProviderModels(ctx, provider);
        await vi.waitFor(async () => expect(await listProviderModels(ctx, provider)).toEqual([{ id: 'better' }]));
    });

    it('does not keep an empty or failed answer, and asks a failing provider only after the retry wait', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        let calls = 0;
        const ctx = ctxWith(async () => {
            calls++;
            if (calls === 1) {throw new Error('CLI not signed in');}
            return calls === 2 ? [] : [{ id: 'sonnet' }];
        });
        expect(await listProviderModels(ctx, 'claude')).toEqual([]);
        expect(await listProviderModels(ctx, 'claude')).toEqual([]);
        expect(calls).toBe(1);
        vi.setSystemTime(Date.now() + PROVIDER_MODELS_RETRY_MS + 1);
        expect(await listProviderModels(ctx, 'claude')).toEqual([]);
        expect(calls).toBe(2);
        expect(await listProviderModels(ctx, 'claude')).toEqual([]);
        vi.setSystemTime(Date.now() + PROVIDER_MODELS_RETRY_MS + 1);
        expect(await listProviderModels(ctx, 'claude')).toEqual([{ id: 'sonnet' }]);
        expect(calls).toBe(3);
    });

    it('drops one provider\'s list when it is cleared', async () => {
        const listModels = vi.fn(async () => [{ id: 'opus' }]);
        const ctx = ctxWith(listModels);
        await listProviderModels(ctx, 'claude');
        clearProviderModelCache('codex');
        await listProviderModels(ctx, 'claude');
        expect(listModels).toHaveBeenCalledTimes(1);
        clearProviderModelCache('claude');
        await listProviderModels(ctx, 'claude');
        expect(listModels).toHaveBeenCalledTimes(2);
    });
});
