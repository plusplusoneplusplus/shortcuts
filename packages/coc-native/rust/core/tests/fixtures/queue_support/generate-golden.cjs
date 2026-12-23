#!/usr/bin/env node
// Records what coc's pre-port queue helpers answered, as golden.json:
// `server/queue/implement-plan-pr-submit` (the PR-submit prompt, the
// PR_SUBMIT_RESULT parser and the plan reference), `queue-ops`'
// resolveTaskPrompt and `image-blob-store`'s loadImages.
//
// File reads are recorded as scenarios: each one writes its files under a
// fresh temp dir, and the dir becomes `<dir>` in every recorded string (paths
// in payloads use `<dir>/<name>` and every replay substitutes its own dir
// verbatim, so a Windows replay reads `C:\...\tmp/<name>`).
//
// Run against an esbuild bundle of the pre-port sources:
//   esbuild entry.ts --bundle --platform=node --format=cjs --packages=external --outfile=pre-port.cjs
// where entry.ts re-exports implement-plan-pr-submit, ImageBlobStore and
// queue-ops' resolveTaskPrompt; then
//   NODE_PATH=<repo>/node_modules node generate-golden.cjs pre-port.cjs
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const bundle = process.argv[2];
if (!bundle) throw new Error('usage: generate-golden.cjs <pre-port bundle>');
const ts = require(path.resolve(bundle));

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = '0123456789abcdef0123456789abcdef01234567';

const promptInputs = [
    { baselineSha: SHA_A, endSha: SHA_B, commitShas: [SHA_C], planReference: 'Read the implementation plan at: /repo/plan.md' },
    { baselineSha: SHA_A, endSha: SHA_B, commitShas: [SHA_C, SHA_B], planReference: 'Original plan instruction:\nDo it\r\nnow' },
    { baselineSha: SHA_A, endSha: SHA_A, commitShas: [], planReference: '' },
    { baselineSha: 'x', endSha: 'y', commitShas: ['', ' z '], planReference: 'Read the implementation plan at: C:\\repo\\plans\\plan é 😀.md' },
];

