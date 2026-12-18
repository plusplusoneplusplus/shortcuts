/**
 * Unit tests for GitInfoCacheService
 *
 * Covers:
 *  - getOrFetch: cold (no entry) → awaits fetch
 *  - getOrFetch: fresh entry → returns cached data immediately (no fetch)
 *  - getOrFetch: stale entry → answers at once and refreshes once in the background
 *  - getOrFetch: entry with a refresh in flight → answers at once
 *  - background refresh: signals only real changes, without invalidating; a failure keeps the data
 *  - git reads: at most GIT_READ_CONCURRENCY at the same time
 *  - invalidate: marks entry stale + triggers a re-fetch
 *  - invalidate: on unknown workspace → still triggers a fetch
 *  - concurrent getOrFetch calls on same cold workspace → single fetch
 *  - fetchFn error → clears inflight so next call retries
 *  - background refresh → calls fetchFn only for the active workspaces
 *  - background refresh → empty active set triggers zero fetches
 *  - getOrFetch on an inactive workspace → still lazily fetches
 *  - dispose → clears timer and entries
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ERROR_BACKOFF_BASE_MS, GitInfoCacheService, REFRESH_PERIOD_MS, STALE_THRESHOLD_MS } from '../../src/server/git/git-info-cache';
import type { GitInfoResult } from '../../src/server/git/git-info-cache';

// ── Helpers ──────────────────────────────────────────────────────────────────

const RESULT_A: GitInfoResult = { branch: 'main', dirty: false, isGitRepo: true, remoteUrl: null, ahead: 0, behind: 0 };
const RESULT_B: GitInfoResult = { branch: 'feat/x', dirty: true, isGitRepo: true, remoteUrl: 'https://github.com/x/y.git', ahead: 1, behind: 0 };

/** Build a `getActiveWorkspaceIds` callback that always reports the given active ids. */
function activeIds(ids: string[] = ['ws-a']) {
    return vi.fn(() => ids);
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('GitInfoCacheService constants', () => {
    it('uses a 5-minute proactive refresh period', () => {
        expect(REFRESH_PERIOD_MS).toBe(300_000);
    });

    it('keeps the stale threshold above the refresh period', () => {
        // Reads served between background cycles must hit cached data, not force a
        // synchronous git status. Requires STALE_THRESHOLD_MS > REFRESH_PERIOD_MS.
        expect(STALE_THRESHOLD_MS).toBeGreaterThan(REFRESH_PERIOD_MS);
    });
});

describe('GitInfoCacheService', () => {
    let cache: GitInfoCacheService;
    let fetchFn: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        vi.useFakeTimers();
        cache = new GitInfoCacheService();
        fetchFn = vi.fn().mockResolvedValue(RESULT_A);
    });

    afterEach(() => {
        cache.dispose();
        vi.useRealTimers();
    });

    // ── Cold miss ─────────────────────────────────────────────────────────────

    it('fetches when no entry exists (cold miss)', async () => {
        cache.start(fetchFn, activeIds(['ws-a']));
        const result = await cache.getOrFetch('ws-a');
        expect(result).toEqual(RESULT_A);
        expect(fetchFn).toHaveBeenCalledTimes(1);
        expect(fetchFn).toHaveBeenCalledWith('ws-a');
    });

    // ── Fresh hit ─────────────────────────────────────────────────────────────

    it('returns cached data immediately for fresh entry (no re-fetch)', async () => {
        cache.start(fetchFn, activeIds(['ws-a']));
        await cache.getOrFetch('ws-a');  // warm up
        fetchFn.mockClear();

        const result = await cache.getOrFetch('ws-a');
        expect(result).toEqual(RESULT_A);
        expect(fetchFn).not.toHaveBeenCalled();
    });

    // ── Stale hit ─────────────────────────────────────────────────────────────

    it('manual refresh bypasses a fresh cache and coalesces concurrent refreshes', async () => {
        cache.start(fetchFn, activeIds([]));
        await cache.getOrFetch('ws-a');
        fetchFn.mockResolvedValue(RESULT_B);
        const values = await Promise.all([cache.getOrFetch('ws-a', true), cache.getOrFetch('ws-a', true)]);
        expect(values).toEqual([RESULT_B, RESULT_B]);
        expect(fetchFn).toHaveBeenCalledTimes(2);
        expect(await cache.getOrFetch('ws-a')).toEqual(RESULT_B);
    });

    it('manual refresh waits out a pre-existing read and reads status again', async () => {
        let finish!: (value: GitInfoResult) => void;
        fetchFn.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue(RESULT_B);
        cache.start(fetchFn, activeIds([]));
        const old = cache.getOrFetch('ws-a');
        const fresh = cache.getOrFetch('ws-a', true);
        finish(RESULT_A);
        expect(await old).toEqual(RESULT_A);
        expect(await fresh).toEqual(RESULT_B);
        expect(fetchFn).toHaveBeenCalledTimes(2);
    });

    it.each(['throw', 'unavailable'])('manual refresh rejects %s status without returning a cached/empty success and bypasses retry backoff', async failure => {
        cache.start(fetchFn, activeIds([]));
        await cache.getOrFetch('ws-a');
        if (failure === 'throw') fetchFn.mockRejectedValueOnce(new Error('status failed'));
        else fetchFn.mockResolvedValueOnce({ data: RESULT_A, gitProcessCount: 1, gitDurationMs: 1, error: true });
        await expect(cache.getOrFetch('ws-a', true)).rejects.toThrow('Could not read Git status');
        fetchFn.mockResolvedValue(RESULT_B);
        expect(await cache.getOrFetch('ws-a', true)).toEqual(RESULT_B);
        expect(fetchFn).toHaveBeenCalledTimes(3);
    });

    it('answers a stale entry at once and refreshes once in the background for many callers', async () => {
        cache.start(fetchFn, activeIds([]));
        await cache.getOrFetch('ws-a');
        let finish!: (v: GitInfoResult) => void;
        fetchFn.mockClear();
        fetchFn.mockImplementation(() => new Promise<GitInfoResult>(r => { finish = r; }));
        vi.advanceTimersByTime(STALE_THRESHOLD_MS + 1);

        const reads = await Promise.all([1, 2, 3, 4, 5].map(() => cache.getOrFetchWithOutcome('ws-a')));
        expect(reads.map(read => read.data)).toEqual(Array(5).fill(RESULT_A));
        expect(reads.map(read => read.outcome)).toEqual(Array(5).fill('stale'));
        expect(fetchFn).toHaveBeenCalledTimes(1);

        finish(RESULT_B);
        await vi.advanceTimersByTimeAsync(0);
        expect(await cache.getOrFetch('ws-a')).toEqual(RESULT_B);
        expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it('answers at once from a fresh entry while a background refresh is in flight', async () => {
        cache.start(fetchFn, activeIds(['ws-a']));
        await cache.getOrFetch('ws-a');
        fetchFn.mockClear();
        fetchFn.mockImplementation(() => new Promise<GitInfoResult>(() => { /* never settles */ }));
        await vi.advanceTimersByTimeAsync(REFRESH_PERIOD_MS);
        expect(fetchFn).toHaveBeenCalledTimes(1);

        const read = await cache.getOrFetchWithOutcome('ws-a');
        expect(read.data).toEqual(RESULT_A);
        expect(read.outcome).toBe('hit');
        expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    // ── Entry just inside fresh window ────────────────────────────────────────

    it('does not re-fetch when entry age equals STALE_THRESHOLD_MS exactly', async () => {
        // Empty active set: isolate getOrFetch staleness from any background tick.
        cache.start(fetchFn, activeIds([]));
        await cache.getOrFetch('ws-a');  // warm up
        fetchFn.mockClear();

        // Advance to exactly the threshold (not past it)
        vi.advanceTimersByTime(STALE_THRESHOLD_MS);

        await cache.getOrFetch('ws-a');
        expect(fetchFn).not.toHaveBeenCalled();
    });

    // ── Concurrent calls on cold workspace ───────────────────────────────────

    it('concurrent getOrFetch calls on the same cold workspace share one in-flight fetch', async () => {
        let resolveA!: (v: GitInfoResult) => void;
        fetchFn.mockImplementation(() => new Promise<GitInfoResult>(r => { resolveA = r; }));
        cache.start(fetchFn, activeIds(['ws-a']));

        const p1 = cache.getOrFetch('ws-a');
        const p2 = cache.getOrFetch('ws-a');
        resolveA(RESULT_A);

        const [r1, r2] = await Promise.all([p1, p2]);
        expect(r1).toEqual(RESULT_A);
        expect(r2).toEqual(RESULT_A);
        expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    // ── Reads that must wait ──────────────────────────────────────────────────

    it('an invalidated entry waits for the fresh read, even with a refresh already in flight', async () => {
        cache.start(fetchFn, activeIds([]));
        await cache.getOrFetch('ws-a');
        let finish!: (v: GitInfoResult) => void;
        fetchFn.mockImplementation(() => new Promise<GitInfoResult>(r => { finish = r; }));
        cache.invalidate('ws-a');

        let answered = false;
        const read = cache.getOrFetchWithOutcome('ws-a').then(r => { answered = true; return r; });
        await vi.advanceTimersByTimeAsync(0);
        expect(answered).toBe(false);
        finish(RESULT_B);
        expect(await read).toMatchObject({ data: RESULT_B, outcome: 'invalidated' });
    });

    it('a staleOk read of an invalidated entry answers the old data at once and signals when the re-read differs', async () => {
        cache.start(fetchFn, activeIds([]));
        const changed = vi.fn();
        cache.onChanged(changed);
        await cache.getOrFetch('ws-a');
        let finish!: (v: GitInfoResult) => void;
        fetchFn.mockImplementation(() => new Promise<GitInfoResult>(r => { finish = r; }));
        cache.invalidate('ws-a');

        expect(await cache.getOrFetchWithOutcome('ws-a', false, { staleOk: true })).toMatchObject({ data: RESULT_A, outcome: 'stale' });
        // A plain caller still waits for the re-read, and shares it.
        let answered = false;
        const plain = cache.getOrFetch('ws-a').then(r => { answered = true; return r; });
        await vi.advanceTimersByTimeAsync(0);
        expect(answered).toBe(false);
        expect(fetchFn).toHaveBeenCalledTimes(2);

        finish(RESULT_B);
        expect(await plain).toEqual(RESULT_B);
        expect(changed).toHaveBeenCalledTimes(1);
        expect(changed).toHaveBeenCalledWith('ws-a');
        expect(await cache.getOrFetchWithOutcome('ws-a', false, { staleOk: true })).toMatchObject({ data: RESULT_B, outcome: 'hit' });
    });

    it('a staleOk read signals nothing when the re-read finds the same data, and waits on a cold entry', async () => {
        cache.start(fetchFn, activeIds([]));
        const changed = vi.fn();
        cache.onChanged(changed);
        let finish!: (v: GitInfoResult) => void;
        fetchFn.mockImplementation(() => new Promise<GitInfoResult>(r => { finish = r; }));
        let answered = false;
        const cold = cache.getOrFetchWithOutcome('ws-a', false, { staleOk: true }).then(r => { answered = true; return r; });
        await vi.advanceTimersByTimeAsync(0);
        expect(answered).toBe(false);
        finish(RESULT_A);
        expect(await cold).toMatchObject({ data: RESULT_A, outcome: 'miss' });

        cache.invalidate('ws-a');
        expect(await cache.getOrFetchWithOutcome('ws-a', false, { staleOk: true })).toMatchObject({ data: RESULT_A, outcome: 'stale' });
        finish(RESULT_A);
        await vi.advanceTimersByTimeAsync(0);
        expect(changed).not.toHaveBeenCalled();
    });

    it('a missing entry and an explicit refresh wait for git even when a stale entry exists', async () => {
        cache.start(fetchFn, activeIds([]));
        let finish!: (v: GitInfoResult) => void;
        fetchFn.mockImplementation(() => new Promise<GitInfoResult>(r => { finish = r; }));
        let answered = false;
        const cold = cache.getOrFetch('ws-a').then(r => { answered = true; return r; });
        await vi.advanceTimersByTimeAsync(0);
        expect(answered).toBe(false);
        finish(RESULT_A);
        expect(await cold).toEqual(RESULT_A);

        vi.advanceTimersByTime(STALE_THRESHOLD_MS + 1);
        answered = false;
        const forced = cache.getOrFetch('ws-a', true).then(r => { answered = true; return r; });
        await vi.advanceTimersByTimeAsync(0);
        expect(answered).toBe(false);
        finish(RESULT_B);
        expect(await forced).toEqual(RESULT_B);
    });

    // ── Change signal ────────────────────────────────────────────────────────

    it('a background refresh that finds different data signals once and starts no further fetch', async () => {
        cache.start(fetchFn, activeIds([]));
        const changed = vi.fn();
        cache.onChanged(changed);
        // A listener that invalidates would loop; it must never be needed.
        await cache.getOrFetch('ws-a');
        expect(changed).not.toHaveBeenCalled();

        vi.advanceTimersByTime(STALE_THRESHOLD_MS + 1);
        fetchFn.mockClear();
        fetchFn.mockResolvedValue(RESULT_B);
        await cache.getOrFetch('ws-a');
        await vi.advanceTimersByTimeAsync(0);
        expect(changed).toHaveBeenCalledTimes(1);
        expect(changed).toHaveBeenCalledWith('ws-a');
        await cache.getOrFetch('ws-a');
        await vi.advanceTimersByTimeAsync(0);
        expect(fetchFn).toHaveBeenCalledTimes(1);
        expect(changed).toHaveBeenCalledTimes(1);
    });

    it('the periodic refresh signals a change and an unchanged result signals nothing', async () => {
        cache.start(fetchFn, activeIds(['ws-a']));
        const changed = vi.fn();
        cache.onChanged(changed);
        await cache.getOrFetch('ws-a');

        await vi.advanceTimersByTimeAsync(REFRESH_PERIOD_MS);
        expect(fetchFn).toHaveBeenCalledTimes(2);
        expect(changed).not.toHaveBeenCalled();

        fetchFn.mockResolvedValue({ ...RESULT_A, ahead: 2 });
        await vi.advanceTimersByTimeAsync(REFRESH_PERIOD_MS);
        expect(changed).toHaveBeenCalledTimes(1);
    });

    it('invalidation and explicit refresh do not signal: their callers get the data directly', async () => {
        cache.start(fetchFn, activeIds([]));
        const changed = vi.fn();
        cache.onChanged(changed);
        await cache.getOrFetch('ws-a');
        fetchFn.mockResolvedValue(RESULT_B);
        cache.invalidate('ws-a');
        await cache.getOrFetch('ws-a');
        await cache.getOrFetch('ws-a', true);
        expect(changed).not.toHaveBeenCalled();
    });

    it('a failed background refresh keeps the last good data and backs off', async () => {
        cache.start(fetchFn, activeIds([]));
        const changed = vi.fn();
        cache.onChanged(changed);
        await cache.getOrFetch('ws-a');
        vi.advanceTimersByTime(STALE_THRESHOLD_MS + 1);
        fetchFn.mockClear();
        fetchFn.mockRejectedValue(new Error('git failed'));

        expect(await cache.getOrFetch('ws-a')).toEqual(RESULT_A);
        await vi.advanceTimersByTimeAsync(0);
        expect(fetchFn).toHaveBeenCalledTimes(1);
        const read = await cache.getOrFetchWithOutcome('ws-a');
        expect(read).toMatchObject({ data: RESULT_A, outcome: 'error-retry' });
        expect(fetchFn).toHaveBeenCalledTimes(1);
        expect(changed).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(ERROR_BACKOFF_BASE_MS + 1);
        fetchFn.mockResolvedValue(RESULT_A);
        await cache.getOrFetch('ws-a');
        await vi.advanceTimersByTimeAsync(0);
        expect(fetchFn).toHaveBeenCalledTimes(2);
    });

    it('a read that returns error:true keeps the last good data of a loaded entry', async () => {
        cache.start(fetchFn, activeIds([]));
        const changed = vi.fn();
        cache.onChanged(changed);
        await cache.getOrFetch('ws-a');
        vi.advanceTimersByTime(STALE_THRESHOLD_MS + 1);
        const notRepo: GitInfoResult = { branch: null, dirty: false, isGitRepo: false, remoteUrl: null };
        fetchFn.mockResolvedValue({ data: notRepo, gitProcessCount: 1, gitDurationMs: 5, error: true });

        expect(await cache.getOrFetch('ws-a')).toEqual(RESULT_A);
        await vi.advanceTimersByTimeAsync(0);
        const read = await cache.getOrFetchWithOutcome('ws-a');
        expect(read).toMatchObject({ data: RESULT_A, outcome: 'error-retry' });
        expect(fetchFn).toHaveBeenCalledTimes(2);
        expect(changed).not.toHaveBeenCalled();

        // Waiting callers (explicit refresh) also get the old data back with the failure.
        await expect(cache.getOrFetch('ws-a', true)).rejects.toThrow();
        expect(await cache.getOrFetch('ws-a')).toEqual(RESULT_A);
    });

    it('an invalidate during a running read causes one more read, and waiters get its result', async () => {
        const gates: Array<(r: GitInfoResult) => void> = [];
        fetchFn.mockImplementation(() => new Promise<GitInfoResult>(r => { gates.push(r); }));
        cache.start(fetchFn, activeIds([]));

        const waiter = cache.getOrFetch('ws-a');
        await vi.advanceTimersByTimeAsync(0);
        expect(gates).toHaveLength(1);

        cache.invalidate('ws-a');
        cache.invalidate('ws-a');
        gates[0](RESULT_A); // read that may predate the change
        await vi.advanceTimersByTimeAsync(0);
        expect(gates).toHaveLength(2);

        gates[1](RESULT_B);
        expect(await waiter).toEqual(RESULT_B);
        expect(fetchFn).toHaveBeenCalledTimes(2);
        expect(await cache.getOrFetch('ws-a')).toEqual(RESULT_B);
        expect(fetchFn).toHaveBeenCalledTimes(2);
    });

    it('an invalidate while the read is only queued needs no second read', async () => {
        const one = new GitInfoCacheService(1);
        const gates: Array<() => void> = [];
        fetchFn.mockImplementation(() => new Promise<GitInfoResult>(r => { gates.push(() => r(RESULT_A)); }));
        one.start(fetchFn, activeIds([]));
        try {
            const first = one.getOrFetch('ws-1');
            const second = one.getOrFetch('ws-2');
            await vi.advanceTimersByTimeAsync(0);
            expect(fetchFn).toHaveBeenCalledTimes(1);

            one.invalidate('ws-2');
            gates[0]();
            await first;
            await vi.advanceTimersByTimeAsync(0);
            gates[1]();
            await second;
            await vi.advanceTimersByTimeAsync(0);
            expect(fetchFn).toHaveBeenCalledTimes(2);
        } finally {
            one.dispose();
        }
    });

    // ── Server-wide limit ────────────────────────────────────────────────────

    it('starts later active repos as slots free up while the first repo is slow', async () => {
        let finish!: (value: GitInfoResult) => void;
        fetchFn.mockImplementation((id: string) => id === 'slow'
            ? new Promise<GitInfoResult>(resolve => { finish = resolve; })
            : Promise.resolve(RESULT_A));
        cache.start(fetchFn, activeIds(['slow', 'b', 'c', 'd', 'e', 'f']));

        await vi.advanceTimersByTimeAsync(REFRESH_PERIOD_MS);
        expect(fetchFn.mock.calls.map(([id]) => id)).toEqual(['slow', 'b', 'c', 'd', 'e', 'f']);
        expect(await cache.getOrFetch('f')).toEqual(RESULT_A);
        finish(RESULT_B);
        await vi.advanceTimersByTimeAsync(0);
    });

    it('runs at most GIT_READ_CONCURRENCY git reads at once, over all callers', async () => {
        const limited = new GitInfoCacheService(2);
        let running = 0;
        let peak = 0;
        const finishers: Array<() => void> = [];
        limited.start(() => new Promise<GitInfoResult>(resolve => {
            running++;
            peak = Math.max(peak, running);
            finishers.push(() => { running--; resolve(RESULT_A); });
        }), activeIds([]));

        const reads = ['a', 'b', 'c', 'd', 'e'].map(id => limited.getOrFetch(id));
        await vi.advanceTimersByTimeAsync(0);
        expect(running).toBe(2);
        while (finishers.length) {
            finishers.shift()!();
            await vi.advanceTimersByTimeAsync(0);
        }
        await Promise.all(reads);
        expect(peak).toBe(2);
        limited.dispose();
    });

    // ── Invalidation ─────────────────────────────────────────────────────────

    it('invalidate marks entry stale and triggers a fresh fetch', async () => {
        cache.start(fetchFn, activeIds(['ws-a']));
        await cache.getOrFetch('ws-a');  // warm up

        fetchFn.mockResolvedValue(RESULT_B);
        fetchFn.mockClear();

        cache.invalidate('ws-a');

        // Drain the microtask queue so the fire-and-forget re-fetch completes
        await Promise.resolve();
        await Promise.resolve();

        fetchFn.mockClear();
        const result = await cache.getOrFetch('ws-a');
        // Entry was refreshed by invalidate — should return RESULT_B without another call
        expect(result).toEqual(RESULT_B);
        expect(fetchFn).not.toHaveBeenCalled();
    });

    it('invalidate on unknown workspace triggers a fetch', async () => {
        cache.start(fetchFn, activeIds(['ws-a']));

        cache.invalidate('ws-a');  // no prior entry

        // Let the inflight settle
        await Promise.resolve();
        await Promise.resolve();

        expect(fetchFn).toHaveBeenCalledWith('ws-a');
    });

    // ── fetchFn error handling ────────────────────────────────────────────────

    it('backs off after a fetch error instead of retrying every request', async () => {
        fetchFn.mockRejectedValueOnce(new Error('git error'));
        fetchFn.mockResolvedValue(RESULT_A);
        cache.start(fetchFn, activeIds(['ws-a']));

        const fallback = await cache.getOrFetch('ws-a');
        expect(fallback).toEqual({ branch: null, dirty: false, isGitRepo: false, remoteUrl: null });

        const backedOff = await cache.getOrFetchWithOutcome('ws-a');
        expect(backedOff.outcome).toBe('error-retry');
        expect(fetchFn).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(ERROR_BACKOFF_BASE_MS + 1);
        const result = await cache.getOrFetch('ws-a');
        expect(result).toEqual(RESULT_A);
        expect(fetchFn).toHaveBeenCalledTimes(2);
    });

    it('reports hit, miss, stale, invalidated, and inflight cache outcomes', async () => {
        cache.start(fetchFn, activeIds([]));

        expect((await cache.getOrFetchWithOutcome('ws-a')).outcome).toBe('miss');
        expect((await cache.getOrFetchWithOutcome('ws-a')).outcome).toBe('hit');

        vi.advanceTimersByTime(STALE_THRESHOLD_MS + 1);
        expect((await cache.getOrFetchWithOutcome('ws-a')).outcome).toBe('stale');
        await vi.advanceTimersByTimeAsync(0);

        let resolve!: (value: GitInfoResult) => void;
        fetchFn.mockImplementationOnce(() => new Promise<GitInfoResult>(r => { resolve = r; }));
        cache.invalidate('ws-a');
        const invalidatedRead = cache.getOrFetchWithOutcome('ws-a');
        resolve(RESULT_B);
        expect((await invalidatedRead).outcome).toBe('invalidated');

        let resolveCold!: (value: GitInfoResult) => void;
        fetchFn.mockImplementationOnce(() => new Promise<GitInfoResult>(r => { resolveCold = r; }));
        const firstColdRead = cache.getOrFetchWithOutcome('ws-b');
        const inflightRead = cache.getOrFetchWithOutcome('ws-b');
        resolveCold(RESULT_A);
        await firstColdRead;
        expect((await inflightRead).outcome).toBe('inflight');
    });

    it('reports live git metrics without charging deduplicated readers', async () => {
        fetchFn.mockResolvedValueOnce({ data: RESULT_A, gitProcessCount: 1, gitDurationMs: 17 });
        cache.start(fetchFn, activeIds([]));

        const miss = await cache.getOrFetchWithOutcome('ws-a');
        expect(miss).toMatchObject({ outcome: 'miss', gitProcessCount: 1, gitDurationMs: 17 });

        const hit = await cache.getOrFetchWithOutcome('ws-a');
        expect(hit).toMatchObject({ outcome: 'hit', gitProcessCount: 0, gitDurationMs: 0 });
    });

    it('backs off a completed live read marked as an error', async () => {
        const failedResult: GitInfoResult = { branch: null, dirty: false, isGitRepo: false, remoteUrl: 'persisted' };
        fetchFn.mockResolvedValueOnce({ data: failedResult, gitProcessCount: 1, gitDurationMs: 12, error: true });
        cache.start(fetchFn, activeIds([]));

        const first = await cache.getOrFetchWithOutcome('ws-a');
        expect(first).toMatchObject({ data: failedResult, outcome: 'error-retry', gitProcessCount: 1 });
        const backedOff = await cache.getOrFetchWithOutcome('ws-a');
        expect(backedOff).toMatchObject({ data: failedResult, outcome: 'error-retry', gitProcessCount: 0 });
        expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    // ── Background refresh ────────────────────────────────────────────────────

    it('background refresh re-fetches the active workspaces after REFRESH_PERIOD_MS', async () => {
        cache.start(fetchFn, activeIds(['ws-a', 'ws-b']));

        await vi.advanceTimersByTimeAsync(REFRESH_PERIOD_MS + 100);

        expect(fetchFn).toHaveBeenCalledWith('ws-a');
        expect(fetchFn).toHaveBeenCalledWith('ws-b');
    });

    it('background refresh fetches only active workspaces, not every registered one', async () => {
        // Active set is just 'ws-a'; 'ws-b'/'ws-c' are registered but inactive.
        cache.start(fetchFn, activeIds(['ws-a']));

        await vi.advanceTimersByTimeAsync(REFRESH_PERIOD_MS + 100);

        expect(fetchFn).toHaveBeenCalledTimes(1);
        expect(fetchFn).toHaveBeenCalledWith('ws-a');
        expect(fetchFn).not.toHaveBeenCalledWith('ws-b');
        expect(fetchFn).not.toHaveBeenCalledWith('ws-c');
    });

    it('background refresh does no git work when the active set is empty', async () => {
        cache.start(fetchFn, activeIds([]));

        await vi.advanceTimersByTimeAsync(REFRESH_PERIOD_MS + 100);

        expect(fetchFn).not.toHaveBeenCalled();
    });

    it('getOrFetch lazily fetches an inactive workspace and caches it', async () => {
        // Active set never includes 'ws-b', yet a direct read must still fetch it.
        cache.start(fetchFn, activeIds(['ws-a']));
        fetchFn.mockResolvedValue(RESULT_B);

        const result = await cache.getOrFetch('ws-b');
        expect(result).toEqual(RESULT_B);
        expect(fetchFn).toHaveBeenCalledTimes(1);
        expect(fetchFn).toHaveBeenCalledWith('ws-b');

        // Cached: a second read within the fresh window does not re-fetch.
        fetchFn.mockClear();
        const cached = await cache.getOrFetch('ws-b');
        expect(cached).toEqual(RESULT_B);
        expect(fetchFn).not.toHaveBeenCalled();
    });

    it('background refresh respects CONCURRENCY (only 4 at a time)', async () => {
        const ids = Array.from({ length: 8 }, (_, i) => `ws-${i}`);

        const concurrentCalls: number[] = [];
        let running = 0;
        fetchFn.mockImplementation(async () => {
            running++;
            concurrentCalls.push(running);
            await Promise.resolve();
            running--;
            return RESULT_A;
        });

        cache.start(fetchFn, activeIds(ids));
        await vi.advanceTimersByTimeAsync(REFRESH_PERIOD_MS + 100);

        expect(Math.max(...concurrentCalls)).toBeLessThanOrEqual(4);
    });

    it('a read somebody waits for goes ahead of queued background reads', async () => {
        const one = new GitInfoCacheService(1);
        const order: string[] = [];
        const gates: Array<() => void> = [];
        let gated = false;
        fetchFn.mockImplementation((id: string) => {
            if (!gated) { return Promise.resolve(RESULT_A); }
            return new Promise<GitInfoResult>(r => { order.push(id); gates.push(() => r(RESULT_A)); });
        });
        one.start(fetchFn, activeIds([]));
        try {
            for (const id of ['bg-1', 'bg-2', 'bg-3']) { await one.getOrFetch(id); }
            vi.advanceTimersByTime(STALE_THRESHOLD_MS + 1);
            gated = true;
            for (const id of ['bg-1', 'bg-2', 'bg-3']) { await one.getOrFetch(id); } // stale: background reads
            await vi.advanceTimersByTimeAsync(0);
            expect(order).toEqual(['bg-1']);

            const missing = one.getOrFetch('new'); // nobody has read it yet: a caller waits
            const queuedBackground = one.getOrFetch('bg-3'); // still stale, background read queued
            void queuedBackground;
            gates[0]();
            await vi.advanceTimersByTimeAsync(0);
            expect(order).toEqual(['bg-1', 'new']);
            gates[1]();
            await missing;
            await vi.advanceTimersByTimeAsync(0);
            expect(order).toEqual(['bg-1', 'new', 'bg-2']);
        } finally {
            one.dispose();
        }
    });

    it('a queued background read moves up when a caller starts waiting for it', async () => {
        const one = new GitInfoCacheService(1);
        const order: string[] = [];
        const gates: Array<() => void> = [];
        let gated = false;
        fetchFn.mockImplementation((id: string) => {
            if (!gated) { return Promise.resolve(RESULT_A); }
            return new Promise<GitInfoResult>(r => { order.push(id); gates.push(() => r(RESULT_A)); });
        });
        one.start(fetchFn, activeIds([]));
        try {
            for (const id of ['bg-1', 'bg-2', 'bg-3']) { await one.getOrFetch(id); }
            vi.advanceTimersByTime(STALE_THRESHOLD_MS + 1);
            gated = true;
            for (const id of ['bg-1', 'bg-2', 'bg-3']) { await one.getOrFetch(id); }
            await vi.advanceTimersByTimeAsync(0);
            expect(order).toEqual(['bg-1']);

            const refresh = one.getOrFetch('bg-3', true); // explicit refresh of a queued repo
            gates[0]();
            await vi.advanceTimersByTimeAsync(0);
            expect(order).toEqual(['bg-1', 'bg-3']);
            gates[1]();
            await vi.advanceTimersByTimeAsync(0);
            // The refresh then reads again, as an explicit refresh must.
            for (let i = 2; i < 4; i++) {
                await vi.advanceTimersByTimeAsync(0);
                gates[i]();
            }
            await refresh;
            expect(order.filter(id => id === 'bg-3')).toHaveLength(2);
        } finally {
            one.dispose();
        }
    });

    // ── Dispose ───────────────────────────────────────────────────────────────

    it('dispose stops background refresh and clears entries', async () => {
        cache.start(fetchFn, activeIds(['ws-a']));
        await cache.getOrFetch('ws-a');

        cache.dispose();
        fetchFn.mockClear();

        // Advance well past the refresh interval — should not trigger any fetch
        await vi.advanceTimersByTimeAsync(REFRESH_PERIOD_MS * 3);
        expect(fetchFn).not.toHaveBeenCalled();
    });

    // ── Not started ───────────────────────────────────────────────────────────

    it('getOrFetch rejects if cache was never started', async () => {
        await expect(cache.getOrFetch('ws-a')).rejects.toThrow('not started');
    });
});
