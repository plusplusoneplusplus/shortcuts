#!/usr/bin/env node
// Records what the pre-port TypeScript Ralph session store (coc
// `server/ralph/ralph-session-store.ts`) and the session-record update of
// `server/ralph/record-iteration.ts` did, as golden.json. Bundle the two
// pre-port files first, then run:
//   esbuild packages/coc/src/server/ralph/ralph-session-store.ts --bundle \
//     --platform=node --format=cjs --external:@plusplusoneplusplus/* --outfile=<dir>/ralph-session-store.js
//   esbuild packages/coc/src/server/ralph/record-iteration.ts --bundle \
//     --platform=node --format=cjs --external:@plusplusoneplusplus/* \
//     --external:./capture-baseline-sha --external:./ralph-session-store \
//     --outfile=<dir>/record-iteration.js
//   node generate-golden.cjs <dir>
//
// Every scenario starts from an empty data dir seeded with `files` (old,
// odd and corrupt session files included), runs `ops` in order and records,
// per op, the result (JSON.stringify text; a key set to `undefined` is
// written as {"$undefined":true}), the error, the session-change listener
// calls and a snapshot of every file and directory under the data dir.
// `new Date()` is frozen at FIXED_NOW, so ops that stamp the clock replay
// with that time. Paths are recorded relative to the data dir as segments.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const dist = process.argv[2];
if (!dist) throw new Error('usage: generate-golden.cjs <dir with the pre-port bundles>');

const FIXED_NOW = '2026-03-04T05:06:07.089Z';
const RealDate = Date;
global.Date = class extends RealDate {
    constructor(...args) {
        if (args.length === 0) super(FIXED_NOW);
        else super(...args);
    }
    static now() {
        return RealDate.now();
    }
};

// record-iteration reads HEAD through capture-baseline-sha; answer from a table.
const HEADS = { '/wt/feature': 'f'.repeat(40) };
fs.writeFileSync(
    path.join(dist, 'capture-baseline-sha.js'),
    `const HEADS = ${JSON.stringify(HEADS)};\nexports.gitHeadSha = async (cwd) => HEADS[cwd];\n`,
);

const storeModule = require(path.resolve(dist, 'ralph-session-store.js'));
const { recordRalphIteration } = require(path.resolve(dist, 'record-iteration.js'));
const { RalphSessionStore, registerRalphSessionChangeListener } = storeModule;

const UNDEF = { $undefined: true };
const render = (value) => JSON.stringify(value, (_k, v) => (v === undefined ? UNDEF : v));
function restoreUndefined(value) {
    if (Array.isArray(value)) return value.map(restoreUndefined);
    if (value && typeof value === 'object') {
        const keys = Object.keys(value);
        if (keys.length === 1 && value.$undefined === true) return undefined;
        const out = {};
        for (const key of keys) out[key] = restoreUndefined(value[key]);
        return out;
    }
    return value;
}

// ------------------------------------------------------------------ inputs

const WS = 'ws-7f3a';
const SID = 'ralph-1700000000000-abc';
const sessionFile = (sid, name, ws = WS) => ['repos', ws, 'ralph-sessions', sid, name];

// 236 BMP units then an astral char: `slice(0, 237)` cuts the surrogate pair.
const LONG_GOAL = `${'g'.repeat(236)}😀 tail of the first line\r\nsecond line`;
// The loop banner cuts at 200 units, again inside a pair.
const LONG_LOOP_GOAL = `${'n'.repeat(199)}😀 rest of the new goal`;

const request = {
    context: '  Blocked on the API choice.  ',
    questions: [{ id: 'q1', question: 'REST or gRPC?', options: ['REST', 'gRPC'] }],
};
const pending = { iteration: 3, taskId: 't-3', processId: 'queue_t-3', requestedAt: '2026-01-01T00:03:00.000Z', request };
const humanInput = {
    iteration: 3,
    answeredAt: '2026-01-01T00:04:00.000Z',
    answers: [{ question: 'REST or gRPC?', answer: 'REST' }, { question: 'Which DB?', answer: ['pg', 'sqlite'] }],
    note: 'ship it',
};

