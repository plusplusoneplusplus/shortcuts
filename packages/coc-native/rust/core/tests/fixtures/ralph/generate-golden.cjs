#!/usr/bin/env node
// Records what the pre-port TypeScript Ralph logic (coc
// `server/ralph/portable` and `server/ralph/synthesis-prompt`) answered for
// the cases in this file, as golden.json. Run with the pre-port coc build:
//   node generate-golden.cjs <path to packages/coc/dist/server/ralph>
// Results are `JSON.stringify` text with keys in order; a key set to
// `undefined` is written as {"$undefined":true}. `jsonErrors` maps each
// malformed JSON text to the engine's `JSON.parse` message.
'use strict';
const fs = require('fs');
const path = require('path');

const dist = process.argv[2];
if (!dist) throw new Error('usage: generate-golden.cjs <coc dist server/ralph dir>');

const jsonErrors = {};
const realParse = JSON.parse;
JSON.parse = function parse(text, reviver) {
    try {
        return realParse.call(JSON, text, reviver);
    } catch (err) {
        if (typeof text === 'string') jsonErrors[text] = err.message;
        throw err;
    }
};

// The portable code imports only RALPH_INSTRUCTIONS_BLOCK_TAG from
// coc-native; serve it from the generated constants so the generator does not
// need the native addon or SDK packages.
const nativeEntry = require.resolve('@plusplusoneplusplus/coc-native', { paths: [dist] });
const chatTypes = require(path.join(path.dirname(nativeEntry), 'generated-chat-types.js'));
require.cache[nativeEntry] = { id: nativeEntry, filename: nativeEntry, loaded: true, exports: chatTypes };

const portable = require(path.resolve(dist, 'portable/index.js'));
const synthesis = require(path.resolve(dist, 'synthesis-prompt.js'));
const repair = require(path.resolve(dist, 'portable/final-check-repair-prompt.js'));

const UNDEF = { $undefined: true };
const render = (value) => JSON.stringify(value, (_k, v) => (v === undefined ? UNDEF : v));

const cases = [];
function record(fn, input, call) {
    const output = render(call());
    // A UTF-16 cut that leaves a lone surrogate: Rust strings cannot hold it,
    // so the port drops the half pair. Replays expect the output without it.
    const loneSurrogate = /\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])/.test(output);
    cases.push({ fn, input, output, ...(loneSurrogate ? { divergence: 'lone-surrogate' } : {}) });
}

