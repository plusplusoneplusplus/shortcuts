// Records golden.json from the TypeScript decision and worktree request rules
// Rust replaced. Usage: node generate-golden.cjs <bundle of the old modules>
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const old = require(path.resolve(process.argv[2]));

let seed = 20261224;
const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};
const pick = list => list[Math.floor(random() * list.length)];
const chance = p => random() < p;
const clone = value => JSON.parse(JSON.stringify(value));

const nested = depth => { let value = 1; for (let i = 0; i < depth; i++) value = i % 2 ? [value] : { a: value }; return value; };
const ODD = [null, true, 0, -0.5, 1, 1.5, 1e300, '', ' ', '\u00a0', 'x', 'é😀', '<state>', 'x'.repeat(101), '😀'.repeat(51), [], {}, [null], [''], { true: 'y' }, { true: 'y', maybe: 'n' },
    { 10: 'ten', 2: 'two', b: 'b' }, { '': 'x', ' ': 'y' }, nested(3), nested(64), nested(66), 'copilot', 'typesafe', 'noul', 'choice', 'score', { one: 1 }, ['a', 'b'], Array.from({ length: 11 }, (_, i) => `l${i}`)];
const KEYS = ['constructor', 'prototype', 'extra', '7', '03', 'x'.repeat(101), '😀'.repeat(40) + 'é'.repeat(60), ' '];

function mutate(root) {
    const spots = [];
    const walk = value => {
        if (!value || typeof value !== 'object') return;
        for (const key of Object.keys(value)) { spots.push([value, key]); walk(value[key]); }
    };
    walk(root);
    if (!spots.length) return root;
    const [holder, key] = pick(spots);
    const kind = random();
    if (kind < 0.2) { if (Array.isArray(holder)) holder.splice(Number(key), 1); else delete holder[key]; }
    else if (kind < 0.4 && !Array.isArray(holder)) holder[pick(KEYS)] = clone(pick([holder[key], 'x']));
    else holder[key] = clone(pick(ODD));
    return root;
}

function body() {
    const questions = {
        isBug: { type: 'noul', instructions: 'Is this a bug?', criteria: { true: 'Broken', false: 'Idea' } },
        plain: { type: 'noul', instructions: { ask: 'Really?', about: ['a', 1] } },
        area: { type: 'choice', instructions: 'Which area?', criteria: { ui: null, auth: 'Login', 10: 'ten', 9: { z: 1, a: 2 } } },
        urgency: { type: 'score', instructions: 'How urgent?', criteria: ['Low', { b: 1, a: 'Mid' }, 'High'] },
        3: { type: 'score', instructions: '数', criteria: ['a', 'b'] },
    };
    for (const id of Object.keys(questions)) if (chance(0.4)) delete questions[id];
    if (!Object.keys(questions).length) questions.only = { type: 'noul', instructions: 'x' };
    return { state: clone(pick(['text </state>', { z: 1, a: { é: [1, { d: 1, c: 2 }], 2: 'two', 10: 'ten' } }, [1, 'two'], ''])), questions, ...(chance(0.3) ? { backend: 'typesafe' } : {}) };
}

function output(request) {
    const answers = {};
    for (const question of request.questions) {
        if (question.type === 'noul') { answers[question.id] = { type: 'noul', value: pick([0, 1, 0.5, random(), -1, 7]) }; continue; }
        const keys = question.type === 'choice' ? question.options : question.criteria.map((_, index) => String(index));
        answers[question.id] = { type: question.type, probabilities: Object.fromEntries(keys.map(key => [key, pick([0, 0, 1, 0.25, random(), random() * 9])])) };
    }
    return { answers };
}

const cases = [];
const record = (op, value) => cases.push(JSON.parse(JSON.stringify({ op, value })));

for (let i = 0; i < 600; i++) {
    const sent = body();
    for (let n = Math.floor(random() * 3); n > 0; n--) mutate(sent);
    let request;
    try { request = old.validateDecisionRequest(sent); } catch (error) { record({ op: 'validate', body: sent }, { errors: error.details.errors }); continue; }
    record({ op: 'validate', body: sent }, { request });
    if (chance(0.15)) record({ op: 'prompt', request }, old.buildDecisionPrompt(request));
    if (chance(0.15)) record({ op: 'expectedShape', request }, old.buildExpectedShape(request));
    if (chance(0.08)) {
        const invalid = pick(['nope', 'é'.repeat(8001), '😀'.repeat(4000)]);
        const errors = pick([[], ['one'], ['one', 'two']]);
        record({ op: 'repairPrompt', request, invalid, errors }, old.buildRepairPrompt(request, invalid, errors));
    }
    const said = output(request);
    for (let n = Math.floor(random() * 3); n > 0; n--) mutate(said);
    const json = JSON.stringify(said, null, pick([0, 2]));
    const text = pick([json, json, json, `\n${json} `, `\`\`\`json\n${json}\n\`\`\``, `\`\`\`JSON  \n\n${json}\`\`\``, `\`\`\`\n${json}\n\`\`\`\n`, `\`\`\`js\n${json}\n\`\`\``, `Sure! ${json}`, json.slice(0, -1), '[]', '1', '',
        json.replace(/:0,/, ':1e999,')]);
    const parsed = old.parseDecisionOutput(text, request);
    // JavaScript's own parse error stays in TypeScript; Rust only says which text it is.
    const notJson = !parsed.ok && parsed.errors[0].startsWith('output is not valid JSON');
    record({ op: 'parseOutput', text, request }, notJson ? { notJson: true } : parsed.ok ? { answers: parsed.answers } : { errors: parsed.errors });
}
for (const odds of [[], [1], [1, 0], [0.5, 0.5], [0.2, 0.3, 0.5], Array.from({ length: 64 }, () => 1 / 64)]) record({ op: 'confidence', odds }, old.entropyConfidence(odds));

const refs = [null, 'main', ' feature/x ', '', '\u00a0', '-x', 'a..b', 'a b', 'a\tb', 'a\u007fb', 'x'.repeat(255), 'x'.repeat(256), '😀'.repeat(128), 5, {}, true];
const requests = [null, 'x', 5, true, [], {}, { enabled: false, baseRef: 5 }, { enabled: 'true' }, { enabled: null }, { enabled: true }, ...refs.map(baseRef => ({ enabled: true, baseRef }))];
const worktree = JSON.parse(JSON.stringify(requests.map(request => {
    const parsed = old.parseWorktreeExecutionRequest(request);
    return { request, answer: parsed.ok ? { value: parsed.value } : { error: parsed.error } };
})));

fs.writeFileSync(path.join(__dirname, 'golden.json'), `{"worktree":[\n${worktree.map(entry => JSON.stringify(entry)).join(',\n')}\n],"cases":[\n${cases.map(entry => JSON.stringify(entry)).join(',\n')}\n]}\n`);
const counts = {};
for (const { op, value } of cases) { const key = `${op.op} ${value?.errors ? 'errors' : value?.notJson ? 'notJson' : 'ok'}`; counts[key] = (counts[key] ?? 0) + 1; }
console.log(counts);
