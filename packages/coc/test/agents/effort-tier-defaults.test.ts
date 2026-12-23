/**
 * Tests for hardcoded effort-tier defaults and the merge helper.
 *
 * Pins the exact per-provider default values the admin/UI relies on, and
 * verifies that stored config wins per-tier when merging.
 */
import { describe, it, expect } from 'vitest';
import {
    getDefaultEffortTiers,
    isEffortTierKey,
    mergeEffortTiersWithDefaults,
} from '@plusplusoneplusplus/coc-native';

describe('isEffortTierKey', () => {
    it('rejects inherited object members so callers cannot index a tier map with them', () => {
        for (const key of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
            expect(isEffortTierKey(key)).toBe(false);
        }
    });

    it('rejects non-tier values', () => {
        for (const value of ['', 'medium ', 'MEDIUM', 'xhigh', undefined, null, 0, {}, ['high']]) {
            expect(isEffortTierKey(value)).toBe(false);
        }
    });
});

describe('getDefaultEffortTiers', () => {
    it('returns the claude defaults', () => {
        // Claude tiers must reference Claude CLI catalog aliases — ids the CLI
        // initialize response advertises — so executor-side effort validation
        // can resolve their metadata. Haiku supports no reasoning effort.
        const defaults = getDefaultEffortTiers('claude');
        expect(defaults).toEqual({
            'very-low': { model: 'haiku',  reasoningEffort: null     },
            low:    { model: 'sonnet', reasoningEffort: 'high'   },
            medium: { model: 'opus',   reasoningEffort: 'medium' },
            high:   { model: 'fable',  reasoningEffort: 'medium' },
        });
    });
});

describe('mergeEffortTiersWithDefaults', () => {
    it('stored entries win per-tier; missing tiers fall back to defaults', () => {
        const merged = mergeEffortTiersWithDefaults('copilot', {
            'very-low': { model: 'my-fast', reasoningEffort: 'low' },
            medium: { model: 'my-mid', reasoningEffort: 'low' },
        });
        expect(merged['very-low']).toEqual({ model: 'my-fast', reasoningEffort: 'low', source: 'config' });
        expect(merged.medium).toEqual({ model: 'my-mid', reasoningEffort: 'low', source: 'config' });
        expect(merged.low?.source).toBe('default');
        expect(merged.high?.source).toBe('default');
        expect(merged.low?.model).toBe('gpt-6.1-terra');
    });
});