// ---------------------------------------------------------------- inputs
const fence = (body) => '```json\n' + body + '\n```';
const question = (over = {}) => ({ question: 'Which DB?', type: 'select', options: [{ value: 'pg', label: 'Postgres', description: 'SQL' }, { value: 'my', label: 'MySQL' }], recommendation: 'pg', ...over });
const batch = (over = {}) => ({ context: 'Need a database choice', questions: [question()], ...over });
const needsInputResponses = [
    'no token here',
    'RALPH_NEEDS_INPUT',
    'XRALPH_NEEDS_INPUT ' + fence(JSON.stringify(batch())),
    'RALPH_NEEDS_INPUT_X ' + fence(JSON.stringify(batch())),
    'Journal\nRALPH_PROGRESS:\nDid work\nRALPH_NEEDS_INPUT\n' + fence(JSON.stringify(batch(), null, 2)),
    'RALPH_NEEDS_INPUT\r\n' + JSON.stringify(batch()) + '\r\n',
    'RALPH_NEEDS_INPUT ' + fence('{ "context": "x", "questions": [ }'),
    'RALPH_NEEDS_INPUT {"context": "x", "questions": [1,]}',
    'RALPH_NEEDS_INPUT {"context": "x" "questions": []}',
    'RALPH_NEEDS_INPUT {"context": "x", \'questions\': []}',
    'RALPH_NEEDS_INPUT {"context": "unterminated}',
    'RALPH_NEEDS_INPUT ' + fence('[1, 2]'),
    'RALPH_NEEDS_INPUT ' + fence('"just a string"'),
    'RALPH_NEEDS_INPUT ' + fence('\n  \n'),
    'RALPH_NEEDS_INPUT ' + fence(JSON.stringify(batch({ context: '   ' }))),
    'RALPH_NEEDS_INPUT ' + fence(JSON.stringify(batch({ questions: [] }))),
    'RALPH_NEEDS_INPUT ' + fence(JSON.stringify(batch({ questions: 'nope' }))),
    'RALPH_NEEDS_INPUT ' + fence(JSON.stringify(batch({ questions: Array.from({ length: 6 }, () => question()) }))),
    'RALPH_NEEDS_INPUT ' + fence(JSON.stringify(batch({ questions: [question(), 7] }))),
    'RALPH_NEEDS_INPUT ' + fence(JSON.stringify(batch({ questions: [question({ question: ' ' })] }))),
    'RALPH_NEEDS_INPUT ' + fence(JSON.stringify(batch({ questions: [question({ type: 'radio' })] }))),
    'RALPH_NEEDS_INPUT ' + fence(JSON.stringify(batch({ questions: [question({ options: null })] }))),
    'RALPH_NEEDS_INPUT ' + fence(JSON.stringify(batch({ questions: [question({ options: [{ value: 1, label: 'x' }] })] }))),
    'RALPH_NEEDS_INPUT ' + fence(JSON.stringify(batch({ questions: [question({ options: [] })] }))),
    'RALPH_NEEDS_INPUT ' + fence(JSON.stringify(batch({ questions: [question({ type: 'multi-select', options: undefined })] }))),
    'RALPH_NEEDS_INPUT ' + fence(JSON.stringify(batch({ questions: [question({ type: 'text', options: undefined, recommendation: '  ' })] }))),
    'RALPH_NEEDS_INPUT ' + fence(JSON.stringify(batch({ questions: [question({ recommendation: [] })] }))),
    'RALPH_NEEDS_INPUT ' + fence(JSON.stringify(batch({ questions: [question({ recommendation: ['a', 2] })] }))),
    'RALPH_NEEDS_INPUT ' + fence(JSON.stringify(batch({ questions: [question({ defaultValue: null })] }))),
    'RALPH_NEEDS_INPUT ' + fence(JSON.stringify(batch({ questions: [question({ type: 'multi-select', defaultValue: ['pg', 'my'], recommendation: ['pg'] })] }))),
    'RALPH_NEEDS_INPUT ' + fence(JSON.stringify(batch({ questions: [question({ type: 'yes-no', options: undefined, defaultValue: 'yes', recommendation: ' yes ' }), { recommendation: 'ok', question: 'Go?', type: 'confirm', extra: 1 }] }))),
    'RALPH_NEEDS_INPUT ' + fence(JSON.stringify(batch())) + '\n' + fence(JSON.stringify(batch())),
    'RALPH_NEEDS_INPUT ' + fence(JSON.stringify(batch())) + '\nand also ' + JSON.stringify(batch()),
    'RALPH_NEEDS_INPUT ' + fence(JSON.stringify(batch())) + '\n' + fence('{"not": "a batch"}') + ' {broken {"questions": []}',
    'RALPH_NEEDS_INPUT ' + JSON.stringify(batch({ context: 'ünïcödé 😀 context' })) + ' trailing {"questions": [1]}',
    'RALPH_NEEDS_INPUT ' + fence(JSON.stringify(batch({ context: 'x'.repeat(20001) }))),
    'RALPH_NEEDS_INPUT ' + fence(JSON.stringify(batch({ context: '😀'.repeat(9990) }))),
    'RALPH_NEEDS_INPUT ' + fence(JSON.stringify(batch({ context: 'é'.repeat(19900) }))),
    'RALPH_NEEDS_INPUT ' + fence('{"context": "dup", "context": "last", "questions": [{"question": "q", "type": "text", "recommendation": "r"}]}'),
    'RALPH_NEEDS_INPUT ' + fence('{"context": "\\u00e9\\n\\t", "questions": [{"question": "q\\"", "type": "text", "recommendation": "r", "defaultValue": "1e3"}]}'),
    'RALPH_NEEDS_INPUT {"context":"c","questions":[{"question":"q","type":"text","recommendation":"r"}]} RALPH_NEXT',
];

