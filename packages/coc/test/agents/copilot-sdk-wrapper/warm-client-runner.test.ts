/**
 * Tests for runWithWarmClient and resolveWarmClientTtlMs.
 *
 * Covers the shared warm-turn lifecycle (acquire → run → release) and the
 * env-driven TTL resolution, focusing on paths the provider-level tests cannot
 * exercise directly — notably the cold-fallback on acquire failure.
 */

import { describe, it, expect, vi } from 'vitest';
import { WarmClientRegistry, makeWarmKey } from '../../../src/agents/warm-client-registry';
import { runWithWarmClient, WarmClientEngine } from '../../../src/agents/warm-client-runner';
import {
    resolveWarmClientTtlMs,
    DEFAULT_WARM_CLIENT_TTL_MS,
    WARM_CLIENT_TTL_ENV,
    resolveWarmPrewarmDebounceMs,
    DEFAULT_WARM_PREWARM_DEBOUNCE_MS,
    WARM_PREWARM_DEBOUNCE_ENV,
    resolvePinnedWarmMax,
    DEFAULT_PINNED_WARM_MAX,
    PINNED_WARM_MAX_ENV,
} from '../../../src/agents/warm-client-config';

const KEY = makeWarmKey('copilot', '/repo');

function makeHandle() {
    const stop = vi.fn().mockResolvedValue(undefined);
    return { client: { id: Math.random() }, stop };
}

describe('runWithWarmClient', () => {
    it('pins the key when asked so the parked client has no idle TTL', async () => {
        const registry = new WarmClientRegistry({ ttlMs: 5000 });
        await runWithWarmClient({
            registry,
            key: KEY,
            pin: true,
            factory: () => Promise.resolve(makeHandle()),
            coldFallback: () => Promise.reject(new Error('should not fall back')),
            run: async () => ({ result: 'ok', keepWarm: true }),
        });
        expect(registry.isPinned(KEY)).toBe(true);
    });

    it('does not pin by default', async () => {
        const registry = new WarmClientRegistry({ ttlMs: 5000 });
        await runWithWarmClient({
            registry,
            key: KEY,
            factory: () => Promise.resolve(makeHandle()),
            coldFallback: () => Promise.reject(new Error('should not fall back')),
            run: async () => ({ result: 'ok', keepWarm: true }),
        });
        expect(registry.isPinned(KEY)).toBe(false);
    });

    it('parks the client on clean completion (keepWarm: true)', async () => {
        const registry = new WarmClientRegistry({ ttlMs: 5000 });
        const handle = makeHandle();
        const factory = vi.fn().mockResolvedValue(handle);

        const result = await runWithWarmClient({
            registry,
            key: KEY,
            factory,
            coldFallback: () => Promise.reject(new Error('should not fall back')),
            run: async (h, warmHit) => {
                expect(warmHit).toBe(false);
                expect(h).toBe(handle);
                return { result: 'ok', keepWarm: true };
            },
        });

        expect(result).toBe('ok');
        expect(registry.isWarm(KEY)).toBe(true);
        expect(handle.stop).not.toHaveBeenCalled();
    });

    it('tears the client down on an unclean outcome (keepWarm: false)', async () => {
        const registry = new WarmClientRegistry({ ttlMs: 5000 });
        const handle = makeHandle();

        const result = await runWithWarmClient({
            registry,
            key: KEY,
            factory: () => Promise.resolve(handle),
            coldFallback: () => Promise.reject(new Error('should not fall back')),
            run: async () => ({ result: 'failed', keepWarm: false }),
        });

        expect(result).toBe('failed');
        expect(handle.stop).toHaveBeenCalledTimes(1);
        expect(registry.has(KEY)).toBe(false);
    });

    it('tears the client down and propagates when run throws', async () => {
        const registry = new WarmClientRegistry({ ttlMs: 5000 });
        const handle = makeHandle();

        await expect(
            runWithWarmClient({
                registry,
                key: KEY,
                factory: () => Promise.resolve(handle),
                coldFallback: () => Promise.reject(new Error('should not fall back')),
                run: async () => { throw new Error('run blew up'); },
            }),
        ).rejects.toThrow('run blew up');

        expect(handle.stop).toHaveBeenCalledTimes(1);
        expect(registry.has(KEY)).toBe(false);
    });

    it('falls back to a cold run when acquisition fails, leaving no registry entry', async () => {
        const registry = new WarmClientRegistry({ ttlMs: 5000 });
        const factory = vi.fn().mockRejectedValue(new Error('spawn failed'));
        const coldFallback = vi.fn().mockResolvedValue('cold-result');
        const run = vi.fn();

        const result = await runWithWarmClient({
            registry,
            key: KEY,
            factory,
            coldFallback,
            run,
        });

        expect(result).toBe('cold-result');
        expect(coldFallback).toHaveBeenCalledTimes(1);
        expect(run).not.toHaveBeenCalled();
        // The registry rolled back its entry — no leak.
        expect(registry.has(KEY)).toBe(false);
    });
});