const fenced = body => `PR_SUBMIT_RESULT\n\`\`\`json\n${body}\n\`\`\``;
const responses = [
    '',
    'no marker here {"status":"submitted"}',
    'PR_SUBMIT_RESULT',
    'PR_SUBMIT_RESULT nothing',
    fenced('{"status":"submitted","prUrl":"https://example.test/pr/1","prNumber":1,"commitShas":["abc"]}'),
    fenced('{"status":"submitted","prUrl":"  https://example.test/pr/2  ","prNumber":2.5}'),
    fenced('{"status":"submitted","prUrl":"   "}'),
    fenced('{"status":"submitted"}'),
    fenced('{"status":"failed"}'),
    fenced('{"status":"failed","error":"  conflict  ","prUrl":"https://example.test/x"}'),
    fenced('{"status":"failed","error":""}'),
    fenced('{"status":"weird"}'),
    fenced('{}'),
    fenced('[1,2]'),
    fenced('null'),
    fenced('"text"'),
    fenced('{"status":"submitted",'),
    fenced('{"status":"submitted","prUrl":"u","commitShas":["a"," ","",3,"b"]}'),
    fenced('{"status":"submitted","prUrl":"u","commitShas":[]}'),
    fenced('{"status":"submitted","prUrl":"u","commitShas":"abc"}'),
    fenced('{"status":"submitted","prUrl":"u","prNumber":"7"}'),
    fenced('{"status":"submitted","prUrl":"u","prNumber":1e2}'),
    fenced('{"status":"submitted","prUrl":"u","prNumber":-0}'),
    fenced('{"status":"submitted","prUrl":"u","prNumber":12.0}'),
    fenced('{"status":"submitted","prUrl":"u","prNumber":1e400}'),
    fenced('{"status":"submitted","prUrl":"u","status":"failed"}'),
    'PR_SUBMIT_RESULT\r\n```json\r\n{"status":"submitted","prUrl":"crlf"}\r\n```',
    'PR_SUBMIT_RESULT\r```json\r{"status":"failed","error":"cr"}\r```',
    'PR_SUBMIT_RESULT {"status":"submitted","prUrl":"bare"} trailing',
    'PR_SUBMIT_RESULT {"status":"submitted","prUrl":"nested","x":{"y":{}}} } }',
    'PR_SUBMIT_RESULT {"status":"submitted","prUrl":"unclosed"',
    'PR_SUBMIT_RESULT {"status":"submitted","prUrl":"brace in } string"}',
    'PR_SUBMIT_RESULT {"status":"failed","error":"brace { in string"}',
    'PR_SUBMIT_RESULT { not json }',
    'first PR_SUBMIT_RESULT {"status":"failed","error":"first"}\nPR_SUBMIT_RESULT {"status":"submitted","prUrl":"second"}',
    'PR_SUBMIT_RESULT\n```json   \n{"status":"submitted","prUrl":"spaced fence"}\n```',
    'PR_SUBMIT_RESULT\n```json\n\n  {"status":"submitted","prUrl":"blank first"}  \n\n```',
    'PR_SUBMIT_RESULT\n```json{"status":"submitted","prUrl":"no newline"}\n```',
    'PR_SUBMIT_RESULT\n```json\n{"status":"submitted","prUrl":"two"}\n```\n```json\n{"status":"failed"}\n```',
    'PR_SUBMIT_RESULT\n```json\n{"status":"submitted","prUrl":"😀 é"}\n```',
    'PR_SUBMIT_RESULT\n```json\n{"status":"submitted","prUrl":"\\u00e9\\ud83d\\ude00"}\n```',
    'PR_SUBMIT_RESULT\n```json\n{"status":"submitted","prUrl":"\u00a0\ufeffwide\u3000"}\n```',
    '😀 PR_SUBMIT_RESULT {"status":"submitted","prUrl":"after emoji"}',
    'PR_SUBMIT_RESULT\n```json\n{"status": "submitted", "prUrl": 5}\n```',
    'PR_SUBMIT_RESULT\n```json\n{"status": "failed", "error": 5}\n```',
    'PR_SUBMIT_RESULT\n```json\n{"status":"submitted","prUrl":"u","__proto__":{"x":1}}\n```',
];

const referencePayloads = [
    {},
    { prompt: 'Implement the plan' },
    { prompt: '  \n padded \t ' },
    { prompt: '   ' },
    { prompt: 5 },
    { context: { files: ['/repo/plan.md', 'other.md'] }, prompt: 'ignored' },
    { context: { files: ['C:\\repo\\plan.md'] } },
    { context: { files: [5, '/later.md'] }, prompt: 'fallback' },
    { context: { files: [] }, prompt: 'empty files' },
    { context: { files: 'not-array' }, prompt: 'p' },
    { context: [{ files: ['/x'] }], prompt: 'array context' },
    { context: null, prompt: 'null context' },
    { context: 'str', prompt: '' },
    { context: { files: [''] } },
];

const sample = 'data:image/png;base64,iVBORw0KGgo=';
const imageFiles = [
    JSON.stringify([sample, sample]),
    '[]',
    '[1, null, {"a":1}, "x"]',
    '{"images":["x"]}',
    '"text"',
    'null',
    'not json',
    '',
    '\ufeff["bom"]',
    '  ["spaced"]  \n',
    '["é😀"]',
];

function withDir(fn) {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'queue-support-golden-')));
    try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
async function withDirAsync(fn) {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'queue-support-golden-')));
    try { return await fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
function scrub(value, dir) {
    return JSON.parse(JSON.stringify(value).split(JSON.stringify(dir).slice(1, -1)).join('<dir>'));
}
function substitute(value, dir) {
    if (typeof value === 'string') return value.split('<dir>').join(dir);
    if (Array.isArray(value)) return value.map(item => substitute(item, dir));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, dir)]));
    return value;
}

