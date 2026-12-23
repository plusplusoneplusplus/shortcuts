// Generates golden.json from the server TypeScript that the Rust `messaging`
// state modules replaced (packages/coc/src/server/messaging/*.ts at BASE):
//   git worktree add /tmp/base 9231ba25, build it, then
//   node generate-golden.cjs golden.json /tmp/base/packages/coc/dist/server [runs]
// `runs` is the number of generated operation scripts per stateful module;
// raise it for a longer comparison. Rust's tests/messaging_state.rs replays it.
const fs = require('fs');
const os = require('os');
const path = require('path');

const server = path.resolve(process.argv[3]);
const RUNS = Number(process.argv[4] ?? 6);
const load = name => require(path.join(server, 'messaging', name));
const { WhatsAppBindings } = load('whatsapp-bindings.js');
const { TeamsUserStateStore } = load('teams-user-state.js');
const { TeamsChannelBindings, TeamsChannelBindingError } = load('teams-channel-binding.js');
const { TeamsAttemptStore } = load('teams-attempt-store.js');
const { PendingImages, PendingImagesError } = load('pending-images.js');
const { chunkEchoMatches, echoText } = load('connector-echo.js');
const { MessagingJobNotices, isMessagingJobOrigin } = load('job-notices.js');
const { NativeDatabase } = require('@plusplusoneplusplus/coc-native');

let seed = 0xc0c;
function random() {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x80000000;
}
const pick = list => list[Math.floor(random() * list.length)];
const NOW = Date.parse('2026-10-06T12:00:00Z');
const MIN = 60_000, DAY = 24 * 60 * MIN;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'messaging-state-golden-'));
let dirs = 0;
const newDir = () => { const dir = path.join(root, String(dirs++)); fs.mkdirSync(dir); return dir; };
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
const JUNK = [undefined, null, true, false, 0, 1, -1, 1.5, 2 ** 53, '', 'x', [], [1], ['a'], [''], [null], {}, { a: 1 }];

/** `base` with each key, one at a time, replaced by each junk value. */
function mutations(base, keys = Object.keys(base)) {
    return [base, ...keys.flatMap(key => JUNK.map(junk => ({ ...base, [key]: junk })))];
}

function selections() {
    const state = { selectedRepo: 'a', topics: { b: 'p1', 7: null, 1: 'p2' }, outboundIds: ['m1'], later: { keep: [1.50, 1e21] } };
    const texts = [null, '', '{', 'null', '[]', '"x"', '\ufeff{}', JSON.stringify(state, null, 2),
        JSON.stringify({ ...state, outboundIds: Array.from({ length: 2000 }, (_, i) => `m${i}`) }),
        ...mutations({ selectedRepo: null, topics: {}, outboundIds: [] }).map(value => JSON.stringify(value))];
    return texts.map(text => {
        const dir = newDir();
        const file = path.join(dir, 'messaging/whatsapp/native/state.json');
        if (text !== null) write(file, text);
        let bindings;
        try { bindings = new WhatsAppBindings(dir); }
        catch (error) { return { text, error: error.message }; }
        const before = { repo: bindings.selectedRepo, topic: bindings.topic('b') };
        bindings.selectTopic('b', 'p9');
        bindings.selectTopic('10', null);
        bindings.selectRepo('é"\n');
        bindings.recordOutbound('new');
        let empty;
        try { bindings.recordOutbound(''); } catch (error) { empty = error.message; }
        return { text, before, empty, after: read(file), known: ['m1', 'm0', 'new'].map(id => bindings.isKnownMessage(id)) };
    });
}

function receipts() {
    const row = { groupJid: 'g', workspaceId: 'ws', processId: 'p', taskId: 't', inboundId: 'i', outboundIds: ['o'], nextPart: 0, status: 'queued' };
    const full = { ...row, admissionPending: true, answerHash: 'h', header: 'H', questionIds: ['q'], sourceMessageIds: ['s'], releaseState: 'releasing', notice: true };
    const texts = [null, '', '[', '{}', 'null', '[]', '[null]', '[[]]', JSON.stringify([row, full], null, 1),
        ...mutations(full).map(value => JSON.stringify([value])),
        ...['queued', 'sending', 'delivered', 'done', 'constructor'].map(status => JSON.stringify([{ ...row, status }])),
        ...['releasing', 'released', 'gone'].map(releaseState => JSON.stringify([{ ...row, releaseState }]))];
    return texts.map(text => {
        const dir = newDir();
        if (text !== null) write(path.join(dir, 'repos/ws/whatsapp-native-bindings.json'), text);
        try { return { text, rows: JSON.stringify(new WhatsAppBindings(dir).load('ws')) }; }
        catch { return { text, rows: null }; }
    });
}

