/**
 * Voice dictation, served over ServerService (Server.voice, InstallVoice,
 * DeleteVoiceModel, TranscribeVoice in rpc/server-service.ts): engine status,
 * the whisper.cpp model catalog with downloads, the one-click whisper.cpp
 * install (Windows zip, macOS brew) and transcription of WAV clips.
 *
 * Transcription runs on this machine only (whisper.cpp, or Foundry Local on
 * localhost). The dashboard always sends audio to the server that serves it,
 * never to a remote clone.
 */

import { getServerLogger } from '../logging/server-logger';
import {
    deleteWhisperModel,
    ensureWhisperModel,
    startWhisperModelDownload,
    whisperDownloadError,
    whisperDownloadProgress,
    WHISPER_MODEL_INFO,
    type WhisperDownloadProgress,
    findWhisperBinary,
    isWhisperModel,
    runWhisper,
    whisperLanguage,
    whisperModelPath,
    type WhisperModel,
} from './whisper-cpp';
import {
    findManagedWhisperBinary,
    HOMEBREW_INSTALL_COMMAND,
    startWhisperInstall,
    whisperInstaller,
    whisperInstallState,
    type WhisperInstallDeps,
    type WhisperInstaller,
    type WhisperInstallState,
} from './whisper-install';
import { discoverFoundryEndpoint, transcribeWithFoundry } from './foundry-local';
import { findWhisperServerBinary, sharedWhisperServerPool, type WhisperServerPool } from './whisper-server';
import { applyDictationFixes, DictationFixStore, extractDictationTerms, whisperPromptWithTerms } from './dictation-fixes';
import { fixDictationWithAI, type DictationAIAsk } from './dictation-ai-fixes';
import * as fs from 'fs';

/** 25 MB is about 13 minutes of 16 kHz 16-bit mono audio. */
export const MAX_VOICE_UPLOAD_BYTES = 25 * 1024 * 1024;

export interface VoiceConfig {
    enabled?: boolean;
    engine?: 'whisper-cpp' | 'foundry-local';
    model?: string;
    whisperPath?: string;
    language?: string;
    foundryModel?: string;
    /** Fix misheard words with a small AI model in `fix` (default on). */
    aiFixes?: boolean;
}

export interface VoiceOpsDeps {
    dataDir: string;
    getConfig: () => VoiceConfig | undefined;
    /** Test seams. */
    transcribe?: (wav: Buffer, config: VoiceConfig, prompt?: string) => Promise<string>;
    fetchImpl?: typeof fetch;
    installDeps?: WhisperInstallDeps;
    /** Warm whisper-server for live dictation (defaults to the shared pool). */
    serverPool?: WhisperServerPool;
    /** Asks the AI model for fixes (defaults to the Copilot one-shot model). */
    askAI?: DictationAIAsk;
}

/** whisper-cli from voice.whisperPath, PATH and common dirs, else a CoC-managed install. */
function resolveWhisperBinary(dataDir: string, config: VoiceConfig): string | undefined {
    return findWhisperBinary(config.whisperPath) ?? (config.whisperPath ? undefined : findManagedWhisperBinary(dataDir));
}

export interface VoiceStatus {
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
    /**
     * Live dictation: the dashboard may send the phrase being spoken about once
     * a second for a preview (whisper.cpp with whisper-server installed). When
     * false it only transcribes each phrase after a pause.
     */
    live: boolean;
}

/** An error whose message tells the user how to fix their setup. */
class VoiceUserError extends Error {}

const WHISPER_INSTALL_HINT = 'whisper.cpp was not found. Install it with one click in Admin > Voice, or set voice.whisperPath in the CoC config.';

function modelOf(config: VoiceConfig): WhisperModel {
    return isWhisperModel(config.model) ? config.model : 'base.en';
}

export async function getVoiceStatus(dataDir: string, config: VoiceConfig): Promise<VoiceStatus> {
    const enabled = config.enabled === true;
    if ((config.engine ?? 'whisper-cpp') === 'foundry-local') {
        const endpoint = enabled ? await discoverFoundryEndpoint() : undefined;
        return {
            enabled,
            engine: 'foundry-local',
            ready: !!endpoint,
            model: config.foundryModel ?? 'whisper-tiny',
            live: false,
            ...(enabled && !endpoint ? { problem: 'Foundry Local is not running on this machine. Start it with: foundry service start' } : {}),
        };
    }
    const model = modelOf(config);
    const binary = resolveWhisperBinary(dataDir, config);
    return {
        enabled,
        engine: 'whisper-cpp',
        ready: !!binary,
        live: !!findWhisperServerBinary(binary),
        model,
        modelDownloaded: fs.existsSync(whisperModelPath(dataDir, model)),
        ...(whisperDownloadProgress(dataDir, model) ? { download: whisperDownloadProgress(dataDir, model) } : {}),
        ...(!binary ? { problem: WHISPER_INSTALL_HINT } : {}),
    };
}

