/**
 * Voice dictation REST routes.
 *
 *   GET  /api/voice/status      — is dictation enabled, and is the engine ready?
 *   POST /api/voice/transcribe  — body: audio/wav; response: { text }
 *
 * Transcription runs on this machine only (whisper.cpp, or Foundry Local on
 * localhost). The dashboard always sends audio to the server that serves it,
 * never to a remote clone.
 */

import type * as http from 'http';
import type { Route } from '../types';
import { sendError, sendJson } from '../shared/router';
import { getServerLogger } from '../logging/server-logger';
import {
    ensureWhisperModel,
    findWhisperBinary,
    isWhisperModel,
    runWhisper,
    whisperLanguage,
    whisperModelPath,
    type WhisperModel,
} from './whisper-cpp';
import { discoverFoundryEndpoint, transcribeWithFoundry } from './foundry-local';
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
}

export interface VoiceStatus {
    enabled: boolean;
    engine: 'whisper-cpp' | 'foundry-local';
    ready: boolean;
    /** whisper.cpp: the model is on disk (otherwise the first clip downloads it). */
    modelDownloaded?: boolean;
    model?: string;
    /** Why the engine is not ready, with how to fix it. */
    problem?: string;
}

/** An error whose message tells the user how to fix their setup. */
class VoiceUserError extends Error {}

const WHISPER_INSTALL_HINT = 'whisper.cpp was not found. Install it (macOS: brew install whisper-cpp; Windows: download whisper-bin-x64.zip from the whisper.cpp releases) or set voice.whisperPath in the CoC config.';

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
            ...(enabled && !endpoint ? { problem: 'Foundry Local is not running on this machine. Start it with: foundry service start' } : {}),
        };
    }
    const model = modelOf(config);
    const binary = findWhisperBinary(config.whisperPath);
    return {
        enabled,
        engine: 'whisper-cpp',
        ready: !!binary,
        model,
        modelDownloaded: fs.existsSync(whisperModelPath(dataDir, model)),
        ...(!binary ? { problem: WHISPER_INSTALL_HINT } : {}),
    };
}

async function defaultTranscribe(dataDir: string, wav: Buffer, config: VoiceConfig): Promise<string> {
    if ((config.engine ?? 'whisper-cpp') === 'foundry-local') {
        const endpoint = await discoverFoundryEndpoint();
        if (!endpoint) throw new VoiceUserError('Foundry Local is not running on this machine. Start it with: foundry service start');
        return transcribeWithFoundry({ endpoint, model: config.foundryModel ?? 'whisper-tiny', wav });
    }
    const binary = findWhisperBinary(config.whisperPath);
    if (!binary) throw new VoiceUserError(WHISPER_INSTALL_HINT);
    const model = modelOf(config);
    const modelPath = await ensureWhisperModel(dataDir, model);
    return runWhisper({ binary, modelPath, language: whisperLanguage(model, config.language), wav });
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
                    : await defaultTranscribe(deps.dataDir, wav, cfg);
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
