/**
 * Turn captured microphone samples into a 16 kHz mono 16-bit WAV, the input
 * whisper.cpp expects, so the server needs no audio converter.
 */

export const WHISPER_SAMPLE_RATE = 16000;

export function mergeChunks(chunks: readonly Float32Array[]): Float32Array {
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const out = new Float32Array(total);
    let offset = 0;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.length;
    }
    return out;
}

/** Average-downsample to `outRate`. Returns the input when it is already at or below that rate. */
export function downsample(samples: Float32Array, inRate: number, outRate = WHISPER_SAMPLE_RATE): Float32Array {
    if (inRate <= outRate) return samples;
    const ratio = inRate / outRate;
    const outLength = Math.floor(samples.length / ratio);
    const out = new Float32Array(outLength);
    for (let i = 0; i < outLength; i++) {
        const start = Math.floor(i * ratio);
        const end = Math.min(samples.length, Math.floor((i + 1) * ratio));
        let sum = 0;
        for (let j = start; j < end; j++) sum += samples[j];
        out[i] = end > start ? sum / (end - start) : 0;
    }
    return out;
}

export function encodeWav16(samples: Float32Array, sampleRate = WHISPER_SAMPLE_RATE): ArrayBuffer {
    const buffer = new ArrayBuffer(44 + samples.length * 2);
    const view = new DataView(buffer);
    const writeAscii = (offset: number, text: string) => {
        for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
    };
    writeAscii(0, 'RIFF');
    view.setUint32(4, 36 + samples.length * 2, true);
    writeAscii(8, 'WAVE');
    writeAscii(12, 'fmt ');
    view.setUint32(16, 16, true);          // PCM chunk size
    view.setUint16(20, 1, true);           // PCM
    view.setUint16(22, 1, true);           // mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true); // byte rate
    view.setUint16(32, 2, true);           // block align
    view.setUint16(34, 16, true);          // bits per sample
    writeAscii(36, 'data');
    view.setUint32(40, samples.length * 2, true);
    for (let i = 0; i < samples.length; i++) {
        const s = Math.max(-1, Math.min(1, samples[i]));
        view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return buffer;
}

/** Append dictated text to a draft, separated by one space. */
export function appendDictation(draft: string, text: string): string {
    const clean = text.trim();
    if (!clean) return draft;
    if (!draft.trim()) return clean;
    return /\s$/.test(draft) ? draft + clean : `${draft} ${clean}`;
}
