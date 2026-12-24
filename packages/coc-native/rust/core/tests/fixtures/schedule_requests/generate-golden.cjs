// Generates golden.json from the TypeScript this module replaced, before the
// Rust port (packages/coc/src/server/schedule/schedule-request-parser.ts and
// packages/coc/src/server/schedule/repo-events/repo-event-store.ts):
//   bundle each file from that checkout with esbuild
//     (--bundle --platform=node --format=cjs --packages=external)
//   NODE_PATH=<checkout>/node_modules node generate-golden.cjs golden.json \
//       <parser bundle> <store bundle> <coc-native package dir>
// The coc-native package only supplies NativeDatabase (and the cron and
// event-trigger helpers the parser already called).
// Rust's tests/schedule_requests.rs and coc-native's
// test/schedule-requests-boundary.test.ts replay it.
//
// Deliberate differences, edited into golden.json after generating it: the old
// parser only counted five fields. A create body's cron now gets the strict
// check, so its error is the new plain reason ("Invalid cron expression: Minute
// must be 0 to 59") and `61 * * * *` is refused. An update body's cron is only
// checked for shape here; the store checks it when it changed, so a non-blank
// string passes the parser and `   ` gets the new reason.
//
// Parse results record an object's keys in order as `[key, value]`, or
// `[key]` for a key present with the value `undefined`.
const fs = require('fs');
const path = require('path');

const out = path.resolve(process.argv[2]);
const parser = require(path.resolve(process.argv[3]));
const storeModule = require(path.resolve(process.argv[4]));
const { NativeDatabase } = require(path.resolve(process.argv[5]));

const entries = value => Object.entries(value).map(([k, v]) => (v === undefined ? [k] : [k, v]));
const result = r => (r.ok ? { ok: true, entries: entries(r.value) } : { ok: false, error: r.error });

// ---------------------------------------------------------------------------
// Request bodies
// ---------------------------------------------------------------------------

const base = { name: 'Daily', target: 'daily.md', cron: '0 9 * * *' };
const variants = [
    {},
    { cron: undefined },
    { cron: null },
    { cron: '' },
    { cron: '   ' },
    { cron: ' 0 9 * * * ' },
    { cron: 'not a cron' },
    { cron: '61 * * * *' },
    { cron: '*/0 * * * *' },
    { cron: 5 },
    { cron: 0 },
    { cron: false },
    { cron: true },
    { cron: ['0 9 * * *'] },
    { cron: {} },
    { cron: '0 9 * * 1-5' },
    { cron: '@daily' },
    { name: '' },
    { name: '   ' },
    { name: 5 },
    { name: null },
    { name: ['a'] },
    { name: '  Spaced  ' },
    { name: 'Ünïcødé ✓ 日本' },
    { target: '' },
    { target: ' t ' },
    { target: 7 },
    { target: {} },
    { events: [] },
    { events: null },
    { events: 'pull_request' },
    { events: {} },
    { events: [{ event: 'release', actions: ['published'] }] },
    { events: [{ event: 'issues', actions: ['merged'] }] },
    { events: [{ event: 'push' }] },
    { events: [1] },
    { events: [{ event: 'pull_request', filters: [{ field: 'base', op: 'equals', value: 'main' }] }] },
    { events: [{ event: 'pull_request', filters: [{ field: 'nope', op: 'equals', value: 'main' }] }] },
    { events: Array.from({ length: 11 }, () => ({ event: 'issues' })) },
    { cron: null, events: [{ event: 'workflow_run' }] },
    { onFailure: 'stop' },
    { onFailure: 'notify' },
    { onFailure: 'explode' },
    { onFailure: '' },
    { onFailure: 0 },
    { onFailure: false },
    { onFailure: null },
    { onFailure: 1 },
    { onFailure: ['stop'] },
    { status: 'paused' },
    { status: 'stopped' },
    { status: 'active' },
    { status: 'sleeping' },
    { status: '' },
    { status: 0 },
    { status: { a: 1 } },
    { targetType: 'script' },
    { targetType: 'prompt' },
    { targetType: 'binary' },
    { targetType: null },
    { targetType: '' },
    { targetType: 3 },
    { mode: 'ask' },
    { mode: 'autopilot' },
    { mode: 'plan' },
    { mode: 'sentinel' },
    { mode: 'ralph' },
    { mode: 'invalid' },
    { mode: '' },
    { mode: null },
    { mode: 'constructor' },
    { mode: 'toString' },
    { mode: '__proto__' },
    { mode: 1 },
    { chatPolicy: 'one-per-item' },
    { chatPolicy: 'new-per-run' },
    { chatPolicy: null },
    { chatPolicy: 'reuse' },
    { chatPolicy: '' },
    { chatPolicy: 0 },
    { chatPolicy: ['one-per-item'] },
    { provider: 'claude' },
    { provider: 'codex' },
    { provider: 'copilot' },
    { provider: 'freehand' },
    { provider: 'gpt' },
    { provider: '' },
    { provider: null },
    { provider: 0 },
    { provider: 'Claude' },
    { params: { a: 'b', z: '1', m: '2' } },
    { params: {} },
    { params: null },
    { params: 0 },
    { params: '' },
    { params: 'x' },
    { params: [1, 2] },
    { outputFolder: ' /tmp/out ' },
    { outputFolder: '' },
    { outputFolder: '   ' },
    { outputFolder: 0 },
    { outputFolder: 12.5 },
    { outputFolder: null },
    { outputFolder: { a: 1 } },
    { outputFolder: [1, [2, null], 'x'] },
    { outputFolder: true },
    { outputFolder: 'C:\\Users\\me\\out' },
    { outputFolder: '\\\\server\\share\\out ' },
    { model: ' gpt-5 ' },
    { model: '' },
    { model: '\u00a0\u2028m\ufeff' },
    { model: 1e21 },
    { model: -0 },
    { name: 'N', target: 'T', cron: '*/5 * * * *', events: [{ event: 'issues', actions: ['opened'] }], params: { k: 'v' }, onFailure: 'stop', status: 'paused', targetType: 'script', outputFolder: ' o ', model: ' m ', mode: 'ask', provider: 'claude', chatPolicy: 'one-per-item' },
    { onFailure: 'bad', status: 'bad', targetType: 'bad', mode: 'bad', chatPolicy: 'bad', provider: 'bad' },
    { status: 'bad', targetType: 'bad' },
    { targetType: 'bad', mode: 'bad' },
    { mode: 'bad', chatPolicy: 'bad', provider: 'bad' },
    { chatPolicy: 'bad', provider: 'bad' },
    { cron: 'bad', events: 'bad', onFailure: 'bad' },
    { events: 'bad', onFailure: 'bad' },
    { name: '', cron: 'bad' },
    { target: '', cron: 'bad' },
    { extra: 'ignored', another: [1, 2] },
];

