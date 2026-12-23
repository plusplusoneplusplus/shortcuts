/**
 * Records `golden.json`: what coc's pre-port TypeScript answered for the job
 * ledger, the request journal, the admission journal, and remote claims,
 * receipts, bodies and intents. `rust/core/tests/delegation.rs` and
 * `test/delegation-boundary.test.ts` replay it.
 *
 *   node generate-golden.cjs <bundle>
 *
 * `<bundle>` is a CommonJS bundle of coc's `server/delegation/` stores, `-auth`,
 * `-admission`, `-return`, `-launch` and `-ops` from before the port (its parent
 * commit), with the packages left external, `receiptSchema` and `followUpBody`
 * exported and `RemoteDelegationNotStartedError` keeping its `error`.
 *
 * Only the job ledger's cases are kept in the golden: the journals, claims and
 * receipts, and `jobs.remoteDelivery`, went with the polling protocol.
 *
 * A case is `{ base, patch, answer }`: the named operation with the values at
 * `patch`'s paths replaced. `{ "$undefined": true }` removes a value,
 * `{ "$repeat": [text, n] }` is a long one, and an answer's `{ "$same": key }`
 * is the operation's own value at `key`.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const old = require(path.resolve(process.argv[2]));

const HERE = '11111111-1111-4111-8111-111111111111';
const THERE = '22222222-2222-4222-8222-222222222222';
const NOW = '2026-12-01T10:00:00.000Z';
const uuid = n => `33333333-3333-4333-8333-${String(n).padStart(12, '0')}`;
const SECRET = 'ab'.repeat(32);
const DIGEST = 'cd'.repeat(32);
const NONE = { $undefined: true };
const repeat = (text, n) => ({ $repeat: [text, n] });

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delegation-'));
fs.writeFileSync(path.join(dataDir, 'server-identity.json'), JSON.stringify({ serverIdentity: HERE }));

// The old code makes its own times, ids and secrets; it gets the operation's.
const made = { uuid: '', secret: '', now: 0 };
crypto.randomUUID = () => made.uuid;
crypto.randomBytes = () => Buffer.from(made.secret, 'hex');
const RealDate = Date;
globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [made.now])); }
    static now() { return made.now; }
};

// ---------------------------------------------------------------- the old code, one operation at a time

const journalFile = (workspaceId, name) => path.join(dataDir, 'repos', workspaceId, name);
/** Runs `work` over a journal file; answers what it returned and the rows it wrote. */
function overFile(workspaceId, name, rows, work) {
    const file = journalFile(workspaceId, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.rmSync(file, { force: true });
    const before = JSON.stringify(rows);
    if (rows) fs.writeFileSync(file, `${before} `);
    const value = work();
    const after = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
    const saved = after === undefined || after === `${before} ` ? {} : { rows: JSON.parse(after) };
    return { value, saved };
}

function jobs(step, op) {
    let saved = {};
    const store = Object.create(old.DelegatedJobStore.prototype);
    store.dataDir = dataDir;
    store.docs = { get: () => op.saved, put: (_workspace, _id, rows) => { saved = { rows: JSON.parse(JSON.stringify(rows)) }; } };
    const { workspaceId: ws, jobId, receiptId } = op;
    const value = {
        list: () => store.list(ws),
        register: () => store.register(op.registration),
        recordPullRequest: () => store.recordPullRequest(ws, jobId, op.itemId, op.url, op.watch),
        requestOutcomeWatch: () => store.requestPullRequestOutcomeWatch(ws, jobId, receiptId),
        outcomeWatchError: () => store.recordPullRequestOutcomeWatchError(ws, jobId, receiptId, op.error),
        recordResult: () => store.recordResult(ws, jobId, op.result, op.delivery, op.boundary),
        remoteDelivery: () => store.updateRemoteDelivery(ws, jobId, op.delivery),
        delivery: () => store.updateDelivery(ws, jobId, op.expected, op.next, op.boundary),
    }[step]();
    return step === 'list' ? value : { value, ...saved };
}

function requests(step, op) {
    let job;
    const store = new old.RemoteDelegationRequestStore(dataDir, {
        serverIdentity: op.serverIdentity, register: registration => (job = registration),
    });
    const ws = op.workspaceId;
    let invalid;
    const { value, saved } = overFile(ws, old.REMOTE_DELEGATION_REQUESTS_FILE, op.rows, () => ({
        list: () => store.list(ws),
        reserve: () => {
            try { return (op.dispatch ? store.reserveDispatch(op.input) : { request: store.reserve(op.input) }).request; }
            catch (error) {
                if (!(error instanceof old.RemoteDelegationNotStartedError)) throw error;
                invalid = { invalid: { issues: error.error.issues } };
            }
        },
        rejectReserved: () => store.rejectReserved(ws, op.requestId),
        beginDispatch: () => store.beginDispatch(ws, op.requestId),
        settle: () => store.settleDispatch(ws, op.requestId, op.state, op.reason),
        accept: () => store.accept(ws, op.receipt),
        accepted: () => store.recoverAccepted(ws),
        recordTransfer: () => store.recordTransfer(ws, op.requestId, op.error),
    }[step]()));
    if (step === 'list' || step === 'accepted') return value;
    if (step === 'reserve') return invalid ?? { request: value, ...saved };
    return { ...(step === 'accept' ? { job } : {}), ...saved };
}

function admissions(step, op) {
    const store = Object.create(old.RemoteDelegationAdmissionStore.prototype);
    Object.assign(store, { dataDir, serverIdentity: op.serverIdentity });
    if (step === 'bind') return store.binding(op.input).destination.workspaceId;
    const ws = step === 'list' ? op.workspaceId : 'there-repo';
    let foreign;
    const { value, saved } = overFile(ws, old.REMOTE_DELEGATION_ADMISSIONS_FILE, op.rows, () => ({
        list: () => store.list(ws),
        claim: () => {
            try { return store.claim(op.input).receipt; }
            catch (error) {
                if (!(error instanceof old.RemoteDelegationReceiptOwnerError)) throw error;
                foreign = { foreign: true };
            }
        },
        owned: () => store.owned(op.input),
        get: () => store.get(op.input),
        accept: () => store.accept(op.input, op.child),
        settle: () => store.settle(op.input, op.state),
        recordResult: () => void store.recordResult(op.input, op.result),
    }[step]()));
    return step === 'list' ? value : foreign ?? { receipt: value, ...saved };
}

function claims(step, op) {
    switch (step) {
        case 'parse': return old.remoteDelegationClaimSchema.parse(op.claim);
        case 'admit': return old.parseRemoteDelegationClaim(op.claim, op.serverIdentity);
        case 'same': return old.sameRemoteDelegationBinding(op.a, op.b);
        case 'tokenDigest': return old.remoteDelegationTokenDigest(op.token);
        case 'ownsReceipt': return old.ownsRemoteDelegationReceipt(op.digest, op.token);
        case 'intentDigest': return old.captureRemoteDelegationIntent(JSON.parse(op.canonical)).digest;
        case 'body': return { launch: old.remoteChatLaunchBody, ralph: old.remoteRalphLaunchBody, 'follow-up': old.followUpBody }[op.kind].parse(op.body);
        case 'receipt': {
            const receipt = old.receiptSchema.parse(op.receipt);
            if (!old.sameRemoteDelegationBinding(op.claim, receipt)) throw new Error('Remote receipt owner mismatch');
            return receipt;
        }
    }
}

function answer(op) {
    Object.assign(made, { uuid: op.executionId ?? op.requestId ?? '', secret: op.proofToken ?? '', now: RealDate.parse(op.now ?? NOW) });
    if (op.receiptId?.startsWith('delegated-pr-')) made.uuid = op.receiptId.slice('delegated-pr-'.length);
    const [area, step] = op.op.split('.');
    try { return { value: { jobs, requests, admissions, claims }[area](step, op) }; }
    catch (error) {
        return { refused: error.issues && error.name === 'ZodError' ? { issues: error.issues } : { message: error.message } };
    }
}

// ---------------------------------------------------------------- values

const result = { terminalEventId: 'event', outcome: 'completed', reason: 'signal', summary: 'Done', links: ['#link'] };
const messagingOrigin = { connector: 'teams', chatKey: 'chat', threadId: 'thread', desktopMirror: { workspaceId: 'repo', processId: 'p', requestId: 'r', bindingId: 'b' } };
const parent = { workspaceId: 'repo', processId: 'parent' };
const receipt = (n, number) => ({
    id: `receipt-${n}`, itemId: `item-${n}`, recordedAt: NOW,
    pr: { provider: 'github', host: 'github.com', repoPath: 'Acme/App', number, url: `https://github.com/Acme/App/pull/${number}` },
});
const remote = (kind, requestId) => ({ originServerIdentity: HERE, serverIdentity: THERE, requestId, kind });
const plainJob = { id: 'plain', parent, child: { workspaceId: 'repo', processId: 'child' }, title: 'Plain', createdAt: NOW };
const fullJob = {
    ...plainJob, id: 'full', kind: 'project-message', messagingOrigin,
    terminal: { result, delivery: { state: 'queued', receiptId: 'queue' } }, grilling: { result, delivery: { state: 'pending' } }, boundary: 'grill',
    pullRequests: [{ ...receipt(1, 7), outcomeWatchRequestedAt: NOW, outcomeWatchError: { message: 'No access', permanent: true } }, receipt(2, 8)],
};
const remoteJob = {
    ...plainJob, id: 'remote', child: { workspaceId: 'there-repo', processId: 'far', serverId: 'server', requestId: 'turn' },
    remote: { ...remote('follow-up', 'turn'), delivery: { state: 'pending', reason: 'Later' } },
};
const ralphJob = { ...plainJob, id: 'ralph', child: { workspaceId: 'there-repo', processId: 'far-2', serverId: 'server', sessionId: 'session' }, remote: remote('ralph', 'run') };
const ledger = { workspaceId: 'repo', saved: [plainJob, fullJob, remoteJob, ralphJob] };

const reservation = {
    parent, destination: { serverId: 'server', serverIdentity: THERE, workspaceId: 'there-repo' }, kind: 'follow-up', targetProcessId: 'far',
    intentDigest: DIGEST, title: 'Ask', purpose: 'project-message', messagingOrigin,
};
const request = (n, admission, more = {}) => ({
    requestId: uuid(n), originServerIdentity: HERE, ...reservation, proofToken: SECRET, createdAt: NOW, admission, ...more,
});
const saved = [
    request(1, { state: 'reserved' }), request(2, { state: 'dispatching' }, { transfer: { attempts: 3, nextAttemptAt: 5, error: 'Away' } }),
    request(3, { state: 'uncertain', reason: 'Lost' }), request(4, { state: 'rejected', reason: 'No' }), request(5, { state: 'accepted', child: { processId: 'far' } }),
    request(6, { state: 'accepted', child: { processId: 'run', sessionId: 'session' } }, { kind: 'ralph', targetProcessId: undefined, purpose: undefined, messagingOrigin: undefined }),
];
const journal = { workspaceId: 'repo', rows: saved, serverIdentity: HERE };
const accepts = n => ({
    requestId: uuid(n), originServerIdentity: HERE, serverIdentity: THERE, workspaceId: 'there-repo', intentDigest: DIGEST, kind: 'follow-up', child: { processId: 'far' },
});

const binding = (n, more = {}) => ({
    version: 1, requestId: uuid(n), originServerIdentity: THERE, parent, destination: { serverIdentity: HERE, workspaceId: 'there-repo' },
    kind: 'follow-up', targetProcessId: 'far', intentDigest: DIGEST, ...more,
});
const claim = (n, more) => ({ ...binding(n, more), proofToken: SECRET });
const TOKEN_DIGEST = old.remoteDelegationTokenDigest(SECRET);
const admission = (n, state, more) => ({ ...binding(n, more), executionId: uuid(100 + n), createdAt: NOW, admission: state, receiptTokenDigest: TOKEN_DIGEST });
const launch = { kind: 'launch', targetProcessId: undefined };
const ralph = { kind: 'ralph', targetProcessId: undefined };
const event = n => `remote:${JSON.stringify([THERE, 'repo', uuid(n)])}:terminal`;
const claimed = [
    admission(1, { state: 'dispatching' }), admission(2, { state: 'uncertain' }), admission(3, { state: 'rejected' }),
    admission(4, { state: 'accepted', child: { processId: 'far' } }),
    { ...admission(5, { state: 'accepted', child: { processId: 'run', sessionId: 'session' } }, ralph), terminal: { result: { ...result, terminalEventId: event(5) }, recordedAt: NOW } },
    admission(6, { state: 'accepted', child: { processId: 'new' } }, launch), admission(7, { state: 'dispatching' }, launch), admission(8, { state: 'dispatching' }, ralph),
];
const admitted = { rows: claimed, serverIdentity: HERE };

const ai = { provider: 'claude', autoProviderRouting: true, config: { model: 'm', reasoningEffort: 'high', effortTier: 'very-low' }, title: 'T' };
const canonicalText = value => { // Object keys in code unit order, digits included.
    if (Array.isArray(value)) return `[${value.map(canonicalText)}]`;
    if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalText(value[key])}`)}}`;
    return JSON.stringify(value);
};
const intent = { body: { b: [1, 'é😀\n', null], a: { z: true, y: -0.5 } }, kind: 'follow-up', targetProcessId: 'far', version: 1, workspaceId: 'there-repo' };

