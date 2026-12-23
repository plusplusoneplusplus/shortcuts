// Generates golden.json from the server TypeScript that the Rust modules
// messaging::{teams_receipts, teams_delivery, teams_chats} replaced
// (packages/coc/src/server/messaging/*.ts at 9231ba25):
//   git worktree add /tmp/base 9231ba25, build it, then
//   node generate-golden.cjs golden.json /tmp/base/packages/coc/dist/server [runs]
// `runs` is the number of generated scripts; raise it for a longer
// comparison. Rust's tests/teams_relay.rs replays them.
const { EventEmitter } = require('events');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const RealDate = Date;
let now = RealDate.parse('2026-10-06T12:00:00Z');
global.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
};
console.error = () => {};

const server = path.resolve(process.argv[3]);
const RUNS = Number(process.argv[4] ?? 40);
const load = name => require(path.join(server, 'messaging', name));
const { TeamsAnswerRelay } = load('teams-answer-relay.js');
const { TeamsMessageNotSentError } = load('teams-messaging-manager.js');
const { formatTeamsAnswerChunks } = load('teams-answer-format.js');
const { RELAY_ANSWER_TEXT } = load('relay-answer.js');
const { TeamsChatsRuntime, storeConversationId, chatIdFromStore } = load('teams-chats-runtime.js');
const { TeamsOperationError } = require('@plusplusoneplusplus/coc-native');

let seed = 0x7ea;
function random() {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x80000000;
}
const pick = list => list[Math.floor(random() * list.length)];
const chance = p => random() < p;
const DAY = 24 * 60 * 60_000;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'teams-relay-golden-'));
let dirs = 0;
const newDir = () => { const dir = path.join(root, String(dirs++)); fs.mkdirSync(dir); return dir; };
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const nameOf = ids => crypto.createHash('sha256').update(JSON.stringify(ids)).digest('hex') + '.json';
const JUNK = [undefined, null, true, false, 0, 1, -1, 1.5, 6, '', 'x', [], [1], ['a'], ['a b'], [''], {}];

/** Every saved record by its path in the data folder. */
function files(dir, prefix = '') {
    if (!fs.existsSync(dir)) return {};
    return Object.assign({}, ...fs.readdirSync(dir, { withFileTypes: true }).map(entry => {
        const name = prefix + entry.name;
        return entry.isDirectory() ? files(path.join(dir, entry.name), name + '/')
            : { [name]: JSON.parse(fs.readFileSync(path.join(dir, entry.name), 'utf8')) };
    }));
}

const WORKSPACES = ['ws-a', 'ws-b'];
const CHANNEL = 'c 1';
const TEAM = 'té"am';
const MESSAGES = Array.from({ length: 9 }, (_, i) => `m${i}`);
const CHATS = ['queue_t1', 'queue_t2', 'chat-3'];
const LONG = Array.from({ length: 900 }, (_, i) => `Line ${i} of a **long** answer & more.`).join('\n\n');
const TEXTS = ['Short answer', LONG, LONG + '\n\n| a | b |\n|---|---|\n| 1 | 2 |', '```\ncode\n```'];

function relayIn(dir, world = { enabled: false, tasks: new Map(), process: undefined, sends: [], plan: [], midway: undefined }) {
    const queue = Object.assign(new EventEmitter(), { getTask: id => world.tasks.get(id), getAll: () => [] });
    world.relay = new TeamsAnswerRelay({
        dataDir: dir, queue,
        store: {
            getWorkspaces: async () => WORKSPACES.map(id => ({ id, name: `Repo <${id}>` })),
            getProcess: async () => world.process,
        },
        isEnabled: () => world.enabled, isBotManagedConversationsEnabled: () => true,
        target: () => ({ connected: true, teamId: TEAM, channelId: CHANNEL }),
        send: async (text, rootId) => {
            world.sends.push([text, rootId]);
            const result = world.plan.shift() ?? { id: `sent-${world.sends.length}` };
            if (world.midway?.after === world.sends.length) world.midway.run();
            if (result.id !== undefined) return result.id;
            if (result.refused === 'plain') throw new TeamsMessageNotSentError();
            if (result.refused === 'typed') {
                throw Object.assign(new TeamsOperationError('no', 'graph', 'rate-limited', 'rejected'), { retryAfterMs: result.retryAfterMs });
            }
            throw new Error('unknown');
        },
    });
    return world;
}

const attempt = async run => {
    try { return { value: await run() }; } catch (error) { return { error: error.message }; }
};

