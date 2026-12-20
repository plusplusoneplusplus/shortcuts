/**
 * Pieces of live dictation that need no browser audio APIs, so they can be
 * unit-tested: splitting the microphone stream into phrases at pauses, and
 * replacing the live (still changing) words at the end of the draft.
 */

import { mergeChunks } from './wav-encoder';

/** Below this RMS level a chunk counts as silence. */
export const SILENCE_RMS = 0.012;
/** A pause this long after speech ends the phrase. */
export const PAUSE_MS = 700;
/** A phrase is cut here even without a pause, to keep each request small. */
export const MAX_PHRASE_MS = 25_000;
/** Leading silence kept before speech starts. */
const LEAD_IN_MS = 300;

export function rms(chunk: Float32Array): number {
    let sum = 0;
    for (let i = 0; i < chunk.length; i++) sum += chunk[i] * chunk[i];
    return chunk.length ? Math.sqrt(sum / chunk.length) : 0;
}

/** Bars the composer waveform shows per microphone chunk (4096 samples, ~85 ms at 48 kHz). */
export const LEVELS_PER_CHUNK = 2;

/**
 * Height of a waveform bar, 0 to 1, for a slice's RMS level. Silence is 0
 * (drawn as a dot); speech maps on a log scale from -40 dB to -10 dB, never
 * below 0.15 so quiet speech still shows a bar.
 */
export function levelBar(level: number): number {
    if (!(level >= SILENCE_RMS)) return 0;
    const db = 20 * Math.log10(level);
    return Math.max(0.15, Math.min(1, (db + 40) / 30));
}

/** Waveform bar heights for one microphone chunk: `LEVELS_PER_CHUNK` equal slices. */
export function chunkLevels(chunk: Float32Array): number[] {
    const size = Math.ceil(chunk.length / LEVELS_PER_CHUNK);
    const out: number[] = [];
    for (let i = 0; i < chunk.length; i += size) out.push(levelBar(rms(chunk.subarray(i, i + size))));
    return out;
}

/**
 * Collects microphone chunks for the phrase being spoken. `push` returns true
 * when the phrase has ended (a pause after speech, or the length cap); the
 * caller then `take`s it.
 */
export class PhraseSegmenter {
    private chunks: Float32Array[] = [];
    private samples = 0;
    private speech = false;
    private silentMs = 0;

    constructor(private readonly sampleRate: number) {}

    get hasSpeech(): boolean { return this.speech; }

    get durationMs(): number { return (this.samples / this.sampleRate) * 1000; }

    push(chunk: Float32Array): boolean {
        const chunkMs = (chunk.length / this.sampleRate) * 1000;
        const loud = rms(chunk) >= SILENCE_RMS;
        this.chunks.push(chunk);
        this.samples += chunk.length;
        if (loud) {
            if (!this.speech) this.trimLeadIn();
            this.speech = true;
            this.silentMs = 0;
        } else {
            this.silentMs += chunkMs;
        }
        // Before any speech the clip is kept whole: a quiet microphone that never
        // crosses the threshold still gets its clip sent when recording stops.
        if (!this.speech) return false;
        return this.silentMs >= PAUSE_MS || this.durationMs >= MAX_PHRASE_MS;
    }

    /** Keep only a short lead-in of the silence before speech (the newest chunk is the loud one). */
    private trimLeadIn(): void {
        let keptMs = 0;
        let i = this.chunks.length - 1;
        while (i > 0 && keptMs < LEAD_IN_MS) {
            i--;
            keptMs += (this.chunks[i].length / this.sampleRate) * 1000;
        }
        for (const c of this.chunks.splice(0, i)) this.samples -= c.length;
    }

    /** The phrase so far, without resetting (for the live preview). */
    peek(): Float32Array {
        return mergeChunks(this.chunks);
    }

    /** The phrase so far; starts a new one. */
    take(): { samples: Float32Array; hasSpeech: boolean } {
        const out = { samples: mergeChunks(this.chunks), hasSpeech: this.speech };
        this.chunks = [];
        this.samples = 0;
        this.speech = false;
        this.silentMs = 0;
        return out;
    }
}

/**
 * Replace the live words at the end of `draft`. `prevSuffix` is what the last
 * call appended (including its separating space). If the draft no longer ends
 * with it (the user edited the end), the new words are appended instead.
 * Returns the new draft and the suffix to pass next time.
 */
export function replaceLiveText(draft: string, prevSuffix: string, text: string): { draft: string; suffix: string } {
    const base = prevSuffix && draft.endsWith(prevSuffix) ? draft.slice(0, draft.length - prevSuffix.length) : draft;
    const clean = text.trim().replace(/\s+/g, ' ');
    if (!clean) return { draft: base, suffix: '' };
    const sep = !base.trim() || /\s$/.test(base) ? '' : ' ';
    const suffix = sep + clean;
    return { draft: base + suffix, suffix };
}

/** The chat text sent as dictation context: the latest turns, newest last, at most this long. */
export const MAX_CHAT_CONTEXT_CHARS = 20_000;

/** The latest turns' text, oldest first, cut to `max` characters from the end. */
export function chatContextText(turns: ReadonlyArray<{ content: string }>, max = MAX_CHAT_CONTEXT_CHARS): string {
    const parts: string[] = [];
    let size = 0;
    for (let i = turns.length - 1; i >= 0 && size < max; i--) {
        const text = turns[i].content?.trim();
        if (!text) continue;
        parts.unshift(text);
        size += text.length + 2;
    }
    const joined = parts.join('\n\n');
    return joined.length > max ? joined.slice(joined.length - max) : joined;
}

/** Recordings up to this long get a final whole-recording pass on stop. */
export const MAX_FINAL_PASS_MS = 2 * 60 * 1000;
/** Silence put between phrases when they are joined for the final pass. */
const PHRASE_GAP_SAMPLES = 16000 * 0.3;

/** The context whisper gets for the next clip: text before the dictation, then what was said. */
export function dictationPrompt(context: string, committed: readonly string[]): string {
    return [context, ...committed].map(t => t.trim()).filter(Boolean).join(' ');
}

/** Phrase clips joined with short silences, or null when the final pass would add nothing. */
export function finalPassAudio(clips: readonly Float32Array[], sampleRate = 16000): Float32Array | null {
    if (clips.length < 2) return null;
    const gap = Math.round(PHRASE_GAP_SAMPLES);
    const total = clips.reduce((n, c) => n + c.length, 0) + gap * (clips.length - 1);
    if (total / sampleRate * 1000 > MAX_FINAL_PASS_MS) return null;
    const out = new Float32Array(total);
    let at = 0;
    clips.forEach((c, i) => {
        if (i > 0) at += gap;
        out.set(c, at);
        at += c.length;
    });
    return out;

}