const bases = {
    'jobs.list': ledger,
    'jobs.register': { ...ledger, now: NOW, registration: { ...remoteJob, id: 'new', createdAt: undefined, messagingOrigin, child: { ...remoteJob.child, requestId: 'other' }, remote: remote('follow-up', 'other') } },
    'jobs.recordPullRequest': { ...ledger, now: NOW, jobId: 'plain', itemId: 'item', url: 'https://github.com/Acme/App/pull/9/files', watch: true, receiptId: `delegated-pr-${uuid(9)}` },
    'jobs.requestOutcomeWatch': { ...ledger, now: NOW, jobId: 'full', receiptId: 'receipt-2' },
    'jobs.outcomeWatchError': { ...ledger, jobId: 'full', receiptId: 'receipt-1', error: { message: 'Denied', permanent: false } },
    'jobs.recordResult': { ...ledger, jobId: 'plain', result, delivery: { state: 'pending' } },
    'jobs.remoteDelivery': { ...ledger, jobId: 'remote', delivery: { state: 'received' } },
    'jobs.delivery': { ...ledger, jobId: 'full', expected: 'queued', next: { state: 'delivered', receiptId: 'queue' } },
    'requests.list': journal,
    'requests.reserve': { ...journal, input: reservation, requestId: uuid(20), proofToken: SECRET, dispatch: true, now: NOW },
    'requests.rejectReserved': { ...journal, requestId: uuid(1) },
    'requests.beginDispatch': { ...journal, requestId: uuid(1) },
    'requests.settle': { ...journal, requestId: uuid(2), state: 'uncertain', reason: 'Lost' },
    'requests.accept': { ...journal, receipt: accepts(2) },
    'requests.accepted': journal,
    'requests.recordTransfer': { ...journal, requestId: uuid(2), error: 'Away', nowMs: RealDate.parse(NOW) },
    'admissions.list': { ...admitted, workspaceId: 'there-repo' },
    'admissions.bind': { input: claim(1), serverIdentity: HERE },
    'admissions.claim': { ...admitted, input: claim(20), executionId: uuid(120), now: NOW },
    'admissions.owned': { ...admitted, input: claim(1) },
    'admissions.get': { ...admitted, input: claim(1) },
    'admissions.accept': { ...admitted, input: claim(1), child: { processId: 'far' } },
    'admissions.settle': { ...admitted, input: claim(1), state: 'uncertain' },
    'admissions.recordResult': { ...admitted, input: claim(4), result, now: NOW },
    'claims.parse': { claim: claim(1) },
    'claims.admit': { claim: claim(1), serverIdentity: HERE },
    'claims.same': { a: binding(1), b: binding(1) },
    'claims.tokenDigest': { token: SECRET },
    'claims.ownsReceipt': { digest: TOKEN_DIGEST, token: SECRET },
    'claims.receipt': { claim: claim(1), receipt: { ...binding(1), admission: { state: 'accepted', child: { processId: 'far', sessionId: 's' } }, terminal: { result, recordedAt: NOW } } },
    'claims.body launch': { kind: 'launch', body: { content: 'Hi', mode: 'ask', priority: 'high', ...ai } },
    'claims.body ralph': { kind: 'ralph', body: { goalSpec: 'Goal', entryPoint: 'grill', ...ai } },
    'claims.body follow-up': { kind: 'follow-up', body: { content: 'Hi', mode: 'plan', model: 'm', reasoningEffort: 'low' } },
    'claims.intentDigest': { canonical: canonicalText(intent) },
};
for (const [name, op] of Object.entries(bases)) bases[name] = JSON.parse(JSON.stringify({ op: name.split(' ')[0], ...op }));