const messageOf = (id, replyTo) => ({ messageId: id, channelId: CHANNEL, text: 'x', senderAadId: 'u', ...(replyTo ? { replyToMessageId: replyTo } : {}) });

const OPS = {
    async admitNew(world) {
        const op = { ws: pick(WORKSPACES), message: pick(MESSAGES), replyTo: chance(.3) ? pick(MESSAGES) : null, task: `t${1 + Math.floor(random() * 6)}`, only: chance(.15), reject: chance(.1) };
        world.enabled = true;
        const enqueue = async id => { if (op.reject) throw new Error('refused'); return id; };
        const result = await attempt(() => world.relay.admitNew(messageOf(op.message, op.replyTo), op.ws, enqueue, op.task,
            op.only ? { admissionOnly: true, prompt: 'x' } : undefined));
        return { ...op, result };
    },
    async admitFollowUp(world) {
        const op = { ws: pick(WORKSPACES), message: pick(MESSAGES), process: pick(CHATS), task: `f${Math.floor(random() * 9)}`, only: chance(.15), reject: chance(.1) };
        world.enabled = true;
        const result = await attempt(() => world.relay.admitFollowUp(messageOf(op.message), { id: op.process, metadata: { workspaceId: op.ws } },
            async id => { op.request = id; if (op.reject) throw new Error('refused'); return { taskId: op.task }; }, op.task, op.only));
        return { ...op, result };
    },
    async acknowledge(world) {
        if (chance(.5)) {
            const op = { task: pick([...world.relay.bindings.values()])?.value.taskId ?? 't1' };
            await world.relay.acknowledged(op.task);
            return op;
        }
        const op = { message: pick(MESSAGES) };
        await world.relay.acknowledgedMessage(messageOf(op.message));
        return op;
    },
    async ended(world) {
        const row = pick([...world.relay.bindings.values()])?.value;
        if (!row) return null;
        const task = { id: row.requestId ? pick([row.taskId, 'other-task']) : row.taskId, repoId: chance(.9) ? row.workspaceId : 'ws-x',
            processId: chance(.8) ? row.processId : undefined, status: pick(['completed', 'failed', 'cancelled', 'running']),
            payload: row.requestId ? { relayRequestId: row.requestId } : {} };
        world.relay.onTerminal(task);
        return { id: task.id, ws: task.repoId, process: task.processId ?? null, status: task.status, request: row.requestId ?? null };
    },
    async select(world) {
        const op = { root: pick(MESSAGES), ws: pick(WORKSPACES), process: chance(.2) ? null : pick(CHATS), task: chance(.3) ? 't1' : null, command: chance(.5) ? `c${Math.floor(random() * 5)}` : null };
        world.relay.saveThreadSelection(CHANNEL, op.root, op.ws, op.process, op.task ?? undefined, op.command ?? undefined);
        return op;
    },
    async command(world) {
        const op = { root: pick(MESSAGES), command: `c${Math.floor(random() * 5)}` };
        op.before = world.relay.hasCommand(messageOf(op.command, op.root));
        world.relay.recordCommand(messageOf(op.command, op.root));
        return op;
    },
    async found(world) {
        const op = { root: pick(MESSAGES) };
        world.enabled = true;
        world.relay.recordDiscoveredRoot(TEAM, messageOf(op.root));
        return op;
    },
    async seen(world) {
        const op = { root: pick(MESSAGES), message: `r${Math.floor(random() * 4)}`, seenAt: now - Math.floor(random() * 3) * 1000 };
        const msg = { ...messageOf(op.message, op.root), createdDateTime: new RealDate(op.seenAt).toISOString() };
        op.before = world.relay.hasSeenReply(TEAM, msg);
        world.relay.recordSeenReply(TEAM, msg);
        return op;
    },
    async sent(world) {
        const op = { root: pick(MESSAGES), message: pick(['o1', 'o2', 'bad id', '']) };
        world.relay.recordOutbound(TEAM, CHANNEL, op.root, op.message);
        return op;
    },
    async release(world) {
        const [file, entry] = pick([...world.relay.bindings.entries()]) ?? [];
        if (!file || chance(.5)) return null;
        const op = { ws: entry.value.workspaceId, message: entry.value.messageId, state: pick(['releasing', 'released']) };
        world.relay.update(file, entry.value.status, { releaseState: op.state });
        return op;
    },
    async wait() {
        const op = { ms: pick([500, 1_000, 5_000, 60_000, 31 * DAY]) };
        now += op.ms;
        return op;
    },
    async deliver(world) {
        const open = [...world.relay.bindings.values()].filter(({ value }) => ['awaiting', 'retryable'].includes(value.status) && !value.admissionOnly && !value.releaseState);
        const row = pick([...open, ...open.filter(({ value }) => value.answerHash), ...open.filter(({ value }) => value.answerHash)])?.value;
        if (!row) return null;
        const op = { task: row.taskId, text: row.answerHash && chance(.9) ? world.texts?.get(row.messageId) ?? 0 : Math.floor(random() * TEXTS.length),
            plan: [], midway: chance(.5) ? { after: 1, root: row.rootId, ws: pick(WORKSPACES), process: pick(CHATS) } : null };
        (world.texts ??= new Map()).set(row.messageId, op.text);
        for (let i = 0; i < 4; i++) {
            op.plan.push(chance(.8) ? { id: `p${i}` } : pick([{ id: '' }, { id: 'no spaces' }, { refused: 'plain' }, { refused: 'typed', retryAfterMs: 90_000 }, { refused: 'typed' }, { unknown: true }]));
        }
        world.enabled = true;
        world.sends.length = 0;
        world.plan = structuredClone(op.plan);
        world.midway = op.midway && { after: op.midway.after, run: () => world.relay.saveThreadSelection(CHANNEL, op.midway.root, op.midway.ws, op.midway.process) };
        world.process = undefined;
        const getProcess = world.relay.deps.store.getProcess;
        world.relay.deps.store.getProcess = async (id, ws) => {
            const value = [...world.relay.bindings.values()].find(({ value }) => world.relay.active.size && value.taskId === op.task && value.processId === id && value.workspaceId === ws)?.value;
            const active = [...world.relay.active].map(file => world.relay.bindings.get(file).value)[0] ?? value;
            return { id, title: 'Chat & title', status: 'completed', metadata: { workspaceId: ws, queueTaskId: op.task }, conversationTurns: [
                { role: 'user', content: 'q', relayRequestId: active.requestId }, { role: 'assistant', content: TEXTS[op.text] }] };
        };
        // A failed or cancelled task would send fixed text instead; those are the outcome table's.
        for (const [file, { value }] of world.relay.bindings) {
            if (value.taskId === op.task && value.terminalStatus && value.terminalStatus !== 'completed') world.relay.update(file, value.status, { terminalStatus: 'completed' });
        }
        await world.relay.reconcileTask(op.task);
        world.relay.deps.store.getProcess = getProcess;
        clearTimeout(world.relay.retryTimer);
        op.sends = world.sends.map(([text, rootId]) => [crypto.createHash('sha256').update(text).digest('hex'), rootId]);
        return op;
    },
    async restart(world, dir) {
        world.relay.dispose();
        relayIn(dir, world);
        return { result: await attempt(() => world.relay.restore()) };
    },
};

