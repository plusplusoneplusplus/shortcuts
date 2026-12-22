/**
 * Tests for skills.autoUpdate config option.
 */

import { describe, it, expect } from 'vitest';
import { mergeConfig, DEFAULT_CONFIG } from '../../src/config';

describe('skills config', () => {
    it('can be disabled via override', () => {
        const config = mergeConfig(DEFAULT_CONFIG, { skills: { autoUpdate: false } });
        expect(config.skills.autoUpdate).toBe(false);
    });

    it('preserves explicit default skill overrides', () => {
        const config = mergeConfig(DEFAULT_CONFIG, { skills: { defaultSkills: [] } });
        expect(config.skills.defaultSkills).toEqual([]);
    });
});
