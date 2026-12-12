/**
 * Voice dictation REST routes.
 *
 *   GET  /api/voice/status      — is dictation enabled, and is the engine ready?
 *   POST /api/voice/transcribe  — body: audio/wav; response: { text }
 *   GET  /api/voice/models      — whisper.cpp model catalog with download state
 *   POST /api/voice/models/download — body: { model }; starts a background download
 *   DELETE /api/voice/models/:model — removes a downloaded model file
 *   POST /api/voice/install     — one-click whisper.cpp install (Windows zip, macOS brew)
 *
 * Transcription runs on this machine only (whisper.cpp, or Foundry Local on
 * localhost). The dashboard always sends audio to the server that serves it,
 * never to a remote clone.
 */

import type * as http from 'http';
import type { Route } from '../types';
import { readJsonBody, sendError, sendJson } from '../shared/router';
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
}

export interface VoiceRouteDeps {
    dataDir: string;
    getConfig: () => VoiceConfig | undefined;
    /** Test seams. */
    transcribe?: (wav: Buffer, config: VoiceConfig) => Promise<string>;
    fetchImpl?: typeof fetch;
    installDeps?: WhisperInstallDeps;
    /** Warm whisper-server for live dictation (defaults to the shared pool). */
    serverPool?: WhisperServerPool;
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
): Promise<string> {
    if ((config.engine ?? 'whisper-cpp') === 'foundry-local') {
        const endpoint = await discoverFoundryEndpoint();
        if (!endpoint) throw new VoiceUserError('Foundry Local is not running on this machine. Start it with: foundry service start');
        return transcribeWithFoundry({ endpoint, model: config.foundryModel ?? 'whisper-tiny', wav });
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
            return await (serverPool ?? sharedWhisperServerPool()).transcribe({ binary: server, modelPath, language }, wav);
        } catch (err) {
            getServerLogger().warn({ err: err instanceof Error ? err.message : String(err) }, 'whisper-server failed; using whisper-cli');
        }
    }
    return runWhisper({ binary, modelPath, language, wav });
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

function readBodyBuffer(req: http.IncomingMessage, maxBytes: number): Promise<Buffer | null> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let tooLarge = false;
        req.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBytes) { tooLarge = true; return; }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(tooLarge ? null : Buffer.concat(chunks)));
        req.on('error', reject);
    });
}

export function registerVoiceRoutes(routes: Route[], deps: VoiceRouteDeps): void {
    const config = (): VoiceConfig => deps.getConfig() ?? {};

    routes.push({
        method: 'GET',
        pattern: '/api/voice/status',
        handler: async (_req, res) => {
            sendJson(res, await getVoiceStatus(deps.dataDir, config()));
        },
    });

    routes.push({
        method: 'GET',
        pattern: '/api/voice/models',
        handler: async (_req, res) => {
            sendJson(res, listVoiceModels(deps.dataDir, config()));
        },
    });

    routes.push({
        method: 'POST',
        pattern: '/api/voice/models/download',
        handler: async (req, res) => {
            let model: unknown;
            try {
                model = (await readJsonBody<{ model?: unknown }>(req, 4096))?.model;
            } catch {
                sendError(res, 400, 'Expected a JSON body');
                return;
            }
            if (!isWhisperModel(model)) { sendError(res, 400, 'Unknown model'); return; }
            startWhisperModelDownload(deps.dataDir, model, deps.fetchImpl);
            sendJson(res, listVoiceModels(deps.dataDir, config()), 202);
        },
    });

    routes.push({
        method: 'POST',
        pattern: '/api/voice/install',
        handler: async (req, res) => {
            req.resume();
            if (startWhisperInstall(deps.dataDir, deps.installDeps) === false) {
                sendError(res, 409, 'whisper.cpp is already installing');
                return;
            }
            sendJson(res, listVoiceModels(deps.dataDir, config()), 202);
        },
    });

    routes.push({
        method: 'DELETE',
        pattern: /^\/api\/voice\/models\/([^/]+)$/,
        handler: async (_req, res, match) => {
            const model = decodeURIComponent(match?.[1] ?? '');
            if (!isWhisperModel(model)) { sendError(res, 400, 'Unknown model'); return; }
            if (!deleteWhisperModel(deps.dataDir, model)) { sendError(res, 409, 'The model is downloading'); return; }
            sendJson(res, listVoiceModels(deps.dataDir, config()));
        },
    });

    routes.push({
        method: 'POST',
        pattern: '/api/voice/transcribe',
        handler: async (req, res) => {
            const cfg = config();
            if (cfg.enabled !== true) {
                req.resume();
                sendError(res, 404, 'Voice dictation is disabled');
                return;
            }
            const wav = await readBodyBuffer(req, MAX_VOICE_UPLOAD_BYTES);
            if (!wav) { sendError(res, 413, 'Recording is too long'); return; }
            if (!isWav(wav)) { sendError(res, 400, 'Expected a WAV recording'); return; }
            try {
                const text = deps.transcribe
                    ? await deps.transcribe(wav, cfg)
                    : await defaultTranscribe(deps.dataDir, wav, cfg, deps.fetchImpl, deps.serverPool);
                sendJson(res, { text });
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                if (err instanceof VoiceUserError) {
                    sendError(res, 503, message);
                    return;
                }
                getServerLogger().warn({ err: message }, 'voice transcription failed');
                sendError(res, 500, `Transcription failed: ${message}`);
            }
        },
    });
}
