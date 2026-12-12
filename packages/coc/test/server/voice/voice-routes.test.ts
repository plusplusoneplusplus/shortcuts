import { describe, it, expect, afterEach, vi } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRouter } from '../../../src/server/shared/router';
import type { Route } from '../../../src/server/types';
import { registerVoiceRoutes, isWav, type VoiceConfig } from '../../../src/server/voice/voice-routes';
import type { WhisperServerPool } from '../../../src/server/voice/whisper-server';
import { whisperModelPath } from '../../../src/server/voice/whisper-cpp';

let server: http.Server | undefined;
let dataDir: string | undefined;

afterEach(async () => {
    await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

async function start(
    config: VoiceConfig,
    transcribe?: (wav: Buffer, cfg: VoiceConfig) => Promise<string>,
    fetchImpl?: typeof fetch,
    serverPool?: WhisperServerPool,
): Promise<string> {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-voice-routes-'));
    const routes: Route[] = [];
    registerVoiceRoutes(routes, { dataDir, getConfig: () => config, transcribe, fetchImpl, serverPool });
    server = http.createServer(createRouter({ routes, spaHtml: '' }));
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', () => resolve()));
    return `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
}

function wav(bytes = 64): Buffer {
    const b = Buffer.alloc(bytes);
    b.write('RIFF', 0, 'ascii');
    b.write('WAVE', 8, 'ascii');
    return b;
}

describe('isWav', () => {
    it('accepts a RIFF/WAVE header only', () => {
        expect(isWav(wav())).toBe(true);
        expect(isWav(Buffer.from('not audio at all, definitely not a wav header....'))).toBe(false);
    });
});

describe('voice routes', () => {
    it('rejects transcription while the feature is disabled', async () => {
        const base = await start({ enabled: false }, async () => 'unused');
        const res = await fetch(`${base}/api/voice/transcribe`, { method: 'POST', body: wav() });
        expect(res.status).toBe(404);
    });

    it('rejects a body that is not WAV', async () => {
        const base = await start({ enabled: true }, async () => 'unused');
        const res = await fetch(`${base}/api/voice/transcribe`, { method: 'POST', body: Buffer.alloc(64, 1) });
        expect(res.status).toBe(400);
    });

    it('returns the transcript', async () => {
        let received = 0;
        const base = await start({ enabled: true }, async (clip) => { received = clip.length; return 'hello'; });
        const res = await fetch(`${base}/api/voice/transcribe`, { method: 'POST', body: wav(128) });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ text: 'hello' });
        expect(received).toBe(128);
    });

    it('reports a transcription failure as a 500', async () => {
        const base = await start({ enabled: true }, async () => { throw new Error('boom'); });
        const res = await fetch(`${base}/api/voice/transcribe`, { method: 'POST', body: wav() });
        expect(res.status).toBe(500);
    });

    it('reports status with an install hint when whisper.cpp is missing', async () => {
        const base = await start({ enabled: true, engine: 'whisper-cpp', model: 'tiny.en', whisperPath: path.join(os.tmpdir(), 'no-such-whisper') });
        const res = await fetch(`${base}/api/voice/status`);
        const body = await res.json();
        expect(body).toMatchObject({ enabled: true, engine: 'whisper-cpp', ready: false, model: 'tiny.en', modelDownloaded: false });
        expect(body.problem).toMatch(/whisper\.cpp was not found/);
    });

    it('lists models, downloads one in the background and deletes it', async () => {
        const fakeFetch = (async () => new Response(new Uint8Array([1, 2, 3]))) as unknown as typeof fetch;
        const base = await start({ enabled: true, model: 'large-v3-turbo', whisperPath: path.join(os.tmpdir(), 'no-such-whisper') }, undefined, fakeFetch);
        const list = await (await fetch(`${base}/api/voice/models`)).json();
        expect(list.selected).toBe('large-v3-turbo');
        expect(list.problem).toMatch(/whisper\.cpp was not found/);
        expect(list.models.find((m: { id: string }) => m.id === 'large-v3-turbo')).toMatchObject({ downloaded: false, recommended: true });

        const started = await fetch(`${base}/api/voice/models/download`, { method: 'POST', body: JSON.stringify({ model: 'tiny' }) });
        expect(started.status).toBe(202);
        await vi.waitFor(async () => {
            const now = await (await fetch(`${base}/api/voice/models`)).json();
            expect(now.models.find((m: { id: string }) => m.id === 'tiny')).toMatchObject({ downloaded: true, sizeBytes: 3 });
        });

        const del = await fetch(`${base}/api/voice/models/tiny`, { method: 'DELETE' });
        expect(del.status).toBe(200);
        expect((await del.json()).models.find((m: { id: string }) => m.id === 'tiny').downloaded).toBe(false);
    });

    it('rejects unknown models', async () => {
        const base = await start({ enabled: true });
        expect((await fetch(`${base}/api/voice/models/download`, { method: 'POST', body: JSON.stringify({ model: 'huge' }) })).status).toBe(400);
        expect((await fetch(`${base}/api/voice/models/huge`, { method: 'DELETE' })).status).toBe(400);
    });

    it('starts a one-click whisper.cpp install and reports it in the model list', async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-voice-routes-'));
        const routes: Route[] = [];
        let finish!: () => void;
        registerVoiceRoutes(routes, {
            dataDir,
            getConfig: () => ({ enabled: true, whisperPath: path.join(os.tmpdir(), 'no-such-whisper') }),
            installDeps: { platform: 'darwin', findBrew: () => 'brew', run: () => new Promise<void>(r => { finish = r; }) },
        });
        server = http.createServer(createRouter({ routes, spaHtml: '' }));
        await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', () => resolve()));
        const base = `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
        const started = await fetch(`${base}/api/voice/install`, { method: 'POST' });
        expect(started.status).toBe(202);
        expect((await started.json()).install).toMatchObject({ status: 'running' });
        expect((await fetch(`${base}/api/voice/install`, { method: 'POST' })).status).toBe(409);
        finish();
        await vi.waitFor(async () => {
            expect((await (await fetch(`${base}/api/voice/models`)).json()).install.status).toBe('done');
        });
    });
});

