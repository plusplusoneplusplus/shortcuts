/**
 * useVoiceDictation — record from the microphone and transcribe on the CoC
 * server that serves this dashboard (never a remote clone). Audio is captured
 * as PCM, converted to a 16 kHz WAV in the page, and transcribed locally by
 * the server (whisper.cpp or Foundry Local on localhost).
 *
 * Text arrives while you speak: each pause ends a phrase, which is
 * transcribed and committed (`onTranscript`). When the server says live
 * previews are available, the phrase being spoken is also re-transcribed
 * about once a second and handed to `onPartial`; the next partial or the
 * phrase's commit replaces it.
 *
 * Each clip is sent with a prompt: the text before the dictation
 * (`getContext`) and the phrases already committed, so whisper hears every
 * phrase in context instead of on its own. When a recording ended up as
 * several phrases, the whole recording is transcribed once more on stop and
 * handed to `onFinal`, which may replace the phrase-by-phrase text.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { ConnectError } from '@connectrpc/connect';
import { ServerService } from '@plusplusoneplusplus/coc-api';
import { createRpcClient } from '../../../api/rpc';
import { getRawApiBase } from '../../../utils/config';
import { downsample, encodeWav16 } from './wav-encoder';
import { PhraseSegmenter, chunkLevels, dictationPrompt, finalPassAudio } from './live-dictation';
import { START_CUE_GUARD_MS, playDictationCue } from './dictation-sounds';

export type VoiceDictationState = 'idle' | 'recording' | 'transcribing';

/** Recordings stop on their own after five minutes. */
export const MAX_RECORDING_MS = 5 * 60 * 1000;

interface Recorder {
    stream: MediaStream;
    context: AudioContext;
    source: MediaStreamAudioSourceNode;
    processor: ScriptProcessorNode;
    segmenter: PhraseSegmenter;
    timer: ReturnType<typeof setTimeout>;
    previewTimer?: ReturnType<typeof setInterval>;
    /** Bumped on every commit so late previews of an earlier phrase are dropped. */
    phrase: number;
    previewInFlight: boolean;
    /** A phrase was sent during this recording. */
    sentAny: boolean;
    /** Microphone audio before this time (performance.now) may hold the start tone: treated as silence. */
    guardUntil: number;
    /** The 16 kHz audio of every phrase sent, for the final whole-recording pass. */
    clips: Float32Array[];
    /** Text of the phrases committed so far, in order. */
    committed: string[];
    /** The chat around the composer, read once when recording starts. */
    chatContext: string;
}

/** How often the phrase being spoken is re-transcribed for the live preview. */
export const PREVIEW_INTERVAL_MS = 1000;
/** Shorter than this, a phrase is not worth a preview request. */
const MIN_PREVIEW_MS = 500;

/** Dictation always talks to the local server: the machine with the microphone. */
const localServer = () => createRpcClient(ServerService, { apiBase: getRawApiBase() });
const getVoice = async () => (await localServer().getServer({ readMask: { paths: ['voice'] } })).server?.voice;

/** Whether the server offers live previews (whisper.cpp with whisper-server). */
export async function fetchLiveSupported(): Promise<boolean> {
    try {
        return (await getVoice())?.live ?? false;
    } catch {
        return false;
    }
}

export async function transcribeWav(wav: ArrayBuffer, prompt = '', context = ''): Promise<string> {
    try {
        return (await localServer().transcribeVoice({ audio: new Uint8Array(wav), prompt, context })).text;
    } catch (err) {
        throw new Error(ConnectError.from(err).rawMessage || 'Transcription failed');
    }
}

/**
 * Tell the server which dictated words the user corrected before sending, so
 * corrections made twice are applied from then on. Best effort.
 */
export function recordDictationFix(dictated: string, sent: string): void {
    void localServer().recordDictationFix({ dictated, sent }).catch(() => {});
}

/** The dictated text with misheard words fixed by the server; as it was when the server can't help. */
export async function fixDictation(text: string, context: string): Promise<string> {
    try {
        return (await localServer().fixDictation({ text, context })).text.trim() || text;
    } catch {
        return text;
    }
}

/** While a clip is transcribing, how often to check whether the model is still downloading. */
const DOWNLOAD_POLL_MS = 1000;

/** Percent of the selected model downloaded so far, or null when no download is running. */
export async function fetchModelDownloadPercent(): Promise<number | null> {
    const d = (await getVoice())?.download;
    if (!d) return null;
    if (!d.totalBytes) return 0;
    return Math.max(0, Math.min(100, Math.floor((Number(d.receivedBytes) / Number(d.totalBytes)) * 100)));
}

