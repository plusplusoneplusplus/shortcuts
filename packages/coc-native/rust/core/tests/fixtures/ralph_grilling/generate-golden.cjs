#!/usr/bin/env node
// Records what the pre-port TypeScript Ralph grilling state (coc
// `server/ralph/grilling-state.ts`) did, as golden.json. Bundle the pre-port
// file first, into a directory where `@plusplusoneplusplus/*` and `zod`
// resolve (e.g. `packages/coc/.golden-tmp`), then run:
//   esbuild packages/coc/src/server/ralph/grilling-state.ts --bundle \
//     --platform=node --format=cjs --external:@plusplusoneplusplus/* --external:zod \
//     --outfile=<dir>/grilling-state.js
//   esbuild packages/coc/src/server/ralph/ralph-execution-owner.ts --bundle \
//     --platform=node --format=cjs --external:@plusplusoneplusplus/* \
//     --outfile=<dir>/ralph-execution-owner.js
//   node generate-golden.cjs <dir>
//
// Sections:
// - `pure`: isValidRalphGoal, goalRevision, extractGoalSpecFromGrillingResponse;
// - `goalPath`: the goal path relative to the data dir (as segments) or the error;
// - `store`: RalphGrillingStore read / write / validatedGoal from seeded files;
// - `reconcile`, `project`: reconcileRalphGoal and projectRalphGrillingMetadata
//   over seeded files and a process, recorded as the native ops answer them
//   (the state, and the metadata keys they add);
// - `admit`: prepareRalphGrilling's session checks and the prompt directive;
// - `owner`: resolveRalphExecutionOwner (`ralph-execution-owner.ts`).
// Every scenario records the files under the data dir afterwards. Results are
// JSON text with a key set to `undefined` written as {"$undefined":true}.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const dist = process.argv[2];
if (!dist) throw new Error('usage: generate-golden.cjs <dir with the pre-port bundle>');
const mod = require(path.resolve(dist, 'grilling-state.js'));
const ownerMod = require(path.resolve(dist, 'ralph-execution-owner.js'));

const UNDEF = { $undefined: true };
const render = value => value === undefined ? undefined : JSON.stringify(value, (_k, v) => (v === undefined ? UNDEF : v));
const WS = 'ws-1';
const SID = 'ralph-abc';
const PID = 'queue_p1';

function err(e) {
    const out = { name: e.name, message: e.message };
    if (e.code) out.code = e.code;
    return out;
}

function tempRoot() {
    return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'grill-golden-')));
}

function seed(root, files) {
    for (const file of files) {
        const p = path.join(root, ...file.path);
        if (file.dir) { fs.mkdirSync(p, { recursive: true }); continue; }
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, subst(file.text, root, p.endsWith('.json')));
    }
}

/** `<root>` (and the goal path under it) as this host spells them; JSON-escaped in JSON text. */
function subst(text, root, json) {
    const goal = path.join(root, 'repos', 'ws-1', 'notes', 'Plans', 'ralph-abc.goal.md');
    const esc = v => (json ? JSON.stringify(v).slice(1, -1) : v);
    return text.split(GOAL).join(esc(goal)).split('<root>').join(esc(root));
}

function snapshot(root) {
    const out = {};
    const walk = (dir, segs) => {
        for (const name of fs.readdirSync(dir).sort()) {
            const p = path.join(dir, name);
            const rel = [...segs, name].join('/');
            if (fs.statSync(p).isDirectory()) { out[rel + '/'] = null; walk(p, [...segs, name]); }
            else out[rel] = fs.readFileSync(p, 'utf8');
        }
    };
    walk(root, []);
    return out;
}

/** Replaces the data dir in recorded text with `<root>` and `\` with `/`. */
function scrub(text, root) {
    if (typeof text !== 'string') return text;
    const goal = path.join(root, 'repos', 'ws-1', 'notes', 'Plans', 'ralph-abc.goal.md');
    const esc = v => JSON.stringify(v).slice(1, -1);
    return text.split(esc(goal)).join(GOAL).split(goal).join(GOAL)
        .split(esc(root)).join('<root>').split(root).join('<root>');
}

