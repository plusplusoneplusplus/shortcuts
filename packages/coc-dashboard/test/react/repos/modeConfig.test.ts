import { describe, it, expect } from 'vitest';
import { cycleMode, normalizeChatMode } from '../../../src/react/repos/modeConfig.js';

describe('cycleMode', () => {
    it('ask → autopilot', () => {
        expect(cycleMode('ask')).toBe('autopilot');
    });

    it('autopilot → ask', () => {
        expect(cycleMode('autopilot')).toBe('ask');
    });
});

describe('normalizeChatMode', () => {
    it('normalizes legacy plan to ask', () => {
        expect(normalizeChatMode('plan')).toBe('ask');
    });
});