// A half-sent answer as older servers saved it: no source, maybe no attribution.
OPS.older = async (world, dir) => {
    const [file, entry] = pick([...world.relay.bindings.entries()].filter(([, { value }]) => value.status === 'awaiting' && !value.answerHash)) ?? [];
    if (!file) return null;
    const text = pick([1, 2]);
    (world.texts ??= new Map()).set(entry.value.messageId, text);
    const label = path.basename(file).slice(0, 10);
    const row = { ...entry.value, nextPart: 1, partCount: formatTeamsAnswerChunks(TEXTS[text], label).length + (chance(.1) ? 1 : 0),
        answerHash: crypto.createHash('sha256').update(TEXTS[text]).digest('hex'), ...(chance(.6) ? { attribution: 'compact' } : {}) };
    write(file, JSON.stringify(row));
    return { file: path.relative(dir, file).split(path.sep).join('/'), row, ...await OPS.restart(world, dir) };
};

const WEIGHTS = { admitNew: 4, admitFollowUp: 5, acknowledge: 5, ended: 3, select: 1, command: 1, found: 1, seen: 2, sent: 1, release: 1, wait: 2, deliver: 10, restart: 1, older: 2 };
const BAG = Object.entries(WEIGHTS).flatMap(([name, weight]) => Array(weight).fill(name));

