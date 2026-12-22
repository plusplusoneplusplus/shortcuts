#!/usr/bin/env node
// Records what forge's pre-port `tool-output-dedupe` answered for the cases
// in this file, as golden.json. Run with the pre-port forge build:
//   node generate-golden.cjs <path to packages/forge/dist>
//
// Every column text here is `JSON.stringify` output, as the store writes it.
'use strict';
const fs = require('fs');
const path = require('path');

const dist = process.argv[2];
if (!dist) throw new Error('usage: generate-golden.cjs <forge dist dir>');
const dedupe = require(path.resolve(dist, 'tool-output-dedupe.js'));

const T0 = '2026-01-01T00:00:00.000Z';
const T1 = '2026-01-01T00:00:01.000Z';
const BIG = 'x'.repeat(300);

const call = (id, over = {}) => ({ id, name: 'bash', status: 'completed', startTime: T0, endTime: T1, args: { command: `cat ${id}`, n: 1 }, result: `${BIG}-${id}`, ...over });
const start = (tc) => ({ type: 'tool-start', timestamp: T0, toolCall: { ...tc, status: 'running', endTime: undefined, result: undefined } });
const done = (tc) => ({ type: 'tool-complete', timestamp: T1, toolCall: tc });
const content = (text) => ({ type: 'content', timestamp: T1, content: text });

/** [name, timeline items, tool calls or undefined] as the store serializes them. */
const packCases = [
    ['typical turn', [start(call('a')), done(call('a')), start(call('b')), done(call('b')), done(call('c')), content('done')],
        [call('a'), call('b', { result: 'different from timeline' }), call('c', { args: { other: true } })]],
    ['no tool calls', [content('hello'), content('world')], undefined],
    ['streaming timeline only', [start(call('a')), done(call('a')), start(call('b'))], undefined],
    ['empty tool calls', [start(call('a')), done(call('a'))], []],
    ['empty timeline', [], [call('a')]],
    ['args null and missing', [start(call('a', { args: null })), done(call('a', { args: null })), start(call('b', { args: undefined })), done(call('b', { args: undefined }))],
        [call('a', { args: null }), call('b', { args: undefined })]],
    ['args change between items', [start(call('a', { args: { v: 1 } })), done(call('a', { args: { v: 2 } })), done(call('a', { args: { v: 1 } }))],
        [call('a', { args: { v: 2 } })]],
    ['ids empty missing numeric', [start(call('')), done(call('')), start(call(undefined)), done(call(undefined)), start(call(7)), done(call(7))],
        [call(''), call(undefined), call(7)]],
    ['non-string results', [done(call('a', { result: { ok: true } })), done(call('b', { result: 42 })), done(call('c', { result: '' }))],
        [call('a', { result: { ok: true } }), call('b', { result: 42 }), call('c', { result: '' })]],
    ['last result wins', [done(call('a', { result: 'first' })), done(call('a', { result: 'second' }))],
        [call('a', { result: 'second' }), call('a', { result: 'first' })]],
    ['awkward values', [
        start(call('u', { args: { s: 'é 🎉 "q" \\ \n\t\u0001 \u2028 \ud800 end', big: 12345678901234567890, f: 0.1, e: 1e21, neg: -0, tiny: 1e-7, arr: [1, 'two', null, { d: [] }] } })),
        done(call('u', { args: { s: 'é 🎉 "q" \\ \n\t\u0001 \u2028 \ud800 end', big: 12345678901234567890, f: 0.1, e: 1e21, neg: -0, tiny: 1e-7, arr: [1, 'two', null, { d: [] }] }, result: 'lone \udc00 low' })),
    ], [call('u', { args: { s: 'é 🎉 "q" \\ \n\t\u0001 \u2028 \ud800 end', big: 12345678901234567890, f: 0.1, e: 1e21, neg: -0, tiny: 1e-7, arr: [1, 'two', null, { d: [] }] }, result: 'lone \udc00 low' })]],
    ['integer-like keys', [start(call('k', { args: { b: 1, 2: 'two', 1: 'one' } })), done(call('k', { args: { b: 1, 2: 'two', 1: 'one' } }))],
        [call('k', { args: { b: 1, 2: 'two', 1: 'one' } })]],
    ['marker keys already present', [start(call('m')), done({ ...call('m'), argsFrom: 'x' })], [{ ...call('m'), argsFrom: 'y', resultFrom: 'z' }]],
    ['odd toolCall values', [{ type: 'tool-start', timestamp: T0, toolCall: null }, { type: 'x', timestamp: T0, toolCall: [call('a')] }, { type: 'x', timestamp: T0, toolCall: 'str' }, 'bare string', 5, done(call('a')), done(call('a'))],
        [call('a'), 'not an object', 9]],
    ['parent and permission fields', [
        start(call('p', { parentToolCallId: 'root', permissionRequest: { kind: 'shell', timestamp: T0, resource: 'r' } })),
        done(call('p', { parentToolCallId: 'root', permissionRequest: { kind: 'shell', timestamp: T0, resource: 'r' }, permissionResult: { approved: true, timestamp: T1 } })),
    ], [call('p', { parentToolCallId: 'root', permissionResult: { approved: true, timestamp: T1 } })]],
    ['three calls interleaved', [start(call('a')), start(call('b')), done(call('b')), start(call('c')), done(call('a')), done(call('c')), content('x')],
        [call('c'), call('a'), call('b')]],
];

