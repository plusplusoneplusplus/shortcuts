import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    cleanWhisperOutput,
    deleteWhisperModel,
    ensureWhisperModel,
    findWhisperBinary,
    whisperDownloadError,
    whisperDownloadProgress,
    WHISPER_MODEL_INFO,
    WHISPER_MODELS,
    runWhisper,
    whisperLanguage,
    whisperModelPath,
} from '../../../src/server/voice/whisper-cpp';

const tmpDirs: string[] = [];
function tmp(): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-voice-test-'));
    tmpDirs.push(d);
    return d;
}
afterEach(() => {
    for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('findWhisperBinary', () => {
    it('returns the configured path when it exists, and undefined when it does not', () => {
        const dir = tmp();
        const bin = path.join(dir, 'my-whisper');
        fs.writeFileSync(bin, '');
        expect(findWhisperBinary(bin)).toBe(bin);
        expect(findWhisperBinary(path.join(dir, 'missing'))).toBeUndefined();
    });

    it('finds whisper-cli on PATH', () => {
        const dir = tmp();
        const name = process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli';
        fs.writeFileSync(path.join(dir, name), '');
        expect(findWhisperBinary(undefined, { PATH: dir, PATHEXT: '.EXE' })).toBe(path.join(dir, name));
    });
});

describe('whisperLanguage', () => {
    it('forces English for .en models and defaults multilingual models to auto', () => {
        expect(whisperLanguage('base.en', 'de')).toBe('en');
        expect(whisperLanguage('base', undefined)).toBe('auto');
        expect(whisperLanguage('small', ' fr ')).toBe('fr');
    });
});

describe('cleanWhisperOutput', () => {
    it('joins lines, strips timestamps and drops blank-audio markers', () => {
        const out = '\n[00:00:00.000 --> 00:00:02.000]  Hello there.\n [BLANK_AUDIO]\n  Second line \n';
        expect(cleanWhisperOutput(out)).toBe('Hello there. Second line');
    });

    // Real whisper.cpp 1.9 (base.en / small.en) output for clips with no speech.
    it.each([
        ' (buzzing)\n', ' (machine whirring)\n', ' (water spraying)\n', ' (static)\n', ' (crickets chirping)\n', ' [BLANK_AUDIO]\n',
        ' [Music]\n', ' [ Silence ]\n', ' (upbeat music).\n', ' - [MUSIC PLAYING]\n', ' *soft music*\n', ' (clears throat)\n', ' ♪ ♪\n',
    ])('drops the sound caption %j, leaving nothing to insert', (out) => {
        expect(cleanWhisperOutput(out)).toBe('');
    });

    it('drops a caption segment after the dictated words', () => {
        expect(cleanWhisperOutput(' Can you check the sandbox orchestration?\n (upbeat music)\n'))
            .toBe('Can you check the sandbox orchestration?');
        expect(cleanWhisperOutput(' Run the tests (keyboard clicking) in the sandbox.'))
            .toBe('Run the tests in the sandbox.');
    });

    it('drops an unlisted "-ing" sound caption only at the start or end', () => {
        expect(cleanWhisperOutput(' Run the tests.\n (water spraying)\n')).toBe('Run the tests.');
        expect(cleanWhisperOutput(' [dog barking] Run the tests.')).toBe('Run the tests.');
        expect(cleanWhisperOutput(' Merge it (still pending) after lunch.')).toBe('Merge it (still pending) after lunch.');
        expect(cleanWhisperOutput(' Use the branch (the one we are using)')).toBe('Use the branch (the one we are using)');
    });

    it('keeps parenthetical and bracketed text the user said', () => {
        const said = [
            'Open the sandbox settings (the advanced ones) and turn on orchestration.',
            'Rename the music folder (the one in assets).',
            'Use arr[0] and call fn(noise, music) here.',
            'Mark it *important* first.',
        ];
        for (const text of said) expect(cleanWhisperOutput(` ${text}\n`)).toBe(text);
    });

    it('keeps ordinary words that whisper may also hallucinate on silence', () => {
        // Not distinguishable from a spoken "you"; left for the user to see.
        expect(cleanWhisperOutput(' you\n')).toBe('you');
    });
});

describe('whisper model catalog', () => {
    it('describes every downloadable model, including the large ones', () => {
        expect(WHISPER_MODEL_INFO.map(m => m.id).sort()).toEqual([...WHISPER_MODELS].sort());
        expect(WHISPER_MODELS).toContain('large-v3-turbo');
        expect(WHISPER_MODELS).toContain('large-v3');
        expect(WHISPER_MODEL_INFO.filter(m => m.recommended).map(m => m.id)).toEqual(['large-v3-turbo']);
    });
});

describe('ensureWhisperModel', () => {
    it('reports progress while downloading, then clears it', async () => {
        const dataDir = tmp();
        let release!: () => void;
        const gate = new Promise<void>(r => { release = r; });
        const fakeFetch = (async () => {
            const stream = new ReadableStream<Uint8Array>({
                async start(controller) {
                    controller.enqueue(new Uint8Array(4));
                    await gate;
                    controller.enqueue(new Uint8Array(6));
                    controller.close();
                },
            });
            return new Response(stream, { headers: { 'content-length': '10' } });
        }) as unknown as typeof fetch;
        const done = ensureWhisperModel(dataDir, 'base', fakeFetch);
        await vi.waitFor(() => expect(whisperDownloadProgress(dataDir, 'base')).toEqual({ receivedBytes: 4, totalBytes: 10 }));
        release();
        await done;
        expect(whisperDownloadProgress(dataDir, 'base')).toBeUndefined();
        expect(fs.statSync(whisperModelPath(dataDir, 'base')).size).toBe(10);
        expect(deleteWhisperModel(dataDir, 'base')).toBe(true);
        expect(fs.existsSync(whisperModelPath(dataDir, 'base'))).toBe(false);
    });

    it('records the error of a failed download', async () => {
        const dataDir = tmp();
        const fakeFetch = (async () => new Response('nope', { status: 404 })) as unknown as typeof fetch;
        await expect(ensureWhisperModel(dataDir, 'small', fakeFetch)).rejects.toThrow(/HTTP 404/);
        expect(whisperDownloadError(dataDir, 'small')).toMatch(/HTTP 404/);
        expect(whisperDownloadProgress(dataDir, 'small')).toBeUndefined();
    });

    it('downloads once, shares concurrent downloads and writes to the model path', async () => {
        const dataDir = tmp();
        let calls = 0;
        const fakeFetch = (async (url: string) => {
            calls++;
            expect(url).toMatch(/ggml-tiny\.en\.bin$/);
            return new Response(new Uint8Array([1, 2, 3]));
        }) as unknown as typeof fetch;
        const [a, b] = await Promise.all([
            ensureWhisperModel(dataDir, 'tiny.en', fakeFetch),
            ensureWhisperModel(dataDir, 'tiny.en', fakeFetch),
        ]);
        expect(a).toBe(whisperModelPath(dataDir, 'tiny.en'));
        expect(b).toBe(a);
        expect(calls).toBe(1);
        expect([...fs.readFileSync(a)]).toEqual([1, 2, 3]);
        await ensureWhisperModel(dataDir, 'tiny.en', fakeFetch);
        expect(calls).toBe(1);
    });

    it('leaves no partial file when the download fails', async () => {
        const dataDir = tmp();
        const failing = (async () => new Response('nope', { status: 500 })) as unknown as typeof fetch;
        await expect(ensureWhisperModel(dataDir, 'base.en', failing)).rejects.toThrow(/HTTP 500/);
        const dir = path.dirname(whisperModelPath(dataDir, 'base.en'));
        expect(fs.readdirSync(dir)).toEqual([]);
    });
});

describe.skipIf(process.platform === 'win32')('runWhisper', () => {
    it('runs the binary with the model, file and language, and returns cleaned stdout', async () => {
        const dir = tmp();
        const bin = path.join(dir, 'whisper-cli');
        fs.writeFileSync(bin, `#!/usr/bin/env node\nconst a = process.argv.slice(2);\nconst f = a[a.indexOf('-f') + 1];\nif (!require('fs').existsSync(f)) process.exit(3);\nconsole.log(' heard: ' + a[a.indexOf('-l') + 1] + ' ' + a[a.indexOf('-m') + 1]);\n`);
        fs.chmodSync(bin, 0o755);
        const text = await runWhisper({ binary: bin, modelPath: 'model.bin', language: 'en', wav: Buffer.from('RIFF') });
        expect(text).toBe('heard: en model.bin');
    });

    it('passes the context prompt as --prompt', async () => {
        const dir = tmp();
        const bin = path.join(dir, 'whisper-cli');
        fs.writeFileSync(bin, `#!/usr/bin/env node\nconst a = process.argv.slice(2);\nconsole.log(a.includes('--prompt') ? a[a.indexOf('--prompt') + 1] : 'none');\n`);
        fs.chmodSync(bin, 0o755);
        expect(await runWhisper({ binary: bin, modelPath: 'm', language: 'en', wav: Buffer.from('RIFF'), prompt: 'Open GitHub' })).toBe('Open GitHub');
        expect(await runWhisper({ binary: bin, modelPath: 'm', language: 'en', wav: Buffer.from('RIFF') })).toBe('none');
    });

    it('reports a non-zero exit with the tail of stderr', async () => {
        const dir = tmp();
        const bin = path.join(dir, 'whisper-cli');
        fs.writeFileSync(bin, '#!/usr/bin/env node\nconsole.error("failed to load model");\nprocess.exit(2);\n');
        fs.chmodSync(bin, 0o755);
        await expect(runWhisper({ binary: bin, modelPath: 'm', language: 'en', wav: Buffer.from('x') }))
            .rejects.toThrow(/code 2: failed to load model/);
    });
});
