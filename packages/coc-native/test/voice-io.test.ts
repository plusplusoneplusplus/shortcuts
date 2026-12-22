/**
 * The voice engine's processes, downloads and HTTP calls, run for real:
 * fake `whisper-cli`, `whisper-server` and `brew` programs (Node scripts
 * behind a shell or `.cmd` launcher) and local HTTP servers standing in for
 * the model host, the release download and Foundry Local. Ported from the
 * mock-based tests of `packages/coc/src/server/voice`.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    deleteWhisperModel,
    findManagedWhisperBinary,
    startWhisperInstall,
    startWhisperModelDownload,
    transcribeWithFoundry,
    voiceModels,
    whisperDownloadError,
    whisperDownloadProgress,
    whisperInstallState,
    whisperModelPath,
    WhisperServerPool,
} from '../src/voice';

const isWindows = process.platform === 'win32';
const tmpDirs: string[] = [];
const servers: http.Server[] = [];
const pools: WhisperServerPool[] = [];

function tmp(): string {
    const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-voice-io-')));
    tmpDirs.push(d);
    return d;
}

afterEach(async () => {
    for (const pool of pools.splice(0)) pool.stop();
    for (const s of servers.splice(0)) {
        s.closeAllConnections();
        await new Promise<void>(resolve => s.close(() => resolve()));
    }
    for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

/** A program named `name` in `dir` that runs `js` with Node; returns its path. */
function fakeBin(dir: string, name: string, js: string): string {
    const script = path.join(dir, `${name}.js`);
    fs.writeFileSync(script, js);
    if (isWindows) {
        const cmd = path.join(dir, `${name}.cmd`);
        fs.writeFileSync(cmd, `@"${process.execPath}" "${script}" %*\r\n`);
        return cmd;
    }
    const bin = path.join(dir, name);
    fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    fs.chmodSync(bin, 0o755);
    return bin;
}

async function serve(handler: http.RequestListener): Promise<string> {
    const server = http.createServer(handler);
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function readBody(req: http.IncomingMessage): Promise<string> {
    return new Promise(resolve => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => resolve(Buffer.concat(chunks).toString('latin1')));
    });
}

/** A whisper-server that logs its args and answers with what it was sent. */
const FAKE_SERVER = `
const http = require('http');
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG || __filename + '.log', JSON.stringify(args) + '\\n');
const port = Number(args[args.indexOf('--port') + 1]);
http.createServer((req, res) => {
    if (req.method !== 'POST') { res.end('ok'); return; }
    let body = '';
    req.on('data', d => { body += d.toString('latin1'); });
    req.on('end', () => {
        const prompt = /name="prompt"\\r\\n\\r\\n([^\\r]*)/.exec(body);
        const wav = body.includes('filename="clip.wav"') && body.includes('Content-Type: audio/wav');
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ text: ' heard ' + (prompt ? prompt[1] : 'nothing') + ' wav=' + wav + ' model=' + args[args.indexOf('-m') + 1] + '\\n (upbeat music)' }));
    });
}).listen(port, '127.0.0.1');
`;

const FAKE_CLI = `
const a = process.argv.slice(2);
const f = a[a.indexOf('-f') + 1];
if (!require('fs').existsSync(f)) process.exit(3);
const p = a.indexOf('--prompt');
console.log('[00:00:00.000 --> 00:00:01.000]  cli ' + a[a.indexOf('-l') + 1] + ' ' + (p >= 0 ? a[p + 1] : 'none'));
`;

function serverLog(dir: string): string[][] {
    const file = path.join(dir, 'whisper-server.js.log');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
}

const wav = Buffer.from('RIFF....WAVE');

