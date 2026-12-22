// Generates golden.json from the TypeScript voice rules this module replaced:
// packages/coc/src/server/voice/{dictation-fixes,dictation-ai-fixes,whisper-cpp,
// foundry-local,whisper-install,voice-ops}.ts at commit 19cbacf6d7, before the
// Rust port. Run from anywhere inside the repository:
//   node generate-golden.cjs golden.json [commit]
// It reads the files with `git show <commit>:…`, transpiles them with the
// repo's esbuild, and runs the original code unmodified (the logger and the
// one-shot AI call are stubbed; neither is reached by the recorded calls).
//
// Rust's tests/voice.rs and coc-native's test/voice-boundary.test.ts replay it.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const out = path.resolve(process.argv[2] || 'golden.json');
const COMMIT = process.argv[3] || '19cbacf6d7';
const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: __dirname, encoding: 'utf8' }).trim();
const esbuild = require(require.resolve('esbuild', { paths: [repoRoot] }));

function loadOriginal(file, requires = {}) {
    const source = execFileSync('git', ['show', `${COMMIT}:packages/coc/src/server/voice/${file}`], { cwd: repoRoot, encoding: 'utf8' });
    const { code } = esbuild.transformSync(source, { loader: 'ts', format: 'cjs', target: 'node20' });
    const module = { exports: {} };
    new Function('require', 'module', 'exports', code)(id => (id in requires ? requires[id] : require(id)), module, module.exports);
    return module.exports;
}

const logger = { getServerLogger: () => ({ debug() {}, warn() {}, info() {} }) };
const fixes = loadOriginal('dictation-fixes.ts');
const ai = loadOriginal('dictation-ai-fixes.ts', {
    '../core/one-shot-ai': { invokeOneShotAI: async () => ({ success: false }) },
    '../logging/server-logger': logger,
    './dictation-fixes': fixes,
});
const whisper = loadOriginal('whisper-cpp.ts');
const foundry = loadOriginal('foundry-local.ts');
const install = loadOriginal('whisper-install.ts');
const server = { findWhisperServerBinary: () => undefined, sharedWhisperServerPool: () => undefined };
const ops = loadOriginal('voice-ops.ts', {
    '../logging/server-logger': logger,
    './whisper-cpp': whisper,
    './whisper-install': install,
    './foundry-local': foundry,
    './whisper-server': server,
    './dictation-fixes': fixes,
    './dictation-ai-fixes': ai,
});

const words = [
    'GitHub', 'iOS', 'coc-ios', 'voice_ops', 'gpt4', 'hello', 'Hello', 'PR', 'a-b', 'ab', 'v3', 'README.md',
    'x.y', '-ab', 'ab-', 'a--b', 'Ünïcode', 'straße', 'ÉcoleNormale', '日本語', 'Ω1', 'C++', "don't", '42', 'a1',
    '𝐀𝐁c', 'macOS', 'TypeScript', 'node_modules', '3.5.2', '', 'éé1',
];

const contexts = [
    'Open the PR on GitHub. Then ask Yiheng about coc-ios and TypeScript; GitHub CI failed in voice_ops.ts. Build it.',
    'use GitHub, GitHub and github',
    Array.from({ length: 30 }, (_, i) => `term${i}x`).join(' '),
    'see https://example.com/GitHub and 3.5.2 or gpt4',
    'Talk to Kubernetes folks, then Alice: Bob) Carol; Dave, Eve',
    'The Quick brown Fox jumps. Over the Lazy dog',
    'mailto:x@y.z HTTP://Foo.Bar/Baz ftp+x://q/r GitHub_ CoC- node-pty.',
    'v3 v4.1 2fa a1b2 x86_64 ABC abc Abc',
    '𝐀 Name 𝐁  Other 😀 Smile, Again',
    'ÉcoleNormale and Zürich, München; Straße',
    '',
    '日本語のテキスト GitHub 中文',
    "it's O'Reilly's iPhone’s macOS’s",
    'a.b.c-d_e GitHub... coc-ios-- hello_world__',
    'x Ab Abc, Abcd',
];

const phonetic = [
    'get hub', 'GitHub', 'type script', 'TypeScript', 'kubernetes', 'write', 'right', 'know', 'no', 'knight', 'night',
    'phone', 'quick', 'box', 'cell', 'city', 'cycle', 'jazz', 'edge', 'watch', 'which', 'gh', 'ght', 'light', 'tough',
    '', '!!!', '123', 'aaa', 'Wrangler', 'Ünïcode', 'xx', 'whwh', 'c', 'q', 'school', 'coc ios', 'CoC',
];

