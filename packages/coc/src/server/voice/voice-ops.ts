/**
 * Voice dictation, served over ServerService (Server.voice, InstallVoice,
 * DeleteVoiceModel, TranscribeVoice, FixDictation, RecordDictationFix in
 * rpc/server-service.ts). coc-server runs it (front-voice.ts); this server
 * only makes the AI call (dictation-ai-fixes.ts). A Node server without
 * coc-server has no voice.
 *
 * Transcription runs on this machine only (whisper.cpp, or Foundry Local on
 * localhost). The dashboard always sends audio to the server that serves it,
 * never to a remote clone.
 */

import { create } from '@bufbuild/protobuf';
import { VoiceSchema, type Voice } from '@plusplusoneplusplus/coc-api';
import { needsRustServer } from '../shared/needs-rust-server';
import type { DictationAIAsk } from './dictation-ai-fixes';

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

/** The operations of a Node server without coc-server: the state and every call say what is missing. */
export function createMissingVoiceOps({ getConfig }: Pick<VoiceOpsDeps, 'getConfig'>): VoiceOps {
    const refusal = () => needsRustServer('Voice needs');
    const refuse = async () => { throw refusal(); };
    return {
        status: async () => {
            const { enabled, engine = 'whisper-cpp', model } = getConfig() ?? {};
            return create(VoiceSchema, { enabled, engine, model, installer: 'none', problem: refusal().rawMessage });
        },
        install: refuse, deleteModel: refuse, transcribe: refuse, fix: refuse, recordFix: refuse,
    };
}
