import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { ToastContext, type ToastContextValue } from '../../../src/react/contexts/ToastContext';
import { VoiceDictationButton } from '../../../src/react/features/chat/voice/VoiceDictationButton';
import { applyRuntimeConfigPatch } from '../../../src/react/utils/config';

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
        const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => new Response(JSON.stringify(url.endsWith('/status') ? {} : { text: ' hello world ' }), { status: 200 }));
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
        const [url, init] = fetchMock.mock.calls.find(([u]) => u.endsWith('/transcribe'))!;
        expect(url).toBe('/api/voice/transcribe');
        expect((init as RequestInit).headers).toEqual({ 'Content-Type': 'audio/wav' });
        expect(((init as RequestInit).body as ArrayBuffer).byteLength).toBe(44 + 4000 * 2);
        expect(btn.getAttribute('data-state')).toBe('idle');
    });

    it('shows the server error and does not insert text', async () => {
        applyRuntimeConfigPatch({ voiceDictationEnabled: true });
        vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.endsWith('/status')
            ? new Response('{}', { status: 200 })
            : new Response(JSON.stringify({ error: 'whisper.cpp was not found.' }), { status: 503 }))));
        const onTranscript = vi.fn();
        render(<VoiceDictationButton testIdPrefix="t" onTranscript={onTranscript} />);
        const btn = screen.getByTestId('t-voice-btn');
        await act(async () => { fireEvent.click(btn); });
        act(() => { processor.onaudioprocess!({ inputBuffer: { getChannelData: () => new Float32Array(4000) } }); });
        await act(async () => { fireEvent.click(btn); });
        await waitFor(() => expect(screen.getByTestId('t-voice-error').textContent).toMatch(/whisper\.cpp was not found/));
        expect(onTranscript).not.toHaveBeenCalled();
    });

    it('shows model download progress while the first clip waits for the model', async () => {
        applyRuntimeConfigPatch({ voiceDictationEnabled: true });
        let finish!: (r: Response) => void;
        vi.stubGlobal('fetch', vi.fn((url: string) => (url.endsWith('/status')
            ? Promise.resolve(new Response(JSON.stringify({ download: { receivedBytes: 42, totalBytes: 100 } }), { status: 200 }))
            : new Promise<Response>(r => { finish = r; }))));
        render(<VoiceDictationButton testIdPrefix="t" onTranscript={() => {}} />);
        const btn = screen.getByTestId('t-voice-btn');
        await act(async () => { fireEvent.click(btn); });
        act(() => { processor.onaudioprocess!({ inputBuffer: { getChannelData: () => new Float32Array(4000) } }); });
        await act(async () => { fireEvent.click(btn); });
        await waitFor(() => expect(screen.getByTestId('t-voice-download').textContent).toBe('42%'));
        expect(btn.getAttribute('aria-label')).toBe('Downloading speech model 42%…');
        await act(async () => { finish(new Response(JSON.stringify({ text: 'ok' }), { status: 200 })); });
        await waitFor(() => expect(btn.getAttribute('data-state')).toBe('idle'));
        expect(screen.queryByTestId('t-voice-download')).toBeNull();
    });

    it('toasts a failure once even though the toast context changes after each toast', async () => {
        applyRuntimeConfigPatch({ voiceDictationEnabled: true });
        vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.endsWith('/status')
            ? new Response('{}', { status: 200 })
            : new Response(JSON.stringify({ error: 'whisper.cpp was not found.' }), { status: 503 }))));
        const added: string[] = [];
        function Host() {
            const [toasts, setToasts] = React.useState<ToastContextValue['toasts']>([]);
            const value: ToastContextValue = {
                toasts,
                removeToast: () => {},
                addToast: (message) => { added.push(message); setToasts(prev => [...prev, { id: String(prev.length), message, type: 'error' }]); },
            };
            return <ToastContext.Provider value={value}><VoiceDictationButton testIdPrefix="t" onTranscript={() => {}} /></ToastContext.Provider>;
        }
        render(<Host />);
        const btn = screen.getByTestId('t-voice-btn');
        await act(async () => { fireEvent.click(btn); });
        act(() => { processor.onaudioprocess!({ inputBuffer: { getChannelData: () => new Float32Array(4000) } }); });
        await act(async () => { fireEvent.click(btn); });
        await waitFor(() => expect(screen.getByTestId('t-voice-error')).toBeDefined());
        await act(async () => { await new Promise(r => setTimeout(r, 50)); });
        expect(added).toEqual(['whisper.cpp was not found.']);
    });
});