// ---------------------------------------------------------------- cases

const expand = value => {
    if (!value || typeof value !== 'object') return value;
    if (value.$undefined) return undefined;
    if (value.$repeat) return Array.isArray(value.$repeat[0]) ? Array(value.$repeat[1]).fill(value.$repeat[0][0]) : value.$repeat[0].repeat(value.$repeat[1]);
    return Array.isArray(value) ? value.map(expand) : Object.fromEntries(Object.entries(value).map(([key, field]) => [key, expand(field)]));
};
const at = (value, keys) => keys.reduce((inner, key) => inner?.[key], value);
function patched(base, patch) {
    const op = JSON.parse(JSON.stringify(bases[base]));
    for (const [where, value] of patch) {
        const keys = where.split('/');
        const last = keys.pop();
        const owner = at(op, keys);
        const next = expand(value);
        if (next === undefined) delete owner[last]; else owner[last] = next;
    }
    return op;
}

const canonical = value => JSON.stringify(value, (_key, field) => (field && typeof field === 'object' && !Array.isArray(field)
    ? Object.fromEntries(Object.entries(field).sort(([a], [b]) => (a < b ? -1 : 1))) : field));
const SHARED = ['saved', 'rows', 'claim', 'receipt', 'body', 'registration'];
/** Values the operation already holds are not written out again. */
function compact(value, op) {
    if (!value || typeof value !== 'object') return value;
    for (const key of SHARED) {
        const own = op[key];
        if (own && typeof own === 'object' && canonical(own) === canonical(value)) return { $same: key };
        if (Array.isArray(own)) {
            const index = own.findIndex(row => canonical(row) === canonical(value));
            if (index >= 0) return { $same: `${key}/${index}` };
        }
    }
    if (Array.isArray(value)) return value.map(item => compact(item, op));
    return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, compact(field, op)]));
}