const legacyRecord = `{
  "sessionId": "${SID}",
  "workspaceId": "${WS}",
  "originalGoal": "old goal",
  "maxIterations": 4,
  "currentIteration": 2,
  "phase": "complete",
  "startedAt": "2025-01-01T00:00:00.000Z",
  "completedAt": "2025-01-01T01:00:00.000Z",
  "terminalReason": "RALPH_COMPLETE",
  "custom": {"b": 1, "10": "ten", "2": "two", "a": [], "e": {}},
  "iterations": [
    {"iteration": 1, "taskId": "t1", "processId": "p1", "startedAt": "s", "status": "completed"},
    {"iteration": 2, "loopIndex": null, "taskId": "t2", "processId": "p2", "startedAt": "s", "status": "completed"},
    {"iteration": 3, "loopIndex": 2, "taskId": "t3", "processId": "p3", "startedAt": "s", "status": "completed"}
  ]
}`;

const oddRecords = {
    corrupt: '{"sessionId": "x", ',
    empty: '',
    bom: `\ufeff{"sessionId":"${SID}","workspaceId":"${WS}"}`,
    nullText: 'null',
    number: '5',
    string: '"ab"',
    array: '[1, {"x": 2}]',
    boolTrue: 'true',
    zero: '0',
    iterNull: `{"sessionId":"s","iterations":[{"iteration":1},null]}`,
    iterObject: `{"sessionId":"s","iterations":{"0":{"iteration":1}}}`,
    iterPrimitives: `{"sessionId":"s","iterations":[7,"ab",[1,2],{"loopIndex":0}]}`,
    numbers: `{"a":1e21,"b":1.5e-7,"c":-0,"d":0.1,"e":12345678901234567890,"f":1e400,"g":-1e-400,"h":100,"i":1E2,"j":123456789012345680000}`,
    duplicates: `{"a":1,"b":2,"a":3,"phase":"x","phase":"awaiting-input"}`,
    unicode: `{"e":"\\u00e9\\u00E9","pair":"\\ud83d\\ude00","ls":"\\u2028\\u2029","ctl":"\\u0001\\u001f\\b\\f\\n\\r\\t\\"\\\\\\/","raw":"é😀 \u007f","emptyKey":{"":1}}`,
    crlf: `{\r\n\t"sessionId" : "${SID}" ,\r\n  "workspaceId":"${WS}", "phase": "awaiting-input", "maxIterations": 2, "currentIteration": 5\r\n}\r\n`,
    indexKeys: `{"z":1,"4294967295":"not-index","4294967294":"max-index","01":"lead","1":"one","0":"zero","-1":"neg","1.5":"frac"}`,
    trailingGarbage: '{"a":1} x',
    nested: '{"a":{"b":{"c":[[],[{}],[1,[2,[3]]]]}}}',
};

const scenarios = [];
function scenario(name, files, ops) {
    scenarios.push({ name, files, ops });
}

scenario('missing session', [], [
    { op: 'paths' },
    { op: 'readSessionRecord' },
    { op: 'readProgress' },
    { op: 'readContext' },
    { op: 'readSessionFiles' },
    { op: 'listSessionIds' },
    { op: 'progressMtimeAfter', thresholdMs: 0 },
    { op: 'setPendingInput', pending },
    { op: 'resolvePendingInput', input: humanInput },
    { op: 'stopAwaitingSession', nowIso: '2026-01-01T09:00:00.000Z' },
    { op: 'setMaxIterations', value: 3 },
    { op: 'extendSession', addBy: 2 },
    { op: 'startNewLoop', goal: 'g', additionalIterations: 2 },
    { op: 'recordCompletion', completion: { reason: 'signal', processId: 'p', totalIterations: 1, completedAt: 'c' } },
]);

