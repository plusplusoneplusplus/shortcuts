/**
 * Local speech-to-text with whisper.cpp.
 *
 * Audio never leaves the machine: the WAV the dashboard uploads to this CoC
 * server is written to a temp file and transcribed by a local `whisper-cli`
 * process. The only network access is the one-time download of the model file.
 */

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';

/** whisper.cpp ggml models CoC can download. `.en` models are English-only. */
export const WHISPER_MODELS = [
    'tiny.en', 'base.en', 'small.en', 'medium.en',
    'tiny', 'base', 'small', 'medium',
    'large-v3-turbo-q5_0', 'large-v3-turbo', 'large-v3',
] as const;
export type WhisperModel = typeof WHISPER_MODELS[number];

export interface WhisperModelInfo {
    id: WhisperModel;
    /** Approximate download size in MB (the real size comes from the download). */
    sizeMB: number;
    englishOnly: boolean;
    /** One line on when to pick it. */
    note: string;
    recommended?: boolean;
}

/** The model catalog shown in Admin > Voice, ordered from fastest to most accurate. */
export const WHISPER_MODEL_INFO: readonly WhisperModelInfo[] = [
    { id: 'tiny.en', sizeMB: 75, englishOnly: true, note: 'Fastest, least accurate.' },
    { id: 'base.en', sizeMB: 142, englishOnly: true, note: 'Fast, good for short English notes.' },
    { id: 'small.en', sizeMB: 466, englishOnly: true, note: 'Noticeably more accurate English.' },
    { id: 'medium.en', sizeMB: 1530, englishOnly: true, note: 'High-accuracy English, slower.' },
    { id: 'tiny', sizeMB: 75, englishOnly: false, note: 'Fastest multilingual.' },
    { id: 'base', sizeMB: 142, englishOnly: false, note: 'Fast multilingual.' },
    { id: 'small', sizeMB: 466, englishOnly: false, note: 'Balanced multilingual.' },
    { id: 'medium', sizeMB: 1530, englishOnly: false, note: 'High-accuracy multilingual, slower.' },
    { id: 'large-v3-turbo-q5_0', sizeMB: 574, englishOnly: false, note: 'Compressed large-v3-turbo: near-best accuracy at a third of the size.' },
    { id: 'large-v3-turbo', sizeMB: 1620, englishOnly: false, note: 'Near large-v3 accuracy, much faster. Best choice on a recent Mac or GPU.', recommended: true },
    { id: 'large-v3', sizeMB: 3100, englishOnly: false, note: 'Most accurate, slowest.' },
];

const MODEL_BASE_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main';
const BINARY_NAMES = ['whisper-cli', 'whisper-cpp'];
/** Where package managers install whisper.cpp; a desktop app launched from Finder has a minimal PATH. */
const EXTRA_BIN_DIRS = process.platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];
/** Large models on a CPU can take a while on a long clip. */
const TRANSCRIBE_TIMEOUT_MS = 300_000;

export function isWhisperModel(value: unknown): value is WhisperModel {
    return typeof value === 'string' && (WHISPER_MODELS as readonly string[]).includes(value);
}

/** Find the whisper.cpp CLI: the configured path, else `whisper-cli` / `whisper-cpp` on PATH or in common install dirs. */
export function findWhisperBinary(configuredPath?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
    if (configuredPath) {
        return fs.existsSync(configuredPath) ? configuredPath : undefined;
    }
    const dirs = [...(env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean), ...EXTRA_BIN_DIRS];
    const exts = process.platform === 'win32' ? (env.PATHEXT ?? '.EXE').split(';').map(e => e.toLowerCase()) : [''];
    for (const name of BINARY_NAMES) {
        for (const dir of dirs) {
            for (const ext of exts) {
                const candidate = path.join(dir, name + ext);
                try {
                    if (fs.statSync(candidate).isFile()) return candidate;
                } catch { /* not here */ }
            }
        }
    }
    return undefined;
}

export function whisperModelPath(dataDir: string, model: WhisperModel): string {
    return path.join(dataDir, 'voice', 'models', `ggml-${model}.bin`);
}

export interface WhisperDownloadProgress {
    receivedBytes: number;
    /** From Content-Length; undefined when the server did not send one. */
    totalBytes?: number;
}

const downloads = new Map<string, Promise<string>>();
const progress = new Map<string, WhisperDownloadProgress>();
const failures = new Map<string, string>();

