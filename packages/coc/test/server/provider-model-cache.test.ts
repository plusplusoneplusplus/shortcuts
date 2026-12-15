import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    clearProviderModelCache,
    listProviderModels,
    PROVIDER_MODELS_RETRY_MS,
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

    it('keeps the last good list when a refresh fails, and retries after the wait', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        let calls = 0;
        const ctx = ctxWith(async () => {
            if (++calls === 1) return [{ id: 'good' }];
            if (calls === 2) throw new Error('CLI not signed in');
            return [{ id: 'better' }];
        });
        await listProviderModels(ctx, 'claude');
        vi.setSystemTime(Date.now() + PROVIDER_MODELS_TTL_MS + 1);
        expect(await listProviderModels(ctx, 'claude')).toEqual([{ id: 'good' }]);
        await vi.waitFor(() => expect(calls).toBe(2));
        await Promise.resolve();
        expect(await listProviderModels(ctx, 'claude')).toEqual([{ id: 'good' }]);
        expect(calls).toBe(2);
        vi.setSystemTime(Date.now() + PROVIDER_MODELS_RETRY_MS + 1);
        await listProviderModels(ctx, 'claude');
        await vi.waitFor(async () => expect(await listProviderModels(ctx, 'claude')).toEqual([{ id: 'better' }]));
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
    it('revokes a pending answer on sign-in/sign-out invalidation without disturbing the new refresh', async () => {
        let release!: (models: unknown[]) => void;
        const listModels = vi.fn()
            .mockImplementationOnce(() => new Promise<unknown[]>(resolve => { release = resolve; }))
            .mockResolvedValue([{ id: 'new-account' }]);
        const ctx = ctxWith(listModels);
        const oldRead = listProviderModels(ctx, 'claude');
        await Promise.resolve();
        clearProviderModelCache('claude');
        expect(await listProviderModels(ctx, 'claude')).toEqual([{ id: 'new-account' }]);
        release([{ id: 'old-account' }]);
        expect(await oldRead).toEqual([]);
        expect(await listProviderModels(ctx, 'claude')).toEqual([{ id: 'new-account' }]);
        expect(listModels).toHaveBeenCalledTimes(2);
    });

    it('backs off and retries SDK methods that throw synchronously', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const listModels = vi.fn().mockImplementationOnce(() => { throw new Error('CLI missing'); })
            .mockResolvedValue([{ id: 'recovered' }]);
        const ctx = ctxWith(listModels);
        expect(await listProviderModels(ctx, 'claude')).toEqual([]);
        expect(await listProviderModels(ctx, 'claude')).toEqual([]);
        expect(listModels).toHaveBeenCalledTimes(1);
        vi.setSystemTime(Date.now() + PROVIDER_MODELS_RETRY_MS + 1);
        expect(await listProviderModels(ctx, 'claude')).toEqual([{ id: 'recovered' }]);
    });

});