export interface VoiceDictationCallbacks {
    /** A finished phrase: replaces the live preview, if any. Empty text clears it. */
    onTranscript: (text: string) => void;
    /** The phrase being spoken so far; the next call replaces it. */
    onPartial?: (text: string) => void;
    /** Text before the dictation (e.g. the draft so far), sent as context with every clip. */
    getContext?: () => string;
    /** The chat around the composer: its names and code words help the engine. */
    getChatContext?: () => string;
    /**
     * The whole recording transcribed once more after stop, when it was more
     * than one phrase: it may replace the text of all its phrases.
     */
    onFinal?: (text: string) => void;
}

export function useVoiceDictation(callbacks: VoiceDictationCallbacks | ((text: string) => void)) {
    const [state, setState] = useState<VoiceDictationState>('idle');
    const [error, setError] = useState<string | null>(null);
    const [downloadPercent, setDownloadPercent] = useState<number | null>(null);
    const recorderRef = useRef<Recorder | null>(null);
    const cbRef = useRef<VoiceDictationCallbacks>(typeof callbacks === 'function' ? { onTranscript: callbacks } : callbacks);
    cbRef.current = typeof callbacks === 'function' ? { onTranscript: callbacks } : callbacks;
    /** Committed phrases transcribe one after another, in order. */
    const chainRef = useRef<Promise<void>>(Promise.resolve());
    const pendingRef = useRef(0);
    /** Set by `stop`; a failed phrase ends the recording instead of failing again on every pause. */
    const abortRef = useRef<() => void>(() => {});
    /** Bumped by `cancel`: phrases still transcribing from before are dropped. */
    const generationRef = useRef(0);
    /** Gets waveform bar heights (0-1) as the microphone delivers audio; no React state, so no re-render per chunk. */
    const levelListenersRef = useRef(new Set<(levels: number[]) => void>());
    /** Listen for waveform bar heights while recording; returns the unsubscribe. */
    const subscribeLevels = useCallback((listener: (levels: number[]) => void) => {
        levelListenersRef.current.add(listener);
        return () => { levelListenersRef.current.delete(listener); };
    }, []);

    const release = useCallback((rec: Recorder) => {
        clearTimeout(rec.timer);
        if (rec.previewTimer) clearInterval(rec.previewTimer);
        rec.processor.onaudioprocess = null;
        try { rec.source.disconnect(); } catch { /* already disconnected */ }
        try { rec.processor.disconnect(); } catch { /* already disconnected */ }
        rec.stream.getTracks().forEach(t => t.stop());
        void rec.context.close().catch(() => {});
    }, []);

    /** Context for the next clip of `rec`. */
    const promptFor = (rec: Recorder) => dictationPrompt(cbRef.current.getContext?.() ?? '', rec.committed);

    /** Queue the phrase so far for transcription; its text is committed in order. */
    const commit = useCallback((rec: Recorder, final = false) => {
        const { samples, hasSpeech } = rec.segmenter.take();
        rec.phrase++;
        const pcm = downsample(samples, rec.context.sampleRate);
        // A quiet microphone may never cross the speech threshold: then the
        // whole clip is still sent when recording stops, as before.
        const send = hasSpeech || (final && !rec.sentAny);
        if (!send || pcm.length < 1600) { // under 0.1 s: nothing said
            cbRef.current.onPartial?.('');
            return;
        }
        rec.sentAny = true;
        rec.clips.push(pcm);
        pendingRef.current++;
        // The first phrase after picking a model downloads it; show progress.
        let polling = true;
        void (async () => {
            await new Promise(r => setTimeout(r, DOWNLOAD_POLL_MS));
            while (polling) {
                const pct = await fetchModelDownloadPercent().catch(() => null);
                if (!polling) break;
                setDownloadPercent(pct);
                await new Promise(r => setTimeout(r, DOWNLOAD_POLL_MS));
            }
        })();
        const wav = encodeWav16(pcm);
        const generation = generationRef.current;
        // One after another, so each phrase is heard with the ones before it as context.
        chainRef.current = chainRef.current.then(async () => {
            try {
                if (generation !== generationRef.current) return;
                const text = (await transcribeWav(wav, promptFor(rec), rec.chatContext)).trim();
                if (generation !== generationRef.current) return;
                if (text) rec.committed.push(text);
                cbRef.current.onTranscript(text);
                setError(null);
            } catch (err) {
                if (generation !== generationRef.current) return;
                cbRef.current.onPartial?.('');
                setError(err instanceof Error ? err.message : String(err));
                playDictationCue('error');
                abortRef.current();
            } finally {
                polling = false;
                setDownloadPercent(null);
                pendingRef.current--;
            }
        });
    }, []);

    const preview = useCallback(async (rec: Recorder) => {
        if (rec.previewInFlight || pendingRef.current > 0) return;
        if (!rec.segmenter.hasSpeech || rec.segmenter.durationMs < MIN_PREVIEW_MS) return;
        const phrase = rec.phrase;
        rec.previewInFlight = true;
        try {
            const text = await transcribeWav(encodeWav16(downsample(rec.segmenter.peek(), rec.context.sampleRate)), promptFor(rec), rec.chatContext);
            // Drop it when the phrase was committed meanwhile or recording stopped.
            if (recorderRef.current === rec && rec.phrase === phrase && pendingRef.current === 0) {
                cbRef.current.onPartial?.(text.trim());
            }
        } catch {
            /* a failed preview is harmless: the commit reports real errors */
        } finally {
            rec.previewInFlight = false;
        }
    }, []);

    /** Transcribe the whole multi-phrase recording once, with only the earlier text as context. */
    const finalPass = async (rec: Recorder) => {
        const audio = cbRef.current.onFinal ? finalPassAudio(rec.clips) : null;
        if (!audio || rec.committed.length === 0) return;
        const generation = generationRef.current;
        setState('transcribing');
        try {
            const text = (await transcribeWav(encodeWav16(audio), dictationPrompt(cbRef.current.getContext?.() ?? '', []), rec.chatContext)).trim();
            if (text && generation === generationRef.current) cbRef.current.onFinal?.(text);
        } catch {
            /* the phrase-by-phrase text is already in the draft */
        }
    };

    const stop = useCallback(async (discard = false) => {
        const rec = recorderRef.current;
        if (!rec) return;
        recorderRef.current = null;
        release(rec);
        if (discard) cbRef.current.onPartial?.('');
        else {
            playDictationCue('stop');
            commit(rec, true);
        }
        if (pendingRef.current > 0) {
            setState('transcribing');
            await chainRef.current;
        }
        if (!discard) await finalPass(rec);
        setState('idle');
    }, [release, commit]);
    abortRef.current = () => { void stop(true); };

    /**
     * End dictation at once and drop anything not yet in the draft, with no
     * further callbacks. Used when the message is sent: the draft as shown
     * (live preview included) is what goes out.
     */
    const cancel = useCallback(() => {
        generationRef.current++;
        const rec = recorderRef.current;
        recorderRef.current = null;
        if (rec) {
            release(rec);
            playDictationCue('stop');
        }
        setDownloadPercent(null);
        setState('idle');
    }, [release]);

    const start = useCallback(async () => {
        if (recorderRef.current) return;
        setError(null);
        if (!navigator.mediaDevices?.getUserMedia) {
            setError('Microphone access is not available here.');
            playDictationCue('error');
            return;
        }
        let stream: MediaStream;
        try {
            stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
        } catch {
            setError('Microphone access was denied. Allow it in your system settings, then try again.');
            playDictationCue('error');
            return;
        }
        const context = new AudioContext();
        const source = context.createMediaStreamSource(stream);
        const processor = context.createScriptProcessor(4096, 1, 1);
        const timer = setTimeout(() => { void stop(); }, MAX_RECORDING_MS);
        // The mic is open: tell the user it is listening.
        const cued = playDictationCue('start');
        const rec: Recorder = {
            stream, context, source, processor, timer,
            segmenter: new PhraseSegmenter(context.sampleRate),
            phrase: 0,
            previewInFlight: false,
            sentAny: false,
            guardUntil: cued ? performance.now() + START_CUE_GUARD_MS : 0,
            clips: [],
            committed: [],
            chatContext: cbRef.current.getChatContext?.() ?? '',
        };
        processor.onaudioprocess = (e) => {
            const chunk = new Float32Array(e.inputBuffer.getChannelData(0));
            // The start tone may come back through the mic: never take it for speech.
            if (performance.now() < rec.guardUntil) chunk.fill(0);
            if (levelListenersRef.current.size) {
                const levels = chunkLevels(chunk);
                levelListenersRef.current.forEach(l => l(levels));
            }
            if (rec.segmenter.push(chunk)) commit(rec);
        };
        source.connect(processor);
        processor.connect(context.destination);
        recorderRef.current = rec;
        setState('recording');
        if (cbRef.current.onPartial && await fetchLiveSupported() && recorderRef.current === rec) {
            rec.previewTimer = setInterval(() => { void preview(rec); }, PREVIEW_INTERVAL_MS);
        }
    }, [stop, commit, preview]);

    const toggle = useCallback(() => {
        if (recorderRef.current) void stop();
        else if (state === 'idle') void start();
    }, [start, stop, state]);

    useEffect(() => () => {
        const rec = recorderRef.current;
        recorderRef.current = null;
        if (rec) release(rec);
    }, [release]);

    return { state, error, downloadPercent, start, stop, cancel, toggle, subscribeLevels, clearError: () => setError(null) };
}
