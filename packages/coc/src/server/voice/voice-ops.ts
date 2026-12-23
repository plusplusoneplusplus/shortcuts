/**
 * Voice dictation, served over ServerService (Server.voice, InstallVoice,
 * DeleteVoiceModel, TranscribeVoice, FixDictation, RecordDictationFix in
 * rpc/server-service.ts).
 *
 * The engines, model downloads, the one-click install, the warm
 * whisper-server and the dictation text rules run natively (coc-native
 * `voice`). This file keeps the configuration, the RPC error kinds, the
 * logging and the AI call (dictation-ai-fixes.ts), which stays on the
 * provider path.
 *
 * Transcription runs on this machine only (whisper.cpp, or Foundry Local on
 * localhost). The dashboard always sends audio to the server that serves it,
 * never to a remote clone.
 */

import { create } from '@bufbuild/protobuf';
import { VoiceSchema, type Voice } from '@plusplusoneplusplus/coc-api';
import {
    applyDictationFixes,
    deleteWhisperModel,
    DictationFixStore,
    isWav,
    isWhisperModel,
    sharedWhisperServerPool,
    startWhisperInstall,
    startWhisperModelDownload,
    voiceContextTerms,
    voiceModels,
    voiceStatus,
    voiceTranscribePrompt,
    type VoiceEngineStatus,
    type VoiceModelsList,
    type WhisperInstallOptions,
    type WhisperServerPool,
} from '@plusplusoneplusplus/coc-native';
import { getServerLogger } from '../logging/server-logger';
import { fixDictationWithAI, type DictationAIAsk } from './dictation-ai-fixes';

export { isWav };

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
    /** Where missing models are downloaded from (defaults to the whisper.cpp model host). */
    modelBaseUrl?: string;
    /** Overrides for the one-click install. */
    installOptions?: WhisperInstallOptions;
    /** Warm whisper-server for live dictation (defaults to the shared pool). */
    serverPool?: WhisperServerPool;
    /** Asks the AI model for fixes (defaults to the Copilot one-shot model). */
    askAI?: DictationAIAsk;
}

/** Why a voice operation failed: the RPC code follows the kind. */
export class VoiceOpError extends Error {
    constructor(readonly kind: 'disabled' | 'invalid' | 'busy' | 'downloading' | 'engine' | 'failed', message: string) {
        super(message);
    }
}

export interface VoiceOps {
    /** The engine and the model catalog, `Server.voice`. */
    status(): Promise<Voice>;
    /** Downloads `model` in the background, or with none starts the whisper.cpp install. */
    install(model?: string): Promise<Voice>;
    deleteModel(model: string): Promise<Voice>;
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
    recordFix(dictated: string, sent: string): Promise<number>;
}

export function createVoiceOps(deps: VoiceOpsDeps): VoiceOps {
    const config = (): VoiceConfig => deps.getConfig() ?? {};
    const fixes = DictationFixStore.forDataDir(deps.dataDir);
    const fixText = (text: string, terms: string[]) => applyDictationFixes(text, { terms, fixes: fixes.active() });
    const models = () => voiceModels(deps.dataDir, config(), deps.installOptions?.platform as NodeJS.Platform | undefined);
    const status = async () => toVoice(await voiceStatus(deps.dataDir, config()), models());
    return {
        status,
        async install(model) {
            if (model === undefined || model === '') {
                if (!startWhisperInstall(deps.dataDir, deps.installOptions)) {
                    throw new VoiceOpError('busy', 'whisper.cpp is already installing');
                }
            } else {
                if (!isWhisperModel(model)) throw new VoiceOpError('invalid', 'Unknown model');
                startWhisperModelDownload(deps.dataDir, model, deps.modelBaseUrl);
            }
            return status();
        },
        async deleteModel(model) {
            if (!isWhisperModel(model)) throw new VoiceOpError('invalid', 'Unknown model');
            if (!deleteWhisperModel(deps.dataDir, model)) throw new VoiceOpError('downloading', 'The model is downloading');
            return status();
        },
        async fix(text, context) {
            const terms = voiceContextTerms(context);
            if (!text.trim()) return { text, terms };
            const fixed = fixText(text, terms);
            if (config().aiFixes === false) return { text: fixed, terms };
            const known = [...new Set([...fixes.active().map(f => f.meant), ...terms])];
            return { text: await fixDictationWithAI(fixed, { context, terms: known, ask: deps.askAI }), terms };
        },
        async recordFix(dictated, sent) {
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
            const { prompt, terms } = voiceTranscribePrompt(rawPrompt, context);
            let text: string;
            if (deps.transcribe) {
                try {
                    text = await deps.transcribe(wav, cfg, prompt);
                } catch (err) {
                    const message = err instanceof Error ? err.message : String(err);
                    getServerLogger().warn({ err: message }, 'voice transcription failed');
                    throw new VoiceOpError('failed', `Transcription failed: ${message}`);
                }
            } else {
                const pool = deps.serverPool ?? sharedWhisperServerPool();
                const result = await pool.transcribeVoice(deps.dataDir, cfg, wav, prompt, deps.modelBaseUrl);
                if (result.serverError) getServerLogger().warn({ err: result.serverError }, 'whisper-server failed; using whisper-cli');
                if (result.userError !== undefined) throw new VoiceOpError('engine', result.userError);
                if (result.error !== undefined) {
                    getServerLogger().warn({ err: result.error }, 'voice transcription failed');
                    throw new VoiceOpError('failed', `Transcription failed: ${result.error}`);
                }
                text = result.text ?? '';
            }
            return fixText(text, terms);
        },
    };
}

/** Status and the model catalog as one Voice. */
function toVoice(status: VoiceEngineStatus, models: VoiceModelsList): Voice {
    const bytes = (n: number | undefined) => BigInt(n ?? 0);
    return create(VoiceSchema, {
        enabled: status.enabled,
        engine: status.engine,
        ready: status.ready,
        live: status.live,
        model: status.model ?? '',
        modelDownloaded: status.modelDownloaded ?? false,
        ...(status.download ? { download: { receivedBytes: bytes(status.download.receivedBytes), totalBytes: bytes(status.download.totalBytes) } } : {}),
        problem: status.problem ?? models.problem ?? '',
        binary: models.binary ?? '',
        installer: models.installer,
        homebrewInstallCommand: models.homebrewInstallCommand ?? '',
        ...(models.install ? { install: {
            status: models.install.status, step: models.install.step,
            receivedBytes: bytes(models.install.receivedBytes), totalBytes: bytes(models.install.totalBytes), error: models.install.error ?? '',
        } } : {}),
        models: models.models.map(m => ({
            id: m.id, sizeMb: m.sizeMB, englishOnly: m.englishOnly, note: m.note, recommended: m.recommended, downloaded: m.downloaded,
            sizeBytes: bytes(m.sizeBytes),
            ...(m.download ? { download: { receivedBytes: bytes(m.download.receivedBytes), totalBytes: bytes(m.download.totalBytes) } } : {}),
            error: m.error ?? '',
        })),
    });
}