const termsList = ['GitHub', 'TypeScript', 'Yiheng', 'coc-ios', 'CoC', 'iOS', 'v3'];
const applyCases = [
    ['open the get hub page', { terms: termsList }],
    ['fix the type script build', { terms: termsList }],
    ['push to github and ask yiheng', { terms: termsList }],
    ['get, hub', { terms: termsList }],
    ['githubber', { terms: termsList }],
    ['Cock runs in a sand box, not a cocktail', { fixes: [{ heard: 'cock', meant: 'CoC' }, { heard: 'sand box', meant: 'sandbox' }] }],
    ['hello world', {}],
    ['the cock price is $5', { fixes: [{ heard: 'cock', meant: '$& ($$) $1 $` $\' $<x>' }] }],
    ['a.b and a b', { fixes: [{ heard: 'a.b', meant: 'X' }, { heard: '  ', meant: 'Y' }, { heard: 'b', meant: '  ' }] }],
    ['the get  hub page', { terms: termsList }],
    ['the get hub hub page and type script script', { terms: termsList }],
    ['coc ios is great on i os', { terms: termsList }],
    ['GITHUB github GitHub-x x-github github_x', { terms: termsList }],
    ['the get hub', { terms: ['GitHub', 'GitHub'] }],
    ['co c', { terms: ['CoC'] }],
    ['ÉCOLENORMALE écolenormale', { terms: ['ÉcoleNormale'] }],
    ['open the git hub repo then the get hubs', { terms: termsList }],
    ["get hub's page", { terms: termsList }],
    ['typescript\ttype script', { terms: termsList, fixes: [{ heard: 'typescript', meant: 'TS' }] }],
    ['the cube control proxy', { terms: ['kubectl'] }],
    ['use the cube cuddle tool', { terms: ['kubectl', 'v3'] }],
];

const diffCases = [
    ['open the cock dashboard and run tests', 'Open the CoC dashboard and run tests.'],
    ['push it to get hub now', 'push it to GitHub now'],
    ['the build failed', 'The build failed'],
    ['push to github now', 'push to GitHub now'],
    ['run the tests', 'please run the tests again'],
    ['run the tests', 'something entirely different was sent'],
    ['a b c d e f', 'a x y z w f'],
    ['', 'anything'],
    ['anything', '   '],
    ['one two three four five', 'one 2 3 4 5'],
    ['hello, world!', 'hello world'],
    ['the cock, the cock', 'the CoC, the CoC'],
    ['a b', 'b a'],
    ['x y z', 'x q r s t y z'],
    ['open (the) door', 'open the door'],
    ['café au lait', 'Café au lait'],
    ['use type script here', 'use TypeScript here'],
    ['a b c d', 'a B c D'],
    ['-- --', 'x y'],
];

const prompts = [
    ['Fix the', ['GitHub', 'CoC']],
    ['Fix the', []],
    [undefined, []],
    ['', ['A']],
    [undefined, ['GitHub']],
];

const sounds = [
    ['cube control', 'kubectl'], ['there', 'their'], ['sink', 'sync'], ['get hub', 'GitHub'], ['cock', 'CoC'],
    ['tests', 'teats'], ['dog', 'cat'], ['apple', 'orange'], ['night', 'knight'], ['', 'x'], ['!!', 'a'],
    ['abc', 'cab'], ['write', 'right'], ['form', 'from'], ['seven', 'eleven'], ['kubernetes', 'cooper netties'],
    ['分之', '分支'], ['type script', 'TypeScript'], ['no', 'know'], ['a', 'b'], ['aa', 'ab'], ['phone', 'fone'],
];

const replies = [
    '[{"find":"sink","replace":"sync"}]',
    '```json\n[{"find":"a","replace":"b"},{"find":"c","replace":"d"}]\n```',
    'no fixes needed',
    '[{"find":1,"replace":"x"},null,{"find":"a"},{"find":"x","replace":"y","extra":true}]',
    '[broken',
    '] text [',
    '{"find":"a","replace":"b"}',
    '[]',
    'Here: [{"find":"a","replace":"b"}] and [more]',
    '[{"find":"é","replace":"e\\u0301"}]',
];