const cases = [];
const seen = new Set();
function add(base, ...patch) {
    const key = JSON.stringify([base, patch]);
    if (seen.has(key)) return;
    seen.add(key);
    const op = patched(base, patch);
    const recorded = answer(op);
    // The old code tripped over a value its types never allow; there is no answer to keep.
    if (/is not a function|Cannot read properties|argument 'encoding'/.test(recorded.refused?.message)) return;
    cases.push({ base, patch, answer: JSON.parse(JSON.stringify(compact(recorded, op))) });
}

/** Every part of the value at `where`, replaced by what a caller could get wrong. */
function damage(base, where) {
    const visit = (value, spot) => {
        const wrong = [null, 5];
        // A missing delivery is the caller's default, or not a call its types allow; JSON lists have no holes.
        if (spot !== 'delivery' && !/\/\d+$/.test(spot)) wrong.push(NONE);
        if (typeof value === 'string') wrong.push('', '  ', 'x', [], `${value}x`);
        if (typeof value === 'number') wrong.push(-1, 0, 1.5, 9007199254740993, -9007199254740993, '1');
        if (typeof value === 'boolean') wrong.push('true');
        if (Array.isArray(value)) wrong.push({}, 'text');
        else if (value && typeof value === 'object') wrong.push([], { ...value, extra: 1 }, { ...value, extra: 1, more: 2 });
        for (const next of wrong) add(base, [spot, next]);
        if (value && typeof value === 'object') for (const key of Object.keys(value)) visit(value[key], `${spot}/${key}`);
    };
    visit(at(bases[base], where.split('/')), where);
}

