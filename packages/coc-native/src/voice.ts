/**
 * Voice dictation, run natively (`rust/core/src/voice/`): the dictation text
 * rules (context terms, learned fixes, split-word joins), the AI pass's
 * prompt and edit checks, whisper.cpp model downloads and the one-click
 * install, the warm `whisper-server` pool and transcription with whisper.cpp
 * or Foundry Local. Was `packages/coc/src/server/voice/*`; the rules are
 * pinned by `rust/core/tests/fixtures/voice/golden.json`.
 *
 * The server's `voice-ops.ts` keeps the configuration, the RPC error codes
 * and the AI call, which stays on the provider path. Spawning, waiting and
 * downloading run off the Node thread.
 */

import * as path from 'path';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

export type WhisperModelInfo = Bindings.WhisperModelInfo;
export type VoiceEngineConfig = Bindings.VoiceEngineConfig;
export type WhisperInstallOptions = Bindings.WhisperInstallOptions;
export type WhisperServerKey = Bindings.WhisperServerKey;

export interface LearnedFix {
    heard: string;
    meant: string;
}

export interface DictationEdit {
    find: string;
    replace: string;
}

export interface WhisperDownloadProgress {
    receivedBytes: number;
    /** From Content-Length; absent when the server did not send one. */
    totalBytes?: number;
}

export type WhisperInstaller = 'zip' | 'brew' | 'none';

export interface WhisperInstallState {
    status: 'running' | 'failed' | 'done';
    /** What is happening now, in a few words. */
    step: string;
    receivedBytes?: number;
    totalBytes?: number;
    error?: string;
}

export interface VoiceEngineStatus {
    enabled: boolean;
    engine: 'whisper-cpp' | 'foundry-local';
    ready: boolean;
    /** whisper.cpp: the model is on disk (otherwise the first clip downloads it). */
    modelDownloaded?: boolean;
    /** whisper.cpp: the selected model is downloading right now. */
    download?: WhisperDownloadProgress;
    model?: string;
    /** Why the engine is not ready, with how to fix it. */
    problem?: string;
    /** whisper-server sits next to whisper-cli, so live previews are cheap. */
    live: boolean;
}

export interface VoiceModelEntry {
    id: string;
    sizeMB: number;
    englishOnly: boolean;
    note: string;
    recommended: boolean;
    downloaded: boolean;
    /** Bytes on disk when downloaded. */
    sizeBytes?: number;
    download?: WhisperDownloadProgress;
    /** Why the last download failed. */
    error?: string;
}

export interface VoiceModelsList {
    /** The model voice.model points at (base.en when unset). */
    selected: string;
    engine: 'whisper-cpp' | 'foundry-local';
    /** Path of the whisper.cpp CLI when found. */
    binary?: string;
    /** Install hint when the CLI is missing. */
    problem?: string;
    /** How the Install button installs whisper.cpp here ('none': manual steps only). */
    installer: WhisperInstaller;
    /** Shown on macOS when Homebrew is needed. */
    homebrewInstallCommand?: string;
    /** The running or last one-click install. */
    install?: WhisperInstallState;
    models: VoiceModelEntry[];
}

/** A transcription's outcome; exactly one of `text`, `userError`, `error`. */
export interface VoiceTranscript {
    text?: string;
    /** The setup is wrong; the message says how to fix it. */
    userError?: string;
    /** The engine failed. */
    error?: string;
    /** The warm server failed and whisper-cli was used instead. */
    serverError?: string;
}

const FUNCTIONS = [
    'isCodeLikeTerm', 'extractDictationTerms', 'phoneticKey', 'applyDictationFixes', 'diffDictationFixes',
    'whisperPromptWithTerms', 'buildDictationFixPrompt', 'parseDictationEdits', 'soundsAlike', 'applyDictationEdits',
    'cleanWhisperOutput', 'whisperLanguage', 'whisperModelCatalog', 'whisperModelPath', 'trimVoicePrompt', 'isWav',
    'parseFoundryEndpoint', 'pickFoundryWhisperModel', 'findWhisperBinary', 'findWhisperServerBinary',
    'findManagedWhisperBinary', 'whisperInstaller', 'voiceContextTerms', 'voiceTranscribePrompt', 'voiceStatus',
    'voiceModels', 'whisperDownloadProgress', 'whisperDownloadError', 'startWhisperModelDownload',
    'deleteWhisperModel', 'startWhisperInstall', 'whisperInstallState', 'transcribeWithFoundry',
    'DictationFixStore', 'WhisperServerPool',
] as const;