function users() {
    const saved = { u: { selectedRepo: 'r', selectedTopic: null, lastActiveTopic: 't', extra: 1 }, 2: { selectedRepo: null, selectedTopic: 'x', lastActiveTopic: null } };
    return [null, '', '{', JSON.stringify(saved)].map(text => {
        const dir = newDir();
        const file = path.join(dir, 'teams-user-state.json');
        if (text !== null) write(file, text);
        const store = new TeamsUserStateStore(dir);
        const steps = [];
        for (let i = 0; i < 12; i++) {
            const user = pick(['u', '2', 'new', '10']);
            if (random() < 0.4) steps.push({ user, state: { ...store.get(user) } });
            else {
                const patch = {};
                for (const key of ['selectedRepo', 'selectedTopic', 'lastActiveTopic']) if (random() < 0.5) patch[key] = pick([null, 'r1', 't 2', '"é']);
                steps.push({ user, patch, state: { ...store.update(user, patch) } });
            }
            const { selectedRepo, selectedTopic, lastActiveTopic } = steps.at(-1).state;
            steps.at(-1).state = { selectedRepo, selectedTopic, lastActiveTopic };
            steps.at(-1).file = read(file);
        }
        return { text, steps };
    });
}

async function channels() {
    const row = { accountKey: 'a', teamId: 't', channelId: 'c', workspaceId: 'ws', processId: 'p' };
    const other = { ...row, channelId: 'd', note: 'kept' };
    const texts = [null, '', '[', '{}', 'null', '[]', '[null]', JSON.stringify([other, row]), JSON.stringify([row, other, { ...row, processId: 'p2' }]),
        ...mutations(row).map(value => JSON.stringify([other, value]))];
    const out = [];
    const store = {
        getWorkspaces: async () => [{ id: 'ws9', rootPath: root }],
        getProcess: async () => ({ id: 'p9', type: 'chat', status: 'completed', metadata: { workspaceId: 'ws9', mode: 'ask' } }),
    };
    for (const text of texts) {
        const dir = newDir();
        const file = path.join(dir, 'teams-channel-bindings.json');
        if (text !== null) write(file, text);
        const bindings = new TeamsChannelBindings(dir, store);
        const identity = { accountKey: 'a', teamId: 't', channelId: 'c' };
        const attempt = async run => {
            try { return await run(); }
            catch (error) { if (error instanceof TeamsChannelBindingError) return 'unavailable'; throw error; }
        };
        const chat = found => found === 'unavailable' ? found : found && { workspaceId: found.workspaceId, processId: found.processId };
        out.push({ text, found: chat(await attempt(() => bindings.lookup(identity))),
            bound: await attempt(() => bindings.bind(identity, 'ws9', 'p9')) !== 'unavailable', file: read(file) });
    }
    return out;
}