const sessionDir = (ws, sid) => ['repos', ws, 'ralph-sessions', sid];
const grillingFile = (ws = WS, sid = SID) => [...sessionDir(ws, sid), 'grilling.json'];
const goalFile = (ws = WS, sid = SID) => ['repos', ws, 'notes', 'Plans', `${sid}.goal.md`];
// The goal path inside a state is absolute; `<root>` stands for the data dir.
const GOAL = '<root>/repos/ws-1/notes/Plans/ralph-abc.goal.md';
const fill = (value, root) => JSON.parse(subst(JSON.stringify(value), root, true));
const rev = text => mod.goalRevision(text);

// ---------------------------------------------------------------------------
// pure
// ---------------------------------------------------------------------------
const goalTexts = [
    '', '   ', '## Goal', '## Goal\n', '## Goal\nBuild it', '  ## Goal\nBuild it  \n', '## Goal\r\nBuild it',
    '## Goal\rBuild it', '## Goal x\ry\nz', '## Goals\nBuild', '## Goal:\nBuild', '## Goal — v2\nBuild', '## Goal_\nBuild',
    '## Goal1\nBuild', '## Goal\n## Next\nBuild', '## Goal\n\n   \n## Next\nBuild', '## Goal\nBuild\n## Next\nmore',
    '## Goal\n## \nx', '## Goal\n##Next', '## Goal\nfoo\u2028## bar', '## Goal\n\u2028## bar', '## Goal\n\r## bar',
    '# Title\n## Goal\nBuild', '## goal\nBuild', '##  Goal\nBuild', '## Goal\n\u00a0\u00a0', '## Goal\n\ufeff',
    '## Goal\nÉtoile 🌟', '\ufeff## Goal\nBuild', '## Goal\t\nx', '## Goal\n\n\nBuild\n\n',
];
const extractTexts = [
    undefined, '', '  \n ', 'What do you want?', '## Goal', '## Goal\n', '## Goal x', '## Goals\nfoo', '## Goal\nBuild it',
    'Intro text\n\n## Goal\nBuild it\n\n## Acceptance\n- works', '## Goal\nfirst\n## Goal\nsecond',
    '```markdown\n## Goal\nBuild it\n```', '```md\n## Goal\nBuild it\n```', '```\n## Goal\nBuild it\n```',
    '```MARKDOWN\n## Goal\nBuild it\n```', '```mdx\n## Goal\nBuild it\n```', '```markdown  \n\n## Goal\nBuild\n```',
    '```\n```', '```\n\n```', '```markdown\n## Goal\n```', 'text\n```markdown\n## Goal\nBuild\n```',
    '```markdown\n## Goal\nBuild\n```\nafter', '```markdown\nIntro\n## Goal\nA\n```', '## Goal\r\nBuild\r\n',
    'x\r## Goal\nBuild', 'x\u2028## Goal\nBuild', ' ## Goal\nBuild', 'a ## Goal\nBuild', '## Goal\u00a0', '## Goal_x\nB',
    '## Goal🌟\nB', '```markdown\r\n## Goal\r\nB\r\n```', '```js\n## Goal\nB\n```', '## Goal\n```\ncode\n```',
    '```markdown\n## Goal\nB\n```  ', '\t```md\n## Goal\nB\n```\t',
];
const pure = {
    valid: goalTexts.map(text => ({ text, result: mod.isValidRalphGoal(text) })),
    revision: goalTexts.map(text => ({ text, result: mod.goalRevision(text) })),
    extract: extractTexts.map(text => ({ text: text === undefined ? null : text, result: mod.extractGoalSpecFromGrillingResponse(text) ?? null })),
};