describe('voice routes: live dictation', () => {
    it('reports live support when whisper-server sits next to whisper-cli', async () => {
        const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-voice-bin-'));
        try {
            const cli = path.join(bin, 'whisper-cli');
            fs.writeFileSync(cli, '');
            const base = await start({ enabled: true, whisperPath: cli });
            expect((await (await fetch(`${base}/api/voice/status`)).json()).live).toBe(false);
            fs.writeFileSync(path.join(bin, 'whisper-server'), '');
            expect((await (await fetch(`${base}/api/voice/status`)).json()).live).toBe(true);
        } finally {
            fs.rmSync(bin, { recursive: true, force: true });
        }
    });

    it('never reports live support for Foundry Local', async () => {
        const base = await start({ enabled: false, engine: 'foundry-local' });
        expect((await (await fetch(`${base}/api/voice/status`)).json()).live).toBe(false);
    });
});

describe('voice routes: warm whisper-server', () => {
    it('transcribes on the warm server when whisper-server is installed', async () => {
        const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-voice-bin-'));
        try {
            const cli = path.join(bin, 'whisper-cli');
            fs.writeFileSync(cli, '');
            fs.writeFileSync(path.join(bin, 'whisper-server'), '');
            const transcribe = vi.fn(async () => 'warm text');
            const base = await start({ enabled: true, whisperPath: cli, model: 'tiny.en' }, undefined, undefined, { transcribe } as unknown as WhisperServerPool);
            const model = whisperModelPath(dataDir!, 'tiny.en');
            fs.mkdirSync(path.dirname(model), { recursive: true });
            fs.writeFileSync(model, '');
            const res = await fetch(`${base}/api/voice/transcribe`, { method: 'POST', body: wav() });
            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({ text: 'warm text' });
            expect(transcribe).toHaveBeenCalledWith({ binary: path.join(bin, 'whisper-server'), modelPath: model, language: 'en' }, expect.any(Buffer));
        } finally {
            fs.rmSync(bin, { recursive: true, force: true });
        }
    });
});