function attemptRuns() {
    const out = [];
    for (let run = 0; run < RUNS; run++) {
        const db = new NativeDatabase(':memory:');
        let now = NOW;
        const ids = [];
        const named = text => ids.reduce((all, id, i) => all.replaceAll(id, `#${i}`), text);
        let store = new TeamsAttemptStore(db, () => new Date(now));
        const steps = [];
        // The first runs fill the event and attempt caps; the rest wander.
        const length = run === 0 ? 150 : run === 1 ? 410 : 80;
        for (let i = 0; i < length; i++) {
            now += run < 2 ? 1000 : pick([0, 1, 1000, MIN, 3 * DAY]);
            const id = ids.length ? random() < 0.85 ? ids.length - 1 : Math.floor(random() * ids.length) : -1;
            const op = run === 0 ? (i ? pick(['event', 'send', 'poll']) : 'start') : run === 1 ? (i % 2 ? 'finish' : 'start')
                : pick(['start', 'phase', 'finish', 'poll', 'poll', 'send', 'event', 'event', 'event', 'reopen']);
            const step = { op, now, id };
            const key = ids[id] ?? 'none';
            if (op === 'start') ids.push(store.start());
            else if (op === 'reopen') store = new TeamsAttemptStore(db, () => new Date(now));
            else if (op === 'phase') store.phase(key, step.stage = pick(['authenticating', 'resolving', 'connected']));
            else if (op === 'finish') store.finish(key, step.result = pick(['disconnected', 'failed']), step.category = pick([undefined, 'polling', '']));
            else if (op === 'poll') store.poll(key, (step.ok = random() < 0.5) ? 'success' : 'failure');
            else if (op === 'send') store.send(key, (step.ok = random() < 0.5) ? 'accepted' : 'rejected');
            else store.event(key, step.event = pick(['inbound-observed', 'inbound-skipped', 'dispatch-failed', 'dispatch-command', 'secret']), step.reason = pick([undefined, 'own', 'secret']));
            if (run < 2 ? i === length - 1 : i % 20 === 19) {
                step.list = named(JSON.stringify(store.list()));
                step.rows = named(JSON.stringify(db.prepare("SELECT json FROM documents WHERE collection = 'teams-attempts'").all()
                    .map(row => JSON.parse(row.json)).sort((a, b) => a.seq - b.seq)));
            }
            steps.push(step);
        }
        db.close();
        out.push(steps);
    }
    return out;
}

function pendingRuns() {
    const out = [];
    const realNow = Date.now;
    // Enough adds to forget the oldest message ids only in a longer comparison.
    const crowdSteps = RUNS > 100 ? 4400 : 300;
    for (let run = 0; run < RUNS + 1; run++) {
        const pending = new PendingImages();
        let now = NOW;
        Date.now = () => now;
        const steps = [];
        const crowd = run === 0;
        for (let i = 0; i < (crowd ? crowdSteps : 150); i++) {
            now += crowd ? 1 : pick([0, 1, MIN, 5 * MIN, 29 * MIN]);
            const scope = { platform: pick(['whatsapp', 'teams']), conversationId: pick(['c1', 'c1', 'c2', random() < 0.1 ? '' : 'c1']), senderId: pick(['s1', 's2', random() < 0.1 ? '' : 's1']),
                threadId: pick([undefined, undefined, 't1', random() < 0.1 ? '' : undefined]), workspaceId: pick(['w1', 'w1', 'w1', random() < 0.1 ? '' : 'w2']), chatId: pick([null, null, 'p1', random() < 0.1 ? '' : null]) };
            let op = pick(['add', 'add', 'add', 'add', 'has', 'count', 'take', 'discard', 'discardConversation']);
            let messageId = pick([`m${i}`, `m${i}`, `m${Math.floor(random() * i)}`, random() < 0.05 ? '' : `m${i}`]);
            if (crowd) {
                // 257 senders, then one busy sender past the remembered ids, then the first ids again.
                op = i < 257 || i === crowdSteps - 1 ? 'add' : i % 2 ? 'add' : 'take';
                Object.assign(scope, { platform: 'teams', conversationId: 'c', threadId: undefined, senderId: i < 257 ? `s${i}` : i === crowdSteps - 1 ? 's1' : 's0', workspaceId: 'w', chatId: null });
                messageId = i === crowdSteps - 1 ? 'm1' : `m${i}`;
            }
            if (!crowd && i === 148) op = 'dispose';
            const images = Array.from({ length: crowd ? 1 : pick([1, 1, 2, 3, 0, 6]) }, () => ({}));
            const step = { op, now, ...scope, threadId: scope.threadId ?? null, messageId, images: images.length };
            try {
                if (op === 'add') step.answer = pending.add(scope, messageId, images);
                else if (op === 'has') step.answer = pending.has(scope);
                else if (op === 'count') step.answer = pending.count(scope);
                else if (op === 'take') step.answer = pending.take(scope)?.length ?? null;
                else step.answer = pending[op](scope) ?? null;
            } catch (error) {
                if (!(error instanceof PendingImagesError)) throw error;
                step.refusal = error.code;
            }
            steps.push(step);
        }
        out.push(steps);
    }
    Date.now = realNow;
    return { runs: out, messages: ['expired', 'binding-changed', 'batch-limit', 'capacity', 'identity', 'cancelled'].map(code => ({ code, message: new PendingImagesError(code).message })) };
}