/** The slice of the addon this capability needs. */
export type NativeVoiceAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

function isVoiceAddon(addon: unknown): addon is NativeVoiceAddon {
    const candidate = addon as Record<string, unknown> | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

let cached: NativeVoiceAddon | undefined;

/** Required voice capability; a missing or stale addon is a hard error. */
export function loadNativeVoice(): NativeVoiceAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isVoiceAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the voice capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Drop `null`s the addon uses for absent optional fields. */
function clean<T>(value: T): T {
    if (Array.isArray(value)) return value.map(clean) as T;
    if (value && typeof value === 'object' && !Buffer.isBuffer(value)) {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) if (v !== null && v !== undefined) out[k] = clean(v);
        return out as T;
    }
    return value;
}

// ── Dictation text rules ────────────────────────────────────────────────────

/** At most this many terms are kept from the context. */
export const MAX_DICTATION_TERMS = 60;

/** A word speech engines tend to get wrong: GitHub, iOS, coc-ios, voice_ops, gpt4. */
export function isCodeLikeTerm(word: string): boolean {
    return loadNativeVoice().isCodeLikeTerm(word);
}

/** Names and code-like words in `context`, most frequent first. */
export function extractDictationTerms(context: string, max = MAX_DICTATION_TERMS): string[] {
    return loadNativeVoice().extractDictationTerms(context, max);
}

/** A rough sound-alike key: "get hub" and "GitHub" both give "gtb". */
export function phoneticKey(text: string): string {
    return loadNativeVoice().phoneticKey(text);
}

/** Learned fixes, then code-like terms the engine split into words or cased differently. */
export function applyDictationFixes(text: string, input: { terms?: readonly string[]; fixes?: readonly LearnedFix[] }): string {
    return loadNativeVoice().applyDictationFixes(text, [...(input.terms ?? [])], (input.fixes ?? []).map(f => ({ heard: f.heard, meant: f.meant })));
}

/** Word runs the user changed between what was dictated and what was sent. */
export function diffDictationFixes(dictated: string, sent: string): LearnedFix[] {
    return loadNativeVoice().diffDictationFixes(dictated, sent);
}

/** Whisper's prompt: a short glossary of the terms, then the text before the clip. */
export function whisperPromptWithTerms(terms: readonly string[], prompt: string | undefined): string | undefined {
    return loadNativeVoice().whisperPromptWithTerms([...terms], prompt) ?? undefined;
}

/** Learned fixes on this machine, in `<dataDir>/voice/dictation-fixes.json`. */
export class DictationFixStore {
    private readonly native: Bindings.DictationFixStore;

    constructor(file: string, private readonly now: () => number = Date.now) {
        this.native = new (loadNativeVoice().DictationFixStore)(file);
    }

    static forDataDir(dataDir: string): DictationFixStore {
        return new DictationFixStore(path.join(dataDir, 'voice', 'dictation-fixes.json'));
    }

    /** Fixes made often enough to apply, longest heard phrase first. */
    active(): LearnedFix[] {
        return this.native.active();
    }

    /** Count the fixes between what was dictated and what was sent; returns them. Throws when the file cannot be written. */
    record(dictated: string, sent: string): LearnedFix[] {
        return this.native.record(dictated, sent, this.now());
    }
}

// ── AI pass (prompt and edit checks; the call stays with the caller) ────────

/** The user is about to press Send: a later answer is not worth waiting for. */
export const DICTATION_AI_TIMEOUT_MS = 4000;
/** Longer dictations are left alone: the model could not answer in time. */
export const DICTATION_AI_MAX_TEXT_CHARS = 6000;

export function buildDictationFixPrompt(text: string, input: { context?: string; terms?: readonly string[] }): string {
    return loadNativeVoice().buildDictationFixPrompt(text, input.context, [...(input.terms ?? [])]);
}