// The rejection cases coc's needs-input tests use (their error texts live here).
{
    const q = { question: 'Which storage backend should the cache use?', type: 'select', options: [{ value: 'sqlite', label: 'SQLite' }, { value: 'fs', label: 'Files', description: 'One JSON file per entry' }], defaultValue: 'sqlite', recommendation: 'sqlite' };
    const block = (payload) => `I hit a blocker.\n\nRALPH_NEEDS_INPUT\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\`\n`;
    needsInputResponses.push(
        'RALPH_NEEDS_INPUTS {"context":"x"}', 'RALPH_NEEDS_INPUT\nplease help', 'RALPH_NEEDS_INPUT\n```json\n{"context": \n```',
        block({ questions: [q] }), block({ context: 'c', questions: [{ ...q, question: '' }] }),
        block({ context: 'c', questions: [{ question: 'Q', type: 'select', recommendation: 'a' }] }),
        block({ context: 'c', questions: [{ ...q, options: [{ value: 'a' }] }] }),
        block({ context: 'c', questions: [{ question: 'Q', type: 'text' }] }),
        block({ context: 'c', questions: [{ ...q, defaultValue: 3 }] }),
        block({ context: 'x'.repeat(20000), questions: [q] }),
        `RALPH_NEEDS_INPUT\n${JSON.stringify({ context: 'c', questions: [q] })}\n${JSON.stringify({ context: 'c', questions: [q] })}`,
        `${block({ context: 'c', questions: [q] })}\n\`\`\`json\n{"note":1}\n\`\`\`\n`,
    );
}

const signalResponses = [
    '', 'RALPH_NEXT', 'RALPH_COMPLETE', 'RALPH_NEXT RALPH_COMPLETE', 'RALPH_COMPLETERALPH_NEXT', 'RALPH_NEXTRALPH_FOO',
    'XRALPH_NEXT', 'RALPH_NEXT_', 'é RALPH_NEXT.', 'RALPH_NEEDS_INPUT', 'done.\nRALPH_PROGRESS:\n  Did A\n  Remaining: none\nRALPH_NEXT\n',
    'RALPH_PROGRESS:Inline body RALPH_COMPLETE trailing', 'RALPH_PROGRESS:\r\nCRLF body\r\nRALPH_NEXT', 'RALPH_PROGRESS:\nno signal here',
    'RALPH_PROGRESS:\nmentions XRALPH_NEXT then RALPH_NEEDS_INPUT ok', 'RALPH_PROGRESS: \u00a0\nbody with nbsp\u00a0\nRALPH_NEXT',
    'text\rRALPH_PROGRESS:\rold mac\rRALPH_COMPLETE',
];

const remainingTexts = [
    'Remaining: none', 'Remaining: Manual verification only.', 'Remaining: manual QA and fix failing tests',
    'Done: stuff\nRemaining:\n- human sign-off on the demo\nNext: wait', 'Remaining: requires user approval; implementation is complete',
    'Remaining: unavailable credentials for the staging service', 'Remaining: “Final check only”',
    'Remaining: only the final validation remains', 'remaining: Product review pending, nothing to implement',
    'Notes: x\nRemaining: implement the parser', 'Remaining: N/A', 'Remaining:   All done!!', 'no labels at all',
    'Remaining: run tests then manual review', 'Remaining: Final validation pending', 'Remaining: final-check and last verification',
    'Remaining: no autonomous work remains; manual demo for stakeholders',
];

const sectionSets = [
    [],
    [{ iteration: 1, signal: 'RALPH_NEXT', body: 'Remaining: final validation' }, { iteration: 2, signal: 'RALPH_NEXT', body: 'Remaining: final-check' }],
    [{ iteration: 1, signal: 'RALPH_NEXT', body: 'Remaining: final validation' }, { iteration: 2, signal: 'RALPH_COMPLETE', body: 'Remaining: final-check' }],
    [{ iteration: 1, signal: 'RALPH_NEXT', body: 'Remaining: final validation' }, { iteration: 2, signal: 'RALPH_NEXT', body: 'Remaining: final validation, fix lint' }],
    [{ iteration: 3, signal: 'RALPH_COMPLETE', body: 'b' }, { iteration: 3, signal: 'NONE', body: 'b' }],
    [{ iteration: 3, signal: 'RALPH_NEXT', body: 'b' }, { iteration: 3, signal: 'RALPH_COMPLETE', body: 'b' }],
    [{ iteration: 3, signal: 'RALPH_NEEDS_INPUT', body: 'b' }],
    [{ iteration: 2, signal: 'RALPH_COMPLETE', body: 'b' }],
];

// ---------------------------------------------------------------- cases
for (const text of signalResponses) record('parseRalphSignal', { text }, () => portable.parseRalphSignal(text));
for (const text of needsInputResponses) record('parseRalphNeedsInput', { text }, () => portable.parseRalphNeedsInput(text));
for (const progress of remainingTexts) {
    record('classifyRalphProgressStagnation', { progress }, () => portable.classifyRalphProgressStagnation(progress));
}
for (const recentSections of sectionSets) {
    for (const progress of ['Remaining: final validation', 'Remaining: manual verification only']) {
        record('classifyRalphProgressStagnation', { progress, recentSections }, () => portable.classifyRalphProgressStagnation({ progress, recentSections }));
    }
}