scenario('full lifecycle', [], [
    { op: 'initSession', init: { originalGoal: LONG_GOAL, maxIterations: 5, startedAt: '2026-01-01T00:00:00.000Z', baselineSha: 'abc123' } },
    { op: 'initSession', init: { originalGoal: 'ignored', maxIterations: 99, phase: 'grilling' } },
    { op: 'readSessionRecord' },
    { op: 'appendProgressSection', section: { iteration: 1, signal: 'RALPH_NEXT', timestamp: '2026-01-01T00:01:00.000Z', body: 'did the first thing\n' } },
    { op: 'appendProgressSection', section: { iteration: 2, signal: 'NONE', body: '' } },
    { op: 'updateSessionRecord', mutator: 'set', patch: { currentIteration: 2, iterations: [{ iteration: 1, loopIndex: 1, taskId: 't1', processId: 'p1', startedAt: 's', status: 'completed' }] } },
    { op: 'setPendingInput', pending },
    { op: 'appendHumanInputSection', input: humanInput, request },
    { op: 'appendHumanInputSection', input: { iteration: 4, answeredAt: 'a', answers: [] } },
    { op: 'resolvePendingInput', input: humanInput },
    { op: 'resolvePendingInput', input: humanInput },
    { op: 'stopAwaitingSession' },
    { op: 'setPendingInput', pending: { ...pending, iteration: 9, extra: undefined } },
    { op: 'stopAwaitingSession', nowIso: '2026-01-01T09:00:00.000Z' },
    { op: 'setMaxIterations', value: 0 },
    { op: 'setMaxIterations', value: 1.5 },
    { op: 'setMaxIterations', value: 7, nowIso: 'ignored' },
    { op: 'appendMaxIterationsMarker', previousMax: 5, newMax: 7, nowIso: '2026-01-01T10:00:00.000Z' },
    { op: 'appendMaxIterationsMarker', previousMax: 7, newMax: 8 },
    { op: 'extendSession', addBy: -1 },
    { op: 'extendSession', addBy: 3 },
    { op: 'startNewLoop', goal: 'next', additionalIterations: 2, nowIso: '2026-01-01T11:00:00.000Z' },
    { op: 'updateSessionRecord', mutator: 'set', patch: { phase: 'complete', terminalReason: 'CAP_REACHED' } },
    { op: 'startNewLoop', goal: 'next', additionalIterations: 2, nowIso: '2026-01-01T11:00:00.000Z' },
    { op: 'updateSessionRecord', mutator: 'set', patch: { phase: 'complete', terminalReason: 'RALPH_COMPLETE', completedAt: '2026-01-01T10:30:00.000Z', completion: { reason: 'signal', processId: 'p', totalIterations: 2, completedAt: 'c' } } },
    { op: 'startNewLoop', goal: LONG_LOOP_GOAL, additionalIterations: 4, nowIso: '2026-01-01T12:00:00.000Z' },
    { op: 'updateSessionRecord', mutator: 'set', patch: { phase: 'complete', terminalReason: 'RALPH_COMPLETE' } },
    { op: 'startNewLoop', goal: 'third', additionalIterations: 1 },
    { op: 'appendContinuationMarker', newMax: 12, nowIso: '2026-01-01T13:00:00.000Z' },
    { op: 'appendContinuationMarker', newMax: 12, nowIso: '2026-01-01T13:00:00.000Z' },
    { op: 'appendContinuationMarker', newMax: 13, nowIso: '2026-01-01T13:00:00.000Z' },
    { op: 'appendContinuationMarker', newMax: 14 },
    { op: 'appendResumeMarker', lastIteration: 4, nowIso: '2026-01-01T14:00:00.000Z' },
    { op: 'appendResumeMarker', lastIteration: 4, nowIso: '2026-01-01T14:00:00.000Z' },
    { op: 'appendResumeMarker', lastIteration: 5 },
    { op: 'appendFinalCheckSection', content: '\ufeff \n## Final check 1\nStatus: gaps\n\t \u00a0' },
    { op: 'upsertFinalCheckRecord', checkIndex: 1, partial: { status: 'queued', taskId: 'fc1', loopIndex: undefined } },
    { op: 'upsertFinalCheckRecord', checkIndex: 1, partial: { status: 'completed', hasGaps: true, gapCount: 2, completedAt: 'done' } },
    { op: 'upsertFinalCheckRecord', checkIndex: 2, partial: { status: 'running', loopIndex: 2, sourceIteration: 6, startedAt: 'st', checkIndex: 5 } },
    { op: 'upsertFinalCheckRecord', checkIndex: 1, partial: { status: 'failed', hasGaps: undefined } },
    { op: 'upsertSubmitRecord', submitIndex: 1, partial: { status: 'queued', taskId: 'sb1' } },
    { op: 'upsertSubmitRecord', submitIndex: 1, partial: { status: 'completed', prUrl: 'https://example.invalid/pr/1', prNumber: 1, commitShas: ['a', 'b'] } },
    { op: 'upsertSubmitRecord', submitIndex: 2, partial: { status: 'failed', startedAt: 'mine', submitIndex: 9, error: 'boom' } },
    { op: 'recordCompletion', completion: { reason: 'final-check-passed', processId: 'p9', totalIterations: 6, completedAt: 'z' } },
    { op: 'recordCompletion', completion: { reason: 'signal', processId: 'other', totalIterations: 1, completedAt: 'y' } },
    { op: 'recordCompletion', ws: 'ws-other', completion: { reason: 'signal', processId: 'x', totalIterations: 1, completedAt: 'y' } },
    { op: 'progressMtimeAfter', thresholdMs: 0 },
    { op: 'progressMtimeAfter', thresholdMs: 1e15 },
    { op: 'readProgress' },
    { op: 'readSessionFiles' },
]);