async function scripts() {
    const out = [];
    for (let run = 0; run < RUNS; run++) {
        const dir = newDir();
        const world = relayIn(dir);
        const start = now;
        const steps = [];
        let before = {};
        for (let i = 0; i < 40; i++) {
            const name = pick(BAG);
            world.enabled = false;
            const at = now;
            const op = await OPS[name](world, dir);
            if (!op) continue;
            world.enabled = false;
            const after = files(dir);
            const changed = {};
            for (const file of new Set([...Object.keys(before), ...Object.keys(after)])) {
                if (JSON.stringify(before[file]) !== JSON.stringify(after[file])) changed[file] = after[file] ?? null;
            }
            before = after;
            const asked = { root: pick(MESSAGES), message: pick(MESSAGES), process: pick(CHATS) };
            const relay = world.relay;
            const thread = messageOf('q', asked.root);
            // How a part of this message's answer is headed.
            const label = nameOf([TEAM, CHANNEL, asked.message]).slice(0, 10);
            const answers = {
                roots: relay.threadRoots(TEAM, CHANNEL),
                selection: relay.getThreadSelection(thread),
                has: relay.hasInbound(messageOf(asked.message)),
                admitted: relay.hasInbound(messageOf(asked.message), false),
                own: ['o1', 'x'].map(id => relay.isOwnReply(TEAM, { ...messageOf(id, asked.root), text: `<p>CoC · Request ${label} · Part 1/2</p>` })),
            };
            steps.push({ op: name, at, ...op, changed, asked: { ...asked, label }, answers });
        }
        world.relay.dispose();
        out.push({ start, steps });
    }
    return out;
}

/** What the old relay sent for every state of a request and its chat. */
async function outcomes() {
    const rows = [];
    const statuses = [null, 'running', 'completed', 'failed', 'cancelled'];
    for (const followUp of [false, true]) for (const task of statuses) for (const receipt of [null, 'completed', 'failed', 'cancelled'])
    for (const chat of statuses) for (const found of [true, false]) for (const answered of [true, false]) for (const closed of [true, false]) {
        const terminal = ['completed', 'failed', 'cancelled'].includes(task);
        // The relay saves a follow-up's task status on its receipt first.
        if (followUp && terminal && !receipt) continue;
        // A chat's first user turn is the request.
        if (!followUp && !found && !answered && closed) continue;
        const world = relayIn(newDir());
        world.enabled = true;
        const process = followUp ? 'chat-3' : 'queue_t1';
        let request;
        if (followUp) {
            await world.relay.admitFollowUp(messageOf('m0'), { id: process, metadata: { workspaceId: 'ws-a' } }, async id => { request = id; return {}; }, 't1');
        } else await world.relay.admitNew(messageOf('m0'), 'ws-a', async id => id, 't1');
        const [file] = [...world.relay.bindings.keys()];
        world.relay.update(file, 'awaiting', receipt ? { terminalStatus: receipt } : {});
        if (task) world.tasks.set('t1', { id: 't1', repoId: 'ws-a', processId: process, status: task, payload: { relayRequestId: request } });
        world.process = chat ? { id: process, status: chat, metadata: { workspaceId: 'ws-a', queueTaskId: 't1' }, conversationTurns: [
            ...(found ? [{ role: 'user', content: 'q', relayRequestId: request }] : []),
            ...(answered ? [{ role: 'assistant', content: 'The answer' }] : []),
            ...(closed ? [{ role: 'user', content: 'next' }] : [])] } : undefined;
        // Without a stored chat there are no turns.
        if (!chat && (found || answered || closed)) continue;
        await world.relay.reconcileTask('t1');
        world.relay.dispose();
        const text = world.sends[0]?.[0];
        const outcome = !text ? 'wait' : text.includes(RELAY_ANSWER_TEXT.cancelled) ? 'cancelled'
            : text.includes(RELAY_ANSWER_TEXT.failed) ? 'failed' : text.includes('The answer') ? 'answer' : text;
        rows.push([followUp, task, receipt, chat, found, answered, closed, outcome]);
    }
    return rows;
}