const promptScenarios = [
    { files: {}, task: { type: 'chat', payload: {} } },
    { files: {}, task: { type: 'chat' } },
    { files: { 'plan.md': '# Plan\nstep 1\n' }, task: { type: 'chat', payload: { planFilePath: '<dir>/plan.md', prompt: 'do it' } } },
    { files: { 'plan.md': 'from context' }, task: { type: 'run-workflow', payload: { context: { files: ['<dir>/plan.md'] }, promptContent: 'content wins', prompt: 'loses' } } },
    { files: {}, task: { type: 'chat', payload: { planFilePath: '<dir>/missing.md', additionalContext: 'extra', promptTemplate: 'tmpl' } } },
    { files: { 'empty.md': '' }, task: { type: 'chat', payload: { planFilePath: '<dir>/empty.md' } } },
    { files: { 'p.txt': 'prompt file' }, task: { type: 'chat', payload: { promptFilePath: '<dir>/p.txt', prompt: 'p' } } },
    { files: { 'p.txt': 'x' }, task: { type: 'chat', payload: { promptFilePath: '<dir>/sub', planFilePath: '<dir>/sub' } }, dirs: ['sub'] },
    { files: { 'plan.md': 'ctx' }, task: { type: 'chat', payload: { planFilePath: null, context: { files: ['<dir>/plan.md'] } } } },
    { files: {}, task: { type: 'chat', payload: { planFilePath: '', context: { files: ['<dir>/x'] }, prompt: '' } } },
    { files: {}, task: { type: 'chat', payload: { context: { files: [3] }, additionalContext: { a: 1 }, promptContent: ['a', null, 2], prompt: 0, promptTemplate: 't' } } },
    { files: {}, task: { type: 'chat', payload: { additionalContext: true, promptContent: '', prompt: false, promptTemplate: 7.5 } } },
    { files: { 'bom.md': '\ufeffbom plan é 😀\r\nline' }, task: { type: 'chat', payload: { planFilePath: '<dir>/bom.md' } } },
    { files: { 'bad.md': Buffer.from([0x61, 0xff, 0xfe, 0x62, 0xc3]) }, task: { type: 'chat', payload: { planFilePath: '<dir>/bad.md' } } },
    { files: {}, task: { type: 'chat', payload: { promptFilePath: '', prompt: 'x' } } },
];

const golden = {
    buildPrompt: promptInputs.map(input => ({ input, output: ts.buildImplementPlanPrSubmitPrompt(input) })),
    parseResult: responses.map(response => ({ response, output: ts.parseImplementPlanPrSubmitResult(response) })),
    planReference: referencePayloads.map(payload => ({ payload, output: ts.getImplementPlanReference({ payload }) })),
    resolveTaskPrompt: promptScenarios.map((scenario, index) => withDir(dir => {
        for (const sub of scenario.dirs ?? []) fs.mkdirSync(path.join(dir, sub));
        for (const [name, content] of Object.entries(scenario.files)) fs.writeFileSync(path.join(dir, name), content);
        const task = substitute(scenario.task, dir);
        const output = scrub(ts.resolveTaskPrompt(`task-${index}`, task), dir);
        return {
            files: Object.fromEntries(Object.entries(scenario.files).map(([k, v]) => [k, Buffer.from(v).toString('base64')])),
            dirs: scenario.dirs ?? [],
            taskId: `task-${index}`,
            task: scenario.task,
            output,
        };
    })),
    loadImages: [],
};

(async () => {
    for (const content of imageFiles) {
        const output = await withDirAsync(async dir => {
            const file = path.join(dir, 'x.images.json');
            fs.writeFileSync(file, content);
            return ts.ImageBlobStore.loadImages(file);
        });
        golden.loadImages.push({ content: Buffer.from(content).toString('base64'), output });
    }
    golden.loadImages.push({ content: null, output: await ts.ImageBlobStore.loadImages(path.join(os.tmpdir(), 'queue-support-no-such-file.json')) });
    golden.loadImages.push({ content: 'dir', output: await withDirAsync(dir => ts.ImageBlobStore.loadImages(dir)) });
    fs.writeFileSync(path.join(__dirname, 'golden.json'), JSON.stringify(golden, null, 2) + '\n');
})();