for (const base of Object.keys(bases)) add(base);
for (const [base, ...spots] of [
    ['jobs.list', 'saved/1', 'saved/2'], ['jobs.register', 'registration'], ['jobs.recordResult', 'result', 'delivery'], ['jobs.remoteDelivery', 'delivery'],
    ['requests.list', 'rows/1', 'rows/4/admission'], ['requests.reserve', 'input'], ['requests.accept', 'receipt'],
    ['admissions.list', 'rows/4'], ['admissions.bind', 'input'], ['claims.parse', 'claim'], ['claims.receipt', 'receipt'],
    ['claims.body launch', 'body'], ['claims.body ralph', 'body'], ['claims.body follow-up', 'body'],
]) for (const spot of spots) {
    // The old stores read some inputs before checking they are there.
    const [area, step] = base.split('.');
    if (area === 'claims' || step === 'list' || !['input', 'registration', 'result'].includes(spot)) damage(base, spot);
    else for (const key of Object.keys(bases[base][spot])) if (!['parent', 'destination', 'summary', 'links'].includes(key)) damage(base, `${spot}/${key}`);
}

// Sizes, by the characters a person sees.
for (const [base, spot, max] of [
    ['jobs.list', 'saved/0/title', 80], ['jobs.list', 'saved/2/remote/requestId', 512], ['jobs.list', 'saved/1/terminal/result/summary', 8000],
    ['jobs.list', 'saved/1/terminal/result/reason', 2000], ['jobs.list', 'saved/1/pullRequests/0/itemId', 200], ['jobs.list', 'saved/1/pullRequests/0/outcomeWatchError/message', 500],
    ['requests.list', 'rows/1/title', 80], ['requests.list', 'rows/2/admission/reason', 2000], ['requests.list', 'rows/1/transfer/error', 500],
    ['claims.parse', 'claim/targetProcessId', 512], ['claims.body launch', 'body/title', 80], ['claims.body launch', 'body/config/model', 512],
]) for (const text of ['x', '😀']) for (const n of [max, max + 1]) add(base, [spot, repeat(text, n)]);
for (const n of [20, 21]) add('jobs.list', ['saved/1/terminal/result/links', repeat(['l'], n)]);
add('jobs.list', ['saved/1/terminal/result/links', repeat([''], 21)]);
for (const time of ['2026-02-29T10:00:00Z', '2024-02-29T10:00:00Z', '2026-12-01T10:00:00.5Z', '2026-12-01T10:00:00.Z', '2026-12-01T10:00Z', '2026-12-01T24:00:00Z',
    '2026-12-01T10:60:00Z', '2026-04-31T10:00:00Z', '2026-13-01T10:00:00Z', '2026-12-01T10:00:00+01:00', '2026-12-01 10:00:00Z', '1900-02-29T00:00:00Z', '2000-02-29T00:00:00Z', '2026-12-00T10:00:00Z']) {
    add('jobs.list', ['saved/0/createdAt', time]);
}
for (const id of ['00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff', 'FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF', uuid(1).toUpperCase(),
    '33333333-3333-9333-8333-000000000001', '33333333-3333-1333-c333-000000000001', '33333333333343338333000000000001']) add('claims.parse', ['claim/requestId', id]);
