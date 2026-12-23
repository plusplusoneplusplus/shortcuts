// Records golden.json from the TypeScript relays Rust replaced. Usage:
//   node generate-golden.cjs <bundle of the old browser-control-relay and dashboard-discovery-relay>
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { drive } = require('./drive.cjs');
const old = require(path.resolve(process.argv[2]));

let seed = 20261223;
const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};
const pick = list => list[Math.floor(random() * list.length)];
const chance = p => random() < p;
const clone = value => JSON.parse(JSON.stringify(value));

const WINDOWS = ['a', 'b', "a'", 'c'];
const SPACES = ['w', 'x', 'y'];
const PROCESSES = ['p', 'q'];
const frame = { id: 'f1', origin: 'https://fixture.test', name: '', document: 'd1', status: 'ready', depth: 0 };
const child = { ...frame, id: 'f2', parent: 'f1', document: 'd2', depth: 1 };
const element = { ref: 'e1', role: 'button', name: 'Go', depth: 0, frame: 'f1' };
const good = {
    frame: 'f1', document: 'd1', frames: [frame, child], elements: [element, { ...element, ref: 'e2', checked: true, frame: 'f2' }],
    interactiveElements: [element], tab: 't', title: 'T', url: 'https://fixture.test/', truncated: 'more', text: 'x', textTotal: 1,
    tabs: [{ id: 't', title: 'T', url: '', engine: 'electron' }], value: { a: 1 }, valueJson: '{}', valueTruncated: false,
    image: { mimeType: 'image/jpeg', data: 'QUJD' }, handoffNote: 'done',
};
const ODD = [null, true, false, 0, 1, -1, 1.5, 9, 9007199254740992, '', ' ', '\u00a0', 'f1', 'f2', 'f 1', 'a|b', '[x]', '\ufeffx', 'e01', 'e0', 'e10', 'x1', 'ready', 'loading',
    'webview2', 'image/png', 'QUI=', 'QQ==', 'Q===', '=', 'QU-D', 'x'.repeat(161), 'x'.repeat(257), '😀'.repeat(128), '😀'.repeat(129), 'x'.repeat(513), 'x'.repeat(1025), [], {}, [null], ['f1'], [{}]];

/** One random change somewhere inside a value. */
function mutate(root, extra = []) {
    const spots = [];
    const walk = value => {
        if (!value || typeof value !== 'object') return;
        for (const key of Object.keys(value)) { spots.push([value, key]); walk(value[key]); }
    };
    walk(root);
    const [holder, key] = pick(spots);
    const kind = random();
    if (kind < 0.2) { if (Array.isArray(holder)) holder.splice(Number(key), 1); else delete holder[key]; }
    else if (kind < 0.3 && Array.isArray(holder)) holder.push(clone(holder[key]));
    else if (kind < 0.4 && !Array.isArray(holder)) holder[pick(['private', 'sessionId', 'type'])] = 'x';
    else holder[key] = clone(pick([...ODD, ...extra]));
    return root;
}

function browserReply() {
    if (chance(0.15)) return { ok: false, error: 'desktop said no' };
    if (chance(0.05)) return pick([{ ok: false }, { ok: 'true' }, {}]);
    return { ok: true, result: pick([{ tabs: [] }, { frame: 'f1', document: 'd1', frames: [frame] }, { frame: 'f1', document: 'd1' }, { frame: 1 }, null]) };
}