/** Saved records with one field at a time replaced by junk, and what loading them said. */
async function malformed() {
    const ids = { teamId: TEAM, channelId: CHANNEL };
    const receipt = { version: 1, workspaceId: 'ws-a', ...ids, messageId: 'm0', rootId: 'm0', taskId: 't1', processId: 'queue_t1',
        requestId: '00000000-0000-4000-8000-000000000000', status: 'retryable', admissionOnly: true, createdAt: '2026-10-06T10:00:00.000Z', releaseState: 'released',
        selectedWorkspaceId: 'ws-b', selectedProcessId: null, selectedTaskId: 't', commandIds: ['c'], answerHash: 'a'.repeat(64), attribution: 'compact',
        answerContext: 'x', sourceContext: 'y'.repeat(140), continuationNoticeSent: true, acceptedMessageId: 'a:1', sentMessageIds: ['s'],
        lastReplyAt: '2026-10-06T10:00:00.000Z', lastReplyIds: ['r'], partCount: 3, nextPart: 3, retryCount: 5, terminalStatus: 'failed', nextAttemptAt: '2026-10-06T10:00:00.000Z' };
    const selection = { version: 1, ...ids, rootId: 'm0', workspaceId: 'ws-a', processId: null, taskId: 't', updatedAt: '2026-10-06T10:00:00.000Z', commandIds: ['c'], extra: 1 };
    const found = { ...ids, rootId: 'm0', commandIds: ['c'], extra: 1 };
    const name = nameOf([TEAM, CHANNEL, 'm0']);
    const kinds = [[`repos/ws-a/teams-answer-relay/${name}`, receipt], [`repos/ws-a/teams-thread-roots/${name}`, selection], [`teams-thread-discovery/${name}`, found]];
    const cases = [];
    // [kind, key, junk] replaces a field; without junk the field is missing.
    for (const [kind, [file, base]] of kinds.entries()) {
        const fields = Object.keys(base).flatMap(key => JUNK.map(junk => [key, junk]));
        if (kind === 0) fields.push(['answerContext', 'z'.repeat(141)], ['nextPart', 4], ['partCount', undefined], ['retryCount', 6]);
        for (const [key, junk] of fields) cases.push({ change: [kind, key, junk].slice(0, junk === undefined ? 2 : 3), saved: { [file]: JSON.stringify({ ...base, [key]: junk }) } });
        for (const text of [JSON.stringify(base), 'null', '[]', '"x"']) cases.push({ saved: { [file]: text } });
    }
    const moved = `repos/ws-b/teams-answer-relay/${name}`;
    cases.push({ saved: { [kinds[0][0]]: JSON.stringify(receipt), [moved]: JSON.stringify({ ...receipt, workspaceId: 'ws-b' }) } });
    cases.push({ saved: { [moved]: JSON.stringify(receipt) } });
    cases.push({ saved: { [`repos/gone/teams-thread-roots/${name}`]: JSON.stringify({ ...selection, workspaceId: 'gone' }) } });
    cases.push({ saved: { [`repos/ws-a/teams-answer-relay/notes.json`]: '{' } });
    const results = await Promise.all(cases.map(async ({ change, saved }) => {
        const dir = newDir();
        for (const [file, text] of Object.entries(saved)) write(path.join(dir, file), text);
        const { relay } = relayIn(dir);
        const { error } = await attempt(() => relay.restore());
        relay.dispose();
        return { ...(change ? { change } : { saved }), error: error ?? null, roots: error ? null : relay.threadRoots(TEAM, CHANNEL) };
    }));
    return { records: kinds, cases: results };
}

function settings() {
    const full = { groups: 'all', doNotDisturb: true, muted: ['a', 'é'], storeAccount: { provider: 'teams', userId: 'u' }, extra: 1 };
    const rows = [null, '', '{', 'null', '[]', '"x"', ...Object.keys(full).flatMap(key => [...JUNK, 'off', { provider: 'x' }, ['a', 1]].map(junk => JSON.stringify({ ...full, [key]: junk })))];
    return rows.map(text => {
        const dir = newDir();
        const file = path.join(dir, 'messaging/teams-chats.json');
        if (text !== null) write(file, text);
        const runtime = new TeamsChatsRuntime({ dataDir: dir, openStore: null, teams: { getIc3Region: () => null, onIc3RegionChange: () => () => {} } });
        const before = runtime.status.settings;
        runtime.setMuted('19:x@y', true);
        runtime.dispose();
        return { text, before, after: fs.readFileSync(file, 'utf8') };
    });
}

function chatIds() {
    const chats = ['19:abc_DEF-1.2@thread.v2', 'é 😀%', '', '48:notes', 'a/b'].map(id => [id, storeConversationId(id)]);
    const stored = ['chat/', 'chat/a%20b', 'chat/%', 'chat/%zz', 'chat/%ff', 'chat/%C3%A9é', 'channel/x/y', 'thread/a', '', 'Chat/a'].map(id => [id, chatIdFromStore(id) ?? null]);
    return { chats, stored };
}

(async () => {
    const golden = { team: TEAM, channel: CHANNEL, workspaces: WORKSPACES, texts: TEXTS, scripts: await scripts(), outcomes: await outcomes(), malformed: await malformed(), settings: settings(), chatIds: chatIds() };
    fs.writeFileSync(process.argv[2], JSON.stringify(golden) + '\n');
    fs.rmSync(root, { recursive: true, force: true });
})();
