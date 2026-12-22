// Generates the trigger lifecycle goldens from the TypeScript this module
// replaced (packages/coc/src/server/triggers/{trigger-manager,trigger-ops,
// create-trigger-service,trigger-types,queue-action-executor}.ts before the
// Rust port, at commit 18d293bc88):
//   build packages/coc there (and its deps), copy its dist aside, then
//   node generate-golden.cjs golden.json <coc>/test/server/triggers/fixtures/trigger-manager-golden.json <copy>/dist
// golden.json is replayed by tests/trigger_lifecycle.rs and coc-native's
// test/trigger-lifecycle-boundary.test.ts; the tick scenarios (whole
// TriggerManager runs over the real trigger store) by coc's
// test/server/triggers/trigger-manager-golden.test.ts.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const out = path.resolve(process.argv[2]);
const ticksOut = path.resolve(process.argv[3]);
const D = path.resolve(process.argv[4]);
const T = `${D}/server/triggers`;
const { TriggerManager } = require(`${T}/trigger-manager.js`);
const { TriggerStore } = require(`${T}/trigger-store.js`);
const create = require(`${T}/create-trigger-service.js`);
const ops = require(`${T}/trigger-ops.js`);
const { isTriggerExpired } = require(`${T}/trigger-types.js`);
const { QueueActionExecutor } = require(`${T}/queue-action-executor.js`);
const { NativeDatabase } = require('@plusplusoneplusplus/coc-native');
const { setLogger } = require('@plusplusoneplusplus/coc-core');

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
setLogger(quiet);