for (const [iteration, signal, timestamp, body] of [
    [1, 'RALPH_NEXT', '2026-01-01T00:00:00.000Z', 'Did it'], [12, 'NONE', 't', undefined], [3, 'RALPH_COMPLETE', 't', '\n\n  body\n\n'],
    [2.5, 'RALPH_NEEDS_INPUT', 't', 'x'],
]) {
    record('formatProgressSection', { iteration, signal, timestamp, body }, () => portable.formatProgressSection({ iteration, signal, timestamp, body }));
}
const journals = [
    '', '# Ralph Session: s\nGoal: g\n\n## Iteration 1 — RALPH_NEXT — 2026-01-01T00:00:00.000Z\nDid A\n\n## Iteration 2 - RALPH_COMPLETE - t2  \nDid B\n',
    '## Iteration 1 — NONE — t\r\nbody\r\n---\r\n## Loop 2 — t\r\n## Iteration 2 — BOGUS — t\nx\n##  Iteration   99999999999999999999 — RALPH_NEEDS_INPUT — t \n  tail  ',
    '## Iteration 3 — RALPH_NEXT — t extra\n## Iteration 4 — RALPH_NEXT —\n## Human input — t\nAsked by: iteration 3\n',
];
for (const md of journals) record('parseProgressSections', { md }, () => portable.parseProgressSections(md));

const humanInputs = [
    { iteration: 3, answeredAt: '2026-02-01T00:00:00.000Z', answers: [{ question: 'Which DB?', answer: 'pg' }, { question: 'Flags?', answer: ['a', 'b'] }], note: '  ship it  ' },
    { iteration: 1, answeredAt: 't', answers: [{ question: 'Q', answer: '   ' }, { question: 'Q2', answer: [] }], note: '   ' },
    { iteration: 2, answeredAt: 't', answers: [] },
];
for (const input of humanInputs) {
    record('formatHumanAnswersBlock', { input }, () => portable.formatHumanAnswersBlock(input));
    for (const request of [undefined, { context: '  why  ', questions: [] }, { context: '   ', questions: [] }]) {
        record('formatHumanInputSection', { input, request }, () => portable.formatHumanInputSection(input, request));
    }
}

const iterationPromptInputs = [
    {}, { originalGoal: '  Build it  ' }, { progressPath: '/data/p.md' }, { progressPath: '/data/p.md', contextPath: '/data/c.md', currentIteration: 3, maxIterations: 9 },
    { contextPath: '/data/c.md' }, { currentIteration: 4 }, { maxIterations: 7, originalGoal: '' }, { progressPath: '', contextPath: '', currentIteration: 0 },
    { originalGoal: 'Goal', humanInput: humanInputs[0], currentIteration: 2, maxIterations: 2 },
];
for (const input of iterationPromptInputs) record('buildRalphIterationPrompt', input, () => portable.buildRalphIterationPrompt(input));

for (const originalGoal of ['Implement X', '  /plans/goal.md  ', '']) {
    const input = { originalGoal, progressPath: '/p/progress.md', sessionId: 's1', workspaceId: 'ws', loopIndex: 2, sourceIteration: 7 };
    record('buildFinalCheckPrompt', input, () => portable.buildFinalCheckPrompt(input));
}
for (const parseError of [undefined, '', 'Malformed JSON: x']) {
    record('buildFinalCheckRepairPrompt', { parseError }, () => repair.buildFinalCheckRepairPrompt(parseError));
}