/** The edits in the model's reply; none when it is not the JSON asked for. */
export function parseDictationEdits(reply: string): DictationEdit[] {
    return loadNativeVoice().parseDictationEdits(reply);
}

/** Whether `meant` could have been heard as `heard`: spelled or sounding alike. */
export function soundsAlike(heard: string, meant: string): boolean {
    return loadNativeVoice().soundsAlike(heard, meant);
}

/** Apply the edits that are safe; skip the rest. */
export function applyDictationEdits(text: string, edits: readonly DictationEdit[]): string {
    return loadNativeVoice().applyDictationEdits(text, edits.map(e => ({ find: e.find, replace: e.replace })));
}

// ── whisper.cpp ─────────────────────────────────────────────────────────────

/** The model catalog shown in Admin > Voice, ordered from fastest to most accurate. */
export function whisperModelCatalog(): WhisperModelInfo[] {
    return clean(loadNativeVoice().whisperModelCatalog());
}

export function isWhisperModel(value: unknown): value is string {
    return typeof value === 'string' && whisperModelCatalog().some(m => m.id === value);
}

export function whisperModelPath(dataDir: string, model: string): string {
    return loadNativeVoice().whisperModelPath(dataDir, model);
}

/** Pick the whisper language flag: English-only models must use `en`. */
export function whisperLanguage(model: string, language: string | undefined): string {
    return loadNativeVoice().whisperLanguage(model, language);
}

/** One paragraph without timestamps or sound captions. */
export function cleanWhisperOutput(stdout: string): string {
    return loadNativeVoice().cleanWhisperOutput(stdout);
}

/** Whisper reads at most ~224 prompt tokens; keep the latest text, cut at a word. */
export const MAX_VOICE_PROMPT_CHARS = 1000;

/** The tail of `prompt` that whisper can use as context, or undefined when there is none. */
export function trimVoicePrompt(prompt: string | undefined, max = MAX_VOICE_PROMPT_CHARS): string | undefined {
    return loadNativeVoice().trimVoicePrompt(prompt, max) ?? undefined;
}

/** True for a RIFF/WAVE header. */
export function isWav(buf: Buffer): boolean {
    return loadNativeVoice().isWav(buf);
}

/** The whisper.cpp CLI: the configured path, else on PATH or in common install dirs. */
export function findWhisperBinary(configuredPath?: string): string | undefined {
    return loadNativeVoice().findWhisperBinary(configuredPath) ?? undefined;
}

/** `whisper-server` next to the whisper-cli binary (same install), if it is there. */
export function findWhisperServerBinary(cliBinary: string | undefined): string | undefined {
    return loadNativeVoice().findWhisperServerBinary(cliBinary) ?? undefined;
}

/** The whisper-cli inside a CoC-managed install (`<dataDir>/voice/bin`). */
export function findManagedWhisperBinary(dataDir: string, platform?: NodeJS.Platform): string | undefined {
    return loadNativeVoice().findManagedWhisperBinary(dataDir, platform) ?? undefined;
}

/** How a one-click install would run on `platform` (default this host). */
export function whisperInstaller(platform?: NodeJS.Platform): WhisperInstaller {
    return loadNativeVoice().whisperInstaller(platform) as WhisperInstaller;
}

/** Bytes received so far for a model that is downloading. */
export function whisperDownloadProgress(dataDir: string, model: string): WhisperDownloadProgress | undefined {
    return clean(loadNativeVoice().whisperDownloadProgress(dataDir, model)) ?? undefined;
}

/** The last download error for a model, cleared when a new download starts. */
export function whisperDownloadError(dataDir: string, model: string): string | undefined {
    return loadNativeVoice().whisperDownloadError(dataDir, model) ?? undefined;
}

/** Start a model download in the background (`baseUrl` replaces the model host, for tests). */
export function startWhisperModelDownload(dataDir: string, model: string, baseUrl?: string): void {
    loadNativeVoice().startWhisperModelDownload(dataDir, model, baseUrl);
}

/** Delete a downloaded model file. Returns false while it is downloading. */
export function deleteWhisperModel(dataDir: string, model: string): boolean {
    return loadNativeVoice().deleteWhisperModel(dataDir, model);
}

/** Start the one-click install in the background. False when one is already running. */
export function startWhisperInstall(dataDir: string, options?: WhisperInstallOptions): boolean {
    return loadNativeVoice().startWhisperInstall(dataDir, options);
}

