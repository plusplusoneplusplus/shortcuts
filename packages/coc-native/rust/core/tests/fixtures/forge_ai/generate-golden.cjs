#!/usr/bin/env node
// Records what forge's pre-port turn performance aggregation and steering
// cuts answered for the cases in this file, as golden.json. Run with the
// pre-port forge build:
//   node generate-golden.cjs <path to packages/forge/dist>
'use strict';
const fs = require('fs');
const path = require('path');

const dist = process.argv[2];
if (!dist) throw new Error('usage: generate-golden.cjs <forge dist dir>');
const perf = require(path.resolve(dist, 'ai/turn-performance-stats.js'));
const cuts = require(path.resolve(dist, 'ai/steering-cuts.js'));

// Deterministic PRNG (mulberry32).
function rng(seed) {
    return () => {
        seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
const rand = rng(20261221);
const pick = (xs) => xs[Math.floor(rand() * xs.length)];
const maybe = (p, v) => (rand() < p ? null : v);

// ---- turn performance ----
const events = [];
for (let i = 0; i < 160; i++) {
    const ttft = maybe(0.15, Math.round(rand() * 5000) + (rand() < 0.2 ? 0.5 : 0));
    const out = maybe(0.15, Math.round(rand() * 3000));
    events.push({
        id: `p${i % 17}:${i % 5}`,
        processId: `p${i % 17}`,
        turnIndex: i % 5,
        workspaceId: maybe(0.2, pick(['ws-a', 'ws-b', 'ws-Ä', 'ws-😀'])),
        provider: maybe(0.1, pick(['copilot', 'claude', 'codex', 'Claude'])),
        model: maybe(0.1, pick(['gpt-5.5', 'claude-sonnet-4.6', 'o3', 'z-model', ''])),
        effortTier: null,
        mode: pick(['ask', 'autopilot', null]),
        kind: maybe(0.3, pick(['chat', 'subagent', 'cron'])),
        enqueuedAt: null,
        startedAt: `2026-12-${String(15 + (i % 7)).padStart(2, '0')}T${String(i % 24).padStart(2, '0')}:00:00.000Z`,
        firstOutputAt: null,
        endedAt: '2026-12-21T00:00:00.000Z',
        ttftMs: ttft,
        queueWaitMs: null,
        generationMs: null,
        wallMs: 1000,
        inputTokens: null,
        outputTokens: out,
        totalTokens: null,
        tpsGeneration: out === null ? null : maybe(0.1, Math.round(rand() * 100000) / 1000),
        tpsWall: out === null ? null : maybe(0.1, Math.round(rand() * 100000) / 1000),
        status: pick(['completed', 'completed', 'completed', 'completed', 'errored', 'cancelled']),
    });
}
const groupBys = [
    undefined, [], ['provider'], ['model'], ['workspace'], ['kind'], ['turnIndex'], ['day'],
    ['provider', 'model'], ['day', 'provider'], ['turnIndex', 'kind', 'workspace'],
    ['model', 'model'], ['provider', 'model', 'workspace', 'kind', 'turnIndex', 'day'],
];
const perfCases = [];
for (const groupBy of groupBys) {
    for (const subset of [events, events.slice(0, 1), [], events.filter((e) => e.status !== 'completed')]) {
        const { generatedAt, ...result } = perf.aggregateTurnPerformance(subset, { groupBy, days: 7 });
        perfCases.push({ groupBy: groupBy ?? null, count: subset.length, result });
    }
}

// ---- steering cuts ----
const pieces = [
    'Hello', ' world', '.', '\n', '\n\n', '\n \n', '\n\t\n  ', '\r\n', '\r\n\r\n', '```', '\n```\n', '  ```js\n',
    '    ```', '~~~', '\n~~~\n', 'code()', '\u00a0', '\u2028', '\u2029', '\ufeff', '\u0085', ' ', '\t', '😀', 'é',
    '[link](http://x', ')', '- item\n', '', '\n\n\u00a0\u3000x',
];
const timelines = [
    [{ type: 'content', content: 'Hello wor' }, { type: 'steering' }, { type: 'content', content: 'ld.\n\nNext' }],
    [{ type: 'content', content: 'no steering' }, { type: 'tool-start' }],
    [{ type: 'steering' }, { type: 'content', content: 'a' }],
    [{ type: 'content' }, { type: 'steering' }, { type: 'content', content: 'b\n\nc' }],
    [{ type: 'content', content: 'x😀😀😀😀\n' }, { type: 'steering' }, { type: 'content', content: '\nrest' }],
    [{ type: 'content', content: '1234567\n' }, { type: 'steering' }, { type: 'content', content: '\n\nz' }],
];
for (let n = 0; n < 400; n++) {
    const items = [];
    const len = 1 + Math.floor(rand() * 8);
    for (let k = 0; k < len; k++) {
        const r = rand();
        if (r < 0.25) items.push({ type: 'steering' });
        else if (r < 0.35) items.push({ type: pick(['tool-start', 'tool-complete', 'thinking']) });
        else if (r < 0.38) items.push({ type: 'content' });
        else {
            let text = '';
            const parts = 1 + Math.floor(rand() * 5);
            for (let p = 0; p < parts; p++) text += pick(pieces);
            items.push({ type: 'content', content: text });
        }
    }
    timelines.push(items);
}
// Each item is tagged with its index; a sliced copy keeps the tag (spread).
const cutCases = timelines.map((timeline) => {
    const tagged = timeline.map((item, i) => ({ ...item, _i: i }));
    const out = cuts.deferSteeringCuts(tagged);
    return {
        timeline,
        out: out.map((item) => ({ from: item._i, content: tagged.includes(item) ? null : item.content })),
    };
});

fs.writeFileSync(path.join(__dirname, 'golden.json'), JSON.stringify({
    groupByValues: perf.TURN_PERFORMANCE_GROUP_BY_VALUES,
    events,
    perf: perfCases,
    cuts: cutCases,
}) + '\n');
console.log(`wrote ${perfCases.length} aggregation cases, ${cutCases.length} timelines`);