const text = (value) => (value === undefined ? null : JSON.stringify(value));

const pack = packCases.map(([name, timeline, toolCalls]) => {
    const out = dedupe.packTurnToolData(timeline, toolCalls);
    return { name, timeline: JSON.stringify(timeline), toolCalls: text(toolCalls), packed: { timeline: out.timeline, toolCalls: out.toolCalls } };
});

/** The read path of the pre-port store: parse, restore, and what JSON.stringify gives back. */
function unpack(toolCalls, timeline) {
    const parse = (value) => {
        if (value === null) return undefined;
        try { return JSON.parse(value); } catch { return undefined; }
    };
    const rawToolCalls = parse(toolCalls);
    const rawTimeline = parse(timeline);
    if (Array.isArray(rawTimeline)) {
        dedupe.restoreTimelineArgs(rawTimeline);
        if (Array.isArray(rawToolCalls)) dedupe.restoreToolCalls(rawToolCalls, rawTimeline);
    }
    return {
        toolCalls: rawToolCalls === undefined ? toolCalls : JSON.stringify(rawToolCalls),
        timeline: rawTimeline === undefined ? timeline : JSON.stringify(rawTimeline),
    };
}

const s = JSON.stringify;
const unpackInputs = [
    ...pack.map((c) => [`packed ${c.name}`, c.packed.toolCalls, c.packed.timeline]),
    ...pack.map((c) => [`plain ${c.name}`, c.toolCalls, c.timeline]),
    ['prev marker without a source', s([call('a', { args: { x: 1 } })]), s([{ type: 't', toolCall: { id: 'a', name: 'n', argsFrom: 'prev' } }, done(call('a'))])],
    ['timeline markers without a source', s([{ id: 'z', argsFrom: 'timeline', resultFrom: 'timeline' }, { argsFrom: 'timeline', resultFrom: 'timeline' }]), s([done(call('a'))])],
    ['tool calls packed, timeline invalid', s([{ id: 'a', argsFrom: 'timeline' }]), '{not json'],
    ['timeline packed, tool calls invalid', 'nope', s([done(call('a')), { type: 't', toolCall: { id: 'a', argsFrom: 'prev' } }])],
    ['timeline is an object', s([{ id: 'a', argsFrom: 'timeline' }]), s({ toolCall: { id: 'a', argsFrom: 'prev' } })],
    ['tool calls is an object', s({ id: 'a', argsFrom: 'timeline' }), s([done(call('a')), { toolCall: { id: 'a', argsFrom: 'prev' } }])],
    ['null tool calls', null, s([done(call('a')), { toolCall: { id: 'a', argsFrom: 'prev' } }])],
    ['null timeline', s([{ id: 'a', argsFrom: 'timeline' }]), null],
    ['unknown marker values', s([{ id: 'a', argsFrom: 'other', resultFrom: 'prev' }]), s([done(call('a')), { toolCall: { id: 'a', argsFrom: 'timeline' } }])],
    ['marker and own args', s([{ id: 'a', argsFrom: 'timeline' }]), s([{ toolCall: { id: 'a', args: { own: 1 }, argsFrom: 'prev' } }, done(call('a'))])],
    ['marker before args key', s([{ id: 'a', resultFrom: 'timeline', name: 'n' }]), s([{ toolCall: { id: 'a', args: { k: 1 }, result: 'r1' } }, { toolCall: { argsFrom: 'prev', id: 'a', name: 'n' } }, { toolCall: { id: 'a', result: 'r2' } }])],
    ['non-object items', s([null, 1, 'x', { id: 'a', argsFrom: 'timeline' }]), s([null, 2, 'y', [1], done(call('a')), { toolCall: null }, { toolCall: { id: 'a', argsFrom: 'prev' } }])],
    ['args null then value', s([{ id: 'a', argsFrom: 'timeline' }]), s([{ toolCall: { id: 'a', args: null } }, { toolCall: { id: 'a', args: { v: 1 } } }, { toolCall: { id: 'a', argsFrom: 'prev' } }])],
    ['empty id markers', s([{ id: '', argsFrom: 'timeline' }]), s([{ toolCall: { id: '', args: { v: 1 } } }, { toolCall: { id: '', argsFrom: 'prev' } }])],
];
const unpackCases = unpackInputs.map(([name, toolCalls, timeline]) => ({ name, toolCalls, timeline, restored: unpack(toolCalls, timeline) }));