const fc = (obj) => 'RALPH_FINAL_CHECK_RESULT\n' + fence(JSON.stringify(obj, null, 2));
const gap = (over = {}) => ({ id: 'GAP-01', title: 'Missing test', evidence: 'No test for X', recommendedAction: 'Add a test', validation: 'npm test', ...over });
const finalCheckResponses = [
    'nothing', 'RALPH_FINAL_CHECK_RESULT but no json', 'RALPH_FINAL_CHECK_RESULT\n```json\n{"marker": "RALPH_FINAL_CHECK_RESULT", "hasGaps": tru}\n```',
    fc({ marker: 'RALPH_FINAL_CHECK_RESULT', hasGaps: false, summary: 'All good', gaps: [] }),
    fc({ marker: 'RALPH_FINAL_CHECK_RESULT', hasGaps: true, summary: 'Gaps', gaps: [gap(), gap({ id: 3, title: null, validation: 5 }), 'junk', null], gapFixGoal: '  Fix them  ' }),
    fc({ marker: 'RALPH_FINAL_CHECK_RESULT', hasGaps: true, summary: 'Gaps', gaps: [gap(), gap({ validation: '' })] }),
    fc({ marker: 'RALPH_FINAL_CHECK_RESULT', hasGaps: true, gaps: [] }),
    fc({ marker: 'RALPH_FINAL_CHECK_RESULT', hasGaps: false, summary: 's', gaps: [gap()] }),
    fc({ marker: 'RALPH_FINAL_CHECK_RESULT', hasGaps: 'yes' }),
    fc({ marker: 'OTHER', hasGaps: false }),
    fc([1]),
    'Review notes\n' + fence('{"x": 1}') + '\n' + fence(JSON.stringify({ marker: 'RALPH_FINAL_CHECK_RESULT', hasGaps: false, summary: 'from fence', gaps: [] })),
    'RALPH_FINAL_CHECK_RESULT {"marker":"RALPH_FINAL_CHECK_RESULT","hasGaps":false,"summary":"bare","gaps":"no"}',
    'RALPH_FINAL_CHECK_RESULT {"marker":"RALPH_FINAL_CHECK_RESULT","hasGaps":false,"summary":"bare",}',
    'RALPH_FINAL_CHECK_RESULT\r\n```json\r\n{"marker":"RALPH_FINAL_CHECK_RESULT","hasGaps":true,"summary":"crlf","gaps":[{"title":"t"}],"gapFixGoal":"   "}\r\n```',
    'RALPH_FINAL_CHECK_RESULT {"marker": 1}',
];
for (const text of finalCheckResponses) record('parseFinalCheckResult', { text }, () => portable.parseFinalCheckResult(text));

const submitInputs = [
    { originalGoal: 'Goal', progressPath: '/p', sessionId: 's', submitIndex: 1, sessionStartedAt: 't0' },
    { originalGoal: '/goal.md', progressPath: '/p', sessionId: 's', submitIndex: 2, sessionStartedAt: 't0', sessionCompletedAt: 't1' },
    { originalGoal: 'Goal', progressPath: '/p', sessionId: 's', submitIndex: 1, sessionStartedAt: 't0', baselineSha: 'aaa' },
    { originalGoal: 'Goal', progressPath: '/p', sessionId: 's', submitIndex: 1, sessionStartedAt: 't0', baselineSha: 'aaa', excludeShas: ['b1', '  ', 'b2 '] },
    { originalGoal: 'Goal', progressPath: '/p', sessionId: 's', submitIndex: 3, sessionStartedAt: 't0', baselineSha: 'aaa', endSha: 'zzz' },
    { originalGoal: 'Goal', progressPath: '/p', sessionId: 's', submitIndex: 3, sessionStartedAt: 't0', baselineSha: 'aaa', endSha: 'zzz', excludeShas: ['c1'] },
    { originalGoal: 'Goal', progressPath: '/p', sessionId: 's', submitIndex: 1, sessionStartedAt: 't0', baselineSha: '', endSha: 'zzz', sessionCompletedAt: '' },
];
for (const input of submitInputs) record('buildRalphSubmitPrompt', input, () => portable.buildRalphSubmitPrompt(input));

const sr = (obj) => 'RALPH_SUBMIT_RESULT\n' + fence(JSON.stringify(obj));
const submitResponses = [
    'none', 'RALPH_SUBMIT_RESULT', 'RALPH_SUBMIT_RESULT {"status": "submitted",}', sr([1]), sr({ status: 'ok' }),
    sr({ status: 'submitted', prUrl: '  https://example.test/pr/1  ', prNumber: 1, commitShas: ['a', ' ', 3, 'b'], error: '  ' }),
    sr({ status: 'failed', error: '  conflict at abc  ', prNumber: 'x', commitShas: [] }),
    sr({ status: 'submitted', prNumber: 12.5, prUrl: '' }),
    'RALPH_SUBMIT_RESULT\r\n{"status":"submitted","prNumber":1e3}',
];
for (const text of submitResponses) record('parseRalphSubmitResult', { text }, () => portable.parseRalphSubmitResult(text));