/** Bytes received so far for a model that is downloading, else undefined. */
export function whisperDownloadProgress(dataDir: string, model: WhisperModel): WhisperDownloadProgress | undefined {
    const p = progress.get(whisperModelPath(dataDir, model));
    return p ? { ...p } : undefined;
}

/** The last download error for a model, cleared when a new download starts. */
export function whisperDownloadError(dataDir: string, model: WhisperModel): string | undefined {
    return failures.get(whisperModelPath(dataDir, model));
}

/**
 * Return the model file path, downloading it once if missing. Concurrent
 * callers share one download; a partial file is never left at the final path.
 */
export function ensureWhisperModel(
    dataDir: string,
    model: WhisperModel,
    fetchImpl: typeof fetch = fetch,
): Promise<string> {
    const target = whisperModelPath(dataDir, model);
    if (fs.existsSync(target)) return Promise.resolve(target);
    const existing = downloads.get(target);
    if (existing) return existing;
    failures.delete(target);
    progress.set(target, { receivedBytes: 0 });
    const promise = (async () => {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const tmp = `${target}.${process.pid}.download`;
        try {
            const res = await fetchImpl(`${MODEL_BASE_URL}/ggml-${model}.bin`);
            if (!res.ok || !res.body) throw new Error(`Model download failed: HTTP ${res.status}`);
            const total = Number(res.headers?.get?.('content-length'));
            const state: WhisperDownloadProgress = { receivedBytes: 0, ...(total > 0 ? { totalBytes: total } : {}) };
            progress.set(target, state);
            const body = Readable.fromWeb(res.body as any);
            body.on('data', (chunk: Buffer) => { state.receivedBytes += chunk.length; });
            await pipeline(body, fs.createWriteStream(tmp));
            fs.renameSync(tmp, target);
            return target;
        } catch (err) {
            fs.rmSync(tmp, { force: true });
            failures.set(target, err instanceof Error ? err.message : String(err));
            throw err;
        }
    })().finally(() => {
        downloads.delete(target);
        progress.delete(target);
    });
    downloads.set(target, promise);
    return promise;
}

/** Start a download in the background; progress and errors are read back with the functions above. */
export function startWhisperModelDownload(dataDir: string, model: WhisperModel, fetchImpl: typeof fetch = fetch): void {
    ensureWhisperModel(dataDir, model, fetchImpl).catch(() => { /* recorded in failures */ });
}

/** Delete a downloaded model file. Returns false while it is downloading. */
export function deleteWhisperModel(dataDir: string, model: WhisperModel): boolean {
    const target = whisperModelPath(dataDir, model);
    if (downloads.has(target)) return false;
    fs.rmSync(target, { force: true });
    failures.delete(target);
    return true;
}

/** Pick the whisper language flag: English-only models must use `en`. */
export function whisperLanguage(model: WhisperModel, language: string | undefined): string {
    if (model.endsWith('.en')) return 'en';
    return language && language.trim() ? language.trim() : 'auto';
}

/**
 * Words whisper uses when it captions a sound instead of transcribing speech:
 * "[BLANK_AUDIO]", "(upbeat music)", "(machine whirring)", "*laughs*". It
 * writes them for silence, room noise or background music, and they are never
 * what the user said.
 */
