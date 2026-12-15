import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    clearProviderModelCache,
    listProviderModels,
    PROVIDER_MODELS_TTL_MS,
    type AgentProvidersRouteContext,
} from '../../src/server/agent-providers/agent-providers-routes';

function ctxWith(listModels: () => Promise<unknown[]>): AgentProvidersRouteContext {
    return { getClaudeSdkService: () => ({ listModels }) } as unknown as AgentProvidersRouteContext;
}

describe('provider SDK model list cache', () => {
    afterEach(() => {
        clearProviderModelCache();
        vi.useRealTimers();
    });

    it('asks the SDK once for concurrent and repeated reads, then again after the TTL', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const listModels = vi.fn(async () => [{ id: 'opus' }]);
        const ctx = ctxWith(listModels);
        const [a, b] = await Promise.all([listProviderModels(ctx, 'claude'), listProviderModels(ctx, 'claude')]);
        expect(a).toEqual([{ id: 'opus' }]);
        expect(b).toEqual([{ id: 'opus' }]);
        await listProviderModels(ctx, 'claude');
        expect(listModels).toHaveBeenCalledTimes(1);
        vi.setSystemTime(Date.now() + PROVIDER_MODELS_TTL_MS + 1);
        await listProviderModels(ctx, 'claude');
        expect(listModels).toHaveBeenCalledTimes(2);
    });

    it('does not keep an empty or failed answer', async () => {
        let calls = 0;
        const ctx = ctxWith(async () => {
            calls++;
            if (calls === 1) {throw new Error('CLI not signed in');}
            return calls === 2 ? [] : [{ id: 'sonnet' }];
        });
        expect(await listProviderModels(ctx, 'claude')).toEqual([]);
        expect(await listProviderModels(ctx, 'claude')).toEqual([]);
        expect(await listProviderModels(ctx, 'claude')).toEqual([{ id: 'sonnet' }]);
        expect(await listProviderModels(ctx, 'claude')).toEqual([{ id: 'sonnet' }]);
        expect(calls).toBe(3);
    });
});