/** The current or last install for this data dir, if any ran since the server started. */
export function whisperInstallState(dataDir: string): WhisperInstallState | undefined {
    return (clean(loadNativeVoice().whisperInstallState(dataDir)) ?? undefined) as WhisperInstallState | undefined;
}

// ── Foundry Local ───────────────────────────────────────────────────────────

/** Pull the first loopback http(s) base URL out of `foundry service status` output. */
export function parseFoundryEndpoint(output: string): string | undefined {
    return loadNativeVoice().parseFoundryEndpoint(output) ?? undefined;
}

/** Choose the loaded model whose id matches the configured alias, else any Whisper model. */
export function pickFoundryWhisperModel(ids: readonly string[], preferred: string): string | undefined {
    return loadNativeVoice().pickFoundryWhisperModel([...ids], preferred) ?? undefined;
}

/** Transcribe a WAV clip on Foundry Local at `endpoint` (loopback only). */
export function transcribeWithFoundry(opts: { endpoint: string; model: string; wav: Buffer; prompt?: string }): Promise<string> {
    return loadNativeVoice().transcribeWithFoundry(opts.endpoint, opts.model, opts.wav, opts.prompt);
}

// ── The voice service ───────────────────────────────────────────────────────

/** The terms of the text around a dictation. */
export function voiceContextTerms(context: string | undefined): string[] {
    return loadNativeVoice().voiceContextTerms(context);
}

/** Whisper's prompt for a clip: a glossary from `context`, then the text before the clip. */
export function voiceTranscribePrompt(rawPrompt: string | undefined, context: string | undefined): { prompt?: string; terms: string[] } {
    return clean(loadNativeVoice().voiceTranscribePrompt(rawPrompt, context));
}

/** Engine status; Foundry Local is probed with `foundry service status`. */
export async function voiceStatus(dataDir: string, config: VoiceEngineConfig): Promise<VoiceEngineStatus> {
    return clean(await loadNativeVoice().voiceStatus(dataDir, config)) as VoiceEngineStatus;
}

/** The model list with downloads and the install state. */
export function voiceModels(dataDir: string, config: VoiceEngineConfig, platform?: NodeJS.Platform): VoiceModelsList {
    return clean(loadNativeVoice().voiceModels(dataDir, config, platform)) as VoiceModelsList;
}

/** One warm whisper-server at a time, keyed by binary + model + language. */
export class WhisperServerPool {
    private constructor(private readonly native: Bindings.WhisperServerPool) {}

    /** A private pool that stops its server after `idleMs` without a request. */
    static create(idleMs?: number): WhisperServerPool {
        return new WhisperServerPool(new (loadNativeVoice().WhisperServerPool)(idleMs));
    }

    /** True while a server process is alive. */
    get isRunning(): boolean {
        return this.native.isRunning;
    }

    stop(): void {
        this.native.stop();
    }

    /** Transcribe a WAV clip on the warm server, starting it first when needed. */
    transcribe(key: WhisperServerKey, wav: Buffer, prompt?: string): Promise<string> {
        return this.native.transcribe({ binary: key.binary, modelPath: key.modelPath, language: key.language }, wav, prompt);
    }

    /**
     * Transcribe with the configured engine (warm server first, whisper-cli
     * as the fallback, or Foundry Local). Never rejects.
     */
    async transcribeVoice(dataDir: string, config: VoiceEngineConfig, wav: Buffer, prompt?: string, modelBaseUrl?: string): Promise<VoiceTranscript> {
        return clean(await this.native.transcribeVoice(dataDir, config, wav, prompt, modelBaseUrl));
    }

    /** @internal */
    static fromNative(native: Bindings.WhisperServerPool): WhisperServerPool {
        return new WhisperServerPool(native);
    }
}

let shared: WhisperServerPool | undefined;

/** The process-wide pool; its server is stopped when Node exits. */
export function sharedWhisperServerPool(): WhisperServerPool {
    if (!shared) {
        const pool = WhisperServerPool.fromNative(loadNativeVoice().WhisperServerPool.shared());
        shared = pool;
        process.once('exit', () => pool.stop());
    }
    return shared;
}
