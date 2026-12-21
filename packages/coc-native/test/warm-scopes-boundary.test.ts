import { describe, expect, it } from 'vitest';
import { createWarmScopes } from '../src';

describe('warm scopes capability', () => {
    it('acquires cold, parks, hits and expires with caller time', () => {
        const scopes = createWarmScopes(1000, 0);
        expect(scopes.warmingEnabled).toBe(true);
        expect(scopes.ttlMs).toBe(1000);
        const first = scopes.acquire('copilot\0a', false, 0);
        expect(first).toEqual({ generation: 1, path: 'cold', changes: [{ key: 'copilot\0a', status: 'active' }] });
        expect(scopes.coldStarted('copilot\0a', first.generation)).toBe(true);
        expect(scopes.release('copilot\0a', true, 10)).toEqual({
            action: 'park',
            changes: [{ key: 'copilot\0a', status: 'warm' }],
        });
        expect(scopes.status('copilot\0a')).toBe('warm');
        expect(scopes.idleKey()).toBe('copilot\0a');
        expect(scopes.nextDeadline()).toBe(1010);
        expect(scopes.acquire('copilot\0a', false, 20)).toEqual({
            generation: 1,
            path: 'hit',
            changes: [{ key: 'copilot\0a', status: 'active' }],
        });
        expect(scopes.nextDeadline()).toBeNull();
        expect(scopes.release('copilot\0a', true, 30).action).toBe('park');
        expect(scopes.takeDue(1029)).toEqual([]);
        expect(scopes.takeDue(1030)).toEqual(['copilot\0a']);
        expect(scopes.evict('copilot\0a')).toEqual({ generation: 1, changes: [{ key: 'copilot\0a', status: 'cold' }] });
        expect(scopes.evict('copilot\0a')).toEqual({ changes: [] });
        expect(scopes.size).toBe(0);
    });

    it('prewarms, attaches and reports stale starts', () => {
        const scopes = createWarmScopes(1000, 2);
        const warm = scopes.prewarm('k', true, 0);
        expect(warm).toEqual({ generation: 1, action: 'start', changes: [{ key: 'k', status: 'warming' }] });
        expect(scopes.isPinned('k')).toBe(true);
        expect(scopes.prewarm('k', false, 0).action).toBe('await');
        expect(scopes.acquire('k', false, 0).path).toBe('attach');
        expect(scopes.attachFailed('k', warm.generation)).toEqual([{ key: 'k', status: 'warming' }]);
        expect(scopes.evict('k').generation).toBe(1);
        expect(scopes.prewarmed('k', warm.generation, 5)).toEqual({ stale: true, changes: [] });
        expect(scopes.prewarmFailed('k', warm.generation)).toEqual([]);
        expect(scopes.has('k')).toBe(false);
    });

    it('rolls back failed cold starts and evicts on unkept release', () => {
        const scopes = createWarmScopes(1000, 0);
        const cold = scopes.acquire('a', false, 0);
        expect(scopes.coldFailed('a', cold.generation)).toEqual([{ key: 'a', status: 'cold' }]);
        expect(scopes.keys()).toEqual([]);
        const next = scopes.acquire('a', false, 0);
        expect(next.generation).toBe(2);
        expect(scopes.coldStarted('a', cold.generation)).toBe(false);
        expect(scopes.coldStarted('a', next.generation)).toBe(true);
        expect(scopes.isWarm('a') && scopes.isActive('a')).toBe(true);
        expect(scopes.release('a', false, 0)).toEqual({ action: 'evict', changes: [] });
        expect(scopes.release('missing', true, 0)).toEqual({ action: 'none', changes: [] });
    });

    it('skips prewarm with warming off', () => {
        const scopes = createWarmScopes(0, 0);
        expect(scopes.warmingEnabled).toBe(false);
        expect(scopes.prewarm('a', true, 0)).toEqual({ generation: 0, action: 'skip', changes: [] });
    });
});