async function defaultTranscribe(
    dataDir: string,
    wav: Buffer,
    config: VoiceConfig,
    fetchImpl?: typeof fetch,
    serverPool?: WhisperServerPool,
    prompt?: string,
): Promise<string> {
    if ((config.engine ?? 'whisper-cpp') === 'foundry-local') {
        const endpoint = await discoverFoundryEndpoint();
        if (!endpoint) throw new VoiceUserError('Foundry Local is not running on this machine. Start it with: foundry service start');
        return transcribeWithFoundry({ endpoint, model: config.foundryModel ?? 'whisper-tiny', wav, prompt });
    }
    const binary = resolveWhisperBinary(dataDir, config);
    if (!binary) throw new VoiceUserError(WHISPER_INSTALL_HINT);
    const model = modelOf(config);
    const modelPath = await ensureWhisperModel(dataDir, model, fetchImpl);
    const language = whisperLanguage(model, config.language);
    // Prefer the warm whisper-server (model stays loaded between clips); fall
    // back to a one-shot whisper-cli run when it is missing or fails.
    const server = findWhisperServerBinary(binary);
    if (server) {
        try {
            return await (serverPool ?? sharedWhisperServerPool()).transcribe({ binary: server, modelPath, language }, wav, prompt);
        } catch (err) {
            getServerLogger().warn({ err: err instanceof Error ? err.message : String(err) }, 'whisper-server failed; using whisper-cli');
        }
    }
    return runWhisper({ binary, modelPath, language, wav, prompt });
}

