import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    PR_STALE_SERVE_MS,
    clearPrReadInflightForTests,
    coalescePrRead,
    readThroughPrCache,
    type PrReadCacheEntry,
} from '../../../src/server/repos/pr-read-cache';

afterEach(() => clearPrReadInflightForTests());

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

describe('coalescePrRead', () => {
    it('shares one in-flight load per key and starts a new one after it settles', async () => {
        const gate = deferred<string>();
        const load = vi.fn(() => gate.promise);
        const a = coalescePrRead('k', load);
        const b = coalescePrRead('k', load);
        gate.resolve('v');
        expect(await Promise.all([a, b])).toEqual(['v', 'v']);
        expect(load).toHaveBeenCalledOnce();
        await coalescePrRead('k', async () => 'w');
        expect(load).toHaveBeenCalledOnce();
    });

    it('shares a failure with every waiter, then lets the next call retry', async () => {
        const load = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce('ok');
        await expect(Promise.all([coalescePrRead('k', load), coalescePrRead('k', load)])).rejects.toThrow('boom');
        await expect(coalescePrRead('k', load)).resolves.toBe('ok');
        expect(load).toHaveBeenCalledTimes(2);
    });
});

describe('readThroughPrCache', () => {
    const base = { key: 'scope|42', label: 'test-cache', ttlMs: 1000 };

    it('loads once on a concurrent miss and caches the result', async () => {
        const cache = new Map<string, PrReadCacheEntry>();
        const gate = deferred<{ n: number }>();
        const load = vi.fn(() => gate.promise);
        const reads = [1, 2, 3].map(() => readThroughPrCache({ ...base, cache, load, now: () => 0 }));
        gate.resolve({ n: 1 });
        expect(await Promise.all(reads)).toEqual([{ n: 1 }, { n: 1 }, { n: 1 }]);
        expect(load).toHaveBeenCalledOnce();
        expect(cache.get('scope|42')).toEqual({ data: { n: 1 }, expiresAt: 1000 });
    });

    it('answers a fresh entry without loading', async () => {
        const cache = new Map<string, PrReadCacheEntry>([['scope|42', { data: 'cached', expiresAt: 500 }]]);
        const load = vi.fn();
        expect(await readThroughPrCache({ ...base, cache, load, now: () => 100 })).toBe('cached');
        expect(load).not.toHaveBeenCalled();
    });

    it('serves a recently expired entry at once and refreshes it in the background', async () => {
        const cache = new Map<string, PrReadCacheEntry>([['scope|42', { data: 'old', expiresAt: 500 }]]);
        const gate = deferred<string>();
        const load = vi.fn(() => gate.promise);
        expect(await readThroughPrCache({ ...base, cache, load, now: () => 600 })).toBe('old');
        expect(load).toHaveBeenCalledOnce();
        gate.resolve('new');
        await vi.waitFor(() => expect(cache.get('scope|42')?.data).toBe('new'));
    });

    it('keeps the stale entry when the background refresh fails', async () => {
        const cache = new Map<string, PrReadCacheEntry>([['scope|42', { data: 'old', expiresAt: 500 }]]);
        const load = vi.fn().mockRejectedValue(new Error('provider down'));
        expect(await readThroughPrCache({ ...base, cache, load, now: () => 600 })).toBe('old');
        await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
        expect(cache.get('scope|42')?.data).toBe('old');
    });

    it('waits for the provider once an entry is too old to serve', async () => {
        const cache = new Map<string, PrReadCacheEntry>([['scope|42', { data: 'ancient', expiresAt: 0 }]]);
        const load = vi.fn().mockResolvedValue('fresh');
        expect(await readThroughPrCache({ ...base, cache, load, now: () => PR_STALE_SERVE_MS + 1 })).toBe('fresh');
    });

    it('force skips a fresh entry and waits for the provider', async () => {
        const cache = new Map<string, PrReadCacheEntry>([['scope|42', { data: 'cached', expiresAt: 5000 }]]);
        const load = vi.fn().mockResolvedValue('fresh');
        expect(await readThroughPrCache({ ...base, cache, load, force: true, now: () => 0 })).toBe('fresh');
        expect(cache.get('scope|42')?.data).toBe('fresh');
    });

    it('does not cache a failed load', async () => {
        const cache = new Map<string, PrReadCacheEntry>();
        await expect(readThroughPrCache({ ...base, cache, load: () => Promise.reject(new Error('401')) })).rejects.toThrow('401');
        expect(cache.size).toBe(0);
    });
});