/** Deterministic PRNG (mulberry32). */
function rng(seed) {
    return () => {
        seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
const random = rng(20261222);
const pick = list => list[Math.floor(random() * list.length)];
const chance = p => random() < p;
const clone = value => JSON.parse(JSON.stringify(value));

// UUIDs are random: every generated one is the same fixed value here, and the
// replays mask them.
let uuidCount = 0;
crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++uuidCount).padStart(12, '0')}`;
const maskUuids = text => text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>');

/** JSON with non-finite numbers kept as `{ "__jsNumber": "NaN" }`. */
const encodeBody = body => JSON.parse(JSON.stringify(body, (_k, v) =>
    typeof v === 'number' && !Number.isFinite(v) ? { __jsNumber: String(v) } : v));

const BASE = Date.parse('2026-01-01T00:00:00.000Z');

// ---------------------------------------------------------------------------
// Trigger shapes
// ---------------------------------------------------------------------------

function ciEvent(over = {}) {
    const event = {
        type: 'condition-monitor', monitor: 'ci-failure', originId: 'origin_1', prId: '42',
        pollIntervalMs: 60_000, lastSeenChecks: { build: 'success' },
    };
    return Object.assign(event, over);
}

function trigger(over = {}) {
    return Object.assign({
        id: 'trigger_1', workspaceId: 'ws_a', processId: 'proc_a', status: 'active',
        event: ciEvent(),
        action: { type: 'send-message', processId: 'proc_a', prompt: 'fix the CI', mode: 'autopilot' },
        inFlight: false, createdAt: '2026-01-01T00:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z',
        lastTickAt: null, nextTickAt: null, revision: 1,
    }, over);
}

const prAutoFixes = [undefined, { kind: 'ci', prNumber: '42', prUrl: 'https://github.com/o/r/pull/42', failingChecks: 2 },
    { kind: 'conflict', prNumber: '42' }];

function randomDelivery() {
    const delivery = { id: pick(['d1', 'd2']), prompt: pick(['Repair prompt', 'fix 🚀 now']), state: pick(['pending', 'pending', 'admitted', 'blocked']),
        attempts: pick([0, 0, 1, 2, 3]) };
    if (chance(0.3)) delivery.retryAt = pick([BASE - 1, BASE, BASE + 1, BASE + 120_000]);
    const fix = pick(prAutoFixes);
    if (fix) delivery.prAutoFix = fix;
    if (chance(0.6)) delivery.headSha = pick(['aaa1111bbbb', 'ccc2222dddd']);
    return delivery;
}

function randomEvent() {
    if (chance(0.06)) return { type: 'date-time', firesAt: '2026-02-01T00:00:00.000Z', timeZone: 'UTC' };
    if (chance(0.06)) {
        return { type: 'condition-monitor', monitor: 'pr-merged', pollIntervalMs: 300_000, consecutiveErrors: 0,
            pr: { provider: 'github', host: 'github.com', repoPath: 'o/r', number: 42, url: 'https://github.com/o/r/pull/42' } };
    }
    const event = ciEvent();
    if (chance(0.3)) event.repairScope = pick(['ci', 'ci-and-conflicts']);
    if (chance(0.3)) event.prKey = pick(['github:github.com:o/r:42', 'github:github.com:o/r:43']);
    if (chance(0.3)) event.repairStatus = pick(['Waiting for the existing PR repair writer', 'Something earlier']);
    if (chance(0.25)) event.conflictAttempts = pick([{ k1: 1 }, { k1: 4, k2: 6 }, { k2: 0 }]);
    if (chance(0.25)) event.conflictAttemptKey = pick(['k1', 'k2', 'k3']);
    if (chance(0.25)) event.conflictAwaitingHead = 'head1';
    if (chance(0.15)) event.conflictBlocked = 'blocked before';
    if (chance(0.5)) event.repairDelivery = randomDelivery();
    if (chance(0.4)) event.attemptSha = pick(['aaa1111bbbb', 'ccc2222dddd', '']);
    if (chance(0.2)) event.pollIntervalMs = pick([10_000, 15_000.5, 120_000]);
    return event;
}

function randomTrigger(id = 'trigger_1') {
    const t = trigger({ id, status: pick(['active', 'active', 'active', 'paused', 'disarmed', 'expired']),
        event: randomEvent(), inFlight: chance(0.5), revision: pick([1, 2, 7]) });
    if (chance(0.15)) t.expiresAt = pick([null, '2025-12-31T23:59:59.999Z', '2026-01-01T00:00:00.000Z', 'not a date']);
    if (chance(0.2)) t.lastTickAt = '2025-12-31T23:59:00.000Z';
    if (chance(0.3)) t.nextTickAt = pick(['2026-01-01T00:00:10.000Z', '2026-01-01T00:01:00.000Z', 'garbage']);
    if (chance(0.06)) t.binding = { kind: 'sentinel-todo', itemId: 'item', armedBy: 'user', armedAt: '2026-01-01T00:00:00.000Z' };
    if (chance(0.1)) { t.outcome = 'fired'; t.outcomeReason = 'earlier'; }
    return t;
}

// ---------------------------------------------------------------------------
// Harness: the real trigger store, a recording scheduler, scripted deps
// ---------------------------------------------------------------------------

function harness(seed, opts = {}) {
    const log = [];
    const db = new NativeDatabase(':memory:');
    const store = new TriggerStore(db);
    for (const t of seed) store.insert(clone(t));
    const record = (op, extra) => log.push({ op, ...extra });
    for (const name of ['update', 'insert']) {
        const original = store[name].bind(store);
        store[name] = t => { record(name, { trigger: JSON.stringify(t) }); return original(t); };
    }
    const originalDelete = store.delete.bind(store);
    store.delete = id => { record('delete', { id }); return originalDelete(id); };
    const clock = { t: opts.now ?? BASE };
    const scheduler = {
        now: () => clock.t,
        register: spec => record('arm', { id: spec.id, after: spec.when.after }),
        cancel: id => record('cancel', { id }),
        cancelPrefix: prefix => record('cancelPrefix', { prefix }),
        has: () => false,
    };
    const answer = async (kind, value) => {
        if (value === 'throw') throw new Error(`${kind} failed`);
        return value;
    };
    const deps = {
        store, scheduler,
        resolveEvaluator: event => (opts.noEvaluator ? undefined : { evaluate: async (t, o) => {
            record('evaluate', { id: t.id, manualCi: !!o?.manualCi });
            if (opts.mutate) opts.mutate(store, t);
            if (opts.outcome === 'throw') throw new Error('evaluator boom');
            return typeof opts.outcome === 'function' ? opts.outcome(t) : clone(opts.outcome ?? { fire: false, event });
        } }),
        actionExecutor: { execute: async (t, action, prompt, prAutoFix) => {
            record('execute', { trigger: JSON.stringify(t), prompt, prAutoFix: prAutoFix ?? null });
            if (opts.execute === 'throw') throw new Error('No permission');
        } },
        emit: event => record('emit', { type: event.type, trigger: JSON.stringify(event.trigger) }),
        now: () => clock.t,
    };
    if (opts.notify !== undefined) deps.notify = async (t, receipt, text) => { record('notify', { receipt, text }); return answer('notify', opts.notify); };
    if (opts.steer !== undefined) deps.steer = async (t, receipt, text) => { record('steer', { receipt, text }); return answer('steer', opts.steer); };
    if (opts.readPrHead !== undefined) deps.readPrHead = async () => { record('readPrHead', {}); return answer('readPrHead', clone(opts.readPrHead)); };
    if (opts.onPrSettled !== undefined) deps.onPrSettled = async (t, settled) => { record('settled', { id: t.id, settled }); return answer('onPrSettled', opts.onPrSettled); };
    const manager = new TriggerManager(deps);
    return { log, store, manager, clock, db };
}

const finish = (h, result) => {
    h.db.close();
    return JSON.parse(maskUuids(JSON.stringify({ log: h.log, ...result })));
};

async function capture(run) {
    try { return { result: await run() ?? null }; }
    catch (err) { return { error: err.message }; }
}

// ---------------------------------------------------------------------------
// Rust-replayed cases
// ---------------------------------------------------------------------------

const golden = { expired: [], validate: [], build: [], complete: [], release: [], stale: [], deliver: [],
    terminate: [], settled: [], receipts: [], setStatus: [], remove: [], reuse: [], claims: [], queue: [] };

// isTriggerExpired
for (const expiresAt of [null, '', '2026-01-01T00:00:00.000Z', '2025-12-31T23:59:59.999Z', '2026-01-01T00:00:00.001Z',
    'not a date', '2026-01-01T01:00:00+01:00', '2099-01-01T00:00:00.000Z']) {
    for (const now of [BASE - 1, BASE, BASE + 1]) {
        golden.expired.push({ expiresAt, now, expired: isTriggerExpired({ expiresAt }, now) });
    }
}

// validate + build
const validBody = { processId: 'chat', event: { type: 'condition-monitor', monitor: 'ci-failure', originId: 'origin', prId: '77' } };
const bodies = [
    {}, validBody,
    { ...validBody, binding: {} }, { ...validBody, delivery: null }, { ...validBody, outcome: 'x' },
    { ...validBody, processId: '' }, { ...validBody, processId: '   ' }, { ...validBody, processId: 5 },
    { processId: 'chat' }, { processId: 'chat', event: null }, { processId: 'chat', event: 'str' }, { processId: 'chat', event: 0 },
    { processId: 'chat', event: [] }, { processId: 'chat', event: [1, [2, null]] },
    ...[undefined, null, 5, 1.5, -0, 1e21, 1e-7, true, 'date-time', [], ['a', null, ['b']], {}, NaN, Infinity].map(type =>
        ({ processId: 'chat', event: { ...validBody.event, type } })),
    ...[undefined, null, 'pr-merged', 7, { a: 1 }, [1, 2]].map(monitor =>
        ({ processId: 'chat', event: { ...validBody.event, monitor } })),
    { ...validBody, event: { ...validBody.event, originId: '' } },
    { ...validBody, event: { ...validBody.event, originId: 3 } },
    { ...validBody, event: { ...validBody.event, prId: 77 } },
    { ...validBody, event: { ...validBody.event, prId: ' ' } },
    ...['ci', 'ci-and-conflicts', 'conflicts', null, 1].map(repairScope => ({ ...validBody, event: { ...validBody.event, repairScope } })),
    ...[10_000, 9_999, 10_000.5, 600_000, '60000', null, NaN, Infinity, -Infinity, 0].map(pollIntervalMs =>
        ({ ...validBody, event: { ...validBody.event, pollIntervalMs } })),
    { ...validBody, action: null }, { ...validBody, action: 'x' }, { ...validBody, action: [] }, { ...validBody, action: {} },
    { ...validBody, action: { type: 'send-message' } }, { ...validBody, action: { type: 'webhook' } }, { ...validBody, action: { type: null } },
    { ...validBody, action: { mode: 'autopilot' } }, { ...validBody, action: { mode: 'inherit' } }, { ...validBody, action: { mode: 3 } },
    { ...validBody, action: { prompt: 'p' } }, { ...validBody, action: { prompt: 4 } }, { ...validBody, action: { prompt: '' } },
    { ...validBody, action: { processId: 'other' } }, { ...validBody, action: { processId: '' } }, { ...validBody, action: { processId: 9 } },
    { ...validBody, action: { processId: 'chat', prompt: 'Repair 🚀', mode: 'autopilot', type: 'send-message' } },
    { ...validBody, event: { ...validBody.event, pollIntervalMs: 15_000, repairScope: 'ci-and-conflicts', extra: true } },
];
for (const body of bodies) {
    const encoded = encodeBody(body);
    const { error } = create.validateCreateTriggerBody(body);
    golden.validate.push({ body: encoded, error: error ?? null });
    if (error === undefined) {
        for (const now of [BASE, BASE + 0.5, 1_700_000_000_123]) {
            uuidCount = 0;
            const built = await_(() => JSON.stringify(create.buildTriggerFromCreateRequest('ws', body, () => now)));
            golden.build.push({ workspaceId: 'ws', body: encoded, now, ...built });
        }
    }
}

function await_(fn) {
    try { return { trigger: fn() }; } catch (err) { return { error: `${err.name}: ${err.message}` }; }
}

async function main() {
    // onActionComplete
    for (let i = 0; i < 120; i++) {
        const t = randomTrigger();
        const deliveryId = pick([undefined, 'd1', 'd2']);
        const success = chance(0.5);
        const id = pick(['trigger_1', 'trigger_1', 'trigger_1', 'missing']);
        const h = harness([t]);
        h.log.length = 0;
        h.manager.onActionComplete(id, success, deliveryId);
        golden.complete.push({ trigger: JSON.stringify(t), id, success, deliveryId: deliveryId ?? null, ...finish(h, {}) });
    }

    // releaseStaleRepair
    for (let i = 0; i < 60; i++) {
        const t = randomTrigger();
        const deliveryId = pick(['d1', 'd2']);
        const reason = pick(['the PR is merged', 'a newer commit ccc2222 was pushed']);
        const h = harness([t]);
        h.log.length = 0;
        h.manager.releaseStaleRepair('trigger_1', deliveryId, reason);
        golden.release.push({ trigger: JSON.stringify(t), deliveryId, reason, ...finish(h, {}) });
    }

    // findStaleRepairReason
    const prReads = [undefined, 'throw', { prStatus: 'open' }, { prStatus: 'open', headSha: 'aaa1111bbbb' },
        { prStatus: 'open', headSha: 'ccc2222dddd' }, { prStatus: 'merged' }, { prStatus: 'closed', headSha: 'x' },
        { prStatus: 'draft', headSha: '' }, { prStatus: 'open', headSha: '日本語のコミット' }];
    for (let i = 0; i < 120; i++) {
        const t = randomTrigger();
        const deliveryId = pick(['d1', 'd2']);
        const read = pick(prReads);
        const id = pick(['trigger_1', 'trigger_1', 'trigger_1', 'nope']);
        const h = harness([t], { readPrHead: read });
        h.log.length = 0;
        const { result, error } = await capture(() => h.manager.findStaleRepairReason(id, deliveryId));
        const asked = h.log.some(entry => entry.op === 'readPrHead');
        golden.stale.push({ trigger: JSON.stringify(t), id, deliveryId, read: read === undefined ? null : read,
            reason: result, error: error ?? null, asked });
        h.db.close();
    }

    // deliverRepair (private): begin, then admitted / failed
    for (let i = 0; i < 160; i++) {
        const t = randomTrigger();
        if (t.event.monitor === 'ci-failure' && chance(0.7)) t.event.repairDelivery = { ...randomDelivery(), state: 'pending' };
        const execute = pick(['ok', 'throw']);
        const manual = chance(0.3);
        const now = pick([BASE, BASE + 120_000]);
        const h = harness([t], { execute, now });
        h.log.length = 0;
        const current = h.store.getById('trigger_1');
        const before = JSON.stringify(current);
        const { error } = await capture(() => h.manager.deliverRepair(current, manual));
        golden.deliver.push({ trigger: before, now, execute, manual, error: error ?? null, ...finish(h, {}) });
    }

    // terminate (private)
    for (let i = 0; i < 40; i++) {
        const t = randomTrigger();
        const status = pick(['disarmed', 'expired']);
        const reason = pick(['TTL exceeded', 'PR merged', 'PR closed']);
        const outcome = pick([undefined, 'fired', 'closed-unmerged']);
        const h = harness([t]);
        h.log.length = 0;
        const current = h.store.getById('trigger_1');
        const before = JSON.stringify(current);
        h.manager.terminate(current, status, reason, outcome);
        golden.terminate.push({ trigger: before, status, reason, outcome: outcome ?? null, ...finish(h, {}) });
    }

    // onPrSettled (private): sibling rechecks
    for (let i = 0; i < 60; i++) {
        const triggers = [randomTrigger('trigger_1')];
        const n = 1 + Math.floor(random() * 4);
        for (let k = 0; k < n; k++) {
            const sibling = randomTrigger(`sibling_${k}`);
            sibling.createdAt = `2026-01-0${k + 2}T00:00:00.000Z`;
            if (sibling.event.monitor === 'ci-failure' && chance(0.3)) sibling.event.originId = 'origin_2';
            if (chance(0.5)) sibling.nextTickAt = pick([null, '2026-01-01T00:00:05.000Z', '2026-01-01T00:00:15.000Z', '2026-01-01T00:00:15.001Z', '2026-01-01T00:10:00.000Z', 'bad']);
            triggers.push(sibling);
        }
        const settled = { status: pick(['merged', 'merged', 'closed']), prNumber: '42' };
        const h = harness(triggers, { onPrSettled: pick([undefined, undefined, 'throw']) });
        h.log.length = 0;
        const current = h.store.getById('trigger_1');
        const all = h.store.getAll().map(t => JSON.stringify(t));
        await h.manager.onPrSettled(current, settled);
        golden.settled.push({ trigger: JSON.stringify(current), all, now: BASE, settled,
            ...finish(h, {}) });
    }

    // receipt ids (from steer and notify)
    for (const key of ['k', 'provider/head/base', '', '日本語 🚀', 'a'.repeat(300)]) {
        for (const id of ['trigger_1', 'trigger_x']) {
            const t = trigger({ id });
            const h = harness([t], { notify: true, steer: true });
            await h.manager.deliverNotice(id, { key, text: 'n' });
            await h.manager.steerHeadsUp(id, { fire: false, event: clone(t.event), headsUp: { key, text: 's' } });
            const notice = h.log.find(e => e.op === 'notify').receipt;
            const steer = h.log.find(e => e.op === 'steer').receipt;
            golden.receipts.push({ triggerId: id, key, notice, steer });
            h.db.close();
        }
    }

    // trigger-ops: setTriggerStatus / deleteTrigger
    const opsCtx = h => ({ store: h.store, manager: {
        arm: t => h.log.push({ op: 'managerArm', id: t.id }),
        disarm: id => h.log.push({ op: 'managerDisarm', id }),
    }, emit: event => h.log.push({ op: 'emit', type: event.type, trigger: JSON.stringify(event.trigger) }), now: () => h.clock.t });
    for (let i = 0; i < 80; i++) {
        const t = randomTrigger();
        const target = pick(['active', 'paused', 'disarmed']);
        const now = pick([BASE, BASE + 7]);
        const h = harness([t], { now });
        h.log.length = 0;
        const current = h.store.getById('trigger_1');
        const error = ops.setTriggerStatus(opsCtx(h), current, target);
        golden.setStatus.push({ trigger: JSON.stringify(t), target, now, error: error ?? null, ...finish(h, {}) });
    }
    for (let i = 0; i < 30; i++) {
        const t = randomTrigger();
        const h = harness([t]);
        h.log.length = 0;
        const current = h.store.getById('trigger_1');
        ops.deleteTrigger(opsCtx(h), current);
        golden.remove.push({ trigger: JSON.stringify(t), ...finish(h, {}) });
    }

    // createTrigger with reuse of the chat's monitor
    for (let i = 0; i < 100; i++) {
        const existing = [];
        const n = Math.floor(random() * 4);
        for (let k = 0; k < n; k++) {
            const t = randomTrigger(`existing_${k}`);
            t.createdAt = `2025-12-0${k + 1}T00:00:00.000Z`;
            t.workspaceId = pick(['ws', 'ws', 'other']);
            t.processId = pick(['chat', 'chat', 'else']);
            t.action = { ...t.action, processId: chance(0.85) ? t.processId : 'else2' };
            if (t.event.monitor === 'ci-failure') {
                t.event.originId = pick(['origin', 'origin', 'o2']);
                t.event.prId = pick(['77', '77', '78']);
            }
            existing.push(t);
        }
        const body = clone(validBody);
        if (chance(0.5)) body.event.repairScope = pick(['ci', 'ci-and-conflicts']);
        if (chance(0.2)) body.event.pollIntervalMs = 30_000;
        const reuse = chance(0.85);
        const watch = chance(0.75);
        const h = harness(existing);
        h.log.length = 0;
        const stored = h.store.getByWorkspace('ws').map(t => JSON.stringify(t));
        uuidCount = 0;
        const ctx = { ...opsCtx(h), resolveWorkspaceId: async () => 'ws' };
        const { result, error } = await capture(() => create.createTrigger(ctx, 'ws', body, reuse, watch));
        const candidate = (uuidCount = 0, JSON.stringify(create.buildTriggerFromCreateRequest('ws', body, () => BASE)));
        golden.reuse.push({ existing: stored, candidate, reuse, watch, now: BASE,
            returned: result ? result.id : null, error: error ?? null, ...finish(h, {}) });
    }

    const ticks = await tickScenarios();
    fs.writeFileSync(ticksOut, `${JSON.stringify(ticks, null, 1)}\n`);
    console.log('ticks', ticks.length);
}

// ---------------------------------------------------------------------------
// Whole ticks (coc replays them through its TriggerManager); claims and
// routes are lifted out for the Rust replay
// ---------------------------------------------------------------------------

function randomOutcome(t) {
    const event = clone(t.event);
    if (event.monitor === 'ci-failure') {
        if (chance(0.5)) event.lastSeenChecks = { build: pick(['failure', 'success', 'running']) };
        if (chance(0.4)) event.attemptSha = pick(['aaa1111bbbb', 'ccc2222dddd']);
        if (chance(0.3)) { event.conflictAttemptKey = pick(['k1', 'k2', 'k3']); event.conflictAwaitingHead = 'head1'; }
    }
    const outcome = { fire: chance(0.55), event };
    if (chance(0.4)) outcome.actionPrompt = pick(['Repair prompt', 'Fix 🚀 it']);
    if (chance(0.3)) outcome.prAutoFix = pick(prAutoFixes.filter(Boolean));
    if (chance(0.3)) outcome.repairKind = pick(['ci', 'conflict']);
    if (chance(0.15)) outcome.retryLimitReached = true;
    if (chance(0.15)) outcome.changed = true;
    if (chance(0.2)) outcome.notice = { key: pick(['k1', 'k2']), text: 'Auto-fix gave up' };
    if (chance(0.2)) outcome.headsUp = { key: pick(['k1', 'k3']), text: 'Heads up: conflict' };
    if (chance(0.12)) {
        const status = pick(['merged', 'closed']);
        outcome.fire = false;
        outcome.autoDisarm = { status: pick(['disarmed', 'disarmed', 'expired']), reason: `PR ${status}`, ...(chance(0.3) ? { outcome: 'closed-unmerged' } : {}) };
        if (chance(0.8)) outcome.settled = { status, prNumber: '42' };
    }
    return outcome;
}

async function tickScenarios() {
    const scenarios = [];
    for (let i = 0; i < 600; i++) {
        // The last 200 focus on writer admission: a firing, idle CI monitor
        // whose PR peers hold conflict history or a writer.
        const focus = i >= 400;
        const t = randomTrigger();
        if (t.status === 'disarmed' && chance(0.5)) t.status = 'active';
        if (focus) {
            Object.assign(t, { status: 'active', inFlight: false, expiresAt: '2099-01-01T00:00:00.000Z' });
            delete t.binding;
            if (t.event.monitor !== 'ci-failure') t.event = ciEvent();
            delete t.event.repairDelivery;
            if (chance(0.7)) t.event.prKey = 'github:github.com:o/r:42';
        }
        const seed = [t];
        const peers = Math.floor(random() * (focus ? 4 : 3));
        for (let k = 0; k < peers; k++) {
            const peer = randomTrigger(`peer_${k}`);
            peer.createdAt = `2026-01-0${k + 2}T00:00:00.000Z`;
            peer.workspaceId = pick(['ws_a', 'ws_b']);
            if (peer.event.monitor === 'ci-failure' && chance(0.6)) {
                peer.event.prKey = t.event.prKey ?? 'github:github.com:o/r:42';
            }
            if (peer.event.monitor === 'ci-failure' && chance(0.3)) peer.event.prId = '43';
            if (focus && peer.event.monitor === 'ci-failure') {
                peer.inFlight = chance(0.3);
                peer.event.conflictAttempts = pick([undefined, { k1: 1 }, { k2: 3 }, { k1: 0 }, { k3: 9 }, { k2: 5, k3: 4 }]);
                if (!peer.event.conflictAttempts) delete peer.event.conflictAttempts;
            }
            seed.push(peer);
        }
        const outcome = !focus && chance(0.08) ? 'throw' : randomOutcome(t);
        if (focus) {
            outcome.fire = true;
            delete outcome.autoDisarm;
            delete outcome.settled;
            if (chance(0.7)) {
                outcome.repairKind = 'conflict';
                if (chance(0.85)) outcome.event.conflictAttemptKey = pick(['k1', 'k2', 'k3', 'k4']);
            }
        }
        const mutation = focus && chance(0.8) ? null : pick([null, null, null, null, 'revision', 'lastTickAt', 'status', 'inFlight', 'delete']);
        const opts = {
            outcome, execute: pick(['ok', 'ok', 'throw']), now: BASE,
            notify: pick([undefined, true, false, 'throw']), steer: pick([undefined, true, false, 'throw']),
            onPrSettled: pick([undefined, 'ok', 'throw']), noEvaluator: chance(0.03),
            mutate: mutation ? (store, current) => {
                const stored = store.getById(current.id);
                if (!stored) return;
                if (mutation === 'delete') { store.delete(current.id); return; }
                if (mutation === 'revision') stored.revision += 1;
                if (mutation === 'lastTickAt') stored.lastTickAt = '2025-12-31T23:59:30.000Z';
                if (mutation === 'status') stored.status = 'paused';
                if (mutation === 'inFlight') stored.inFlight = true;
                store.update(stored);
            } : undefined,
        };
        const manualCi = chance(0.35);
        const h = harness(seed, opts);
        h.log.length = 0;
        let claim;
        const originalTransaction = h.store.transaction.bind(h.store);
        h.store.transaction = op => {
            const all = h.store.getAll().map(x => JSON.stringify(x));
            const latest = h.store.getById(t.id);
            const claimed = originalTransaction(op);
            claim = { all, latest: latest ? JSON.stringify(latest) : null, claimed };
            return claimed;
        };
        const { error } = await capture(() => (manualCi ? h.manager.repairNow(t.id) : h.manager.onTick(t.id)));
        const final = h.store.getById(t.id);
        const scenario = finish(h, { seed: seed.map(x => JSON.stringify(x)), outcome, mutation, manualCi,
            deps: { execute: opts.execute, notify: opts.notify ?? null, steer: opts.steer ?? null, onPrSettled: opts.onPrSettled ?? null, noEvaluator: opts.noEvaluator },
            error: error ?? null });
        scenarios.push(scenario);
        if (claim && outcome !== 'throw') {
            const blocker = claim.claimed ? null : (final?.event.repairStatus ?? null);
            const latestObj = claim.latest ? JSON.parse(claim.latest) : null;
            const latestStatus = latestObj?.status ?? null;
            const latestRevision = latestObj?.revision ?? null;
            golden.claims.push(JSON.parse(maskUuids(JSON.stringify({ id: t.id, all: claim.all, latest: claim.latest,
                // The tick compares the re-read trigger's status and revision
                // (equal to the stored one here) and the pre-evaluate lastTickAt.
                expected: { status: latestStatus, revision: latestRevision, lastTickAt: t.lastTickAt },
                outcomeEvent: JSON.stringify(outcome.event), repairKind: outcome.repairKind ?? null,
                claimed: claim.claimed, blocker }))));
        }
    }
    return scenarios;
}

// queue-action-executor routing
async function queueCases() {
    for (let i = 0; i < 80; i++) {
        const t = randomTrigger();
        t.action.processId = 'proc_a';
        const durable = chance(0.6);
        const owner = pick(['ws_a', 'ws_b', undefined]);
        const validateFails = chance(0.2);
        const calls = [];
        const executor = new QueueActionExecutor({
            processStore: { getProcess: async () => undefined, appendPendingMessage: async () => [] },
            queueManager: { enqueue: () => { calls.push('enqueue'); return 'task'; }, getTask: () => undefined },
            resolveWorkspaceId: async () => { calls.push('resolveWorkspaceId'); return owner; },
            ...(durable ? { messageDelivery: { deliverPrRepairOnce: async () => { calls.push('durable'); return { path: 'queued', events: [] }; } } } : {}),
            validatePrOwner: async () => { calls.push('validatePrOwner'); if (validateFails) throw new Error('not the owner'); },
        });
        const { error } = await capture(() => executor.execute(t, t.action, 'prompt'));
        golden.queue.push({ trigger: JSON.stringify(t), durable, owner: owner ?? null, validateFails, calls, error: error ?? null });
    }
}

main().then(queueCases).then(() => {
    fs.writeFileSync(out, `${JSON.stringify(golden, null, 1)}\n`);
    console.log(Object.fromEntries(Object.entries(golden).map(([k, v]) => [k, v.length])));
}).catch(err => { console.error(err); process.exit(1); });