const createBodies = [];
for (const v of variants) createBodies.push({ ...base, ...v });
for (const v of variants) createBodies.push({ ...v });
createBodies.push({});

const updateBodies = [];
for (const v of variants) updateBodies.push({ ...v });
for (const v of variants) updateBodies.push({ ...base, ...v });

// JSON round trip: the cases cross as JSON (undefined fields drop out).
const json = value => JSON.parse(JSON.stringify(value));

const create = createBodies.map(body => ({
    body: json(body),
    validate: parser.validateScheduleInput(json(body)),
    result: result(parser.parseScheduleCreateBody(json(body))),
}));
const update = updateBodies.map(body => ({
    body: json(body),
    result: result(parser.parseScheduleUpdateBody(json(body))),
}));
const modeInputs = ['ask', 'autopilot', 'plan', 'sentinel', 'ralph', 'invalid', '', 'ASK', 'constructor', 'hasOwnProperty', null, 1, true];
const modes = modeInputs.map(input => ({ input, output: parser.normalizeScheduleMode(input) ?? null }));
const providerInputs = ['copilot', 'codex', 'claude', 'freehand', 'gpt', '', 'Claude', null, 0, ['claude']];
const providers = providerInputs.map(input => ({ input, output: parser.normalizeScheduleProvider(input) ?? null }));

// ---------------------------------------------------------------------------
// Repo event store scenarios
// ---------------------------------------------------------------------------

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-06-10T00:00:00.000Z');

function dump(db) {
    try {
        return db.prepare('SELECT collection, workspace_id, id, json, updated_at FROM documents ORDER BY collection, workspace_id, id').all();
    } catch {
        return [];
    }
}

const skip = (at, extra = {}) => ({ at, event: 'pull_request', action: 'opened', summary: `PR at ${at}`, url: 'https://example.invalid/pr/1', reason: 'filtered', ...extra });

