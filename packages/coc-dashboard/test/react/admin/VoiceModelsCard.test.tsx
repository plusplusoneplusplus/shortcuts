import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import {
    VoiceModelsCard,
    downloadPercent,
    formatModelSize,
    pickAutoSelect,
} from '../../../src/react/admin/VoiceModelsCard';

/** A ServerService VoiceModel / Voice in Connect JSON. */
type ModelJson = {
    id: string; sizeMb: number; englishOnly: boolean; note: string; recommended: boolean; downloaded: boolean;
    sizeBytes?: number; download?: { receivedBytes: number; totalBytes?: number }; error?: string;
};
type VoiceJson = {
    model: string; engine: string; binary?: string; problem?: string; installer?: string; homebrewInstallCommand?: string;
    install?: { status: string; step: string; receivedBytes?: number; totalBytes?: number; error?: string };
    live?: boolean; models: ModelJson[];
};

function model(id: string, extra: Partial<ModelJson> = {}): ModelJson {
    return { id, sizeMb: 100, englishOnly: false, note: '', recommended: false, downloaded: false, ...extra };
}

function list(selected: string, models: ModelJson[], extra: Partial<VoiceJson> = {}): VoiceJson {
    return { model: selected, engine: 'whisper-cpp', binary: '/usr/local/bin/whisper-cli', models, ...extra };
}

/** `voice` for the Voice actions, `server.voice` for GetServer (each response ignores the other field). */
function json(status: number, voice: VoiceJson) {
    return new Response(JSON.stringify({ voice, server: { voice } }), { status: status === 202 ? 200 : status, headers: { 'content-type': 'application/json' } });
}

const RPC = '/rpc/coc.v1.ServerService/';
/** The request body of the call to `method`. */
function rpcCall(fetchMock: ReturnType<typeof vi.fn>, method: string): unknown {
    const call = fetchMock.mock.calls.find(([url]) => String(url) === RPC + method);
    if (!call) return undefined;
    const body = (call[1] as RequestInit).body;
    return JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array));
}

describe('VoiceModelsCard helpers', () => {
    it('formats sizes and download percentages', () => {
        expect(formatModelSize(142)).toBe('142 MB');
        expect(formatModelSize(1620)).toBe('1.6 GB');
        expect(downloadPercent({ receivedBytes: 25, totalBytes: 100 })).toBe(25);
        expect(downloadPercent({ receivedBytes: 1024 * 1024 }, 4)).toBe(25);
        expect(downloadPercent({ receivedBytes: 5 })).toBeUndefined();
    });

    it('auto-selects a newly downloaded model only while the selected one is missing', () => {
        const requested = new Set(['large-v3-turbo']);
        expect(pickAutoSelect(list('base.en', [model('base.en'), model('large-v3-turbo', { downloaded: true })]), requested)).toBe('large-v3-turbo');
        expect(pickAutoSelect(list('base.en', [model('base.en', { downloaded: true }), model('large-v3-turbo', { downloaded: true })]), requested)).toBeUndefined();
        expect(pickAutoSelect(list('base.en', [model('base.en'), model('large-v3-turbo', { download: { receivedBytes: 1 } })]), requested)).toBeUndefined();
    });
});

describe('VoiceModelsCard', () => {
    const fetchMock = vi.fn();
    const addToast = vi.fn();

    beforeEach(() => {
        fetchMock.mockReset();
        addToast.mockReset();
        global.fetch = fetchMock as unknown as typeof fetch;
    });
    afterEach(() => cleanup());

    it('lists models with download, use and in-use states', async () => {
        fetchMock.mockResolvedValueOnce(json(200, list('base.en', [
            model('base.en', { downloaded: true, sizeBytes: 142 * 1024 * 1024 }),
            model('small', { downloaded: true }),
            model('large-v3-turbo', { recommended: true }),
        ])));
        render(<VoiceModelsCard addToast={addToast} />);
        expect(await screen.findByTestId('voice-model-in-use-base.en')).toBeDefined();
        expect(screen.getByTestId('voice-model-use-small')).toBeDefined();
        expect(screen.getByTestId('voice-model-download-large-v3-turbo')).toBeDefined();
        expect(screen.getByTestId('voice-models-binary')).toBeDefined();
        expect(rpcCall(fetchMock, 'GetServer')).toEqual({ readMask: 'voice' });
    });

    it('starts a download and shows its progress', async () => {
        fetchMock
            .mockResolvedValueOnce(json(200, list('base.en', [model('base.en', { downloaded: true }), model('large-v3-turbo')])))
            .mockResolvedValueOnce(json(202, list('base.en', [model('base.en', { downloaded: true }), model('large-v3-turbo', { download: { receivedBytes: 30, totalBytes: 100 } })])));
        render(<VoiceModelsCard addToast={addToast} />);
        fireEvent.click(await screen.findByTestId('voice-model-download-large-v3-turbo'));
        expect(await screen.findByTestId('voice-model-progress-large-v3-turbo')).toBeDefined();
        expect(screen.getByText('30%')).toBeDefined();
        expect(rpcCall(fetchMock, 'InstallVoice')).toEqual({ model: 'large-v3-turbo' });
    });

    it('shows the install hint when whisper.cpp is missing', async () => {
        fetchMock.mockResolvedValueOnce(json(200, list('base.en', [model('base.en')], { binary: undefined, problem: 'whisper.cpp was not found.' })));
        render(<VoiceModelsCard addToast={addToast} />);
        expect(await screen.findByTestId('voice-models-binary-missing')).toBeDefined();
        expect(screen.getByText('brew install whisper-cpp')).toBeDefined();
    });

    it('installs whisper.cpp with one click and shows the progress', async () => {
        fetchMock
            .mockResolvedValueOnce(json(200, list('base.en', [model('base.en')], { binary: undefined, problem: 'missing', installer: 'zip' })))
            .mockResolvedValueOnce(json(202, list('base.en', [model('base.en')], { binary: undefined, problem: 'missing', installer: 'zip', install: { status: 'running', step: 'Downloading whisper.cpp', receivedBytes: 50, totalBytes: 100 } })))
            .mockResolvedValue(json(200, list('base.en', [model('base.en')], { installer: 'zip', install: { status: 'done', step: 'Installed' } })));
        render(<VoiceModelsCard addToast={addToast} />);
        fireEvent.click(await screen.findByTestId('voice-install'));
        expect((await screen.findByTestId('voice-install-status')).textContent).toBe('Downloading whisper.cpp 50%');
        expect(rpcCall(fetchMock, 'InstallVoice')).toEqual({});
        await vi.waitFor(() => expect(screen.getByTestId('voice-models-binary')).toBeDefined(), { timeout: 3000 });
        expect(addToast).toHaveBeenCalledWith('whisper.cpp installed', 'success');
    });

    it('shows a failed install once with a Retry button', async () => {
        fetchMock.mockResolvedValueOnce(json(200, list('base.en', [model('base.en')], { binary: undefined, problem: 'missing', installer: 'brew', homebrewInstallCommand: 'install-brew', install: { status: 'failed', step: 'Starting', error: 'Homebrew is not installed.' } })));
        render(<VoiceModelsCard addToast={addToast} />);
        expect((await screen.findByTestId('voice-install-error')).textContent).toBe('Install failed: Homebrew is not installed.');
        expect(screen.getByTestId('voice-install').textContent).toBe('Retry install');
        expect(addToast).not.toHaveBeenCalled();
    });
});
