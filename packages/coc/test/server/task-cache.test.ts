/**
 * Tests for TaskCacheService — in-memory TTL cache for task scan results.
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { TaskCacheService } from '../../src/server/tasks/task-cache';

let cache: TaskCacheService;

beforeEach(() => {
    cache = new TaskCacheService(1000); // 1 second TTL for tests
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe('TaskCacheService', () => {
    // ========================================================================
    // get / set
    // ========================================================================

    describe('get / set', () => {
        it('stores and retrieves a value', () => {
            cache.set('k1', { hello: 'world' });
            expect(cache.get('k1')).toEqual({ hello: 'world' });
        });

        it('returns undefined after TTL expires', () => {
            const now = Date.now();
            vi.spyOn(Date, 'now').mockReturnValue(now);

            cache.set('k1', 'data');
            expect(cache.get('k1')).toBe('data');

            // Jump past TTL
            vi.spyOn(Date, 'now').mockReturnValue(now + 1001);
            expect(cache.get('k1')).toBeUndefined();
        });
    });

    // ========================================================================
    // invalidateWorkspace
    // ========================================================================

    describe('invalidateWorkspace', () => {
        it('removes all entries for a workspace', () => {
            cache.set('ws1:/tasks', 'a');
            cache.set('ws1:/other', 'b');
            cache.set('ws2:/tasks', 'c');

            cache.invalidateWorkspace('ws1');

            expect(cache.get('ws1:/tasks')).toBeUndefined();
            expect(cache.get('ws1:/other')).toBeUndefined();
            expect(cache.get('ws2:/tasks')).toBe('c');
        });

        it('no-op for unknown workspace', () => {
            cache.set('ws1:/tasks', 'a');
            cache.invalidateWorkspace('ws99');
            expect(cache.get('ws1:/tasks')).toBe('a');
        });
    });

    // ========================================================================
    // invalidateAll / clear
    // ========================================================================

    describe('invalidateAll / clear', () => {
        it('removes all entries (both APIs delegate to the same backing clear)', () => {
            cache.set('ws1:/a', 1);
            cache.set('ws2:/b', 2);
            cache.invalidateAll();
            expect(cache.size).toBe(0);

            cache.set('k1', 1);
            cache.set('k2', 2);
            cache.clear();
            expect(cache.size).toBe(0);
        });
    });

    // ========================================================================
    // Default TTL
    // ========================================================================

    describe('default TTL', () => {
        it('uses 5 minute default', () => {
            const defaultCache = new TaskCacheService();
            const now = Date.now();
            vi.spyOn(Date, 'now').mockReturnValue(now);

            defaultCache.set('k', 'v');
            // Still valid at 4:59
            vi.spyOn(Date, 'now').mockReturnValue(now + 4 * 60 * 1000 + 59 * 1000);
            expect(defaultCache.get('k')).toBe('v');

            // Expired at 5:01
            vi.spyOn(Date, 'now').mockReturnValue(now + 5 * 60 * 1000 + 1);
            expect(defaultCache.get('k')).toBeUndefined();
        });
    });

    // ========================================================================
    // Unified-cache backing: LRU cap + workspace-tagged invalidation
    // ========================================================================

    describe('unified-cache backing', () => {
        // Behavior change logged in progress.md (AC-06): the cache was
        // previously unbounded; it now applies the default 500-entry LRU cap.
        it('evicts the least-recently-used entry past the default 500-entry cap', () => {
            for (let i = 0; i < 500; i++) {
                cache.set(`ws:/task-${i}`, i);
            }
            expect(cache.size).toBe(500);

            // One more entry evicts the oldest (task-0); newest survives.
            cache.set('ws:/task-500', 500);
            expect(cache.size).toBe(500);
            expect(cache.get('ws:/task-0')).toBeUndefined();
            expect(cache.get('ws:/task-500')).toBe(500);
        });
    });
});
