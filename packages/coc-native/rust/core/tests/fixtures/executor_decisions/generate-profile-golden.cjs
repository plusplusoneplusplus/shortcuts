#!/usr/bin/env node
// Records what the pre-port TypeScript of coc `server/executors/
// {orchestrator-profile,auto-folder-utils,turn-performance-tracker}.ts`
// answered, as profile-golden.json:
//   mkdir <dir> && for f in orchestrator-profile auto-folder-utils turn-performance-tracker; do
//     git show <pre-port commit>:packages/coc/src/server/executors/$f.ts > <dir>/$f.ts; done
//   node generate-profile-golden.cjs <dir>
// (run from the repo root so esbuild and the workspace packages resolve).
//
// Sections:
// - orchestrator: the tool lists an orchestrator turn drops and its guidance.
// - planSave: [input, `suppressesAutoFolder`, `isRalphGrillingContext`,
//   `suppressesPlanSaveGuidance`] over payload and metadata shapes.
// - ordinal: `computeAssistantResponseOrdinal`.
// - perf: `deriveTurnPerformanceEvent`.
'use strict';
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const dir = process.argv[2];
if (!dir) throw new Error('usage: generate-profile-golden.cjs <dir with the pre-port sources>');
function load(name) {
    const src = fs.readFileSync(path.join(dir, `${name}.ts`), 'utf8');
    const { code } = esbuild.transformSync(src, { loader: 'ts', format: 'cjs', platform: 'node' });
    // Only the IO functions use the other imports; they get an empty module.
    const stub = id => (/^(\.\.?\/|@plusplusoneplusplus\/)/.test(id) ? {} : require(id));
    const mod = { exports: {} };
    new Function('module', 'exports', 'require', code)(mod, mod.exports, stub);
    return mod.exports;
}
const profile = load('orchestrator-profile');
const folder = load('auto-folder-utils');
const perf = load('turn-performance-tracker');

const shapes = [
    undefined, null, 'x', 3, [], {}, { pullRequestChat: {} }, { pullRequestChat: null }, { pullRequestChat: [] },
    { commitChat: { sha: 'a' } }, { noteChat: { path: 'n.md' } }, { notePath: 'n.md' }, { notePath: '  ' }, { notePath: 7 },
    { phase: 'grilling' }, { phase: 'planning' }, { ralph: { phase: 'grilling' } }, { ralph: { phase: 'done' } }, { ralph: [] },
    { pullRequestChat: { n: 1 }, notePath: 'x' },
];
const isRecord = v => !!v && typeof v === 'object' && !Array.isArray(v);
const inputs = [{}];
for (const shape of shapes) {
    inputs.push({ payload: { context: shape } }, { payload: { context: { ralph: shape } } }, { payload: shape }, { metadata: shape });
    if (isRecord(shape)) {inputs.push({ metadata: { ralph: shape } });}
    for (const other of shapes) {inputs.push({ payload: { context: shape }, metadata: other });}
}
const planSave = inputs.map(input => [
    JSON.parse(JSON.stringify(input)),
    folder.suppressesAutoFolder(input), folder.isRalphGrillingContext(input), folder.suppressesPlanSaveGuidance(input),
]);
const ordinal = [
    undefined, [], [{ role: 'user' }], [{ role: 'assistant' }], [{ role: 'assistant', streaming: true }],
    [{ role: 'user' }, { role: 'assistant' }, { role: 'user' }, { role: 'assistant', streaming: false }, { role: 'assistant', streaming: true }],
].map(turns => ({ turns: turns ?? null, out: perf.computeAssistantResponseOrdinal(turns) }));

const t0 = Date.UTC(2026, 11, 23, 12, 0, 0, 5);
const perfCases = [];
const timings = [
    { startedAt: t0 }, { startedAt: t0, enqueuedAt: t0 - 1500 }, { startedAt: t0, firstOutputAt: t0 + 333 },
    { startedAt: t0, enqueuedAt: t0 + 10, firstOutputAt: t0 - 5 }, { startedAt: t0, enqueuedAt: t0 - 7, firstOutputAt: t0 + 1000 },
];
const contexts = [
    { turnIndex: 0, status: 'completed' },
    { turnIndex: 3, status: 'failed', workspaceId: 'ws', provider: 'copilot', model: 'gpt-5', effortTier: 'high', mode: 'ask', kind: 'chat', tokenUsage: { inputTokens: 100, outputTokens: 777, totalTokens: 877 } },
    { turnIndex: 1, status: 'cancelled', tokenUsage: { inputTokens: 5 } },
    { turnIndex: 2, status: 'completed', workspaceId: null, tokenUsage: { outputTokens: 1, totalTokens: 0 } },
];
for (const timing of timings) {
    for (const context of contexts) {
        for (const dt of [0, 1, 999, 2345, -50]) {
            perfCases.push({ processId: 'p1', timing, context, endedAt: t0 + dt, out: perf.deriveTurnPerformanceEvent('p1', timing, context, t0 + dt) });
        }
    }
}

const golden = {
    orchestrator: {
        excludedBuiltInTools: profile.ORCHESTRATOR_EXCLUDED_BUILT_IN_TOOLS,
        excludedLlmTools: profile.ORCHESTRATOR_EXCLUDED_LLM_TOOLS,
        guidance: profile.ORCHESTRATOR_GUIDANCE,
    },
    planSave,
    ordinal,
    perf: perfCases,
};
// One case per line, so a diff shows which case changed.
const lines = Object.entries(golden).map(([key, value]) => Array.isArray(value)
    ? `"${key}": [\n${value.map(v => JSON.stringify(v)).join(',\n')}\n]`
    : `"${key}": ${JSON.stringify(value, null, 1)}`);
fs.writeFileSync(path.join(__dirname, 'profile-golden.json'), `{\n${lines.join(',\n')}\n}\n`);
console.log(`planSave ${planSave.length}, ordinal ${ordinal.length}, perf ${perfCases.length}`);