function browserScript() {
    const steps = [];
    const calls = [];
    const checks = [];
    const length = 12 + Math.floor(random() * 22);
    const turnOf = new Map();
    const takeover = chance(0.7);
    for (let i = 0; i < length; i++) {
        const window = pick(WINDOWS), workspace = pick(SPACES), process = pick(PROCESSES);
        const call = calls.length && chance(0.95) ? pick(calls.slice(-4)) : 999;
        const known = steps[call];
        const owner = known && chance(0.8) ? steps[call].guess : window;
        const kind = i < 2 ? 0 : random();
        const list = chance(0.5) ? undefined : Array.from({ length: 1 + Math.floor(random() * 3) }, () => pick([...SPACES, '', 7]));
        if (kind < 0.16) steps.push({ op: 'advertise', window, workspace: chance(0.05) ? pick(['', null, 4]) : workspace, focused: chance(0.03) ? 'yes' : chance(0.6), background: list, supported: chance(0.8) });
        else if (kind < 0.2) steps.push({ op: 'clear', window, background: list });
        else if (kind < 0.23) steps.push({ op: 'disconnect', window });
        else if (kind < 0.48) {
            const command = { action: pick(['tabs', 'snapshot', 'read', 'frames', 'click', 'open', 'paste_html', 'request_human']) };
            const turn = chance(0.75) ? turnOf.get(workspace + process) ?? pick(['t1', 't2']) : undefined;
            if (turn) turnOf.set(workspace + process, chance(0.9) ? turn : pick(['t1', 't2', 't3']));
            calls.push(steps.length);
            const shown = [...steps].reverse().find(step => step.op === 'advertise' && (step.workspace === workspace || step.background?.includes(workspace)));
            steps.push({ op: 'execute', workspace, process, command, tab: chance(0.3) ? 't1:view' : undefined, signal: chance(0.3) ? pick(['s1', 's2']) : undefined,
                turn, observed: chance(0.3) ? pick([0, 1, -1, 2]) : undefined, input: chance(0.1) ? false : undefined, guess: shown?.window ?? window });
        } else if (kind < 0.62) steps.push({ op: 'reply', window: owner, call, reply: browserReply() });
        else if (kind < 0.66) steps.push({ op: 'waiting', window: owner, call, waiting: chance(0.05) ? 'no' : chance(0.6) });
        else if (kind < 0.76) {
            const checkId = chance(0.05) ? pick(['', 'a b', 5]) : `k${Math.floor(random() * 6)}`;
            const chat = known && chance(0.85) ? known : { workspace, process, turn: 't1' };
            checks.push([checkId, chat.guess ?? window]);
            steps.push({ op: 'check', window: chat.guess ?? window, message: { type: 'browser-navigation-check', checkId, workspaceId: chat.workspace, processId: chat.process, turnId: chat.turn ?? 't1',
                url: pick(['https://mail.example.com/', 'https://example.com/x', 'https://other.test/', 'http://localhost:3000/', 'about:blank', 'nonsense', `https://e.com/${'x'.repeat(chance(0.02) ? 8200 : 1)}`, 5]) } });
        } else if (kind < 0.84) {
            const [checkId, from] = checks.length ? pick(checks.slice(-3)) : ['k1', window];
            steps.push({ op: 'answer', window: chance(0.9) ? from : window, checkId, answer: pick(['once', 'always', 'deny', 'once', 'later']) });
        } else if (kind < 0.91 && takeover) {
            const chat = known && chance(0.9) ? known : { workspace, process, turn: 't1' };
            steps.push({ op: 'takeover', window: chat.guess ?? window, state: chance(0.03) ? null : { workspaceId: chat.workspace, processId: chat.process, turnId: chat.turn ?? 't1', routingRef: 'r',
                status: pick(['agent', 'taking-over', 'human', 'checking', 'terminated', 'odd']) } });
        } else if (kind < 0.93) steps.push({ op: 'revision', workspace, process });
        else if (kind < 0.95) steps.push({ op: 'finish', workspace, process });
        else if (kind < 0.965) steps.push({ op: 'abort', signal: pick(['s1', 's2']) });
        else if (kind < 0.985) { steps.push({ op: 'policy', policy: { [pick(['enabled', 'takeover', 'cursor', 'approval'])]: chance(0.4) } }); if (chance(0.7)) steps.push({ op: 'sync' }); }
        else steps.push({ op: 'break', window, broken: chance(0.7) });
    }
    return { relay: 'browser', policy: { takeover, cursor: chance(0.5), approval: chance(0.9) }, steps };
}

/** Many answers to one kind of command, each read on its own. */
function resultScript() {
    const steps = [{ op: 'advertise', window: 'a', workspace: 'w', focused: true }];
    for (let i = 0; i < 12; i++) {
        const result = clone(good);
        for (const key of Object.keys(result)) if (!['frame', 'document', 'frames'].includes(key) && chance(0.6)) delete result[key];
        if (chance(0.3)) delete result.frames;
        const edits = Math.floor(random() * 3);
        for (let n = 0; n < edits; n++) if (Object.keys(result).length) mutate(result);
        steps.push({ op: 'execute', workspace: 'w', process: 'p', command: { action: pick(['tabs', 'snapshot', 'frames']) }, turn: 't1' });
        steps.push({ op: 'reply', window: 'a', call: steps.length - 1, reply: { ok: true, result } });
    }
    return { relay: 'browser', steps };
}

const server = { serverIdentity: 's1', workspaceId: 'w' };
const rows = [
    { serverLabel: 'Local', serverKind: 'local', workspaceId: 'w', workspaceLabel: 'W', type: 'repo', online: true, serverIdentity: 's1' },
    { serverLabel: 'Far', serverKind: 'ssh', workspaceId: 'w', workspaceLabel: 'W', type: 'group', online: false, serverIdentity: 's2' },
    { serverLabel: 'Unknown', serverKind: 'url', workspaceId: 'w', workspaceLabel: 'W', type: 'repo', online: false },
];
const DASH_ODD = ['s1', 's2', 'w', 'local', 'devtunnel', 'verified', 'unverified', 'group', 'other', 2, 3];

