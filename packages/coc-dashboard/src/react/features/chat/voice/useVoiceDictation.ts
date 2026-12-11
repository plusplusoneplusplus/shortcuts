/**
 * useVoiceDictation — record from the microphone and transcribe on the CoC
 * server that serves this dashboard (never a remote clone). Audio is captured
 * as PCM, converted to a 16 kHz WAV in the page, and transcribed locally by
 * the server (whisper.cpp or Foundry Local on localhost).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { getRawApiBase } from '../../../utils/config';
import { downsample, encodeWav16, mergeChunks } from './wav-encoder';

export type VoiceDictationState = 'idle' | 'recording' | 'transcribing';

/** Recordings stop on their own after five minutes. */
export const MAX_RECORDING_MS = 5 * 60 * 1000;

interface Recorder {
    stream: MediaStream;
    context: AudioContext;
    source: MediaStreamAudioSourceNode;
    processor: ScriptProcessorNode;
    chunks: Float32Array[];
    timer: ReturnType<typeof setTimeout>;
}

export async function transcribeWav(wav: ArrayBuffer, fetchImpl: typeof fetch = fetch): Promise<string> {
    const res = await fetchImpl(`${getRawApiBase()}/voice/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: wav,
    });
    const body = await res.json().catch(() => ({})) as { text?: string; error?: string; message?: string };
    if (!res.ok) throw new Error(body.error ?? body.message ?? `Transcription failed (HTTP ${res.status})`);
    return typeof body.text === 'string' ? body.text : '';
}

/** While a clip is transcribing, how often to check whether the model is still downloading. */
const DOWNLOAD_POLL_MS = 1000;

/** Percent of the selected model downloaded so far, or null when no download is running. */
export async function fetchModelDownloadPercent(fetchImpl: typeof fetch = fetch): Promise<number | null> {
    const res = await fetchImpl(`${getRawApiBase()}/voice/status`);
    if (!res.ok) return null;
    const body = await res.json().catch(() => ({})) as { download?: { receivedBytes?: number; totalBytes?: number } };
    const d = body.download;
    if (!d || typeof d.receivedBytes !== 'number') return null;
    if (!d.totalBytes) return 0;
    return Math.max(0, Math.min(100, Math.floor((d.receivedBytes / d.totalBytes) * 100)));
}

export function useVoiceDictation(onTranscript: (text: string) => void) {
    const [state, setState] = useState<VoiceDictationState>('idle');
    const [error, setError] = useState<string | null>(null);
    const [downloadPercent, setDownloadPercent] = useState<number | null>(null);
    const recorderRef = useRef<Recorder | null>(null);
    const onTranscriptRef = useRef(onTranscript);
    onTranscriptRef.current = onTranscript;

    const release = useCallback((rec: Recorder) => {
        clearTimeout(rec.timer);
        rec.processor.onaudioprocess = null;
        try { rec.source.disconnect(); } catch { /* already disconnected */ }
        try { rec.processor.disconnect(); } catch { /* already disconnected */ }
        rec.stream.getTracks().forEach(t => t.stop());
        void rec.context.close().catch(() => {});
    }, []);

    const stop = useCallback(async () => {
        const rec = recorderRef.current;
        if (!rec) return;
        recorderRef.current = null;
        const sampleRate = rec.context.sampleRate;
        release(rec);
        const samples = downsample(mergeChunks(rec.chunks), sampleRate);
        if (samples.length < 1600) { // under 0.1 s: nothing said
            setState('idle');
            return;
        }
        setState('transcribing');
        // The first clip after picking a model downloads it; show progress.
        let polling = true;
        const poll = async () => {
            while (polling) {
                const pct = await fetchModelDownloadPercent().catch(() => null);
                if (!polling) break;
                setDownloadPercent(pct);
                await new Promise(r => setTimeout(r, DOWNLOAD_POLL_MS));
            }
        };
        void poll();
        try {
            const text = await transcribeWav(encodeWav16(samples));
            if (text.trim()) onTranscriptRef.current(text.trim());
            setError(null);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            polling = false;
            setDownloadPercent(null);
            setState('idle');
        }
    }, [release]);

    const start = useCallback(async () => {
        if (recorderRef.current) return;
        setError(null);
        if (!navigator.mediaDevices?.getUserMedia) {
            setError('Microphone access is not available here.');
            return;
        }
        let stream: MediaStream;
        try {
            stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
        } catch {
            setError('Microphone access was denied. Allow it in your system settings, then try again.');
            return;
        }
        const context = new AudioContext();
        const source = context.createMediaStreamSource(stream);
        const processor = context.createScriptProcessor(4096, 1, 1);
        const chunks: Float32Array[] = [];
        processor.onaudioprocess = (e) => { chunks.push(new Float32Array(e.inputBuffer.getChannelData(0))); };
        source.connect(processor);
        processor.connect(context.destination);
        const timer = setTimeout(() => { void stop(); }, MAX_RECORDING_MS);
        recorderRef.current = { stream, context, source, processor, chunks, timer };
        setState('recording');
    }, [stop]);

    const toggle = useCallback(() => {
        if (recorderRef.current) void stop();
        else if (state === 'idle') void start();
    }, [start, stop, state]);

    useEffect(() => () => {
        const rec = recorderRef.current;
        recorderRef.current = null;
        if (rec) release(rec);
    }, [release]);

    return { state, error, downloadPercent, start, stop, toggle, clearError: () => setError(null) };
}