for (const workspace of ['a_b-1', 'a/b', '..', 'a b', 'é', '.']) for (const side of ['parent', 'destination']) add('claims.parse', [`claim/${side}/workspaceId`, workspace]);
for (const kind of ['launch', 'follow-up', 'ralph']) for (const target of ['far', NONE]) add('claims.parse', ['claim/kind', kind], ['claim/targetProcessId', target]);

// Ledger rows: ownership, exact remote work and repeats.
add('jobs.list', ['saved', NONE]);
add('jobs.list', ['workspaceId', 'other']);
for (const kind of ['launch', 'follow-up', 'ralph']) for (const requestId of ['turn', 'else', NONE]) for (const sessionId of ['s', NONE]) {
    add('jobs.list', ['saved/2/remote/kind', kind], ['saved/2/child/requestId', requestId], ['saved/2/child/sessionId', sessionId]);
}
add('jobs.list', ['saved/0/id', 'full']);
add('jobs.list', ['saved/2/remote/originServerIdentity', THERE]);
add('jobs.list', ['saved/0', { ...remoteJob, id: 'again' }]);
add('jobs.list', ['saved/0', { ...ralphJob, id: 'again', remote: remote('ralph', 'run-2') }]);
add('jobs.list', ['saved/1/pullRequests/1/pr', receipt(1, 7).pr]);
add('jobs.list', ['saved/1/pullRequests/1/pr', { ...receipt(1, 7).pr, repoPath: 'acme/app', url: 'https://github.com/acme/app/pull/7' }]);
add('jobs.list', ['saved/1/pullRequests/1/id', 'receipt-1']);
add('jobs.list', ['saved/0/pullRequests', [receipt(1, 9)]]);
for (const pr of [{ provider: 'ado' }, { host: 'www.github.com' }, { number: 8 }, { url: 'https://github.com/Acme/App/pull/7/files' }, { url: 'http://github.com/Acme/App/pull/7' }, { repoPath: 'Acme/Other' }]) {
    add('jobs.list', ['saved/1/pullRequests/0/pr', { ...receipt(1, 7).pr, ...pr }]);
}
add('jobs.list', ['saved/1/pullRequests/0/pr', { provider: 'ado', host: 'dev.azure.com', repoPath: 'org/project/repo', number: 4, url: 'https://dev.azure.com/org/project/_git/repo/pullrequest/4' }]);

// Registering again.
const again = job => { const { createdAt, terminal, grilling, boundary, pullRequests, ...registration } = job; return registration; };
for (const job of ledger.saved) add('jobs.register', ['registration', again(job)]);
for (const [spot, value] of [['parent/processId', 'else'], ['child/processId', 'else'], ['title', 'Else'], ['remote/serverIdentity', 'else'], ['remote/delivery', NONE], ['remote', NONE], ['messagingOrigin', messagingOrigin]]) {
    add('jobs.register', ['registration', again(remoteJob)], [`registration/${spot}`, value]);
}
add('jobs.register', ['registration', { ...again(remoteJob), id: 'copy' }]);
add('jobs.register', ['registration', { ...again(ralphJob), id: 'copy', remote: remote('ralph', 'run-2') }]);
add('jobs.register', ['registration/remote/originServerIdentity', THERE]);
add('jobs.register', ['saved', NONE]);
add('jobs.register', ['registration', { ...again(plainJob), id: 'new', messagingOrigin: { connector: 'whatsapp', chatKey: 'c' } }], ['saved', []]);

// Pull requests.
for (const url of ['https://github.com/Acme/App/pull/7', 'https://github.com/acme/app/pull/8', 'https://example.com/pull/1', '', 'https://dev.azure.com/org/project/_git/repo/pullrequest/4']) {
    for (const jobId of ['plain', 'full', 'none']) for (const watch of [true, false]) for (const itemId of ['item-1', 'item-2']) {
        add('jobs.recordPullRequest', ['url', url], ['jobId', jobId], ['watch', watch], ['itemId', itemId]);
    }
}
for (const itemId of ['', repeat('x', 201)]) add('jobs.recordPullRequest', ['itemId', itemId]);
for (const [jobId, receiptId] of [['full', 'receipt-1'], ['full', 'none'], ['plain', 'receipt-1'], ['none', 'receipt-1'], ['full', 'receipt-2']]) {
    add('jobs.requestOutcomeWatch', ['jobId', jobId], ['receiptId', receiptId]);
    add('jobs.outcomeWatchError', ['jobId', jobId], ['receiptId', receiptId]);
    add('jobs.outcomeWatchError', ['jobId', jobId], ['receiptId', receiptId], ['error', NONE]);
}
add('jobs.outcomeWatchError', ['error/message', repeat('x', 501)]);

