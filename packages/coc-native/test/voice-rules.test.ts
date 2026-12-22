// The dictation text rules and whisper/Foundry helpers, through the native
// voice capability. Ported from packages/coc/test/server/voice (the rules
// moved to rust/core/src/voice); the golden replay is voice-boundary.test.ts.
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    applyDictationEdits,
    applyDictationFixes,
    buildDictationFixPrompt,
    cleanWhisperOutput,
    diffDictationFixes,
    DictationFixStore,
    extractDictationTerms,
    findWhisperBinary,
    isCodeLikeTerm,
    isWav,
    parseDictationEdits,
    parseFoundryEndpoint,
    phoneticKey,
    pickFoundryWhisperModel,
    soundsAlike,
    whisperLanguage,
    whisperModelCatalog,
    whisperPromptWithTerms,
} from '../src/voice';

const tmpDirs: string[] = [];
function tmp(): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-voice-test-'));
    tmpDirs.push(d);
    return d;
}
afterEach(() => {
    for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('extractDictationTerms', () => {
    it('keeps names and code-like words, most frequent first', () => {
        const context = 'Open the PR in GitHub. Then ask Yiheng to check coc-ios and GitHub again. The build uses TypeScript and voice_ops.ts.';
        const terms = extractDictationTerms(context);
        expect(terms[0]).toBe('GitHub');
        expect(terms).toEqual(expect.arrayContaining(['Yiheng', 'coc-ios', 'TypeScript', 'voice_ops.ts']));
        // Sentence-start words and plain words are not terms.
        expect(terms).not.toContain('Open');
        expect(terms).not.toContain('Then');
        expect(terms).not.toContain('build');
    });

    it('keeps the casing seen most often and caps the list', () => {
        expect(extractDictationTerms('use GitHub, GitHub and github')).toEqual(['GitHub']);
        const many = Array.from({ length: 100 }, (_, i) => `term${i}x`).join(' ');
        expect(extractDictationTerms(many, 10)).toHaveLength(10);
    });

    it('skips URLs and numbers', () => {
        expect(extractDictationTerms('see https://example.com/GitHub and 3.5.2 or gpt4')).toEqual(['gpt4']);
    });
});

describe('isCodeLikeTerm', () => {
    it('spots mixed case, joined and alphanumeric words', () => {
        expect(['GitHub', 'iOS', 'coc-ios', 'voice_ops', 'gpt4'].map(isCodeLikeTerm)).toEqual([true, true, true, true, true]);
        expect(['hello', 'Hello', 'PR', 'a-b'].map(isCodeLikeTerm)).toEqual([false, false, false, true]);
    });
});

describe('phoneticKey', () => {
    it('gives split words and the joined term the same key', () => {
        expect(phoneticKey('get hub')).toBe(phoneticKey('GitHub'));
        expect(phoneticKey('type script')).toBe(phoneticKey('TypeScript'));
        expect(phoneticKey('kubernetes')).not.toBe(phoneticKey('GitHub'));
    });
});

describe('applyDictationFixes', () => {
    const terms = ['GitHub', 'TypeScript', 'coc-ios', 'Yiheng'];

    it('joins a code-like term heard as separate words', () => {
        expect(applyDictationFixes('open the get hub page', { terms })).toBe('open the GitHub page');
        expect(applyDictationFixes('fix the type script build', { terms })).toBe('fix the TypeScript build');
    });

    it('fixes the casing of code-like terms only', () => {
        expect(applyDictationFixes('push to github and ask yiheng', { terms })).toBe('push to GitHub and ask yiheng');
    });

    it('does not join words across punctuation or inside other words', () => {
        expect(applyDictationFixes('get, hub', { terms })).toBe('get, hub');
        expect(applyDictationFixes('githubber', { terms })).toBe('githubber');
    });

    it('applies learned fixes as whole words, case-insensitively', () => {
        const fixes = [{ heard: 'cock', meant: 'CoC' }, { heard: 'sand box', meant: 'sandbox' }];
        expect(applyDictationFixes('Cock runs in a sand box, not a cocktail', { fixes })).toBe('CoC runs in a sandbox, not a cocktail');
    });

    it('leaves text alone with nothing to apply', () => {
        expect(applyDictationFixes('hello world', {})).toBe('hello world');
    });
});

describe('diffDictationFixes', () => {
    it('finds the words the user replaced', () => {
        expect(diffDictationFixes('open the cock dashboard and run tests', 'Open the CoC dashboard and run tests.'))
            .toEqual([{ heard: 'cock', meant: 'CoC' }]);
        expect(diffDictationFixes('push it to get hub now', 'push it to GitHub now')).toEqual([{ heard: 'get hub', meant: 'GitHub' }]);
    });

    it('ignores case at sentence starts but keeps code-like case fixes', () => {
        expect(diffDictationFixes('the build failed', 'The build failed')).toEqual([]);
        expect(diffDictationFixes('push to github now', 'push to GitHub now')).toEqual([{ heard: 'github', meant: 'GitHub' }]);
    });

    it('ignores additions, deletions and rewrites', () => {
        expect(diffDictationFixes('run the tests', 'please run the tests again')).toEqual([]);
        expect(diffDictationFixes('run the tests', 'something entirely different was sent')).toEqual([]);
        expect(diffDictationFixes('a b c d e f', 'a x y z w f')).toEqual([]);
    });
});

describe('DictationFixStore', () => {
    const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-fixes-')), 'voice', 'fixes.json');

    it('applies a fix from the second time it is made, and persists it', () => {
        const file = tmp();
        const store = new DictationFixStore(file);
        store.record('open the cock dashboard', 'open the CoC dashboard');
        expect(store.active()).toEqual([]);
        store.record('the cock server', 'the CoC server');
        expect(store.active()).toEqual([{ heard: 'cock', meant: 'CoC' }]);
        expect(new DictationFixStore(file).active()).toEqual([{ heard: 'cock', meant: 'CoC' }]);
    });

    it('starts empty when the file is missing or broken', () => {
        const file = tmp();
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '{oops');
        expect(new DictationFixStore(file).active()).toEqual([]);
    });
});

describe('whisperPromptWithTerms', () => {
    it('puts a glossary before the text', () => {
        expect(whisperPromptWithTerms(['GitHub', 'CoC'], 'Fix the')).toBe('Glossary: GitHub, CoC. Fix the');
        expect(whisperPromptWithTerms([], 'Fix the')).toBe('Fix the');
        expect(whisperPromptWithTerms([], undefined)).toBeUndefined();
    });
});
describe('soundsAlike', () => {
    it.each([
        ['there', 'their'], ['to', 'two'], ['write', 'right'], ['no', 'know'], ['weight', 'wait'], ['cash', 'cache'],
        ['cock', 'CoC'], ['get hub', 'GitHub'], ['cube control', 'kubectl'], ['Jason', 'JSON'], ['cloud', 'Claude'],
        ['post grass', 'Postgres'], ['sink', 'sync'], ['teh', 'the'], ['a sink', 'async'],
    ])('accepts %s -> %s', (heard, meant) => {
        expect(soundsAlike(heard, meant)).toBe(true);
    });

    it.each([
        ['it', 'is'], ['the', 'a'], ['big', 'large'], ['fix', 'resolve'], ['delete', 'keep'], ['key', 'CoC'], ['um', 'the'], ['...', 'and'],
    ])('rejects %s -> %s', (heard, meant) => {
        expect(soundsAlike(heard, meant)).toBe(false);
    });
});

describe('parseDictationEdits', () => {
    it('reads the JSON list, with or without a code fence', () => {
        const edits = [{ find: 'a', replace: 'b' }];
        expect(parseDictationEdits(JSON.stringify(edits))).toEqual(edits);
        expect(parseDictationEdits('```json\n' + JSON.stringify(edits) + '\n```')).toEqual(edits);
    });

    it('gives nothing for prose, broken JSON or wrong shapes', () => {
        for (const reply of ['', 'Looks fine!', '[{"find":', '{"find":"a","replace":"b"}', '[1, null, {"find":"a"}, {"find":1,"replace":"b"}]']) {
            expect(parseDictationEdits(reply)).toEqual([]);
        }
    });
});

describe('applyDictationEdits', () => {
    it('fixes only the misheard words', () => {
        expect(applyDictationEdits('Restart the cube control proxy, then check there logs.', [
            { find: 'cube control', replace: 'kubectl' },
            { find: 'check there logs', replace: 'check their logs' },
        ])).toBe('Restart the kubectl proxy, then check their logs.');
    });

    it('skips a phrase that is missing or occurs more than once, and parts of words', () => {
        expect(applyDictationEdits('two there and there', [{ find: 'there', replace: 'their' }])).toBe('two there and there');
        expect(applyDictationEdits('open the pool', [{ find: 'poll', replace: 'pull' }])).toBe('open the pool');
        expect(applyDictationEdits('the sinking ship', [{ find: 'sink', replace: 'sync' }])).toBe('the sinking ship');
    });

    it('skips rewording, added words and dropped words', () => {
        const text = 'um please make the big button blue';
        expect(applyDictationEdits(text, [
            { find: 'big button', replace: 'large button' },
            { find: 'um please', replace: 'please' },
            { find: 'button blue', replace: 'button dark blue' },
        ])).toBe(text);
    });

    it('takes the first of two overlapping fixes', () => {
        expect(applyDictationEdits('push to get hub now', [
            { find: 'get hub', replace: 'GitHub' },
            { find: 'hub now', replace: 'hub know' },
        ])).toBe('push to GitHub now');
    });

    it('leaves the text alone when most of it would change', () => {
        const text = 'won too free for five six seven ate';
        expect(applyDictationEdits(text, [
            { find: 'seven', replace: 'sevin' }, { find: 'too', replace: 'two' }, { find: 'for', replace: 'four' },
            { find: 'free', replace: 'three' }, { find: 'five', replace: 'fife' },
        ])).toBe(text);
    });

    it('places fixes in text written without spaces', () => {
        expect(applyDictationEdits('请把这个分之合并到主干', [{ find: '这个分之合并', replace: '这个分支合并' }])).toBe('请把这个分支合并到主干');
    });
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
        const saved = { PATH: process.env.PATH, PATHEXT: process.env.PATHEXT };
        try {
            process.env.PATH = dir;
            process.env.PATHEXT = '.EXE';
            expect(findWhisperBinary(undefined)).toBe(path.join(dir, name));
        } finally {
            process.env.PATH = saved.PATH;
            if (saved.PATHEXT === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = saved.PATHEXT;
        }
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
        const ids = whisperModelCatalog().map(m => m.id);
        expect(ids).toEqual(['tiny.en', 'base.en', 'small.en', 'medium.en', 'tiny', 'base', 'small', 'medium', 'large-v3-turbo-q5_0', 'large-v3-turbo', 'large-v3']);
        expect(whisperModelCatalog().filter(m => m.recommended).map(m => m.id)).toEqual(['large-v3-turbo']);
    });
});
describe('parseFoundryEndpoint', () => {
    it('returns the loopback service URL', () => {
        expect(parseFoundryEndpoint('🟢 Model management service is running on http://127.0.0.1:5273/openai/status'))
            .toBe('http://127.0.0.1:5273');
        expect(parseFoundryEndpoint('running on http://localhost:6000')).toBe('http://localhost:6000');
    });

    it('ignores non-loopback URLs', () => {
        expect(parseFoundryEndpoint('see https://example.com/docs and http://10.0.0.5:5273')).toBeUndefined();
    });
});

describe('pickFoundryWhisperModel', () => {
    it('prefers an exact id, then a partial match, then any whisper model', () => {
        expect(pickFoundryWhisperModel(['phi-4', 'whisper-tiny'], 'whisper-tiny')).toBe('whisper-tiny');
        expect(pickFoundryWhisperModel(['openai-whisper-tiny-generic-cpu:1'], 'whisper-tiny')).toBe('openai-whisper-tiny-generic-cpu:1');
        expect(pickFoundryWhisperModel(['phi-4', 'whisper-medium'], 'whisper-tiny')).toBe('whisper-medium');
        expect(pickFoundryWhisperModel(['phi-4'], 'whisper-tiny')).toBeUndefined();
    });
});
describe('isWav', () => {
    it('accepts a RIFF/WAVE header only', () => {
        const wav = Buffer.alloc(64);
        wav.write('RIFF', 0, 'ascii');
        wav.write('WAVE', 8, 'ascii');
        expect(isWav(wav)).toBe(true);
        expect(isWav(Buffer.from('not audio at all, definitely not a wav header....'))).toBe(false);
    });
});
