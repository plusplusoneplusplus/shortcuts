import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { VoiceDictationButton } from '../../../src/react/features/chat/voice/VoiceDictationButton';
import { CUE_NOTES, playDictationCue, resetDictationSoundsForTests } from '../../../src/react/features/chat/voice/dictation-sounds';
import { applyRuntimeConfigPatch } from '../../../src/react/utils/config';

const JSON_HEADERS = { 'content-type': 'application/json' };

/** Every tone started, by frequency, across all audio contexts. */
let played: number[] = [];
let processor: { onaudioprocess: ((e: any) => void) | null; connect: () => void; disconnect: () => void };

class FakeAudioContext {
    sampleRate = 16000;
    currentTime = 0;
    state = 'running';
    destination = {};
    createMediaStreamSource() { return { connect: vi.fn(), disconnect: vi.fn() }; }
    createScriptProcessor() {
        processor = { onaudioprocess: null, connect: vi.fn(), disconnect: vi.fn() };
        return processor;
    }
    createOscillator() {
        let freq = 0;
        return {
            type: 'sine',
            frequency: { setValueAtTime: (f: number) => { freq = f; } },
            connect: vi.fn(),
            start: () => { played.push(freq); },
            stop: vi.fn(),
        };
    }
    createGain() {
        return { gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() }, connect: vi.fn() };
    }
    resume() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
}

const freqs = (cue: keyof typeof CUE_NOTES) => CUE_NOTES[cue].map(n => n.freq);

beforeEach(() => {
    played = [];
    resetDictationSoundsForTests();
    (window as any).__DASHBOARD_CONFIG__ = { apiBasePath: '/api', wsPath: '/ws' };
    (globalThis as any).AudioContext = FakeAudioContext;
    Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })) },
    });
});

afterEach(() => {
    vi.unstubAllGlobals();
    applyRuntimeConfigPatch({ voiceDictationEnabled: false, voiceSoundsEnabled: true });
});

describe('dictation sounds', () => {
    it('start rises, stop falls, error is low', () => {
        const [s1, s2] = freqs('start');
        const [e1, e2] = freqs('stop');
        expect(s2).toBeGreaterThan(s1);
        expect(e2).toBeLessThan(e1);
        expect(Math.max(...freqs('error'))).toBeLessThan(Math.min(...freqs('start')));
    });

    it('plays nothing when voice.sounds is off', () => {
        applyRuntimeConfigPatch({ voiceSoundsEnabled: false });
        expect(playDictationCue('start')).toBe(false);
        expect(played).toEqual([]);
    });

    it('never throws when audio is unavailable', () => {
        (globalThis as any).AudioContext = undefined;
        expect(playDictationCue('stop')).toBe(false);
    });

    it('plays the start tone when recording begins and the stop tone when it ends', async () => {
        applyRuntimeConfigPatch({ voiceDictationEnabled: true });
        vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith('/GetServer') ? {} : { text: 'hi' }), { status: 200, headers: JSON_HEADERS })));
        render(<VoiceDictationButton testIdPrefix="t" onTranscript={() => {}} />);
        const btn = screen.getByTestId('t-voice-btn');

        await act(async () => { fireEvent.click(btn); });
        await waitFor(() => expect(btn.getAttribute('data-state')).toBe('recording'));
        expect(played).toEqual(freqs('start'));

        await act(async () => { fireEvent.click(btn); });
        await waitFor(() => expect(btn.getAttribute('data-state')).toBe('idle'));
        expect(played).toEqual([...freqs('start'), ...freqs('stop')]);
    });

    it('treats audio right after the start tone as silence, so the tone is not taken for speech', async () => {
        applyRuntimeConfigPatch({ voiceDictationEnabled: true });
        vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith('/GetServer') ? {} : { text: 'x' }), { status: 200, headers: JSON_HEADERS })));
        render(<VoiceDictationButton testIdPrefix="t" onTranscript={() => {}} />);
        const btn = screen.getByTestId('t-voice-btn');
        await act(async () => { fireEvent.click(btn); });
        const wave = screen.getByTestId('t-voice-waveform');
        // A loud chunk inside the guard window: drawn as silence (dots), not bars.
        act(() => { processor.onaudioprocess!({ inputBuffer: { getChannelData: () => new Float32Array(4000).fill(0.1) } }); });
        expect(wave.querySelectorAll('[data-bar="bar"]')).toHaveLength(0);
        await act(async () => { fireEvent.click(btn); });
    });

    it('plays the error tone when microphone access is denied', async () => {
        applyRuntimeConfigPatch({ voiceDictationEnabled: true });
        Object.defineProperty(navigator, 'mediaDevices', {
            configurable: true,
            value: { getUserMedia: vi.fn(async () => { throw new Error('denied'); }) },
        });
        vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200, headers: JSON_HEADERS })));
        render(<VoiceDictationButton testIdPrefix="t" onTranscript={() => {}} />);
        await act(async () => { fireEvent.click(screen.getByTestId('t-voice-btn')); });
        expect(played).toEqual(freqs('error'));
    });
});