// Results and their delivery.
for (const jobId of ['plain', 'full', 'remote', 'none']) for (const boundary of [NONE, 'grill']) {
    add('jobs.recordResult', ['jobId', jobId], ['boundary', boundary]);
    for (const expected of ['pending', 'queued', 'delivered', 'failed']) for (const next of [
        { state: 'pending' }, { state: 'queued', receiptId: 'q' }, { state: 'delivered', receiptId: 'queue' }, { state: 'delivered', receiptId: 'q' }, { state: 'failed', reason: 'No' }, { state: 'failed' },
    ]) add('jobs.delivery', ['jobId', jobId], ['boundary', boundary], ['expected', expected], ['next', next]);
}
for (const [spot, value] of [['summary', repeat('x', 8001)], ['reason', repeat('x', 2001)], ['links', repeat(['l'], 21)], ['summary', '']]) {
    add('jobs.recordResult', [`result/${spot}`, value]);
    add('admissions.recordResult', [`result/${spot}`, value]);
}
for (const jobId of ['remote', 'ralph', 'plain', 'none']) for (const before of ['pending', 'failed', 'received', NONE]) for (const state of ['pending', 'failed', 'received', 'lost']) {
    add('jobs.remoteDelivery', ['saved/2/remote/delivery', before === NONE ? NONE : { state: before }], ['jobId', jobId], ['delivery', { state }]);
}

// The request journal.
add('requests.list', ['rows', NONE]);
add('requests.list', ['workspaceId', 'other']);
add('requests.list', ['serverIdentity', THERE]);
add('requests.list', ['rows/0/requestId', uuid(2)]);
for (const kind of ['launch', 'follow-up', 'ralph']) for (const target of ['far', NONE]) for (const child of [{ processId: 'far' }, { processId: 'else' }, { processId: 'far', sessionId: 's' }]) {
    add('requests.list', ['rows/4/kind', kind], ['rows/4/targetProcessId', target], ['rows/4/admission/child', child]);
}
for (const n of [1, 2, 5, 9]) {
    for (const dispatch of [true, false]) add('requests.reserve', ['requestId', uuid(n)], ['input/requestId', uuid(n)], ['dispatch', dispatch]);
    for (const [key, value] of [['title', 'Else'], ['title', ''], ['purpose', NONE], ['intentDigest', SECRET], ['messagingOrigin', NONE], ['targetProcessId', 'else'], ['kind', 'launch']]) {
        add('requests.reserve', ['requestId', uuid(n)], ['input/requestId', uuid(n)], [`input/${key}`, value]);
    }
}
add('requests.reserve', ['rows', NONE], ['dispatch', false]);
add('requests.reserve', ['requestId', 'not-a-uuid'], ['input/requestId', 'not-a-uuid']);
for (const n of [1, 2, 3, 4, 5, 6, 9]) {
    for (const step of ['rejectReserved', 'beginDispatch']) add(`requests.${step}`, ['requestId', uuid(n)]);
    for (const state of ['uncertain', 'rejected']) for (const reason of ['Lost', '', repeat('x', 2001)]) add('requests.settle', ['requestId', uuid(n)], ['state', state], ['reason', reason]);
    add('requests.accept', ['receipt', accepts(n)]);
    add('requests.accept', ['receipt', accepts(n)], ['receipt/child', { processId: 'else' }]);
    add('requests.accept', ['receipt', accepts(n)], ['receipt/kind', 'ralph'], ['receipt/child', { processId: 'run', sessionId: 'session' }]);
    for (const attempts of [0, 1, 4, 5, 6, 29, 30]) for (const error of [NONE, '', 'Away', repeat('x', 501)]) {
        if (n !== 2 && attempts) continue;
        add('requests.recordTransfer', ['requestId', uuid(n)], ['error', error], ...(n === 2 ? [['rows/1/transfer/attempts', attempts]] : []));
    }
}