const compactInputs = [
    ...pack.map((c) => [`plain ${c.name}`, c.toolCalls, c.timeline]),
    ...pack.map((c) => [`packed ${c.name}`, c.packed.toolCalls, c.packed.timeline]),
    ['no timeline', s([call('a')]), null],
    ['empty timeline text', s([call('a')]), ''],
    ['invalid timeline', null, '[{"toolCall":'],
    ['invalid tool calls', '[{', s([done(call('a')), done(call('a'))])],
    ['tool calls null text', 'null', s([done(call('a')), done(call('a'))])],
    ['tool calls null text, nothing shared', 'null', s([done(call('a'))])],
    ['tool calls empty text', '', s([done(call('a')), done(call('a'))])],
    ['tool calls object', s({ id: 'a' }), s([done(call('a')), done(call('a'))])],
    ['tool calls number', '5', s([done(call('a')), done(call('a'))])],
    ['timeline object with toolCall', s([call('a')]), s({ toolCall: call('a') })],
    ['nothing shared', s([call('a', { args: { other: 1 }, result: 'r' })]), s([done(call('a'))])],
    ['marker only in tool calls', s([{ id: 'a', argsFrom: 'timeline' }]), s([done(call('a')), done(call('a'))])],
    ['toolCall only inside a string', null, s([content('"toolCall"'), content('x')])],
];
const compactTurn = compactInputs.map(([name, toolCalls, timeline]) => {
    const out = dedupe.compactStoredTurn(toolCalls, timeline);
    return { name, toolCalls, timeline, compacted: out === undefined ? null : { toolCalls: out.toolCalls, timeline: out.timeline } };
});

const resultInputs = [
    null, '', 'plain', '{', '{"response":"r"}', '{"response":"r","timeline":[]}',
    s({ response: 'done', sessionId: 's1', toolCalls: [call('a')], timeline: [done(call('a'))], pendingSuggestions: ['x'], tokenUsage: { input: 1 } }),
    s({ nested: { timeline: [1], toolCalls: [] } }),
    '{"timeline":1,"a":2,"timeline":3}',
    s({ a: 1, toolCalls: null }),
    '[{"timeline":1}]',
    'not json "toolCalls"',
    '{"response":"x","toolCalls":[1]', 
    s({ s: 'lone \ud800 surrogate', timeline: [] }),
    s({ 2: 'two', 1: 'one', b: 'b', pendingSuggestions: [] }),
    s({ toolCalls: [] }),
];
const compactResult = resultInputs.map((input) => {
    const out = dedupe.compactStoredProcessResult(input);
    return { input, compacted: out === undefined ? null : out };
});

const resultObjects = [
    { response: 'r', sessionId: 's', toolCalls: [1], timeline: [2], pendingSuggestions: ['x'] },
    { response: 'r' },
    {},
    { toolCalls: undefined, timeline: [], a: undefined, b: null },
    { pendingSuggestions: 1, z: { toolCalls: [] }, 1: 'one' },
    { s: 'lone \udc00', timeline: 'x', n: 1e21, m: -0 },
];
const resultText = resultObjects.map((input) => ({ input: JSON.stringify({ ...input }), text: dedupe.processResultText(input) }));

const golden = { pack, unpack: unpackCases, compactTurn, compactResult, resultText };
fs.writeFileSync(path.join(__dirname, 'golden.json'), JSON.stringify(golden, null, 2) + '\n');
console.log(`pack ${pack.length}, unpack ${unpackCases.length}, compactTurn ${compactTurn.length}, compactResult ${compactResult.length}, resultText ${resultText.length}`);
