import { describe, it, expect } from 'vitest';
import { pushLevels, WAVEFORM_BARS } from '../../../src/react/features/chat/voice/VoiceWaveform';

describe('pushLevels', () => {
    it('appends and keeps only the newest bars', () => {
        const full = new Array(WAVEFORM_BARS).fill(0);
        const next = pushLevels(full, [0.5, 1]);
        expect(next).toHaveLength(WAVEFORM_BARS);
        expect(next.slice(-2)).toEqual([0.5, 1]);
        expect(pushLevels([], [0.3])).toEqual([0.3]);
    });
});