const MIRROR = { workspaceId: 'ws', processId: 'p', requestId: 'r', bindingId: 'k:1' };
const ORIGIN = { connector: 'teams', chatKey: 'c', threadId: 't', desktopMirror: MIRROR };
const JOB = { taskId: 't', processId: 'p', workspaceId: 'ws', origin: ORIGIN, createdAt: '2026-10-01T00:00:00Z', done: [], pending: [{ taskId: 't', status: 'completed' }], noticeIds: [],
    sending: 't', result: { repo: 'r', title: 'T', body: 'b', status: 'failed' }, resultChunks: ['one', 'two'], resultAttemptedPartCount: 2, autoCompact: { turnIndex: 3, started: true } };

function origins() {
    const values = [null, 'x', 1, [], {}, ...mutations(ORIGIN), ...['whatsapp', 'teams', 'slack'].map(connector => ({ connector, chatKey: 'c' })),
        ...mutations(MIRROR).map(desktopMirror => ({ ...ORIGIN, desktopMirror }))];
    return values.map(value => ({ text: JSON.stringify(value), valid: isMessagingJobOrigin(JSON.parse(JSON.stringify(value))) }));
}

const jobNotices = dir => new MessagingJobNotices({
    dataDir: dir, store: { getProcess: async () => undefined, getWorkspaces: async () => [{ id: 'ws' }] }, queue: { on() {}, off() {} },
});

function ledgers() {
    const plain = { processId: 'p', workspaceId: 'ws', origin: { connector: 'whatsapp', chatKey: 'g' }, createdAt: 'x', done: ['a'], pending: [], noticeIds: ['n'] };
    const rows = [...mutations(JOB), ...mutations(plain),
        ...mutations(JOB.result).map(result => ({ ...JOB, result })), ...mutations(JOB.autoCompact).map(autoCompact => ({ ...JOB, autoCompact })),
        ...mutations({ taskId: 't:start', status: 'running' }).map(entry => ({ ...JOB, pending: [entry] })),
        { ...plain, taskId: 't', pending: [{ taskId: 't:start', status: 'running' }] }, { ...JOB, origin: { connector: 'teams', chatKey: 'c' } },
        { ...JOB, resultChunks: undefined }, { ...JOB, resultAttemptedPartCount: 3 }, { ...JOB, workspaceId: 'other' }];
    const files = [null, '', '[', '{}', 'null', '[]', '[null]', ...rows.map(row => JSON.stringify([row]))].map(text => ({ text, archived: null }));
    const archives = ['[', '{}', 'null', '[]', '[null, 1, {}]', JSON.stringify([plain, JOB, { ...JOB, taskId: 'u' }], null, 1), JSON.stringify([plain]), JSON.stringify([{ ...JOB, done: 1 }])];
    files.push(...archives.map(archived => ({ text: null, archived })), { text: '[]', archived: archives[5] });
    return files.map(({ text, archived }) => {
        const dir = newDir();
        const file = path.join(dir, 'repos/ws/messaging-job-notices-native.json');
        if (text !== null) write(file, text);
        if (archived !== null) write(path.join(dir, 'repos/ws/messaging-job-notices.json'), archived);
        const jobs = jobNotices(dir);
        try { return { text, archived, rows: JSON.stringify(jobs.load('ws')), file: read(file) }; }
        catch { return { text, archived, rows: null, file: read(file) }; }
        finally { jobs.dispose(); }
    });
}

function kept() {
    const ages = [[], [0, 31 * DAY, 30 * DAY, 30 * DAY + 1, -5, null], Array.from({ length: 499 }, () => 0), Array.from({ length: 700 }, (_, i) => i % 3 ? DAY : 40 * DAY),
        Array.from({ length: 900 }, (_, i) => i)];
    const realNow = Date.now;
    const out = ages.map(list => {
        const dir = newDir();
        const file = path.join(dir, 'repos/ws/messaging-job-notices-native.json');
        const created = list.map(age => age === null ? 'soon' : new Date(NOW - age).toISOString());
        write(file, JSON.stringify(created.map((createdAt, i) => ({ processId: `p${i}`, workspaceId: 'ws', origin: { connector: 'teams', chatKey: 'c' }, createdAt, done: [], pending: [], noticeIds: [] }))));
        const jobs = jobNotices(dir);
        Date.now = () => NOW;
        jobs.track({ processId: 'new', workspaceId: 'ws', origin: { connector: 'teams', chatKey: 'c' } });
        jobs.dispose();
        return { created: list.map(age => age === null ? null : NOW - age), kept: JSON.parse(read(file)).slice(0, -1).map(row => Number(row.processId.slice(1))) };
    });
    Date.now = realNow;
    return out;
}