const editCases = [
    ['Restart the cube control proxy, then check there logs.', [{ find: 'cube control', replace: 'kubectl' }, { find: 'there logs', replace: 'their logs' }]],
    ['two there and there', [{ find: 'there', replace: 'their' }]],
    ['open the pool', [{ find: 'poll', replace: 'pull' }]],
    ['the sinking ship', [{ find: 'sink', replace: 'sync' }]],
    ['please sync the repo now', [{ find: 'please sync', replace: 'kindly sync' }, { find: 'the repo', replace: 'the repo please' }, { find: 'now', replace: '' }]],
    ['push to get hub now', [{ find: 'to get hub', replace: 'to GitHub' }, { find: 'get hub now', replace: 'GitHub now' }]],
    ['one two three four five six seven eight', [{ find: 'one two three four', replace: 'won too tree for' }, { find: 'five', replace: 'fife' }]],
    ['请把这个分之合并到主干', [{ find: '这个分之合并', replace: '这个分支合并' }]],
    ['分之 and 分之', [{ find: '分之', replace: '分支' }]],
    ['sink it to GitHub', [{ find: 'sink', replace: 'sync' }]],
    ['', [{ find: 'a', replace: 'b' }]],
    ['a b', [{ find: '  a  ', replace: '  a  ' }, { find: '', replace: 'x' }]],
    ['Sink it', [{ find: 'sink', replace: 'sync' }]],
    ['ssss', [{ find: 'ss', replace: 'st' }]],
    ['the type script build', [{ find: 'type script', replace: 'TypeScript' }]],
    ['we use doc her', [{ find: 'doc her', replace: 'docker' }]],
    ['cost 5 dollars', [{ find: '5', replace: '6' }]],
    ['a b c d e f g', [{ find: 'a', replace: 'aa' }, { find: 'b', replace: 'bb' }, { find: 'c', replace: 'cc' }, { find: 'd', replace: 'dd' }]],
];

const whisperOutputs = [
    '[00:00:00.000 --> 00:00:02.000]  Hello world.\n[00:00:02.000 --> 00:00:04.000]  How are you?',
    ' [BLANK_AUDIO]\n',
    '(upbeat music) Hello there. [Music]',
    'Call fn(a) and [see notes] here',
    '*laughs* that is funny *really*',
    '(water spraying) Okay, done. (door closing)',
    '♪ La la la ♪',
    '- [Music]',
    '(music).',
    'Hello (soft upbeat music playing) world',
    '[ Silence ]',
    'array[0] works',
    '(clears throat) So anyway',
    'Text with\r\nwindows lines\r\n',
    '[]  () ** text',
    '  ',
    '(Applause) Thanks [inaudible], see you.',
    '(typing) hello (typing)!',
    '[keyboard clicking] test [mouse clicking].',
    'end (phone ringing)',
    'word(s) and (s)',
];

const languages = [['tiny.en', undefined], ['base.en', 'de'], ['small', undefined], ['small', '  de '], ['medium', ''], ['large-v3', '   ']];

const longPrompt = Array.from({ length: 400 }, (_, i) => `word${i}`).join(' ');
const voicePrompts = [
    [' a \n b ', undefined], ['   ', undefined], [undefined, undefined], [longPrompt, undefined], [longPrompt, 50],
    ['x'.repeat(1200), undefined], ['abc def ghi', 5], ['abcdefgh ij', 4], ['ab cdefghijk', 9],
    ['a'.repeat(60) + ' tail end', 20], ['😀😀😀 abc', 4], ['\u00a0x\ufeff y\u2028', undefined],
];

const wavs = [
    Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(40)]),
    Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(33)]),
    Buffer.alloc(64, 1),
    Buffer.alloc(0),
];

const foundryOutputs = [
    '🟢 Model management service is running on http://127.0.0.1:5273/openai/status',
    'Service at http://localhost:60311/ is up',
    'Remote https://example.com:443/x then http://[::1]:8080/path',
    'nothing here',
    'http://LOCALHOST:80/x',
    'https://127.0.0.1:443/',
    '"http://127.0.0.1:1234"',
    'http://user:pw@127.0.0.1:99/',
    'http://127.0.0.1:99999/ http://localhost:5/',
];
const foundryModels = [
    [['openai-whisper-tiny-generic-cpu:1', 'phi-4'], 'whisper-tiny'],
    [['Whisper-Tiny'], 'whisper-tiny'],
    [['phi-4', 'openai-whisper-base'], 'whisper-large'],
    [['phi-4'], 'whisper-tiny'],
    [[], 'x'],
];