describe('WarmClientEngine', () => {
    it('owns warm clients and sends status transitions until disposed', async () => {
        const engine = new WarmClientEngine('copilot', { debug: vi.fn(), warn: vi.fn() });
        const listener = vi.fn();
        const handle = makeHandle();
        engine.subscribe(listener);
        expect(engine.getStatus()).toBe('cold');
        await engine.run({
            key: KEY,
            factory: async () => handle,
            coldFallback: async () => 'cold',
            run: async () => ({ result: 'ok', keepWarm: true }),
        });
        expect(engine.getStatus('/repo')).toBe('warm');
        expect(listener).toHaveBeenCalledWith(KEY, 'warm');
        await engine.dispose();
        expect(handle.stop).toHaveBeenCalledOnce();
        expect(engine.getStatus('/repo')).toBe('cold');
        expect(listener).toHaveBeenCalledWith(KEY, 'cold');
        const calls = listener.mock.calls.length;
        await engine.run({
            key: KEY,
            factory: async () => makeHandle(),
            coldFallback: async () => 'cold',
            run: async () => ({ result: 'ok', keepWarm: false }),
        });
        expect(listener).toHaveBeenCalledTimes(calls);
        await engine.dispose();
    });

    it('does not create a client when prewarming without a key or availability', async () => {
        const logger = { debug: vi.fn(), warn: vi.fn() };
        const engine = new WarmClientEngine('copilot', logger);
        const available = vi.fn().mockResolvedValue({ available: false });
        const factory = vi.fn(() => async () => makeHandle());
        await engine.prewarm({}, available, factory);
        expect(logger.warn).toHaveBeenCalledOnce();
        expect(available).not.toHaveBeenCalled();
        await engine.prewarm({ warmKey: '/repo' }, available, factory);
        expect(factory).not.toHaveBeenCalled();
        await engine.dispose();
    });
});

describe('resolveWarmClientTtlMs', () => {
    it('returns the default when the override is absent', () => {
        expect(resolveWarmClientTtlMs({})).toBe(DEFAULT_WARM_CLIENT_TTL_MS);
    });

    it('returns the default when the override is blank', () => {
        expect(resolveWarmClientTtlMs({ [WARM_CLIENT_TTL_ENV]: '   ' })).toBe(DEFAULT_WARM_CLIENT_TTL_MS);
    });

    it('parses a valid numeric override', () => {
        expect(resolveWarmClientTtlMs({ [WARM_CLIENT_TTL_ENV]: '60000' })).toBe(60000);
    });

    it('honors 0 (warming disabled)', () => {
        expect(resolveWarmClientTtlMs({ [WARM_CLIENT_TTL_ENV]: '0' })).toBe(0);
    });

    it('floors fractional values', () => {
        expect(resolveWarmClientTtlMs({ [WARM_CLIENT_TTL_ENV]: '1234.9' })).toBe(1234);
    });

    it('falls back to the default for non-numeric or negative values', () => {
        expect(resolveWarmClientTtlMs({ [WARM_CLIENT_TTL_ENV]: 'abc' })).toBe(DEFAULT_WARM_CLIENT_TTL_MS);
        expect(resolveWarmClientTtlMs({ [WARM_CLIENT_TTL_ENV]: '-1' })).toBe(DEFAULT_WARM_CLIENT_TTL_MS);
    });
});

describe('resolveWarmPrewarmDebounceMs', () => {
    it('returns the default when the override is absent', () => {
        expect(resolveWarmPrewarmDebounceMs({})).toBe(DEFAULT_WARM_PREWARM_DEBOUNCE_MS);
    });

    it('returns the default when the override is blank', () => {
        expect(resolveWarmPrewarmDebounceMs({ [WARM_PREWARM_DEBOUNCE_ENV]: '   ' })).toBe(DEFAULT_WARM_PREWARM_DEBOUNCE_MS);
    });

    it('parses a valid numeric override', () => {
        expect(resolveWarmPrewarmDebounceMs({ [WARM_PREWARM_DEBOUNCE_ENV]: '750' })).toBe(750);
    });

    it('honors 0 (fire without debouncing)', () => {
        expect(resolveWarmPrewarmDebounceMs({ [WARM_PREWARM_DEBOUNCE_ENV]: '0' })).toBe(0);
    });

    it('floors fractional values', () => {
        expect(resolveWarmPrewarmDebounceMs({ [WARM_PREWARM_DEBOUNCE_ENV]: '321.9' })).toBe(321);
    });

    it('falls back to the default for non-numeric or negative values', () => {
        expect(resolveWarmPrewarmDebounceMs({ [WARM_PREWARM_DEBOUNCE_ENV]: 'abc' })).toBe(DEFAULT_WARM_PREWARM_DEBOUNCE_MS);
        expect(resolveWarmPrewarmDebounceMs({ [WARM_PREWARM_DEBOUNCE_ENV]: '-1' })).toBe(DEFAULT_WARM_PREWARM_DEBOUNCE_MS);
    });
});

describe('resolvePinnedWarmMax', () => {
    it('returns the default when the override is absent or blank', () => {
        expect(resolvePinnedWarmMax({})).toBe(DEFAULT_PINNED_WARM_MAX);
        expect(resolvePinnedWarmMax({ [PINNED_WARM_MAX_ENV]: '  ' })).toBe(DEFAULT_PINNED_WARM_MAX);
    });

    it('honors a valid override, including 0, and floors fractions', () => {
        expect(resolvePinnedWarmMax({ [PINNED_WARM_MAX_ENV]: '3' })).toBe(3);
        expect(resolvePinnedWarmMax({ [PINNED_WARM_MAX_ENV]: '0' })).toBe(0);
        expect(resolvePinnedWarmMax({ [PINNED_WARM_MAX_ENV]: '2.9' })).toBe(2);
    });

    it('falls back to the default for invalid values', () => {
        expect(resolvePinnedWarmMax({ [PINNED_WARM_MAX_ENV]: 'abc' })).toBe(DEFAULT_PINNED_WARM_MAX);
        expect(resolvePinnedWarmMax({ [PINNED_WARM_MAX_ENV]: '-1' })).toBe(DEFAULT_PINNED_WARM_MAX);
    });
});