scenario('listing and files', [
    { path: sessionFile(SID, 'context.md'), text: '# Context\nmap ✓\n' },
    { path: sessionFile(SID, 'notes.txt'), text: 'n' },
    { path: sessionFile(SID, 'Zed.md'), text: 'z' },
    { path: sessionFile(SID, 'sub'), dir: true },
    { path: sessionFile(SID, 'sub').concat('inner.md'), text: 'inner' },
    { path: sessionFile('ralph-b', 'progress.md'), text: 'b' },
    { path: sessionFile('ralph-a', 'session.json'), text: '{}' },
    { path: ['repos', WS, 'ralph-sessions', 'loose-file.md'], text: 'not a session' },
    { path: sessionFile('ralph-other', 'progress.md', 'ws-two'), bytesHex: '6f6b20ff20e282ac20e228' },
], [
    { op: 'listSessionIds' },
    { op: 'listSessionIds', ws: 'ws-two' },
    { op: 'readSessionFiles' },
    { op: 'readContext' },
    { op: 'readProgress', ws: 'ws-two', sid: 'ralph-other' },
    { op: 'readSessionRecord', sid: 'ralph-a' },
    { op: 'readSessionFiles', sid: 'ralph-a' },
]);

scenario('legacy record', [{ path: sessionFile(SID, 'session.json'), text: legacyRecord }], [
    { op: 'readSessionRecord' },
    { op: 'startNewLoop', goal: 'loop two', additionalIterations: 3, nowIso: '2026-02-02T00:00:00.000Z' },
    { op: 'readSessionRecord' },
    { op: 'readProgress' },
]);

for (const [name, text] of Object.entries(oddRecords)) {
    scenario(`odd record: ${name}`, [{ path: sessionFile(SID, 'session.json'), text }], [
        { op: 'readSessionRecord' },
        { op: 'setMaxIterations', value: 9 },
        { op: 'upsertSubmitRecord', submitIndex: 1, partial: { status: 'queued' } },
        { op: 'readSessionRecord' },
    ]);
}

scenario('odd record: awaiting input with wrong types', [{
    path: sessionFile(SID, 'session.json'),
    text: `{"phase":"awaiting-input","maxIterations":"4","currentIteration":"7","humanInputs":["x"],"loops":[{"loopIndex":1},{"loopIndex":2,"completedAt":""}]}`,
}], [
    { op: 'resolvePendingInput', input: humanInput },
    { op: 'updateSessionRecord', mutator: 'set', patch: { phase: 'awaiting-input' } },
    { op: 'stopAwaitingSession', nowIso: 'now' },
    { op: 'extendSession', addBy: 2 },
    { op: 'updateSessionRecord', mutator: 'set', patch: { phase: 'complete', terminalReason: 'RALPH_COMPLETE' } },
    { op: 'startNewLoop', goal: 'x', additionalIterations: 1, nowIso: 'n' },
]);

