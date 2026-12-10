import { describe, it, expect } from 'vitest';
import { appendDictation, downsample, encodeWav16, mergeChunks } from '../../../../src/server/spa/client/react/features/chat/voice/wav-encoder';

describe('wav-encoder', () => {
    it('merges chunks in order', () => {
        expect([...mergeChunks([new Float32Array([1, 2]), new Float32Array([3])])]).toEqual([1, 2, 3]);
    });

    it('downsamples 48 kHz to 16 kHz by averaging', () => {
        const out = downsample(new Float32Array([0, 0.3, 0.6, 1, 1, 1]), 48000, 16000);
        expect(out.length).toBe(2);
        expect(out[0]).toBeCloseTo(0.3);
        expect(out[1]).toBeCloseTo(1);
        const same = new Float32Array([1, 2]);
        expect(downsample(same, 16000)).toBe(same);
    });

    it('writes a 16 kHz mono 16-bit PCM WAV header and clamps samples', () => {
        const buf = encodeWav16(new Float32Array([0, 1, -1, 2]));
        const view = new DataView(buf);
        const ascii = (o: number) => String.fromCharCode(...new Uint8Array(buf, o, 4));
        expect(ascii(0)).toBe('RIFF');
        expect(ascii(8)).toBe('WAVE');
        expect(view.getUint16(22, true)).toBe(1);
        expect(view.getUint32(24, true)).toBe(16000);
        expect(view.getUint16(34, true)).toBe(16);
        expect(view.getUint32(40, true)).toBe(8);
        expect(view.getInt16(46, true)).toBe(0x7fff);
        expect(view.getInt16(48, true)).toBe(-0x8000);
        expect(view.getInt16(50, true)).toBe(0x7fff);
    });

    it('appends dictation with one separating space', () => {
        expect(appendDictation('', ' hi ')).toBe('hi');
        expect(appendDictation('Fix', 'the bug')).toBe('Fix the bug');
        expect(appendDictation('Fix ', 'it')).toBe('Fix it');
        expect(appendDictation('keep', '  ')).toBe('keep');
    });
});
