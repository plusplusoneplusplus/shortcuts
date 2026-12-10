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

/** whisper.cpp ggml models CoC can download, smallest first. `.en` models are English-only. */
export const WHISPER_MODELS = ['tiny.en', 'base.en', 'small.en', 'tiny', 'base', 'small'] as const;
export type WhisperModel = typeof WHISPER_MODELS[number];

const MODEL_BASE_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main';
const BINARY_NAMES = ['whisper-cli', 'whisper-cpp'];
/** Where package managers install whisper.cpp; a desktop app launched from Finder has a minimal PATH. */
const EXTRA_BIN_DIRS = process.platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];
const TRANSCRIBE_TIMEOUT_MS = 120_000;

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

const downloads = new Map<string, Promise<string>>();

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
    const promise = (async () => {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const tmp = `${target}.${process.pid}.download`;
        try {
            const res = await fetchImpl(`${MODEL_BASE_URL}/ggml-${model}.bin`);
            if (!res.ok || !res.body) throw new Error(`Model download failed: HTTP ${res.status}`);
            await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(tmp));
            fs.renameSync(tmp, target);
            return target;
        } catch (err) {
            fs.rmSync(tmp, { force: true });
            throw err;
        }
    })().finally(() => downloads.delete(target));
    downloads.set(target, promise);
    return promise;
}

/** Pick the whisper language flag: English-only models must use `en`. */
export function whisperLanguage(model: WhisperModel, language: string | undefined): string {
    if (model.endsWith('.en')) return 'en';
    return language && language.trim() ? language.trim() : 'auto';
}

/** Join whisper's stdout lines into one paragraph. */
export function cleanWhisperOutput(stdout: string): string {
    return stdout
        .split(/\r?\n/)
        .map(line => line.replace(/^\[[^\]]*\]\s*/, '').trim())
        .filter(line => line && !/^\[(BLANK_AUDIO|MUSIC|NOISE)\]$/i.test(line))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
}

export interface WhisperRunOptions {
    binary: string;
    modelPath: string;
    language: string;
    wav: Buffer;
    timeoutMs?: number;
}

/** Transcribe one WAV clip with a local whisper.cpp process. */
export async function runWhisper(opts: WhisperRunOptions): Promise<string> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-voice-'));
    const wavPath = path.join(dir, 'clip.wav');
    try {
        fs.writeFileSync(wavPath, opts.wav);
        const args = ['-m', opts.modelPath, '-f', wavPath, '-l', opts.language, '-nt', '-np'];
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