scenario('odd record: completion owner checks', [{
    path: sessionFile(SID, 'session.json'),
    text: `{"sessionId":"${SID}","workspaceId":"${WS}","completion":0,"phase":"complete","terminalReason":"RALPH_COMPLETE","currentIteration":3,"maxIterations":3,"loops":[]}`,
}], [
    { op: 'recordCompletion', completion: { reason: 'signal', processId: 'p', totalIterations: 3, completedAt: 'c' } },
    { op: 'startNewLoop', goal: 'after empty loops', additionalIterations: 2, nowIso: 'n' },
]);

scenario('odd record: missing phase for new loop', [{
    path: sessionFile(SID, 'session.json'), text: '{"terminalReason":"RALPH_COMPLETE"}',
}], [
    { op: 'startNewLoop', goal: 'x', additionalIterations: 1 },
]);

scenario('odd record: session.json is a directory', [
    { path: sessionFile(SID, 'session.json'), dir: true },
    { path: sessionFile(SID, 'progress.md'), dir: true },
    { path: sessionFile(SID, 'context.md'), dir: true },
], [
    { op: 'readSessionRecord' },
    { op: 'readProgress' },
    { op: 'readContext' },
    { op: 'progressMtimeAfter', thresholdMs: 0 },
    { op: 'initSession', init: { originalGoal: 'g', maxIterations: 1, startedAt: 's' } },
]);

scenario('markers on a missing journal', [], [
    { op: 'appendContinuationMarker', newMax: 3, nowIso: 'c' },
    { op: 'appendResumeMarker', lastIteration: 1, nowIso: 'r', sid: 'ralph-r' },
    { op: 'appendMaxIterationsMarker', previousMax: 1, newMax: 2, nowIso: 'm', sid: 'ralph-m' },
    { op: 'appendFinalCheckSection', content: 'x', sid: 'ralph-f' },
    { op: 'appendHumanInputSection', input: humanInput, sid: 'ralph-h' },
    { op: 'upsertFinalCheckRecord', checkIndex: 3, partial: { status: 'queued' }, sid: 'ralph-u' },
    { op: 'upsertSubmitRecord', submitIndex: 2, partial: { status: 'queued', startedAt: undefined }, sid: 'ralph-v' },
]);

scenario('marker idempotency looks at the last 1 KB only', [{
    path: sessionFile(SID, 'progress.md'),
    text: `start\n---\n## Loop continued at T — extending to 4\n${'x'.repeat(1100)}\n`,
}], [
    { op: 'appendContinuationMarker', newMax: 4, nowIso: 'T' },
    { op: 'appendContinuationMarker', newMax: 4, nowIso: 'T' },
]);

scenario('init without baseline', [], [
    { op: 'initSession', init: { originalGoal: '', maxIterations: 3, phase: 'grilling', baselineSha: '' } },
    { op: 'initSession', sid: 'ralph-b2', init: { originalGoal: 'line one\nline two', maxIterations: 2.5, startedAt: 'st' } },
    { op: 'initSession', sid: 'ralph-b3', init: { originalGoal: 'é'.repeat(300), maxIterations: 1, startedAt: 'st' } },
]);

scenario('progress size cap', [{
    path: sessionFile(SID, 'progress.md'),
    generate: { line: 'héllo wörld — 😀 journal line\n', minBytes: 10 * 1024 * 1024 - 40 },
}], [
    { op: 'appendProgressSection', section: { iteration: 9, signal: 'RALPH_NEXT', timestamp: 'ts', body: 'b'.repeat(100) } },
    { op: 'appendFinalCheckSection', content: 'small' },
]);

scenario('progress size cap from a final check', [{
    path: sessionFile(SID, 'progress.md'),
    generate: { line: 'abc\n', minBytes: 10 * 1024 * 1024 },
}], [
    { op: 'appendFinalCheckSection', content: 'tips it over' },
]);