export interface VoiceModelEntry {
    id: WhisperModel;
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

export interface VoiceModelsResponse {
    /** The model voice.model points at (base.en when unset). */
    selected: WhisperModel;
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

export function listVoiceModels(dataDir: string, config: VoiceConfig): VoiceModelsResponse {
    const binary = resolveWhisperBinary(dataDir, config);
    const installer = whisperInstaller();
    const install = whisperInstallState(dataDir);
    return {
        selected: modelOf(config),
        engine: config.engine ?? 'whisper-cpp',
        ...(binary ? { binary } : { problem: WHISPER_INSTALL_HINT }),
        installer,
        ...(installer === 'brew' ? { homebrewInstallCommand: HOMEBREW_INSTALL_COMMAND } : {}),
        ...(install ? { install } : {}),
        models: WHISPER_MODEL_INFO.map(info => {
            let sizeBytes: number | undefined;
            try { sizeBytes = fs.statSync(whisperModelPath(dataDir, info.id)).size; } catch { /* not downloaded */ }
            const download = whisperDownloadProgress(dataDir, info.id);
            const error = whisperDownloadError(dataDir, info.id);
            return {
                id: info.id,
                sizeMB: info.sizeMB,
                englishOnly: info.englishOnly,
                note: info.note,
                recommended: info.recommended === true,
                downloaded: sizeBytes !== undefined,
                ...(sizeBytes !== undefined ? { sizeBytes } : {}),
                ...(download ? { download } : {}),
                ...(error ? { error } : {}),
            };
        }),
    };
}

/** True for a RIFF/WAVE header. */
export function isWav(buf: Buffer): boolean {
    return buf.length > 44 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE';
}

/** Why a voice operation failed: the RPC code follows the kind. */
export class VoiceOpError extends Error {
    constructor(readonly kind: 'disabled' | 'invalid' | 'busy' | 'downloading' | 'engine' | 'failed', message: string) {
        super(message);
    }
}

/** Whisper reads at most ~224 prompt tokens; keep the latest text, cut at a word. */
export const MAX_VOICE_PROMPT_CHARS = 1000;
/** Terms put in whisper's glossary; the rest of the prompt is the text before the clip. */
const GLOSSARY_TERMS = 25;
/** Context longer than this is cut to its latest part before terms are pulled from it. */
const MAX_CONTEXT_CHARS = 50_000;

/** The tail of `prompt` that whisper can use as context, or undefined when there is none. */
export function trimVoicePrompt(prompt: string | undefined, max = MAX_VOICE_PROMPT_CHARS): string | undefined {
    const clean = (prompt ?? '').replace(/\s+/g, ' ').trim();
    if (!clean) return undefined;
    if (clean.length <= max) return clean;
    const cut = clean.length - max;
    const tail = clean.slice(cut);
    // Drop a word cut in half, unless it is very long.
    if (clean[cut - 1] === ' ') return tail;
    const space = tail.indexOf(' ');
    return space >= 0 && space < 40 ? tail.slice(space + 1) : tail;
}

export interface VoiceOps {
    status(): Promise<VoiceStatus>;
    models(): VoiceModelsResponse;
    /** Downloads `model` in the background, or with none starts the whisper.cpp install. */
    install(model?: string): VoiceModelsResponse;
    deleteModel(model: string): VoiceModelsResponse;
    /**
     * `prompt` is text said or typed before the clip; `context` is text around
     * the dictation (the chat). Both help pick the right words.
     */
    transcribe(wav: Buffer, prompt?: string, context?: string): Promise<string>;
    /**
     * Learned fixes and context terms applied to text from any engine, then
     * misheard words fixed by a small AI model unless voice.aiFixes is off;
     * also the terms. Empty text only returns the terms.
     */
    fix(text: string, context?: string): Promise<{ text: string; terms: string[] }>;
    /** Count the user's corrections between dictated and sent text; returns how many. */
    recordFix(dictated: string, sent: string): number;
}

export function createVoiceOps(deps: VoiceOpsDeps): VoiceOps {
    const config = (): VoiceConfig => deps.getConfig() ?? {};
    const fixes = DictationFixStore.forDataDir(deps.dataDir);
    const termsOf = (context: string | undefined) => extractDictationTerms((context ?? '').slice(-MAX_CONTEXT_CHARS));
    const fixText = (text: string, terms: string[]) => applyDictationFixes(text, { terms, fixes: fixes.active() });
    return {
        status: () => getVoiceStatus(deps.dataDir, config()),
        models: () => listVoiceModels(deps.dataDir, config()),
        install(model) {
            if (model === undefined || model === '') {
                if (startWhisperInstall(deps.dataDir, deps.installDeps) === false) {
                    throw new VoiceOpError('busy', 'whisper.cpp is already installing');
                }
            } else {
                if (!isWhisperModel(model)) throw new VoiceOpError('invalid', 'Unknown model');
                startWhisperModelDownload(deps.dataDir, model, deps.fetchImpl);
            }
            return listVoiceModels(deps.dataDir, config());
        },
        deleteModel(model) {
            if (!isWhisperModel(model)) throw new VoiceOpError('invalid', 'Unknown model');
            if (!deleteWhisperModel(deps.dataDir, model)) throw new VoiceOpError('downloading', 'The model is downloading');
            return listVoiceModels(deps.dataDir, config());
        },
        async fix(text, context) {
            const terms = termsOf(context);
            if (!text.trim()) return { text, terms };
            const fixed = fixText(text, terms);
            if (config().aiFixes === false) return { text: fixed, terms };
            const known = [...new Set([...fixes.active().map(f => f.meant), ...terms])];
            return { text: await fixDictationWithAI(fixed, { context, terms: known, ask: deps.askAI }), terms };
        },
        recordFix(dictated, sent) {
            try {
                return fixes.record(dictated, sent).length;
            } catch (err) {
                getServerLogger().warn({ err: err instanceof Error ? err.message : String(err) }, 'could not save dictation fixes');
                return 0;
            }
        },
        async transcribe(wav, rawPrompt, context) {
            const cfg = config();
            if (cfg.enabled !== true) throw new VoiceOpError('disabled', 'Voice dictation is disabled');
            if (wav.length > MAX_VOICE_UPLOAD_BYTES) throw new VoiceOpError('invalid', 'Recording is too long');
            if (!isWav(wav)) throw new VoiceOpError('invalid', 'Expected a WAV recording');
            // The glossary comes from the chat; the text before the clip already carries its own words.
            const terms = termsOf(context);
            const prompt = trimVoicePrompt(whisperPromptWithTerms(terms.slice(0, GLOSSARY_TERMS), trimVoicePrompt(rawPrompt, 600)));
            try {
                const text = deps.transcribe
                    ? await deps.transcribe(wav, cfg, prompt)
                    : await defaultTranscribe(deps.dataDir, wav, cfg, deps.fetchImpl, deps.serverPool, prompt);
                return fixText(text, terms);
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                if (err instanceof VoiceUserError) throw new VoiceOpError('engine', message);
                getServerLogger().warn({ err: message }, 'voice transcription failed');
                throw new VoiceOpError('failed', `Transcription failed: ${message}`);
            }
        },
    };
}