const progressBlock = (signal, remaining = 'implement more') => `RALPH_PROGRESS:\nDid stuff\nRemaining: ${remaining}\n${signal}`;
const iterationResponses = [
    progressBlock('RALPH_NEXT'), progressBlock('RALPH_COMPLETE', 'none'), progressBlock('', 'more'),
    progressBlock('RALPH_NEXT', 'manual verification only'), 'no progress at all',
    progressBlock('RALPH_NEEDS_INPUT') + '\n' + fence(JSON.stringify(batch())),
    progressBlock('RALPH_NEEDS_INPUT') + '\n' + fence('{"context": "x", "questions": [}'),
    progressBlock('RALPH_NEXT RALPH_NEEDS_INPUT') + '\n' + fence(JSON.stringify(batch())),
];
const iterationContexts = [
    { taskId: 't1', processId: 'p1' },
    { taskId: 't1', processId: 'p1', workspaceId: 'ws', sessionId: 'sess', originalGoal: 'Goal', currentIteration: 3, maxIterations: 5, iterationStartMs: 1700000000000 },
    { taskId: 't1', processId: 'p1', sessionId: '', currentIteration: 5, maxIterations: 5 },
    { taskId: 't1', processId: 'p1', sessionId: 'sess', currentIteration: 3, recentProgressSections: sectionSets[5] },
    { taskId: 't1', processId: 'p1', sessionId: 'sess', currentIteration: 3, recentProgressSections: sectionSets[6] },
    { taskId: 't1', processId: 'p1', currentIteration: 2, maxIterations: 9, recentProgressSections: sectionSets[1] },
    { taskId: 't1', processId: 'p1', currentIteration: 2, recentProgressSections: sectionSets[7], originalGoal: '' },
];
for (const responseText of iterationResponses) {
    for (const ctx of iterationContexts) {
        const input = { responseText, ...ctx };
        record('decideRalphIterationActions', input, () => portable.decideRalphIterationActions(input));
    }
}

const NOW = '2026-12-22T10:00:00.000Z';
const finalCheckSessions = [
    undefined, null, {}, { finalChecks: [] },
    { finalChecks: [{ checkIndex: 1, loopIndex: 1, sourceIteration: 3, startedAt: '2026-12-22T09:00:00.000Z', status: 'running' }] },
    { finalChecks: [{ checkIndex: 1, startedAt: 'old', repairAttempted: true }] },
    { finalChecks: [{ checkIndex: 1, gapLoopStarted: true }, { checkIndex: 2, gapLoopStarted: true }, { checkIndex: 3, gapLoopStarted: false }] },
];
const finalCheckDecisionResponses = [finalCheckResponses[0], finalCheckResponses[2], finalCheckResponses[3], finalCheckResponses[4], finalCheckResponses[5], finalCheckResponses[7]];
for (const responseText of finalCheckDecisionResponses) {
    for (const session of finalCheckSessions) {
        for (const extra of [{ maxGapFixLoops: 3 }, { maxGapFixLoops: 2, startedAt: 'explicit', workspaceId: 'ws', sessionId: 'sess' }]) {
            const input = { responseText, taskId: 'fc-task', processId: 'fc-proc', checkIndex: 1, loopIndex: 2, sourceIteration: 6, session, nowIso: NOW, ...extra };
            record('decideRalphFinalCheckActions', input, () => portable.decideRalphFinalCheckActions(input));
        }
    }
}

const longHint = 'h'.repeat(1999) + '😀 tail';
for (const input of [
    {}, { extraGuidance: '  focus on tests  ' }, { seedGoal: '  ## Goal\nShip it  ' }, { seedGoal: '## Goal\nX', extraGuidance: 'Y' },
    { extraGuidance: 'a'.repeat(2000) }, { extraGuidance: 'a'.repeat(1990) + '          ' + 'b'.repeat(50) }, { extraGuidance: longHint },
    { extraGuidance: '   ', seedGoal: '   ' },
]) {
    record('buildRalphSynthesisPrompt', input, () => synthesis.buildRalphSynthesisPrompt(input));
}

const out = path.join(__dirname, 'golden.json');
fs.writeFileSync(out, JSON.stringify({ node: process.version, cases, jsonErrors }, null, 1) + '\n');
console.log(`wrote ${cases.length} cases, ${Object.keys(jsonErrors).length} JSON errors to ${out}`);