scenario('record iteration', [], [
    { op: 'recordIteration', input: { iteration: 1, maxIterations: 3, signal: 'RALPH_NEXT', progressBody: 'one', taskId: 't1', processId: 'p1', shouldContinue: true, originalGoal: 'goal', nowIso: 'n1' } },
    { op: 'recordIteration', input: { iteration: 1, maxIterations: 3, signal: 'RALPH_NEXT', progressBody: '', taskId: 't1b', processId: 'p1b', shouldContinue: true, nowIso: 'n1b', iterationStartMs: 0 } },
    { op: 'recordIteration', input: { iteration: 2, maxIterations: 3, signal: 'RALPH_NEEDS_INPUT', progressBody: 'ask', taskId: 't2', processId: 'p2', shouldContinue: false, nowIso: 'n2', iterationStartMs: 1e15 } },
    { op: 'updateSessionRecord', mutator: 'set', patch: { worktree: { path: '/wt/feature', branch: 'b' }, loops: [{ loopIndex: 1 }, { loopIndex: 4 }] } },
    { op: 'recordIteration', input: { iteration: 3, maxIterations: 3, signal: 'RALPH_COMPLETE', progressBody: 'done', taskId: 't3', processId: 'p3', shouldContinue: false, nowIso: 'n3' } },
    { op: 'recordIteration', input: { iteration: 4, maxIterations: 3, signal: 'NONE', progressBody: 'x', taskId: 't4', processId: 'p4', shouldContinue: false, nowIso: 'n4' } },
    { op: 'recordIteration', input: { iteration: 5, maxIterations: 3, signal: 'RALPH_NEXT', progressBody: 'x', taskId: 't5', processId: 'p5', shouldContinue: false, nowIso: 'n5' } },
    { op: 'recordIteration', input: { iteration: 6, maxIterations: 3, signal: 'RALPH_NEXT', progressBody: 'x', taskId: 't6', processId: 'p6', shouldContinue: false, terminalReason: 'CANCELLED', nowIso: 'n6' } },
    { op: 'recordIteration', input: { iteration: 2, maxIterations: 3, signal: 'RALPH_COMPLETE', progressBody: 'again', taskId: 't2b', processId: 'p2b', shouldContinue: true, nowIso: 'n7' } },
    { op: 'recordIteration', sid: 'ralph-legacy', input: { iteration: 1, maxIterations: 3, signal: 'RALPH_NEXT', progressBody: 'x', taskId: 't', processId: 'p', shouldContinue: true } },
    { op: 'recordIteration', sid: '', input: { iteration: 1, maxIterations: 3, signal: 'RALPH_NEXT', progressBody: 'x', taskId: 't', processId: 'p', shouldContinue: true } },
]);

scenario('record iteration on odd records', [
    { path: sessionFile('ralph-noiters', 'session.json'), text: '{"sessionId":"s"}' },
    { path: sessionFile('ralph-null', 'session.json'), text: 'null' },
    { path: sessionFile('ralph-legacyiter', 'session.json'), text: '{"iterations":[{"iteration":1,"startedAt":"old","extra":true}]}' },
], [
    { op: 'recordIteration', sid: 'ralph-noiters', input: { iteration: 1, maxIterations: 3, signal: 'RALPH_NEXT', progressBody: 'x', taskId: 't', processId: 'p', shouldContinue: true, nowIso: 'n' } },
    { op: 'recordIteration', sid: 'ralph-null', input: { iteration: 1, maxIterations: 3, signal: 'RALPH_NEXT', progressBody: 'x', taskId: 't', processId: 'p', shouldContinue: false, nowIso: 'n' } },
    { op: 'recordIteration', sid: 'ralph-legacyiter', input: { iteration: 1, maxIterations: 3, signal: 'RALPH_COMPLETE', progressBody: 'x', taskId: 't', processId: 'p', shouldContinue: false, nowIso: 'n' } },
]);

scenario('updateSessionRecord writes what the mutator returns', [], [
    { op: 'updateSessionRecord', mutator: 'replace', value: JSON.parse(oddRecords.unicode) },
    { op: 'updateSessionRecord', mutator: 'replace', value: { b: 1, 10: 'ten', 2: 'two', u: UNDEF, n: null, nested: { arr: [1, UNDEF, 'x'], empty: [], obj: {} }, f: 0.30000000000000004, big: 1e21, small: 1e-7, neg: -5 } },
    { op: 'updateSessionRecord', mutator: 'replace', value: [] },
    { op: 'updateSessionRecord', mutator: 'replace', value: 'just a string' },
    { op: 'readSessionRecord' },
]);

