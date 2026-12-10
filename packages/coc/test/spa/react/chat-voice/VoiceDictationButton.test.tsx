import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { VoiceDictationButton } from '../../../../src/server/spa/client/react/features/chat/voice/VoiceDictationButton';
import { applyRuntimeConfigPatch } from '../../../../src/server/spa/client/react/utils/config';

let processor: { onaudioprocess: ((e: any) => void) | null; connect: () => void; disconnect: () => void };
const stopTrack = vi.fn();

class FakeAudioContext {
    sampleRate = 16000;
    destination = {};
    createMediaStreamSource() { return { connect: vi.fn(), disconnect: vi.fn() }; }
    createScriptProcessor() {
        processor = { onaudioprocess: null, connect: vi.fn(), disconnect: vi.fn() };
        return processor;
    }
    close() { return Promise.resolve(); }
}

beforeEach(() => {
    (window as any).__DASHBOARD_CONFIG__ = { apiBasePath: '/api', wsPath: '/ws' };
    (globalThis as any).AudioContext = FakeAudioContext;
    Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: stopTrack }] })) },
    });
});

afterEach(() => {
    vi.unstubAllGlobals();
    applyRuntimeConfigPatch({ voiceDictationEnabled: false });
});

describe('VoiceDictationButton', () => {
    it('renders nothing while voice dictation is disabled', () => {
        applyRuntimeConfigPatch({ voiceDictationEnabled: false });
        render(<VoiceDictationButton testIdPrefix="t" onTranscript={() => {}} />);
        expect(screen.queryByTestId('t-voice-btn')).toBeNull();
    });

    it('records, sends a WAV to the local server and hands back the transcript', async () => {
        applyRuntimeConfigPatch({ voiceDictationEnabled: true });
        const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ text: ' hello world ' }), { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);
        const onTranscript = vi.fn();
        render(<VoiceDictationButton testIdPrefix="t" onTranscript={onTranscript} />);
        const btn = screen.getByTestId('t-voice-btn');

        await act(async () => { fireEvent.click(btn); });
        await waitFor(() => expect(btn.getAttribute('data-state')).toBe('recording'));
        act(() => {
            processor.onaudioprocess!({ inputBuffer: { getChannelData: () => new Float32Array(4000).fill(0.1) } });
        });
        await act(async () => { fireEvent.click(btn); });

        await waitFor(() => expect(onTranscript).toHaveBeenCalledWith('hello world'));
        expect(stopTrack).toHaveBeenCalled();
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('/api/voice/transcribe');
        expect((init as RequestInit).headers).toEqual({ 'Content-Type': 'audio/wav' });
        expect(((init as RequestInit).body as ArrayBuffer).byteLength).toBe(44 + 4000 * 2);
        expect(btn.getAttribute('data-state')).toBe('idle');
    });

    it('shows the server error and does not insert text', async () => {
        applyRuntimeConfigPatch({ voiceDictationEnabled: true });
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'whisper.cpp was not found.' }), { status: 503 })));
        const onTranscript = vi.fn();
        render(<VoiceDictationButton testIdPrefix="t" onTranscript={onTranscript} />);
        const btn = screen.getByTestId('t-voice-btn');
        await act(async () => { fireEvent.click(btn); });
        act(() => { processor.onaudioprocess!({ inputBuffer: { getChannelData: () => new Float32Array(4000) } }); });
        await act(async () => { fireEvent.click(btn); });
        await waitFor(() => expect(screen.getByTestId('t-voice-error').textContent).toMatch(/whisper\.cpp was not found/));
        expect(onTranscript).not.toHaveBeenCalled();
    });
});