const SOUND_WORDS = new Set([
    'audio', 'applause', 'background', 'barking', 'beep', 'beeping', 'beeps', 'blank', 'breath', 'breathes',
    'breathing', 'buzz', 'buzzing', 'chatter', 'chatting', 'cheering', 'chime', 'chimes', 'chirping', 'chuckle',
    'chuckles', 'chuckling', 'clapping', 'clatter', 'click', 'clicking', 'clicks', 'cough', 'coughing', 'coughs',
    'crosstalk', 'crying', 'ding', 'footsteps', 'gasps', 'groans', 'hum', 'humming', 'hums', 'inaudible',
    'indistinct', 'laugh', 'laughing', 'laughs', 'laughter', 'mumbles', 'mumbling', 'murmuring', 'music',
    'noise', 'noises', 'pause', 'ringing', 'rumbling', 'rustling', 'sigh', 'sighing', 'sighs', 'silence',
    'sniffing', 'sniffles', 'sniffs', 'sound', 'sounds', 'static', 'tapping', 'throat', 'thud', 'ticking',
    'typing', 'whirring', 'whistling', 'whooshing', 'wind',
]);
/** Words that only describe or qualify a caption's sound: "(soft upbeat music playing)". */
const SOUND_QUALIFIERS = new Set([
    'a', 'and', 'ambient', 'bell', 'bird', 'birds', 'bright', 'calm', 'car', 'cheerful', 'clears', 'clock',
    'continues', 'crickets', 'distant', 'dog', 'dogs', 'door', 'dramatic', 'electronic', 'engine', 'faint',
    'fades', 'fan', 'gentle', 'gong', 'happy', 'heavy', 'in', 'instrumental', 'intense', 'keyboard', 'light',
    'loud', 'low', 'machine', 'mellow', 'mouse', 'no', 'of', 'ominous', 'out', 'phone', 'piano', 'playful',
    'playing', 'plays', 'quiet', 'rain', 'sad', 'slow', 'soft', 'suspenseful', 'the', 'traffic', 'upbeat',
    'water', 'whimsical',
]);
/** A bracketed, parenthesized or starred span standing apart from words (not `fn(a)`), with the space before it. */
const CAPTION = /(?:^|\s+)(?:\[([^[\]\n]*)\]|\(([^()\n]*)\)|\*([^*\n]+)\*)(?=$|[\s.,!?;:])/g;
/**
 * A caption of a sound not in the lists, at the start or end of the text:
 * one to three lowercase words ending in "-ing", "(water spraying)". Whisper
 * writes these for the noise before or after the words of a phrase.
 */
const ACTION = String.raw`(?:\(([a-z]+(?:[ -][a-z]+){0,2}ing)\)|\[([a-z]+(?:[ -][a-z]+){0,2}ing)\])[.!]?`;
const EDGE_ACTION = new RegExp(`^${ACTION}(?:\\s+|$)|\\s+${ACTION}$`, 'g');

/** True when every word of the span is a sound word or qualifier, and at least one is a sound word. */
function isSoundCaption(inner: string): boolean {
    const words = inner.toLowerCase().split(/[^a-z]+/).filter(Boolean);
    return words.some(w => SOUND_WORDS.has(w)) && words.every(w => SOUND_WORDS.has(w) || SOUND_QUALIFIERS.has(w));
}

/**
 * Join whisper's output lines (one per segment) into one paragraph, without
 * timestamps or sound captions. Other bracketed text is kept as said.
 */
export function cleanWhisperOutput(stdout: string): string {
    const text = stdout
        .split(/\r?\n/)
        .map(line => line.replace(/^\[\d+:\d+[\d:.]* --> [\d:.]+\]/, ''))
        .join(' ')
        .replace(CAPTION, (span, a, b, c) => (isSoundCaption(a ?? b ?? c) ? '' : span))
        .replace(/[♩♪♫♬]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(EDGE_ACTION, '')
        .trim();
    // Only punctuation left (e.g. "(music)." or "- [Music]"): nothing was said.
    return /[\p{L}\p{N}]/u.test(text) ? text : '';
}

export interface WhisperRunOptions {
    binary: string;
    modelPath: string;
    language: string;
    wav: Buffer;
    /** Context text before the clip (whisper's initial prompt). */
    prompt?: string;
    timeoutMs?: number;
}

/** Transcribe one WAV clip with a local whisper.cpp process. */
export async function runWhisper(opts: WhisperRunOptions): Promise<string> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-voice-'));
    const wavPath = path.join(dir, 'clip.wav');
    try {
        fs.writeFileSync(wavPath, opts.wav);
        const args = ['-m', opts.modelPath, '-f', wavPath, '-l', opts.language, '-nt', '-np'];
        if (opts.prompt) args.push('--prompt', opts.prompt);
        const stdout = await new Promise<string>((resolve, reject) => {
            const child = spawn(opts.binary, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
            let out = '';
            let err = '';
            const timer = setTimeout(() => {
                child.kill();
                reject(new Error('Transcription timed out'));
            }, opts.timeoutMs ?? TRANSCRIBE_TIMEOUT_MS);
            child.stdout.on('data', (d: Buffer) => { out += d.toString('utf8'); });
            child.stderr.on('data', (d: Buffer) => { err += d.toString('utf8'); });
            child.on('error', (e) => { clearTimeout(timer); reject(e); });
            child.on('close', (code) => {
                clearTimeout(timer);
                if (code === 0) resolve(out);
                else reject(new Error(`whisper.cpp exited with code ${code}: ${err.trim().split(/\r?\n/).slice(-3).join(' ')}`));
            });
        });
        return cleanWhisperOutput(stdout);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}