// Concurrent calls: the TypeScript store wrote session.json with
// write-temp + rename and appended progress.md, so the files never tore and
// no temp file was left behind. Read-modify-write could lose an update, so
// only these invariants are recorded (the port serialises the updates).
const CONCURRENT = 6;

// ------------------------------------------------------------------ runner

// Each op records the snapshot entries that changed (`files`) and the paths
// that disappeared (`removed`) since the previous op.
function diff(before, after) {
    const files = {};
    for (const [key, value] of Object.entries(after)) {
        if (JSON.stringify(before[key]) !== JSON.stringify(value) || !(key in before)) files[key] = value;
    }
    const removed = Object.keys(before).filter(key => !(key in after));
    return { files, removed };
}

function seed(dataDir, files) {
    for (const file of files) {
        const p = path.join(dataDir, ...file.path);
        if (file.dir) {
            fs.mkdirSync(p, { recursive: true });
            continue;
        }
        fs.mkdirSync(path.dirname(p), { recursive: true });
        if (file.text !== undefined) fs.writeFileSync(p, file.text, 'utf-8');
        else if (file.bytesHex !== undefined) fs.writeFileSync(p, Buffer.from(file.bytesHex, 'hex'));
        else if (file.generate) fs.writeFileSync(p, generated(file.generate));
    }
}

function generated({ line, minBytes }) {
    const unit = Buffer.from(line, 'utf-8');
    const count = Math.ceil(minBytes / unit.length);
    return Buffer.concat(Array.from({ length: count }, () => unit));
}

const BIG = 64 * 1024;
function snapshot(dataDir) {
    const out = {};
    const walk = (dir, rel) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
            const segs = [...rel, entry.name];
            const p = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                out[segs.join('/') + '/'] = null;
                walk(p, segs);
            } else {
                const bytes = fs.readFileSync(p);
                const text = bytes.toString('utf-8');
                out[segs.join('/')] = bytes.length > BIG
                    ? { bytes: bytes.length, head: bytes.subarray(0, 400).toString('hex'), tail: bytes.subarray(bytes.length - 400).toString('hex') }
                    : Buffer.from(text, 'utf-8').equals(bytes) ? text : { hex: bytes.toString('hex') };
            }
        }
    };
    walk(dataDir, []);
    return out;
}

function errorOf(err, dataDir) {
    const out = { name: err && err.name, message: String(err && err.message).split(dataDir).join('<DATA>').split(path.sep).join('/') };
    if (err && err.code) out.code = err.code;
    if (err && err.statusCode) out.statusCode = err.statusCode;
    return out;
}

const relSegments = (dataDir, p) => path.relative(dataDir, p).split(path.sep);