function storeScenario() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-voice-golden-'));
    try {
        const file = path.join(dir, 'voice', 'dictation-fixes.json');
        let now = 1_700_000_000_000;
        const store = new fixes.DictationFixStore(file, () => now);
        const steps = [];
        const records = [
            ['open the cock app', 'open the CoC app'],
            ['nothing changed', 'nothing changed'],
            ['the cock server', 'the CoC server'],
            ['push to get hub now', 'push to GitHub now'],
            ['the Cock server', 'the CoC server'],
            ['use type script', 'use TypeScript'],
            ['push to get hub now', 'push to GitHub now'],
        ];
        for (const [dictated, sent] of records) {
            now += 1000;
            const found = store.record(dictated, sent);
            steps.push({ dictated, sent, now, found, active: store.active() });
        }
        return { steps, file: fs.readFileSync(file, 'utf8'), reloaded: new fixes.DictationFixStore(file).active() };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

const golden = {
    commit: COMMIT,
    isCodeLikeTerm: words.map(word => ({ word, out: fixes.isCodeLikeTerm(word) })),
    extractDictationTerms: [
        ...contexts.map(context => ({ context, max: null, out: fixes.extractDictationTerms(context) })),
        { context: contexts[2], max: 10, out: fixes.extractDictationTerms(contexts[2], 10) },
        { context: contexts[0], max: 2, out: fixes.extractDictationTerms(contexts[0], 2) },
    ],
    phoneticKey: phonetic.map(text => ({ text, out: fixes.phoneticKey(text) })),
    applyDictationFixes: applyCases.map(([text, input]) => ({ text, terms: input.terms ?? [], fixes: input.fixes ?? [], out: fixes.applyDictationFixes(text, input) })),
    diffDictationFixes: diffCases.map(([dictated, sent]) => ({ dictated, sent, out: fixes.diffDictationFixes(dictated, sent) })),
    whisperPromptWithTerms: prompts.map(([prompt, terms]) => ({ prompt: prompt ?? null, terms, out: fixes.whisperPromptWithTerms(terms, prompt) ?? null })),
    store: storeScenario(),
    buildDictationFixPrompt: [
        { text: 'sink the repo', context: 'x'.repeat(3000) + ' latest message  ', terms: ['CoC'] },
        { text: 'hi', context: null, terms: [] },
        { text: 'a\nb', context: '  chat\n', terms: ['A', 'B'] },
    ].map(c => ({ ...c, out: ai.buildDictationFixPrompt(c.text, { context: c.context ?? undefined, terms: c.terms }) })),
    parseDictationEdits: replies.map(reply => ({ reply, out: ai.parseDictationEdits(reply).map(e => ({ find: e.find, replace: e.replace })) })),
    soundsAlike: sounds.map(([heard, meant]) => ({ heard, meant, out: ai.soundsAlike(heard, meant) })),
    applyDictationEdits: editCases.map(([text, edits]) => ({ text, edits, out: ai.applyDictationEdits(text, edits) })),
    cleanWhisperOutput: whisperOutputs.map(text => ({ text, out: whisper.cleanWhisperOutput(text) })),
    whisperLanguage: languages.map(([model, language]) => ({ model, language: language ?? null, out: whisper.whisperLanguage(model, language) })),
    models: whisper.WHISPER_MODEL_INFO,
    trimVoicePrompt: voicePrompts.map(([prompt, max]) => ({ prompt: prompt ?? null, max: max ?? null, out: ops.trimVoicePrompt(prompt, max) ?? null })),
    isWav: wavs.map(buf => ({ hex: buf.toString('hex'), out: ops.isWav(buf) })),
    parseFoundryEndpoint: foundryOutputs.map(output => ({ output, out: foundry.parseFoundryEndpoint(output) ?? null })),
    pickFoundryWhisperModel: foundryModels.map(([ids, preferred]) => ({ ids, preferred, out: foundry.pickFoundryWhisperModel(ids, preferred) ?? null })),
    whisperInstaller: ['win32', 'darwin', 'linux', 'freebsd'].map(platform => ({ platform, out: install.whisperInstaller(platform) })),
};

fs.writeFileSync(out, JSON.stringify(golden, null, 2) + '\n');
console.log(`wrote ${out}`);