// The admission journal.
add('admissions.list', ['rows', NONE]);
add('admissions.list', ['workspaceId', 'other']);
add('admissions.list', ['serverIdentity', THERE]);
add('admissions.list', ['rows/0/requestId', uuid(2)]);
add('admissions.list', ['rows/0/executionId', uuid(102)]);
add('admissions.list', ['rows/0/originServerIdentity', HERE]);
for (const n of [0, 5, 6]) for (const child of [{ processId: 'new' }, { processId: 'run', sessionId: 'session' }, { processId: 'far', sessionId: 'session' }, { processId: 'far' }]) {
    add('admissions.list', [`rows/${n}/admission`, { state: 'accepted', child }]);
    add('admissions.list', [`rows/${n}/admission`, { state: 'accepted', child }], [`rows/${n}/kind`, 'ralph'], [`rows/${n}/targetProcessId`, NONE]);
}
for (const outcome of ['completed', 'failed', 'cancelled', 'capped']) for (const n of [0, 3, 4]) {
    add('admissions.list', [`rows/${n}/terminal`, { result: { ...result, outcome, terminalEventId: event(n + 1) }, recordedAt: NOW }]);
}
for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
    const kind = n === 5 || n === 8 ? ralph : n === 6 || n === 7 ? launch : {};
    const input = JSON.parse(JSON.stringify(claim(n, kind)));
    for (const step of ['claim', 'owned', 'get', 'recordResult', 'settle', 'accept']) add(`admissions.${step}`, ['input', input]);
    for (const step of ['claim', 'owned']) for (const patch of [['input/proofToken', DIGEST], ['input/proofToken', NONE], [`rows/${n - 1}/receiptTokenDigest`, NONE]]) {
        if (n < 9 || patch[0].startsWith('input')) add(`admissions.${step}`, ['input', input], patch);
    }
    for (const step of ['get', 'claim', 'accept', 'settle']) add(`admissions.${step}`, ['input', input], ['input/intentDigest', SECRET]);
    add('admissions.settle', ['input', input], ['state', 'rejected']);
    for (const child of [{ processId: 'run', sessionId: 'session' }, { processId: 'fresh', sessionId: 'fresh' }, { processId: 'new' }, { processId: 'fresh' }, { processId: '' }]) add('admissions.accept', ['input', input], ['child', child]);
    add('admissions.recordResult', ['input', input], ['result/outcome', 'capped'], ...(n === 5 ? [['rows/4/terminal', NONE]] : []));
}
for (const step of ['claim', 'get', 'accept']) add(`admissions.${step}`, ['rows', NONE]);
add('admissions.bind', ['serverIdentity', THERE]);
add('admissions.bind', ['input/originServerIdentity', HERE]);
for (const kind of ['launch', 'follow-up', 'ralph']) for (const target of ['far', NONE]) add('admissions.bind', ['input/kind', kind], ['input/targetProcessId', target]);

// Claims, receipts and intents.
add('claims.admit', ['serverIdentity', THERE]);
add('claims.admit', ['serverIdentity', uuid(1)]);
add('claims.admit', ['claim/originServerIdentity', HERE]);
add('claims.admit', ['claim/proofToken', 'short']);
for (const [spot, value] of [['version', 2], ['requestId', uuid(2)], ['originServerIdentity', HERE], ['parent/workspaceId', 'x'], ['parent/processId', 'x'], ['destination/serverIdentity', 'x'],
    ['destination/workspaceId', 'x'], ['kind', 'ralph'], ['targetProcessId', NONE], ['intentDigest', SECRET], ['more', 1]]) {
    add('claims.same', [`b/${spot}`, value]);
    if (spot !== 'version' && spot !== 'more') add('claims.receipt', [`receipt/${spot}`, value]);
}
for (const state of ['accepted', 'dispatching', 'uncertain', 'rejected', 'reserved']) add('claims.receipt', ['receipt/admission', { state }], ['receipt/terminal', NONE]);
for (const token of ['', 'zz', 'abc', DIGEST, 'AB', 'ab+f']) add('claims.tokenDigest', ['token', token]);
for (const [digest, token] of [[NONE, SECRET], ['', SECRET], [TOKEN_DIGEST, DIGEST], [TOKEN_DIGEST.toUpperCase(), SECRET], [DIGEST, SECRET]]) add('claims.ownsReceipt', ['digest', digest], ['token', token]);
for (const change of [{}, { kind: 'launch' }, { kind: 'launch', targetProcessId: undefined }, { version: 2 }, { workspaceId: 'a/b' }, { workspaceId: '' }, { body: [] }, { body: 'x' }, { body: undefined }, { body: {} },
    { extra: 1 }, { targetProcessId: ' ' }, { targetProcessId: 'x'.repeat(513) }, { body: { __proto__: 1, constructor: 2, 10: 'a', 9: 'b' } }, { body: { text: '\ud83d' } }]) {
    add('claims.intentDigest', ['canonical', canonicalText(JSON.parse(JSON.stringify({ ...intent, ...change })))]);
}

fs.rmSync(dataDir, { recursive: true, force: true });
const kept = base => base.startsWith('jobs.') && base !== 'jobs.remoteDelivery';
for (const base of Object.keys(bases)) if (!kept(base)) delete bases[base];
cases.splice(0, cases.length, ...cases.filter(({ base }) => kept(base)));
fs.writeFileSync(path.join(__dirname, 'golden.json'), `{\n"bases": ${JSON.stringify(bases)},\n"cases": [\n${cases.map(row => JSON.stringify(row)).join(',\n')}\n]\n}\n`);
const kinds = {};
for (const { base, answer: { refused } } of cases) (kinds[base.split('.')[0]] ??= [0, 0])[refused ? 1 : 0]++;
console.log(cases.length, kinds);