async function markers() {
    const texts = [];
    for (const [receipt, part, total] of [['abc_-9', 1, 3], ['x', 3, 3], ['x', 4, 3], ['x', 0, 3], ['x', '01', 3], ['x'.repeat(256), 12, 40], ['x'.repeat(257), 1, 1], ['a b', 1, 1], ['', 1, 1], ['x', '9007199254740993', '9007199254740993'], ['x', '9007199254740993', '1']]) {
        for (const tail of ['', '\n\nbody', 'x', '\u00a0body', ' ']) {
            texts.push(`CoC · Desktop result · Receipt ${receipt} · Part ${part}/${total}${tail}`, `  CoC ·\nDesktop result ·\tReceipt ${receipt} · Part ${part}/${total}${tail}`);
            texts.push(`<p><strong>CoC</strong> · Request ${receipt} · Part ${part}/${total}</p><h3>Desktop result</h3>${tail}`, `CoC · Request ${receipt} · Part ${part}/${total}Desktop result${tail}`);
        }
    }
    texts.push('', 'hello', 'a CoC · Desktop result · Receipt x · Part 1/1');
    const exec = RegExp.prototype.exec;
    const out = [];
    for (const teams of [false, true]) for (const text of texts) {
        let found = null;
        RegExp.prototype.exec = function (...args) {
            const match = exec.apply(this, args);
            if (this.source.startsWith('^CoC ·')) found = match;
            return match;
        };
        const jobs = jobNotices(newDir());
        await jobs.isOwnDesktopResultMessage({ connector: teams ? 'teams' : 'whatsapp', chatKey: 'c', text });
        RegExp.prototype.exec = exec;
        jobs.dispose();
        const [part, total] = [Number(found?.[2]), Number(found?.[3])];
        const valid = found && Number.isSafeInteger(part) && Number.isSafeInteger(total) && part <= total;
        out.push({ teams, text, marker: valid ? { receipt: found[1], part, total } : null });
    }
    return out;
}

function echoes() {
    const chunks = ['Hi', 'a  b\n\nc', '**bold** & <i>', '- one\n- two\n\n`x<br>y`', '| a | b |\n|---|---|\n| 1 | 2 |', 'line\nbreak', '\u0085x\ufeff\u2003y ', '# T\n\n> q\n\n```js\nif (a < b) {}\n```', 'a "q" \'s\' é 👍', '[l](https://example.com/?a=1&b=2)', ''];
    const views = [t => t, t => ` ${t}\n`, t => t.replace(/<[^>]*>/g, ''), t => t.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li)>/gi, '\n').replace(/<[^>]*>/g, ''), t => t.replace(/ /g, '\u00a0'), t => `${t}!`];
    const { formatTeamsOutbound } = require(path.join(server, 'messaging/teams-outbound-format.js'));
    return chunks.flatMap(chunk => ['whatsapp', 'teams'].flatMap(connector => views.map(view => {
        // Teams echoes the HTML it was sent, whole or stripped.
        const text = view(connector === 'teams' ? formatTeamsOutbound(chunk, 'html') : chunk);
        return { teams: connector === 'teams', chunk, text, plain: echoText(text), matches: chunkEchoMatches(connector, chunk, text) };
    })));
}

async function main() {
    const golden = { selections: selections(), receipts: receipts(), users: users(), channels: await channels(), attempts: attemptRuns(), pending: pendingRuns(),
        origins: origins(), ledgers: ledgers(), kept: kept(), markers: await markers(), echoes: echoes() };
    fs.writeFileSync(process.argv[2], `${JSON.stringify(golden)}\n`);
    fs.rmSync(root, { recursive: true, force: true });
}
main();