describe('WhisperServerPool', () => {
    it('starts one loopback server, reuses it, and restarts it for another model', async () => {
        const dir = tmp();
        const binary = fakeBin(dir, 'whisper-server', FAKE_SERVER);
        const pool = WhisperServerPool.create();
        pools.push(pool);
        const key = { binary, modelPath: 'ggml-base.en.bin', language: 'en' };
        expect(await pool.transcribe(key, wav, 'Open the GitHub PR for')).toBe('heard Open the GitHub PR for wav=true model=ggml-base.en.bin');
        expect(await pool.transcribe(key, wav)).toBe('heard nothing wav=true model=ggml-base.en.bin');
        expect(pool.isRunning).toBe(true);
        const [args] = serverLog(dir);
        expect(serverLog(dir)).toHaveLength(1);
        expect(args.slice(0, 6)).toEqual(['-m', 'ggml-base.en.bin', '-l', 'en', '--host', '127.0.0.1']);
        expect(args[6]).toBe('--port');
        expect(args[8]).toBe('-nt');

        expect(await pool.transcribe({ ...key, modelPath: 'ggml-small.bin' }, wav)).toBe('heard nothing wav=true model=ggml-small.bin');
        expect(serverLog(dir)).toHaveLength(2);
        pool.stop();
        expect(pool.isRunning).toBe(false);
    }, 60_000);

    it('stops the server after the idle time', async () => {
        const dir = tmp();
        const pool = WhisperServerPool.create(300);
        pools.push(pool);
        await pool.transcribe({ binary: fakeBin(dir, 'whisper-server', FAKE_SERVER), modelPath: 'm', language: 'en' }, wav);
        expect(pool.isRunning).toBe(true);
        await vi.waitFor(() => expect(pool.isRunning).toBe(false), { timeout: 15_000, interval: 100 });
    }, 60_000);

    it('rejects with the server output when it exits during start-up', async () => {
        const dir = tmp();
        const pool = WhisperServerPool.create();
        pools.push(pool);
        const binary = fakeBin(dir, 'whisper-server', "console.error('failed to load model'); process.exit(1);");
        await expect(pool.transcribe({ binary, modelPath: 'm', language: 'en' }, wav)).rejects.toThrow(/exited with code 1: failed to load model/);
        expect(pool.isRunning).toBe(false);
    }, 60_000);
});

describe('transcribeVoice', () => {
    function placeModel(dataDir: string, model: string): string {
        const file = whisperModelPath(dataDir, model);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '');
        return file;
    }

    it('uses the warm server next to whisper-cli', async () => {
        const dir = tmp();
        const cli = fakeBin(dir, 'whisper-cli', FAKE_CLI);
        fakeBin(dir, 'whisper-server', FAKE_SERVER);
        const model = placeModel(dir, 'tiny.en');
        const pool = WhisperServerPool.create();
        pools.push(pool);
        const out = await pool.transcribeVoice(dir, { enabled: true, whisperPath: cli, model: 'tiny.en' }, wav, 'ctx');
        expect(out).toEqual({ text: `heard ctx wav=true model=${model}` });
        expect(serverLog(dir)[0].slice(0, 4)).toEqual(['-m', model, '-l', 'en']);
    }, 60_000);

    it('falls back to whisper-cli when the server fails, and reports why', async () => {
        const dir = tmp();
        const cli = fakeBin(dir, 'whisper-cli', FAKE_CLI);
        fakeBin(dir, 'whisper-server', "console.error('no gpu'); process.exit(4);");
        placeModel(dir, 'small');
        const pool = WhisperServerPool.create();
        pools.push(pool);
        const out = await pool.transcribeVoice(dir, { enabled: true, whisperPath: cli, model: 'small', language: ' de ' }, wav);
        expect(out.text).toBe('cli de none');
        expect(out.serverError).toMatch(/exited with code 4: no gpu/);
    }, 60_000);

    it('downloads a missing model first, and explains a missing whisper.cpp', async () => {
        const dir = tmp();
        const cli = fakeBin(dir, 'whisper-cli', FAKE_CLI);
        const host = await serve((req, res) => {
            if (req.url?.endsWith('/ggml-base.en.bin')) res.end(Buffer.from([7, 7]));
            else { res.statusCode = 404; res.end(); }
        });
        const pool = WhisperServerPool.create();
        pools.push(pool);
        expect(await pool.transcribeVoice(dir, { enabled: true, whisperPath: cli }, wav, 'p', host)).toEqual({ text: 'cli en p' });
        expect([...fs.readFileSync(whisperModelPath(dir, 'base.en'))]).toEqual([7, 7]);
        expect(await pool.transcribeVoice(dir, { enabled: true, whisperPath: cli, model: 'tiny' }, wav, undefined, host))
            .toEqual({ error: 'Model download failed: HTTP 404' });
        const missing = await pool.transcribeVoice(dir, { enabled: true, whisperPath: path.join(dir, 'nope') }, wav);
        expect(missing.userError).toMatch(/whisper\.cpp was not found/);
    }, 60_000);
});