async function runOp(store, dataDir, op) {
    const ws = op.ws ?? WS;
    const sid = op.sid ?? SID;
    switch (op.op) {
        case 'paths':
            return {
                sessionDir: relSegments(dataDir, store.getSessionDir(ws, sid)),
                progressPath: relSegments(dataDir, store.getProgressPath(ws, sid)),
                contextPath: relSegments(dataDir, store.getContextPath(ws, sid)),
                recordPath: relSegments(dataDir, store.getSessionRecordPath(ws, sid)),
            };
        case 'initSession': return store.initSession(ws, sid, op.init);
        case 'appendProgressSection': return store.appendProgressSection(ws, sid, op.section);
        case 'readProgress': return store.readProgress(ws, sid);
        case 'readContext': return store.readContext(ws, sid);
        case 'readSessionFiles': return store.readSessionFiles(ws, sid);
        case 'listSessionIds': return store.listSessionIds(ws);
        case 'readSessionRecord': return store.readSessionRecord(ws, sid);
        case 'updateSessionRecord':
            return store.updateSessionRecord(ws, sid, (rec) => {
                if (op.mutator === 'replace') return restoreUndefined(op.value);
                return { ...(rec ?? {}), ...op.patch };
            });
        case 'recordCompletion': return store.recordCompletion(ws, sid, op.completion);
        case 'progressMtimeAfter': return store.progressMtimeAfter(ws, sid, op.thresholdMs);
        case 'setPendingInput': return store.setPendingInput(ws, sid, op.pending);
        case 'resolvePendingInput': return store.resolvePendingInput(ws, sid, op.input);
        case 'stopAwaitingSession': return store.stopAwaitingSession(ws, sid, op.nowIso);
        case 'appendHumanInputSection': return store.appendHumanInputSection(ws, sid, op.input, op.request);
        case 'setMaxIterations': return store.setMaxIterations(ws, sid, op.value, op.nowIso);
        case 'appendMaxIterationsMarker': return store.appendMaxIterationsMarker(ws, sid, op.previousMax, op.newMax, op.nowIso);
        case 'extendSession': return store.extendSession(ws, sid, op.addBy, op.nowIso);
        case 'startNewLoop': return store.startNewLoop(ws, sid, op.goal, op.additionalIterations, op.nowIso);
        case 'appendContinuationMarker': return store.appendContinuationMarker(ws, sid, op.newMax, op.nowIso);
        case 'appendResumeMarker': return store.appendResumeMarker(ws, sid, op.lastIteration, op.nowIso);
        case 'appendFinalCheckSection': return store.appendFinalCheckSection(ws, sid, op.content);
        case 'upsertFinalCheckRecord': return store.upsertFinalCheckRecord(ws, sid, op.checkIndex, op.partial);
        case 'upsertSubmitRecord': return store.upsertSubmitRecord(ws, sid, op.submitIndex, op.partial);
        case 'recordIteration':
            return recordRalphIteration({ ...op.input, dataDir, workspaceId: ws, sessionId: sid });
        default: throw new Error(`unknown op ${op.op}`);
    }
}

async function main() {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ralph-store-golden-')));
    const out = [];
    try {
        for (const [index, sc] of scenarios.entries()) {
            const dataDir = path.join(root, `s${index}`);
            fs.mkdirSync(dataDir);
            seed(dataDir, sc.files);
            const notified = [];
            registerRalphSessionChangeListener(dataDir, (rec) => notified.push(render(rec)));
            const store = new RalphSessionStore({ dataDir });
            const results = [];
            let previous = snapshot(dataDir);
            for (const op of sc.ops) {
                notified.length = 0;
                const entry = {};
                try {
                    const value = await runOp(store, dataDir, op);
                    entry.result = value === undefined ? null : render(value);
                } catch (err) {
                    entry.error = errorOf(err, dataDir);
                }
                entry.notified = [...notified];
                const current = snapshot(dataDir);
                Object.assign(entry, diff(previous, current));
                previous = current;
                results.push(entry);
            }
            out.push({ name: sc.name, files: sc.files, ops: sc.ops.map(op => render(op)), results });
        }

        // Concurrency invariants.
        const dataDir = path.join(root, 'concurrent');
        fs.mkdirSync(dataDir);
        const store = new RalphSessionStore({ dataDir });
        await store.initSession(WS, SID, { originalGoal: 'g', maxIterations: 3, startedAt: 's' });
        await Promise.all(Array.from({ length: CONCURRENT }, (_, i) => Promise.all([
            store.upsertSubmitRecord(WS, SID, i + 1, { status: 'queued' }),
            store.appendProgressSection(WS, SID, { iteration: i + 1, signal: 'RALPH_NEXT', timestamp: 't', body: `body ${i + 1}` }),
        ])));
        const dir = store.getSessionDir(WS, SID);
        const record = JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf-8'));
        const concurrent = {
            count: CONCURRENT,
            files: fs.readdirSync(dir).sort(),
            submitsSurvived: record.submits.length,
            progressSections: (fs.readFileSync(path.join(dir, 'progress.md'), 'utf-8').match(/^## Iteration /gm) || []).length,
        };

        const golden = { fixedNow: FIXED_NOW, heads: HEADS, scenarios: out, concurrent };
        fs.writeFileSync(path.join(__dirname, 'golden.json'), JSON.stringify(golden, null, 1) + '\n');
        console.log(`wrote ${out.length} scenarios, ${out.reduce((n, s) => n + s.ops.length, 0)} ops`);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
