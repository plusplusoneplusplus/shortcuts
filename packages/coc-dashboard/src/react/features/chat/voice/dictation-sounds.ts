/**
 * Short tones for voice dictation, like Siri or the ChatGPT app: two notes
 * going up when the mic starts listening, the same notes going down when it
 * stops, and two low notes when dictation fails. Synthesized with Web Audio,
 * so there are no sound files to ship. Turned off by `voice.sounds`.
 */

import { isVoiceSoundsEnabled } from '../../../utils/config';

export type DictationCue = 'start' | 'stop' | 'error';

interface Note { freq: number; durationS: number; gapS: number }

/** G5 then D6: a fifth up. */
const START: Note[] = [{ freq: 784, durationS: 0.09, gapS: 0 }, { freq: 1175, durationS: 0.16, gapS: 0 }];
const STOP: Note[] = [{ freq: 1175, durationS: 0.09, gapS: 0 }, { freq: 784, durationS: 0.16, gapS: 0 }];
const ERROR: Note[] = [{ freq: 330, durationS: 0.12, gapS: 0.05 }, { freq: 262, durationS: 0.18, gapS: 0 }];

export const CUE_NOTES: Record<DictationCue, Note[]> = { start: START, stop: STOP, error: ERROR };
const CUE_VOLUME: Record<DictationCue, number> = { start: 0.18, stop: 0.18, error: 0.22 };

/**
 * After the start tone the microphone may still hear it through the speakers;
 * audio this long after recording starts is treated as silence so the tone is
 * never transcribed or taken for speech.
 */
export const START_CUE_GUARD_MS = 300;

let shared: AudioContext | null = null;

function context(): AudioContext | null {
    const Ctor = typeof window !== 'undefined'
        ? (window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
        : undefined;
    if (!Ctor) return null;
    if (!shared || shared.state === 'closed') shared = new Ctor();
    if (shared.state === 'suspended') void shared.resume().catch(() => {});
    return shared;
}

/** Play a dictation tone unless sounds are turned off. Never throws; returns whether it played. */
export function playDictationCue(cue: DictationCue): boolean {
    if (!isVoiceSoundsEnabled()) return false;
    try {
        const ctx = context();
        if (!ctx) return false;
        let t = ctx.currentTime + 0.01;
        for (const note of CUE_NOTES[cue]) {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'sine';
            osc.frequency.setValueAtTime(note.freq, t);
            // Quick attack, soft exponential decay: a gentle "bloop", no click.
            gain.gain.setValueAtTime(0.0001, t);
            gain.gain.exponentialRampToValueAtTime(CUE_VOLUME[cue], t + 0.008);
            gain.gain.exponentialRampToValueAtTime(0.0001, t + note.durationS);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start(t);
            osc.stop(t + note.durationS + 0.02);
            t += note.durationS + note.gapS;
        }
        return true;
    } catch {
        /* sound is a nicety: never let it break dictation */
        return false;
    }
}

/** For tests: forget the shared AudioContext. */
export function resetDictationSoundsForTests(): void {
    shared = null;
}
