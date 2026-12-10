import { describe, it, expect, afterEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRouter } from '../../../src/server/shared/router';
import type { Route } from '../../../src/server/types';
import { registerVoiceRoutes, isWav, type VoiceConfig } from '../../../src/server/voice/voice-routes';

let server: http.Server | undefined;
let dataDir: string | undefined;

afterEach(async () => {
    await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

async function start(config: VoiceConfig, transcribe?: (wav: Buffer, cfg: VoiceConfig) => Promise<string>): Promise<string> {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-voice-routes-'));
    const routes: Route[] = [];
    registerVoiceRoutes(routes, { dataDir, getConfig: () => config, transcribe });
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
});