function runScenario(name, steps) {
    const db = new NativeDatabase(':memory:');
    let now = T0;
    let store;
    const ops = [];
    for (const step of steps) {
        if (step.op === 'advance') { now += step.ms; ops.push({ op: 'advance', ms: step.ms }); continue; }
        if (step.op === 'open') { store = new storeModule.RepoEventStore(db, () => now); ops.push({ op: 'open', now }); continue; }
        let value;
        let error;
        try {
            value = store[step.op](...step.args);
        } catch (e) {
            error = e.message;
        }
        if (step.op.startsWith('list') || step.op.startsWith('get') || step.op.startsWith('has')) {
            ops.push({ op: step.op, args: json(step.args), now, ...(error !== undefined ? { error } : { value: value === undefined ? null : json(value), undefined: value === undefined }) });
        } else {
            ops.push({ op: step.op, args: step.op === 'retainCursors' ? [step.args[0], [...step.args[1]]] : json(step.args), now, ...(error !== undefined ? { error } : {}), ...(step.quiet ? {} : { table: dump(db) }) });
        }
    }
    db.close();
    return { name, ops };
}

const cursor = (extra = {}) => ({ etag: 'W/"abc"', baselineAt: '2026-06-01T00:00:00.000Z', lastPolledAt: '2026-06-10T00:00:00.000Z', items: { '1': { number: 1, updatedAt: '2026-06-09T00:00:00.000Z', state: 'open' } }, ...extra });