// ---------------------------------------------------------------------------
// goalPath
// ---------------------------------------------------------------------------
const sids = ['ralph-abc', 'a', 'A9_-', 'x'.repeat(200), 'x'.repeat(201), '', '-abc', '_abc', '../escape', 'a b', 'a.b', 'é', 'abc\n', 'a/b'];
const wss = ['ws-1', 'ws parent', '../up', ''];
const goalPath = [];
{
    const root = tempRoot();
    const store = new mod.RalphGrillingStore(root);
    for (const ws of wss) for (const sid of (ws === 'ws-1' ? sids : ['ralph-abc'])) {
        try {
            const p = store.goalPath(ws, sid);
            goalPath.push({ ws, sid, result: path.relative(root, p).split(path.sep) });
        } catch (e) { goalPath.push({ ws, sid, error: err(e) }); }
    }
    fs.rmSync(root, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// store
// ---------------------------------------------------------------------------
const validState = { workspaceId: WS, sessionId: SID, processId: PID };
const fullState = {
    workspaceId: WS, sessionId: SID, processId: PID,
    goal: { path: GOAL, revision: 'r1', turnIndex: 3 }, synthesisTurnIndex: 3,
    start: { taskId: 't1', goalSpec: '## Goal\nX', status: 'admitted', targetKey: 'k',
        execution: { workspaceId: 'ws-2', sessionId: 'ralph-x', processId: 'queue_t1', remote: true } },
};
const readCases = [
    ['missing', []],
    ['minimal', [{ path: grillingFile(), text: JSON.stringify(validState) }]],
    ['full', [{ path: grillingFile(), text: JSON.stringify(fullState) }]],
    ['reordered with extras', [{ path: grillingFile(), text: JSON.stringify({ extra: 1, processId: PID, goal: { turnIndex: 1, extra: true, revision: 'r', path: 'p' }, sessionId: SID, workspaceId: WS, start: { status: 'rejected', goalSpec: 's', taskId: 't', junk: null } }) }]],
    ['pretty with bom', [{ path: grillingFile(), text: '\ufeff' + JSON.stringify(validState) }]],
    ['pretty', [{ path: grillingFile(), text: JSON.stringify(validState, null, 2) + '\n' }]],
    ['owner mismatch ws', [{ path: grillingFile(), text: JSON.stringify({ ...validState, workspaceId: 'ws-other' }) }]],
    ['owner mismatch sid', [{ path: grillingFile(), text: JSON.stringify({ ...validState, sessionId: 'ralph-other' }) }]],
    ['malformed', [{ path: grillingFile(), text: '{"workspaceId":' }]],
    ['empty file', [{ path: grillingFile(), text: '' }]],
    ['null', [{ path: grillingFile(), text: 'null' }]],
    ['array', [{ path: grillingFile(), text: '[]' }]],
    ['string', [{ path: grillingFile(), text: '"x"' }]],
    ['number', [{ path: grillingFile(), text: '42' }]],
    ['empty object', [{ path: grillingFile(), text: '{}' }]],
    ['wrong types', [{ path: grillingFile(), text: JSON.stringify({ workspaceId: 1, sessionId: true, processId: null, goal: [], synthesisTurnIndex: '3', start: 'x' }) }]],
    ['goal fields', [{ path: grillingFile(), text: JSON.stringify({ ...validState, goal: { path: 1, turnIndex: 1.5 } }) }]],
    ['goal null', [{ path: grillingFile(), text: JSON.stringify({ ...validState, goal: null }) }]],
    ['synthesis null', [{ path: grillingFile(), text: JSON.stringify({ ...validState, synthesisTurnIndex: null }) }]],
    ['synthesis fraction', [{ path: grillingFile(), text: JSON.stringify({ ...validState, synthesisTurnIndex: 2.5 }) }]],
    ['synthesis huge', [{ path: grillingFile(), text: '{"workspaceId":"ws-1","sessionId":"ralph-abc","processId":"queue_p1","synthesisTurnIndex":1e20}' }]],
    ['synthesis negative huge', [{ path: grillingFile(), text: '{"workspaceId":"ws-1","sessionId":"ralph-abc","processId":"queue_p1","synthesisTurnIndex":-1e20}' }]],
    ['synthesis max safe', [{ path: grillingFile(), text: '{"workspaceId":"ws-1","sessionId":"ralph-abc","processId":"queue_p1","synthesisTurnIndex":9007199254740991}' }]],
    ['synthesis negative zero', [{ path: grillingFile(), text: '{"workspaceId":"ws-1","sessionId":"ralph-abc","processId":"queue_p1","synthesisTurnIndex":-0}' }]],
    ['synthesis exp int', [{ path: grillingFile(), text: '{"workspaceId":"ws-1","sessionId":"ralph-abc","processId":"queue_p1","synthesisTurnIndex":2.0e1}' }]],
    ['start bad status', [{ path: grillingFile(), text: JSON.stringify({ ...validState, start: { taskId: 't', goalSpec: 's', status: 'bogus' } }) }]],
    ['start missing', [{ path: grillingFile(), text: JSON.stringify({ ...validState, start: {} }) }]],
    ['execution bad', [{ path: grillingFile(), text: JSON.stringify({ ...validState, start: { taskId: 't', goalSpec: 's', status: 'admitted', targetKey: 5, execution: { workspaceId: 'w', remote: 'yes' } } }) }]],
    ['mismatch and invalid', [{ path: grillingFile(), text: JSON.stringify({ workspaceId: 'other', sessionId: SID }) }]],
    ['duplicate keys', [{ path: grillingFile(), text: '{"workspaceId":"x","sessionId":"ralph-abc","processId":"queue_p1","workspaceId":"ws-1"}' }]],
    ['unicode', [{ path: grillingFile(), text: JSON.stringify({ ...validState, processId: 'é🌟\u2028' }) }]],
    ['directory', [{ path: grillingFile(), dir: true }]],
];
const store = [];
for (const [name, files] of readCases) store.push({ name, files, op: { op: 'read', ws: WS, sid: SID } });
store.push({ name: 'read invalid sid', files: [], op: { op: 'read', ws: WS, sid: '../x' } });
const writeCases = [
    ['minimal', validState],
    ['full', fullState],
    ['extras stripped', { extra: 1, processId: PID, sessionId: SID, workspaceId: WS, goal: { turnIndex: 1, extra: 2, revision: 'r', path: 'p' } }],
    ['undefined optional', { workspaceId: WS, sessionId: SID, processId: PID, goal: undefined, start: undefined }],
    ['missing process', { workspaceId: WS, sessionId: SID }],
    ['bad turn index', { ...validState, goal: { path: 'p', revision: 'r', turnIndex: 1.5 } }],
    ['invalid sid', { ...validState, sessionId: 'bad id' }],
    ['other workspace', { ...validState, workspaceId: 'ws-2' }],
];
for (const [name, state] of writeCases) store.push({ name: `write ${name}`, files: [], op: { op: 'write', state } });
store.push({ name: 'write over existing', files: [{ path: grillingFile(), text: '{"old":true}' }], op: { op: 'write', state: validState } });
store.push({ name: 'write onto directory', files: [{ path: grillingFile(), dir: true }], op: { op: 'write', state: validState } });
const goalText = '## Goal\nBuild it';
const validatedCases = [
    ['no goal', [], validState],
    ['path mismatch', [{ path: goalFile(), text: goalText }], { ...validState, goal: { path: '/elsewhere.goal.md', revision: rev(goalText), turnIndex: 1 } }],
    ['missing file', [], { ...validState, goal: { path: GOAL, revision: rev(goalText), turnIndex: 1 } }],
    ['valid', [{ path: goalFile(), text: goalText }], { ...validState, goal: { path: GOAL, revision: rev(goalText), turnIndex: 1 } }],
    ['valid padded', [{ path: goalFile(), text: '\n  ' + goalText + '\n\n' }], { ...validState, goal: { path: GOAL, revision: rev(goalText), turnIndex: 1 } }],
    ['revision mismatch', [{ path: goalFile(), text: goalText + ' changed' }], { ...validState, goal: { path: GOAL, revision: rev(goalText), turnIndex: 1 } }],
    ['invalid goal', [{ path: goalFile(), text: '## Goal\n' }], { ...validState, goal: { path: GOAL, revision: rev('## Goal'), turnIndex: 1 } }],
    ['directory', [{ path: goalFile(), dir: true }], { ...validState, goal: { path: GOAL, revision: rev(goalText), turnIndex: 1 } }],
    ['invalid sid', [], { ...validState, sessionId: '../x', goal: { path: GOAL, revision: 'r', turnIndex: 1 } }],
];
for (const [name, files, state] of validatedCases) store.push({ name: `validatedGoal ${name}`, files, op: { op: 'validatedGoal', state } });

async function runStore(scenario) {
    const root = tempRoot();
    seed(root, scenario.files);
    const s = new mod.RalphGrillingStore(root);
    const op = fill(scenario.op, root);
    const out = { ...scenario };
    try {
        let result;
        if (op.op === 'read') result = await s.read(op.ws, op.sid);
        else if (op.op === 'write') result = await s.write(op.state);
        else result = await s.validatedGoal(op.state);
        out.result = result === undefined ? null : scrub(render(result), root);
    } catch (e) { out.error = { ...err(e), message: scrub(e.message, root) }; }
    out.after = Object.fromEntries(Object.entries(snapshot(root)).map(([k, v]) => [k, scrub(v, root)]));
    fs.rmSync(root, { recursive: true, force: true });
    return out;
}

// ---------------------------------------------------------------------------
// reconcile / project
// ---------------------------------------------------------------------------
const user = (turnIndex, extra = {}) => ({ role: 'user', turnIndex, content: 'q', ...extra });
const assistant = (turnIndex, content, extra = {}) => ({ role: 'assistant', turnIndex, content, ...extra });
const proc = (extra = {}) => ({ id: PID, status: 'completed', conversationTurns: [user(0), assistant(1, '## Goal\nBuild it')], ...extra });
const stateFile = state => ({ path: grillingFile(), text: JSON.stringify(state) });
const okGoal = { path: GOAL, revision: rev(goalText), turnIndex: 1 };

const reconcileCases = [
    ['no state', [], proc()],
    ['other process', [stateFile({ ...validState, processId: 'queue_other' })], proc()],
    ['started admitted', [stateFile({ ...validState, start: { taskId: 't', goalSpec: 's', status: 'admitted' } })], proc()],
    ['started admitting', [stateFile({ ...validState, start: { taskId: 't', goalSpec: 's', status: 'admitting' } })], proc()],
    ['started rejected', [stateFile({ ...validState, start: { taskId: 't', goalSpec: 's', status: 'rejected' } })], proc()],
    ['bare goal', [stateFile(validState)], proc()],
    ['fenced goal', [stateFile(validState)], proc({ conversationTurns: [user(0), assistant(4, 'Here:\n```markdown\n## Goal\nFenced\n```')] })],
    ['whole fenced goal', [stateFile(validState)], proc({ conversationTurns: [user(0), assistant(4, '```markdown\nIntro\n## Goal\nFenced\n## Acceptance\n- a\n```')] })],
    ['question', [stateFile({ ...validState, goal: okGoal, synthesisTurnIndex: 1 }), { path: goalFile(), text: goalText }], proc({ conversationTurns: [user(0), assistant(1, '## Goal\nOld'), user(2), assistant(3, 'Which database?')] })],
    ['running', [stateFile({ ...validState, goal: okGoal })], proc({ status: 'running' })],
    ['pending ask', [stateFile(validState)], proc({ pendingAskUser: { question: 'q' } })],
    ['streaming last', [stateFile(validState)], proc({ conversationTurns: [user(0), assistant(1, '## Goal\nA'), assistant(2, '## Goal\nB', { streaming: true })] })],
    ['display only skipped', [stateFile(validState)], proc({ conversationTurns: [user(0), assistant(1, '## Goal\nA'), user(2, { displayOnly: true }), assistant(3, 'note', { displayOnly: true })] })],
    ['no assistant after user', [stateFile(validState)], proc({ conversationTurns: [assistant(0, '## Goal\nA'), user(1)] })],
    ['no turns', [stateFile(validState)], proc({ conversationTurns: undefined })],
    ['refers to saved goal', [stateFile(validState), { path: goalFile(), text: '\n## Goal\nFrom file\n' }], proc({ conversationTurns: [user(0), assistant(5, 'Saved to <root>/repos/ws-1/notes/Plans/ralph-abc.goal.md')] })],
    ['refers with backslashes', [stateFile(validState), { path: goalFile(), text: '## Goal\nFrom file' }], proc({ conversationTurns: [user(0), assistant(5, 'Saved to <root>\\repos\\ws-1\\notes\\Plans\\ralph-abc.goal.md')] })],
    ['refers to missing file', [stateFile(validState)], proc({ conversationTurns: [user(0), assistant(5, 'Saved to <root>/repos/ws-1/notes/Plans/ralph-abc.goal.md')] })],
    ['refers to invalid file', [stateFile(validState), { path: goalFile(), text: '## Goal\n' }], proc({ conversationTurns: [user(0), assistant(5, 'Saved to <root>/repos/ws-1/notes/Plans/ralph-abc.goal.md')] })],
    ['refers to directory', [stateFile(validState), { path: goalFile(), dir: true }], proc({ conversationTurns: [user(0), assistant(5, 'Saved to <root>/repos/ws-1/notes/Plans/ralph-abc.goal.md')] })],
    ['refers elsewhere', [stateFile(validState)], proc({ conversationTurns: [user(0), assistant(5, 'Saved to /Users/x/goal.md')] })],
    ['empty goal heading', [stateFile(validState)], proc({ conversationTurns: [user(0), assistant(1, '## Goal\n\n## Next\nx')] })],
    ['same synthesis intact', [stateFile({ ...validState, goal: okGoal, synthesisTurnIndex: 1 }), { path: goalFile(), text: goalText }], proc()],
    ['same synthesis edited', [stateFile({ ...validState, goal: okGoal, synthesisTurnIndex: 1 }), { path: goalFile(), text: goalText + ' edited' }], proc()],
    ['same synthesis no goal', [stateFile({ ...validState, synthesisTurnIndex: 1 })], proc()],
    ['new synthesis replaces', [stateFile({ ...validState, goal: okGoal, synthesisTurnIndex: 1 }), { path: goalFile(), text: goalText }], proc({ conversationTurns: [user(0), assistant(1, '## Goal\nBuild it'), user(2), assistant(3, '## Goal\nBuild more')] })],
    ['last of several goals', [stateFile(validState)], proc({ conversationTurns: [user(0), assistant(2, '## Goal\nOne\n\n## Goal\nTwo')] })],
    ['crlf goal', [stateFile(validState)], proc({ conversationTurns: [user(0), assistant(2, '## Goal\r\nWindows\r\n')] })],
    ['fraction turn index', [stateFile(validState)], proc({ conversationTurns: [user(0), assistant(1.5, '## Goal\nX')] })],
    ['missing turn index', [stateFile(validState)], proc({ conversationTurns: [user(0), { role: 'assistant', content: '## Goal\nX' }] })],
    ['missing content', [stateFile(validState)], proc({ conversationTurns: [user(0), { role: 'assistant', turnIndex: 1 }] })],
    ['failed status', [stateFile({ ...validState, goal: okGoal })], proc({ status: 'failed' })],
    ['plans is a file', [stateFile(validState), { path: ['repos', WS, 'notes', 'Plans'], text: 'x' }], proc()],
    ['invalid stored state', [{ path: grillingFile(), text: '{"workspaceId":"ws-1"}' }], proc()],
];
const projectCases = [
    ['no state', [], proc()],
    ['other process', [stateFile({ ...validState, processId: 'queue_other', goal: okGoal }), { path: goalFile(), text: goalText }], proc()],
    ['plain', [stateFile(validState)], proc()],
    ['ready', [stateFile({ ...validState, goal: okGoal }), { path: goalFile(), text: goalText }], proc()],
    ['ready no user turns', [stateFile({ ...validState, goal: { ...okGoal, turnIndex: 0 } }), { path: goalFile(), text: goalText }], proc({ conversationTurns: [] })],
    ['user after goal', [stateFile({ ...validState, goal: okGoal }), { path: goalFile(), text: goalText }], proc({ conversationTurns: [user(0), assistant(1, 'x'), user(2)] })],
    ['display-only user after goal', [stateFile({ ...validState, goal: okGoal }), { path: goalFile(), text: goalText }], proc({ conversationTurns: [user(0), assistant(1, 'x'), user(2, { displayOnly: true })] })],
    ['user same turn', [stateFile({ ...validState, goal: okGoal }), { path: goalFile(), text: goalText }], proc({ conversationTurns: [user(1)] })],
    ['running', [stateFile({ ...validState, goal: okGoal }), { path: goalFile(), text: goalText }], proc({ status: 'running' })],
    ['pending ask', [stateFile({ ...validState, goal: okGoal }), { path: goalFile(), text: goalText }], proc({ pendingAskUser: { q: 1 } })],
    ['tampered goal', [stateFile({ ...validState, goal: okGoal }), { path: goalFile(), text: '## Goal\nOther' }], proc()],
    ['missing goal file', [stateFile({ ...validState, goal: okGoal })], proc()],
    ['admitted', [stateFile({ ...validState, goal: okGoal, start: { taskId: 'task9', goalSpec: '## Goal\nS', status: 'admitted', targetKey: 'tk' } }), { path: goalFile(), text: goalText }], proc()],
    ['admitted remote', [stateFile({ ...validState, start: { taskId: 'task9', goalSpec: 'S', status: 'admitted', execution: { workspaceId: 'ws-r', sessionId: 'ralph-r', processId: 'queue_r', remote: true } } })], proc()],
    ['admitted local execution', [stateFile({ ...validState, start: { taskId: 'task9', goalSpec: 'S', status: 'admitted', execution: { workspaceId: 'ws-r', sessionId: 'ralph-r', processId: 'queue_r', remote: false } } })], proc()],
    ['admitting', [stateFile({ ...validState, start: { taskId: 'task9', goalSpec: 'S', status: 'admitting' } })], proc()],
    ['rejected', [stateFile({ ...validState, start: { taskId: 'task9', goalSpec: 'S', status: 'rejected', targetKey: 'x' } })], proc()],
    ['invalid stored state', [{ path: grillingFile(), text: '[]' }], proc()],
];

function fakeStore(p) {
    const updates = [];
    return {
        updates,
        async getProcess(id, ws) { return id === p.id && ws === WS ? p : undefined; },
        async updateProcess(id, patch) { updates.push({ id, patch }); },
    };
}
const PATCH_KEYS = ['ralphGoal', 'ralphApprovedGoalSpec', 'ralphApprovedTargetKey', 'goalFilePath', 'ralphLaunchedSession'];
function patchOf(metadata) {
    const out = {};
    for (const [k, v] of Object.entries(metadata)) if (PATCH_KEYS.includes(k)) out[k] = v;
    return out;
}

async function runProcessCase(kind, [name, files, processView]) {
    const root = tempRoot();
    seed(root, files);
    const view = fill(processView, root);
    const metadata = { workspaceId: WS, type: kind === 'reconcile' ? undefined : 'chat', ralph: { phase: 'grilling', sessionId: SID } };
    if (kind === 'reconcile') delete metadata.type;
    const p = { ...view, metadata };
    const out = { name, files, process: processView };
    try {
        if (kind === 'reconcile') {
            const s = fakeStore(p);
            const state = await mod.reconcileRalphGoal(p, { dataDir: root, store: s });
            out.result = state === undefined ? null : scrub(render(state), root);
            if (s.updates.length) {
                const md = s.updates[0].patch.metadata;
                if (md.type !== 'chat') throw new Error('unexpected type');
                out.patch = scrub(render(patchOf(md)), root);
            } else out.patch = null;
        } else {
            const result = await mod.projectRalphGrillingMetadata(p, root);
            out.patch = result === p ? null : scrub(render(patchOf(result.metadata)), root);
        }
    } catch (e) { out.error = { ...err(e), message: scrub(e.message, root) }; }
    out.after = Object.fromEntries(Object.entries(snapshot(root)).map(([k, v]) => [k, scrub(v, root)]));
    fs.rmSync(root, { recursive: true, force: true });
    return out;
}

// ---------------------------------------------------------------------------
// admit
// ---------------------------------------------------------------------------
const admitCases = [
    ['fresh', [], 'ralph-abc', 'task1'],
    ['invalid session', [], 'ralph_bad', 'task1'],
    ['not ralph prefix', [], 'abc', 'task1'],
    ['ralph prefix only', [], 'ralph-', 'task1'],
    ['same process again', [stateFile({ workspaceId: WS, sessionId: 'ralph-abc', processId: 'queue_task1' })], 'ralph-abc', 'task1'],
    ['other process', [stateFile({ workspaceId: WS, sessionId: 'ralph-abc', processId: 'queue_other' })], 'ralph-abc', 'task1'],
    ['already started', [stateFile({ workspaceId: WS, sessionId: 'ralph-abc', processId: 'queue_task1', start: { taskId: 't', goalSpec: 's', status: 'rejected' } })], 'ralph-abc', 'task1'],
    ['existing session record', [{ path: [...sessionDir(WS, 'ralph-abc'), 'session.json'], text: '{"sessionId":"ralph-abc","workspaceId":"ws-1","phase":"executing"}' }], 'ralph-abc', 'task1'],
    ['corrupt state', [{ path: grillingFile(), text: '{' }], 'ralph-abc', 'task1'],
];

async function runAdmit([name, files, sid, taskId]) {
    const root = tempRoot();
    seed(root, files);
    const input = { id: taskId, type: 'chat', priority: 'normal', payload: { kind: 'chat', mode: 'ask', workspaceId: WS, prompt: 'Build',
        context: { ralph: { phase: 'grilling', sessionId: sid } } } };
    const store = { async getWorkspaces() { return [{ id: WS }]; } };
    const out = { name, files, sid, taskId };
    try {
        await mod.prepareRalphGrilling(input, { dataDir: root, store, enabled: true });
        out.prompt = scrub(input.payload.prompt, root);
    } catch (e) { out.error = { ...err(e), message: scrub(e.message, root) }; }
    // session.json stamps the clock: record only whether it exists.
    out.after = Object.fromEntries(Object.entries(snapshot(root)).map(([k, v]) => [k, k.endsWith('session.json') || k.endsWith('progress.md') ? '<written>' : scrub(v, root)]));
    fs.rmSync(root, { recursive: true, force: true });
    return out;
}

const ownerCases = [
    ['no session', [], { workspaceId: WS }, true],
    ['no data dir', [stateFile({ ...validState, start: { taskId: 't', goalSpec: 's', status: 'admitted', execution: { workspaceId: 'ws-r', sessionId: 'ralph-r', processId: 'queue_r', remote: true } } })], { workspaceId: WS, sessionId: SID }, false],
    ['no state', [], { workspaceId: WS, sessionId: SID }, true],
    ['no start', [stateFile(validState)], { workspaceId: WS, sessionId: SID }, true],
    ['start without execution', [stateFile({ ...validState, start: { taskId: 't', goalSpec: 's', status: 'admitted' } })], { workspaceId: WS, sessionId: SID }, true],
    ['local execution', [stateFile({ ...validState, start: { taskId: 't', goalSpec: 's', status: 'admitted', execution: { workspaceId: 'ws-r', sessionId: 'ralph-r', processId: 'queue_r', remote: false } } })], { workspaceId: WS, sessionId: SID }, true],
    ['remote execution', [stateFile({ ...validState, start: { taskId: 't', goalSpec: 's', status: 'admitted', execution: { workspaceId: 'ws-r', sessionId: 'ralph-r', processId: 'queue_r', remote: true } } })], { workspaceId: WS, sessionId: SID }, true],
    ['corrupt state', [{ path: grillingFile(), text: '{"workspaceId":"ws-1"}' }], { workspaceId: WS, sessionId: SID }, true],
    ['invalid session', [], { workspaceId: WS, sessionId: '../x' }, true],
];

async function runOwner([name, files, child, withDataDir]) {
    const root = tempRoot();
    seed(root, files);
    const out = { name, files, child, withDataDir };
    try {
        const owner = await ownerMod.resolveRalphExecutionOwner(withDataDir ? root : undefined, child);
        out.result = owner === undefined ? null : render(owner);
    } catch (e) { out.error = { ...err(e), message: scrub(e.message, root) }; }
    fs.rmSync(root, { recursive: true, force: true });
    return out;
}

(async () => {
    const golden = { pure, goalPath, store: [], reconcile: [], project: [], admit: [], owner: [] };
    for (const c of ownerCases) golden.owner.push(await runOwner(c));
    for (const s of store) golden.store.push(await runStore(s));
    for (const c of reconcileCases) golden.reconcile.push(await runProcessCase('reconcile', c));
    for (const c of projectCases) golden.project.push(await runProcessCase('project', c));
    for (const c of admitCases) golden.admit.push(await runAdmit(c));
    fs.writeFileSync(path.join(__dirname, 'golden.json'), JSON.stringify(golden, null, 1) + '\n');
    console.log('wrote golden.json');
})();
