/**
 * Voice dictation over the ServerService RPC (GetServer read_mask "voice", InstallVoice,
 * DeleteVoiceModel, TranscribeVoice). Dictation always talks to the local
 * server (the machine with the microphone); Admin → Voice talks to the
 * machine it is configuring. The Admin card keeps its own response shape, so
 * this module maps the RPC's Voice back onto it.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { ServerService, type Voice, type VoiceDownload } from '@plusplusoneplusplus/coc-api';
import { getRawApiBase } from '../utils/config';
import { createRpcClient } from './rpc';

export interface VoiceDownloadState {
    receivedBytes: number;
    totalBytes?: number;
}

export interface VoiceModelState {
    id: string;
    sizeMB: number;
    englishOnly: boolean;
    note: string;
    recommended: boolean;
    downloaded: boolean;
    sizeBytes?: number;
    download?: VoiceDownloadState;
    error?: string;
}

export interface VoiceInstallProgress {
    status: 'running' | 'failed' | 'done';
    step: string;
    receivedBytes?: number;
    totalBytes?: number;
    error?: string;
}

/** What Admin → Voice shows: the selected model, engine state and the catalog. */
export interface VoiceModelsState {
    selected: string;
    engine: 'whisper-cpp' | 'foundry-local';
    binary?: string;
    problem?: string;
    installer?: 'zip' | 'brew' | 'none';
    homebrewInstallCommand?: string;
    install?: VoiceInstallProgress;
    models: VoiceModelState[];
    /** Live previews are available. */
    live: boolean;
    /** The selected model is downloading. */
    download?: VoiceDownloadState;
}

/** The server to reach; defaults to the local server (dictation). */
export interface VoiceTarget {
    apiBase: string;
    fetch?: (url: string, init?: RequestInit) => Promise<Response>;
}

const localTarget = (): VoiceTarget => ({ apiBase: getRawApiBase() });
const client = (target?: VoiceTarget) => createRpcClient(ServerService, target ?? localTarget());

function download(d: VoiceDownload | undefined): VoiceDownloadState | undefined {
    if (!d) return undefined;
    const total = Number(d.totalBytes);
    return { receivedBytes: Number(d.receivedBytes), ...(total ? { totalBytes: total } : {}) };
}

export function fromVoice(v: Voice | undefined): VoiceModelsState {
    if (!v) return { selected: '', engine: 'whisper-cpp', models: [], live: false };
    const install = v.install?.status
        ? {
            status: v.install.status as VoiceInstallProgress['status'],
            step: v.install.step,
            ...(v.install.receivedBytes ? { receivedBytes: Number(v.install.receivedBytes) } : {}),
            ...(v.install.totalBytes ? { totalBytes: Number(v.install.totalBytes) } : {}),
            ...(v.install.error ? { error: v.install.error } : {}),
        }
        : undefined;
    return {
        selected: v.model,
        engine: v.engine === 'foundry-local' ? 'foundry-local' : 'whisper-cpp',
        ...(v.binary ? { binary: v.binary } : {}),
        ...(v.problem ? { problem: v.problem } : {}),
        ...(v.installer ? { installer: v.installer as VoiceModelsState['installer'] } : {}),
        ...(v.homebrewInstallCommand ? { homebrewInstallCommand: v.homebrewInstallCommand } : {}),
        ...(install ? { install } : {}),
        live: v.live,
        ...(v.download ? { download: download(v.download) } : {}),
        models: v.models.map(m => ({
            id: m.id,
            sizeMB: m.sizeMb,
            englishOnly: m.englishOnly,
            note: m.note,
            recommended: m.recommended,
            downloaded: m.downloaded,
            ...(m.sizeBytes ? { sizeBytes: Number(m.sizeBytes) } : {}),
            ...(m.download ? { download: download(m.download) } : {}),
            ...(m.error ? { error: m.error } : {}),
        })),
    };
}

export async function getVoice(target?: VoiceTarget): Promise<VoiceModelsState> {
    return fromVoice((await client(target).getServer({ readMask: { paths: ['voice'] } })).server?.voice);
}

/** Starts the one-click whisper.cpp install; `undefined` when one is already running. */
export async function installVoiceEngine(target?: VoiceTarget): Promise<VoiceModelsState | undefined> {
    try {
        return fromVoice((await client(target).installVoice({})).voice);
    } catch (err) {
        if (ConnectError.from(err).code === Code.AlreadyExists) return undefined;
        throw err;
    }
}

export async function downloadVoiceModel(model: string, target?: VoiceTarget): Promise<VoiceModelsState> {
    return fromVoice((await client(target).installVoice({ model })).voice);
}

export async function deleteVoiceModel(model: string, target?: VoiceTarget): Promise<VoiceModelsState> {
    return fromVoice((await client(target).deleteVoiceModel({ model })).voice);
}

/** Text of a WAV recording, transcribed by the local server. */
export async function transcribeVoice(wav: ArrayBuffer, target?: VoiceTarget): Promise<string> {
    try {
        return (await client(target).transcribeVoice({ audio: new Uint8Array(wav) })).text;
    } catch (err) {
        throw new Error(ConnectError.from(err).rawMessage || 'Transcription failed');
    }
}