const scenarios = [];
scenarios.push(runScenario('cursors', [
    { op: 'open' },
    { op: 'getCursor', args: ['ws1', 'o/r:pull_request'] },
    { op: 'putCursor', args: ['ws1', 'o/r:pull_request', cursor()] },
    { op: 'putCursor', args: ['ws1', 'o/r:issues', cursor({ etag: undefined, extra: { z: 1, a: [1.5, -0, 1e21, 'é'] } })] },
    { op: 'putCursor', args: ['ws2', 'o/r:issues', { items: {}, baselineAt: 'x', lastPolledAt: 'y' }] },
    { op: 'getCursor', args: ['ws1', 'o/r:pull_request'] },
    { op: 'getCursor', args: ['ws1', 'o/r:issues'] },
    { op: 'advance', ms: 1000 },
    { op: 'putCursor', args: ['ws1', 'o/r:pull_request', cursor({ lastPolledAt: '2026-06-10T00:00:01.000Z' })] },
    { op: 'retainCursors', args: ['ws1', new Set(['o/r:issues', 'o/r:release'])] },
    { op: 'getCursor', args: ['ws1', 'o/r:pull_request'] },
    { op: 'retainCursors', args: ['ws2', new Set()] },
    { op: 'getCursor', args: ['ws2', 'o/r:issues'] },
    { op: 'retainCursors', args: ['ws3', new Set(['a'])] },
]));
scenarios.push(runScenario('receipts and item chats', [
    { op: 'open' },
    { op: 'hasReceipt', args: ['ws1', 's1', 'pr:1:opened'] },
    { op: 'putReceipt', args: ['ws1', 's1', 'pr:1:opened'] },
    { op: 'hasReceipt', args: ['ws1', 's1', 'pr:1:opened'] },
    { op: 'hasReceipt', args: ['ws2', 's1', 'pr:1:opened'] },
    { op: 'hasReceipt', args: ['ws1', 's2', 'pr:1:opened'] },
    { op: 'advance', ms: 5 },
    { op: 'putReceipt', args: ['ws1', 's1', 'pr:1:opened'] },
    { op: 'putReceipt', args: ['ws1', 's1|x', 'y'] },
    { op: 'putReceipt', args: ['ws1', 's10', 'z'] },
    { op: 'getItemChat', args: ['ws1', 's1', 'pr:1'] },
    { op: 'putItemChat', args: ['ws1', 's1', 'pr:1', 'queue_abc'] },
    { op: 'putItemChat', args: ['ws1', 's10', 'pr:1', 'queue_def'] },
    { op: 'getItemChat', args: ['ws1', 's1', 'pr:1'] },
    { op: 'getItemChat', args: ['ws2', 's1', 'pr:1'] },
    { op: 'putItemChat', args: ['ws1', 's1', 'pr:1', 'queue_xyz'] },
    { op: 'getItemChat', args: ['ws1', 's1', 'pr:1'] },
    { op: 'removeSchedule', args: ['ws1', 's1'] },
    { op: 'hasReceipt', args: ['ws1', 's1', 'pr:1:opened'] },
    { op: 'hasReceipt', args: ['ws1', 's10', 'z'] },
    { op: 'getItemChat', args: ['ws1', 's10', 'pr:1'] },
]));
const many = [];
for (let i = 0; i < 205; i++) many.push({ op: 'addSkip', args: ['ws1', 'sA', skip(`2026-06-10T00:00:${String(i % 60).padStart(2, '0')}.000Z`, { n: i })], quiet: i < 204 });
scenarios.push(runScenario('skips', [
    { op: 'open' },
    { op: 'listSkips', args: ['ws1', 'sA'] },
    { op: 'addSkip', args: ['ws1', 'sA', skip('2026-06-10T00:00:00.000Z')] },
    { op: 'addSkip', args: ['ws1', 'sA', skip('2026-06-10T00:00:00.000Z', { reason: 'duplicate' })] },
    { op: 'addSkip', args: ['ws1', 'sB', skip('2026-06-09T00:00:00.000Z')] },
    { op: 'addSkip', args: ['ws1', 'sA', { scheduleId: 'spoof', ...skip('2026-06-08T00:00:00.000Z') }] },
    { op: 'addSkip', args: ['ws2', 'sA', skip('2026-06-10T00:00:00.000Z')] },
    { op: 'listSkips', args: ['ws1', 'sA'] },
    { op: 'listSkips', args: ['ws1', 'sB'] },
    { op: 'listSkips', args: ['ws1', 'spoof'] },
    { op: 'listSkips', args: ['ws2', 'sA'] },
    { op: 'removeSchedule', args: ['ws1', 'sB'] },
    { op: 'listSkips', args: ['ws1', 'sB'] },
]));
scenarios.push(runScenario('skip cap', [
    { op: 'open' },
    ...many,
    { op: 'listSkips', args: ['ws1', 'sA'] },
    { op: 'open' },
    { op: 'addSkip', args: ['ws1', 'sA', skip('2026-06-10T00:00:00.000Z', { n: 'reopened' })] },
    { op: 'listSkips', args: ['ws1', 'sA'] },
]));
scenarios.push(runScenario('prune', [
    { op: 'open' },
    { op: 'putReceipt', args: ['ws1', 's1', 'old'] },
    { op: 'addSkip', args: ['ws1', 's1', skip('2026-06-10T00:00:00.000Z')] },
    { op: 'putItemChat', args: ['ws1', 's1', 'item-old', 'p1'] },
    { op: 'putCursor', args: ['ws1', 'o/r:issues', cursor()] },
    { op: 'advance', ms: 6 * DAY },
    { op: 'putReceipt', args: ['ws2', 's1', 'newer'] },
    { op: 'putItemChat', args: ['ws1', 's1', 'item-mid', 'p2'] },
    { op: 'advance', ms: DAY },
    { op: 'prune', args: [] },
    { op: 'advance', ms: 1 },
    { op: 'prune', args: [] },
    { op: 'advance', ms: 23 * DAY },
    { op: 'prune', args: [] },
    { op: 'advance', ms: 1 },
    { op: 'prune', args: [] },
    { op: 'advance', ms: 6 * DAY },
    { op: 'prune', args: [] },
    { op: 'advance', ms: 1 },
    { op: 'prune', args: [] },
]));
scenarios.push(runScenario('windows paths and unicode keys', [
    { op: 'open' },
    { op: 'putCursor', args: ['C:\\Users\\dev\\repo', 'o/r:issues', cursor({ root: 'C:\\Users\\dev\\repo' })] },
    { op: 'getCursor', args: ['C:\\Users\\dev\\repo', 'o/r:issues'] },
    { op: 'putItemChat', args: ['\\\\server\\share\\r', 'repo:daily', 'issue:é', 'q_1'] },
    { op: 'getItemChat', args: ['\\\\server\\share\\r', 'repo:daily', 'issue:é'] },
    { op: 'addSkip', args: ['C:\\r', 'repo:日本', skip('2026-06-10T00:00:00.000Z', { summary: 'line\nbreak "quoted" \u2028' })] },
    { op: 'listSkips', args: ['C:\\r', 'repo:日本'] },
]));

fs.writeFileSync(out, JSON.stringify({ create, update, modes, providers, constants: { repoEventRetentionMs: storeModule.REPO_EVENT_RETENTION_MS, itemChatRetentionMs: storeModule.ITEM_CHAT_RETENTION_MS }, scenarios }) + '\n');
console.log(`wrote ${create.length} create, ${update.length} update, ${scenarios.length} scenarios`);