describe('model downloads', () => {
    it('reports progress while downloading, then clears it', async () => {
        const dir = tmp();
        let release!: () => void;
        const held = new Promise<void>(r => { release = r; });
        const host = await serve((_req, res) => {
            res.writeHead(200, { 'content-length': '10' });
            res.write(Buffer.from([1, 2, 3, 4]));
            void held.then(() => res.end(Buffer.from([5, 6, 7, 8, 9, 10])));
        });
        startWhisperModelDownload(dir, 'base', host);
        await vi.waitFor(() => expect(whisperDownloadProgress(dir, 'base')).toEqual({ receivedBytes: 4, totalBytes: 10 }), { timeout: 10_000 });
        expect(deleteWhisperModel(dir, 'base')).toBe(false);
        release();
        await vi.waitFor(() => expect(whisperDownloadProgress(dir, 'base')).toBeUndefined(), { timeout: 10_000 });
        expect(fs.statSync(whisperModelPath(dir, 'base')).size).toBe(10);
        expect(voiceModels(dir, {}).models.find(m => m.id === 'base')).toMatchObject({ downloaded: true, sizeBytes: 10 });
        expect(deleteWhisperModel(dir, 'base')).toBe(true);
        expect(fs.existsSync(whisperModelPath(dir, 'base'))).toBe(false);
    }, 30_000);

    it('records the error and leaves no partial file', async () => {
        const dir = tmp();
        const host = await serve((_req, res) => { res.statusCode = 500; res.end(); });
        startWhisperModelDownload(dir, 'small', host);
        await vi.waitFor(() => expect(whisperDownloadError(dir, 'small')).toBe('Model download failed: HTTP 500'), { timeout: 10_000 });
        expect(fs.readdirSync(path.dirname(whisperModelPath(dir, 'small')))).toEqual([]);
        expect(voiceModels(dir, {}).models.find(m => m.id === 'small')).toMatchObject({ downloaded: false, error: 'Model download failed: HTTP 500' });
    }, 30_000);
});