function dashboardScript() {
    const steps = [];
    const asked = [];
    const length = 8 + Math.floor(random() * 20);
    for (let i = 0; i < length; i++) {
        const window = pick(WINDOWS), workspace = pick(['w', 'x']);
        const kind = i < 1 ? 0 : random();
        if (kind < 0.2) steps.push({ op: 'advertise', window, workspace: chance(0.05) ? pick(ODD) : workspace, revision: chance(0.05) ? pick(ODD) : pick(['r1', 'r1', 'r2']), focused: chance(0.03) ? null : chance(0.6) });
        else if (kind < 0.25) steps.push({ op: 'disconnect', window });
        else if (kind < 0.55) {
            const query = chance(0.5) ? undefined : { target: clone(server), title: pick(['fix', ' FIX ', 'É', 'ΟΔΟΣ', 'x']), limit: pick([1, 2, 20]), offset: pick([0, 0, 1]) };
            if (query && chance(0.2)) mutate(query);
            const shown = [...steps].reverse().find(step => step.op === 'advertise' && step.workspace === workspace);
            asked.push(steps.length);
            steps.push({ op: 'ask', workspace: chance(0.03) ? ' ' : workspace, query, signal: chance(0.2) ? pick(['s1', 's2']) : undefined, guess: shown?.window ?? window });
        } else if (kind < 0.93) {
            const call = asked.length ? pick(asked.slice(-3)) : 999;
            const question = steps[call];
            const query = question?.query;
            let value;
            if (query) {
                const titles = ['Fix it', 'prefix', 'École é', 'οδος ΟΔΟΣ', 'xx'].filter(title => chance(0.1) || title.toLowerCase().includes(String(query.title).trim().toLowerCase()));
                const conversations = titles.slice(0, Number(query.limit) || 1).map((title, n) => ({ processId: `c${n}`, title }));
                value = { result: { target: clone(server), serverLabel: 'S', workspaceLabel: 'W', serverKind: 'local', verification: 'verified',
                    total: chance(0.9) ? conversations.length + (Number(query.offset) || 0) : 7, conversations } };
            } else value = { workspaces: clone(rows).filter(() => chance(0.8)) };
            if (chance(0.45)) mutate(value, DASH_ODD);
            steps.push({ op: 'reply', window: question && chance(0.9) ? question.guess : window, call, kind: chance(0.95) ? (query ? 'chats' : 'workspaces') : pick(['chats', 'workspaces']),
                reply: chance(0.1) ? pick([{ ok: false }, {}, { ok: 1 }]) : { ok: true, ...value } });
        } else if (kind < 0.97) steps.push({ op: 'abort', signal: pick(['s1', 's2']) });
        else steps.push({ op: 'break', window, broken: chance(0.7) });
    }
    return { relay: 'dashboard', steps };
}

async function main() {
    const cases = [];
    const seen = new Map();
    const record = async (count, make) => {
        for (let kept = 0; kept < count;) {
            const script = JSON.parse(JSON.stringify(make()));
            for (const step of script.steps) delete step.guess;
            let log;
            // The old code let a closed socket's error out of a settings change; nothing to compare.
            try { log = await drive(script.relay === 'browser' ? old.BrowserControlRelay : old.DashboardDiscoveryRelay, script); } catch (error) {
                if (error.message !== 'closed socket') throw error;
                continue;
            }
            for (const step of log) for (const [, end] of step.ended) {
                const name = `${script.relay}: ${end.error ?? 'ok'}`;
                seen.set(name, (seen.get(name) ?? 0) + 1);
            }
            // Only what happened, by step.
            const happened = Object.fromEntries(log.flatMap((step, index) => (step.sent.length || step.ended.length ? [[index, step]] : [])));
            cases.push({ ...script, happened });
            kept++;
        }
    };
    await record(350, browserScript);
    await record(70, resultScript);
    await record(350, dashboardScript);
    fs.writeFileSync(path.join(__dirname, 'golden.json'), `[\n${cases.map(entry => JSON.stringify(entry)).join(',\n')}\n]\n`);
    console.log(cases.length, 'scripts', cases.reduce((sum, entry) => sum + entry.steps.length, 0), 'steps');
    for (const [name, n] of [...seen].sort((a, b) => b[1] - a[1])) console.log(n, name);
}
void main();
