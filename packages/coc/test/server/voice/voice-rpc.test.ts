import { describe, it, expect, afterEach, vi } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { Code, ConnectError } from '@connectrpc/connect';
import { ServerService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../../src/server/rpc/rpc-handler';
import { registerServerService } from '../../../src/server/rpc/server-service';
import { MAX_VOICE_PROMPT_CHARS, trimVoicePrompt, type WhisperServerPool } from '@plusplusoneplusplus/coc-native';
import { createVoiceOps, isWav, type VoiceConfig, type VoiceOpsDeps } from '../../../src/server/voice/voice-ops';

let server: http.Server | undefined;
let fixture: http.Server | undefined;
let dataDir: string | undefined;

afterEach(async () => {
    for (const s of [server, fixture]) {
        s?.closeAllConnections();
        await new Promise<void>(resolve => (s ? s.close(() => resolve()) : resolve()));
    }
    server = undefined;
    fixture = undefined;
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

type Client = ReturnType<typeof createCocClient<typeof ServerService>>;

async function startWith(deps: Omit<VoiceOpsDeps, 'dataDir'>): Promise<Client> {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-voice-rpc-'));
    const voice = createVoiceOps({ dataDir, askAI: async () => undefined, ...deps });
    const handleRpc = createRpcHandler(router => registerServerService(router, {
        getName: () => 'devbox', version: '1.0.0', identity: 'id', startedAt: new Date(), voice,
    }));
    server = http.createServer((req, res) => {
        if (!handleRpc(req, res)) { res.writeHead(404); res.end(); }
    });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', () => resolve()));
    const baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    return createCocClient(ServerService, createCocTransport({ baseUrl }));
}

function start(
    config: VoiceConfig,
    transcribe?: (wav: Buffer, cfg: VoiceConfig, prompt?: string) => Promise<string>,
    modelBaseUrl?: string,
    serverPool?: WhisperServerPool,
): Promise<Client> {
    return startWith({ getConfig: () => config, transcribe, modelBaseUrl, serverPool });
}

/** A local HTTP server standing in for the model host or the release download. */
async function serveFixture(handler: http.RequestListener): Promise<string> {
    fixture = http.createServer(handler);
    await new Promise<void>(resolve => fixture!.listen(0, '127.0.0.1', () => resolve()));
    return `http://127.0.0.1:${(fixture!.address() as AddressInfo).port}`;
}

async function codeOf(work: Promise<unknown>): Promise<Code | undefined> {
    try {
        await work;
        return undefined;
    } catch (err) {
        return ConnectError.from(err).code;
    }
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

describe('voice over ServerService', () => {
    it('rejects transcription while the feature is disabled', async () => {
        const client = await start({ enabled: false }, async () => 'unused');
        expect(await codeOf(client.transcribeVoice({ audio: wav() }))).toBe(Code.FailedPrecondition);
    });

    it('rejects audio that is not WAV', async () => {
        const client = await start({ enabled: true }, async () => 'unused');
        expect(await codeOf(client.transcribeVoice({ audio: Buffer.alloc(64, 1) }))).toBe(Code.InvalidArgument);
    });

    it('returns the transcript', async () => {
        let received = 0;
        const client = await start({ enabled: true }, async (clip) => { received = clip.length; return 'hello'; });
        expect(await client.transcribeVoice({ audio: wav(128) })).toMatchObject({ text: 'hello' });
        expect(received).toBe(128);
    });

    it('passes the prompt to the engine, trimmed to its latest words', async () => {
        const prompts: Array<string | undefined> = [];
        const client = await start({ enabled: true }, async (_clip, _cfg, prompt) => { prompts.push(prompt); return 'ok'; });
        await client.transcribeVoice({ audio: wav(), prompt: '  Fix the  TypeScript build ' });
        await client.transcribeVoice({ audio: wav() });
        expect(prompts).toEqual(['Fix the TypeScript build', undefined]);
    });

    it('puts a glossary from the context in the prompt and fixes split terms', async () => {
        const prompts: Array<string | undefined> = [];
        const client = await start({ enabled: true }, async (_clip, _cfg, prompt) => { prompts.push(prompt); return 'push it to get hub'; });
        const res = await client.transcribeVoice({ audio: wav(), prompt: 'Then', context: 'The PR is on GitHub. GitHub CI failed.' });
        expect(res.text).toBe('push it to GitHub');
        expect(prompts[0]).toBe('Glossary: GitHub. Then');
    });

    it('learns a correction made twice and applies it to later dictation', async () => {
        const client = await start({ enabled: true }, async () => 'open the cock dashboard');
        expect((await client.recordDictationFix({ dictated: 'open the cock app', sent: 'open the CoC app' })).recorded).toBe(1);
        expect((await client.transcribeVoice({ audio: wav() })).text).toBe('open the cock dashboard');
        await client.recordDictationFix({ dictated: 'the cock server', sent: 'the CoC server' });
        expect((await client.transcribeVoice({ audio: wav() })).text).toBe('open the CoC dashboard');
        expect((await client.fixDictation({ text: 'restart cock' })).text).toBe('restart CoC');
    });

    it('asks the AI model for misheard words after the learned fixes and terms', async () => {
        const prompts: string[] = [];
        const askAI = async (prompt: string) => { prompts.push(prompt); return '[{"find":"sink","replace":"sync"}]'; };
        const client = await startWith({ getConfig: () => ({}), askAI });
        const res = await client.fixDictation({ text: 'sink it to get hub', context: 'The PR is on GitHub.' });
        expect(res.text).toBe('sync it to GitHub');
        expect(prompts[0]).toContain('<dictation>\nsink it to GitHub\n</dictation>');
        expect(prompts[0]).toContain('<terms>GitHub</terms>');
    });

    it('does not ask the AI model for terms only, or when voice.aiFixes is off', async () => {
        const askAI = vi.fn(async () => '[{"find":"sink","replace":"sync"}]');
        const config: VoiceConfig = {};
        const client = await startWith({ getConfig: () => config, askAI });
        expect((await client.fixDictation({ text: '', context: 'On GitHub.' })).terms).toEqual(['GitHub']);
        config.aiFixes = false;
        expect((await client.fixDictation({ text: 'sink it' })).text).toBe('sink it');
        expect(askAI).not.toHaveBeenCalled();
    });

    it('fixes text from other engines and returns the context terms, even with dictation off', async () => {
        const client = await start({});
        const res = await client.fixDictation({ text: 'check the type script build', context: 'We use TypeScript and coc-ios.' });
        expect(res.text).toBe('check the TypeScript build');
        expect(res.terms).toEqual(['TypeScript', 'coc-ios']);
    });

    it('reports a transcription failure as Internal', async () => {
        const client = await start({ enabled: true }, async () => { throw new Error('boom'); });
        expect(await codeOf(client.transcribeVoice({ audio: wav() }))).toBe(Code.Internal);
    });

    it('reports status with an install hint when whisper.cpp is missing', async () => {
        const client = await start({ enabled: true, engine: 'whisper-cpp', model: 'tiny.en', whisperPath: path.join(os.tmpdir(), 'no-such-whisper') });
        const voice = (await client.getServer({ readMask: { paths: ['voice'] } })).server?.voice;
        expect(voice).toMatchObject({ enabled: true, engine: 'whisper-cpp', ready: false, model: 'tiny.en', modelDownloaded: false });
        expect(voice?.problem).toMatch(/whisper\.cpp was not found/);
    });

    it('lists models, downloads one in the background and deletes it', async () => {
        const modelHost = await serveFixture((_req, res) => { res.end(Buffer.from([1, 2, 3])); });
        const client = await start({ enabled: true, model: 'large-v3-turbo', whisperPath: path.join(os.tmpdir(), 'no-such-whisper') }, undefined, modelHost);
        const voice = (await client.getServer({ readMask: { paths: ['voice'] } })).server?.voice;
        expect(voice?.model).toBe('large-v3-turbo');
        expect(voice?.problem).toMatch(/whisper\.cpp was not found/);
        expect(voice?.models.find(m => m.id === 'large-v3-turbo')).toMatchObject({ downloaded: false, recommended: true });

        await client.installVoice({ model: 'tiny' });
        await vi.waitFor(async () => {
            const now = (await client.getServer({ readMask: { paths: ['voice'] } })).server?.voice;
            expect(now?.models.find(m => m.id === 'tiny')).toMatchObject({ downloaded: true, sizeBytes: 3n });
        });

        const after = (await client.deleteVoiceModel({ model: 'tiny' })).voice;
        expect(after?.models.find(m => m.id === 'tiny')?.downloaded).toBe(false);
    });

    it('rejects unknown models', async () => {
        const client = await start({ enabled: true });
        expect(await codeOf(client.installVoice({ model: 'huge' }))).toBe(Code.InvalidArgument);
        expect(await codeOf(client.deleteVoiceModel({ model: 'huge' }))).toBe(Code.InvalidArgument);
    });

    it('starts a one-click whisper.cpp install and reports it', async () => {
        let finish!: () => void;
        const held = new Promise<void>(r => { finish = r; });
        const zipHost = await serveFixture((_req, res) => { void held.then(() => { res.statusCode = 404; res.end(); }); });
        const client = await startWith({
            getConfig: () => ({ enabled: true, whisperPath: path.join(os.tmpdir(), 'no-such-whisper') }),
            installOptions: { platform: 'win32', zipUrl: `${zipHost}/whisper-bin-x64.zip` },
        });
        const started = await client.installVoice({});
        expect(started.voice?.install).toMatchObject({ status: 'running' });
        expect(started.voice?.installer).toBe('zip');
        expect(await codeOf(client.installVoice({}))).toBe(Code.AlreadyExists);
        finish();
        await vi.waitFor(async () => {
            const install = (await client.getServer({ readMask: { paths: ['voice'] } })).server?.voice?.install;
            expect(install).toMatchObject({ status: 'failed', error: 'Download failed: HTTP 404' });
        }, { timeout: 10_000 });
    });
});

describe('voice over ServerService: live dictation', () => {
    it('reports live support when whisper-server sits next to whisper-cli', async () => {
        const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-voice-bin-'));
        try {
            const cli = path.join(bin, 'whisper-cli');
            fs.writeFileSync(cli, '');
            const client = await start({ enabled: true, whisperPath: cli });
            expect((await client.getServer({ readMask: { paths: ['voice'] } })).server?.voice?.live).toBe(false);
            fs.writeFileSync(path.join(bin, 'whisper-server'), '');
            expect((await client.getServer({ readMask: { paths: ['voice'] } })).server?.voice?.live).toBe(true);
        } finally {
            fs.rmSync(bin, { recursive: true, force: true });
        }
    });

    it('never reports live support for Foundry Local', async () => {
        const client = await start({ enabled: false, engine: 'foundry-local' });
        expect((await client.getServer({ readMask: { paths: ['voice'] } })).server?.voice?.live).toBe(false);
    });
});

describe('voice over ServerService: warm whisper-server', () => {
    it('transcribes on the warm server when whisper-server is installed', async () => {
        const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-voice-bin-'));
        try {
            const cli = path.join(bin, 'whisper-cli');
            fs.writeFileSync(cli, '');
            fs.writeFileSync(path.join(bin, 'whisper-server'), '');
            // The engine choice itself (warm server, whisper-cli fallback) is
            // tested natively in coc-native's voice-io.test.ts.
            const transcribeVoice = vi.fn(async () => ({ text: 'warm text get hub', serverError: 'ignored' }));
            const config = { enabled: true, whisperPath: cli, model: 'tiny.en' };
            const client = await start(config, undefined, undefined, { transcribeVoice } as unknown as WhisperServerPool);
            expect((await client.transcribeVoice({ audio: wav(), context: 'On GitHub.' })).text).toBe('warm text GitHub');
            expect(transcribeVoice).toHaveBeenCalledWith(dataDir, config, expect.any(Buffer), 'Glossary: GitHub.', undefined);
            transcribeVoice.mockResolvedValueOnce({ userError: 'install it' } as never);
            expect(await codeOf(client.transcribeVoice({ audio: wav() }))).toBe(Code.Unavailable);
            transcribeVoice.mockResolvedValueOnce({ error: 'boom' } as never);
            expect(await codeOf(client.transcribeVoice({ audio: wav() }))).toBe(Code.Internal);
        } finally {
            fs.rmSync(bin, { recursive: true, force: true });
        }
    });
});

describe('trimVoicePrompt', () => {
    it('keeps short prompts whole and collapses whitespace', () => {
        expect(trimVoicePrompt(' a \n b ')).toBe('a b');
        expect(trimVoicePrompt('   ')).toBeUndefined();
        expect(trimVoicePrompt(undefined)).toBeUndefined();
    });

    it('keeps the latest text of a long prompt, starting at a word', () => {
        const long = Array.from({ length: 400 }, (_, i) => `word${i}`).join(' ');
        const trimmed = trimVoicePrompt(long)!;
        expect(trimmed.length).toBeLessThanOrEqual(MAX_VOICE_PROMPT_CHARS);
        expect(trimmed.endsWith('word399')).toBe(true);
        expect(trimmed.startsWith('word')).toBe(true);
    });
});