describe('one-click install', () => {
    it('runs brew install whisper-cpp on macOS without auto-update', async () => {
        const dir = tmp();
        const out = path.join(dir, 'brew.out');
        const brew = fakeBin(dir, 'brew', `require('fs').writeFileSync(${JSON.stringify(out)}, process.argv.slice(2).join(' ') + ' ' + process.env.HOMEBREW_NO_AUTO_UPDATE);`);
        expect(startWhisperInstall(dir, { platform: 'darwin', brew })).toBe(true);
        await vi.waitFor(() => expect(whisperInstallState(dir)?.status).toBe('done'), { timeout: 20_000 });
        expect(whisperInstallState(dir)).toEqual({ status: 'done', step: 'Installed' });
        expect(fs.readFileSync(out, 'utf8')).toBe('install whisper-cpp 1');
    }, 30_000);

    it('explains how to get Homebrew, and refuses a second install while one runs', async () => {
        const dir = tmp();
        expect(startWhisperInstall(dir, { platform: 'darwin', brew: '' })).toBe(true);
        await vi.waitFor(() => expect(whisperInstallState(dir)?.status).toBe('failed'), { timeout: 10_000 });
        expect(whisperInstallState(dir)?.error).toMatch(/Homebrew is not installed/);

        const slow = fakeBin(dir, 'brew', 'setTimeout(() => {}, 3000);');
        expect(startWhisperInstall(dir, { platform: 'darwin', brew: slow })).toBe(true);
        expect(startWhisperInstall(dir, { platform: 'darwin', brew: slow })).toBe(false);
        await vi.waitFor(() => expect(whisperInstallState(dir)).toMatchObject({ status: 'running', step: 'Running brew install whisper-cpp' }));
        await vi.waitFor(() => expect(whisperInstallState(dir)?.status).toBe('done'), { timeout: 20_000 });
    }, 30_000);

    it('downloads and unpacks the Windows zip into the data folder', async () => {
        const dir = tmp();
        const src = path.join(dir, 'src');
        fs.mkdirSync(path.join(src, 'Release'), { recursive: true });
        fs.writeFileSync(path.join(src, 'Release', 'whisper-cli.exe'), '');
        // bsdtar (Windows, macOS) and GNU tar both read a tar archive, whatever its name.
        const archive = path.join(dir, 'bundle.tar');
        execFileSync('tar', ['-cf', archive, '-C', src, 'Release']);
        const bytes = fs.readFileSync(archive);
        const dataDir = path.join(dir, 'data');
        const host = await serve((req, res) => {
            if (req.url === '/whisper-bin-x64.zip') res.end(bytes);
            else { res.statusCode = 404; res.end(); }
        });
        expect(startWhisperInstall(dataDir, { platform: 'win32', zipUrl: `${host}/whisper-bin-x64.zip`, tar: isWindows ? undefined : 'tar' })).toBe(true);
        await vi.waitFor(() => expect(whisperInstallState(dataDir)?.status).not.toBe('running'), { timeout: 20_000 });
        expect(whisperInstallState(dataDir)).toMatchObject({ status: 'done', receivedBytes: bytes.length, totalBytes: bytes.length });
        expect(findManagedWhisperBinary(dataDir, 'win32')).toBe(path.join(dataDir, 'voice', 'bin', 'Release', 'whisper-cli.exe'));
        expect(fs.readdirSync(path.join(dataDir, 'voice'))).toEqual(['bin']);

        const failed = path.join(dir, 'failed');
        expect(startWhisperInstall(failed, { platform: 'win32', zipUrl: `${host}/missing.zip` })).toBe(true);
        await vi.waitFor(() => expect(whisperInstallState(failed)?.status).toBe('failed'), { timeout: 20_000 });
        expect(whisperInstallState(failed)?.error).toBe('Download failed: HTTP 404');
        expect(fs.readdirSync(path.join(failed, 'voice'))).toEqual([]);
    }, 60_000);

    it('is not offered on Linux', async () => {
        const dir = tmp();
        expect(startWhisperInstall(dir, { platform: 'linux' })).toBe(true);
        await vi.waitFor(() => expect(whisperInstallState(dir)?.status).toBe('failed'), { timeout: 10_000 });
        expect(whisperInstallState(dir)?.error).toMatch(/Windows and macOS/);
        expect(voiceModels(dir, {}, 'linux').installer).toBe('none');
    });
});

describe('transcribeWithFoundry', () => {
    it('refuses a non-loopback endpoint', async () => {
        await expect(transcribeWithFoundry({ endpoint: 'http://192.168.1.2:5273', model: 'whisper-tiny', wav }))
            .rejects.toThrow(/localhost/);
    });

    it('posts the clip to the OpenAI-compatible transcription route and returns its text', async () => {
        const seen: string[] = [];
        let form = '';
        const endpoint = await serve(async (req, res) => {
            seen.push(`${req.method} ${req.url}`);
            if (req.url === '/v1/models') { res.end(JSON.stringify({ data: [{ id: 'phi-4' }, { id: 'openai-whisper-tiny-generic-cpu:1' }] })); return; }
            form = await readBody(req);
            res.end(JSON.stringify({ text: ' hello world ' }));
        });
        expect(await transcribeWithFoundry({ endpoint, model: 'whisper-tiny', wav, prompt: 'Fix the TypeScript' })).toBe('hello world');
        expect(seen).toEqual(['GET /v1/models', 'POST /v1/audio/transcriptions']);
        expect(form).toMatch(/name="model"\r\n\r\nopenai-whisper-tiny-generic-cpu:1\r\n/);
        expect(form).toMatch(/name="prompt"\r\n\r\nFix the TypeScript\r\n/);
        expect(form).toContain('filename="clip.wav"');
    });

    it('explains how to get a model when none is loaded', async () => {
        const endpoint = await serve((_req, res) => { res.end(JSON.stringify({ data: [{ id: 'phi-4' }] })); });
        await expect(transcribeWithFoundry({ endpoint, model: 'whisper-tiny', wav }))
            .rejects.toThrow('No Whisper model is available in Foundry Local. Download one first, for example: foundry model download whisper-tiny');
    });
});
