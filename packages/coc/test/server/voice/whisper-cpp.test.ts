import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    cleanWhisperOutput,
    ensureWhisperModel,
    findWhisperBinary,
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
});

describe('ensureWhisperModel', () => {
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

    it('reports a non-zero exit with the tail of stderr', async () => {
        const dir = tmp();
        const bin = path.join(dir, 'whisper-cli');
        fs.writeFileSync(bin, '#!/usr/bin/env node\nconsole.error("failed to load model");\nprocess.exit(2);\n');
        fs.chmodSync(bin, 0o755);
        await expect(runWhisper({ binary: bin, modelPath: 'm', language: 'en', wav: Buffer.from('x') }))
            .rejects.toThrow(/code 2: failed to load model/);
    });
});
