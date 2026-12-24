#!/usr/bin/env node
// Records what coc's pre-port process recovery code answered, as golden.json:
// `server/processes/restart-intent` (run collection, the intent file,
// shutdown classification), the decisions of `auto-compact`, the verdicts of
// `stale-task-detector` and the file cleanup of `output-pruner`.
//
// The clock is frozen at NOW, so every "now" ISO string the old code wrote is
// NOW_ISO; replays pass the same values. Intent ids become `<id>` and the
// writer's pid is recorded as `<pid>` (the replay process has another).
// File scenarios build a tree under a fresh temp root and record each step's
// result and the tree afterwards.
//
// Run against an esbuild bundle of the pre-port sources:
//   esbuild entry.ts --bundle --platform=node --format=cjs --packages=external --outfile=pre-port.cjs
// where entry.ts re-exports the four modules above; then
//   NODE_PATH=<repo>/node_modules node generate-golden.cjs pre-port.cjs
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const NOW = Date.parse('2026-12-14T21:50:00.000Z');
const NOW_ISO = new Date(NOW).toISOString();
const RealDate = Date;
global.Date = class extends RealDate {
    constructor(...args) { if (args.length === 0) super(NOW); else super(...args); }
    static now() { return NOW; }
};

const bundle = process.argv[2];
if (!bundle) throw new Error('usage: generate-golden.cjs <pre-port bundle>');
const m = require(path.resolve(bundle));

const json = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
function failure(error) {
    return { message: error.message, ...(error.statusCode ? { status: error.statusCode } : {}), ...(error.code ? { code: error.code } : {}) };
}
async function attempt(fn) {
    try { return { ok: json(await fn()) }; } catch (error) { return { error: failure(error) }; }
}

// ---------------------------------------------------------------------------
// Restart intent
// ---------------------------------------------------------------------------

const SHUTDOWN = Date.parse('2026-12-14T21:48:54.000Z');

const staleErrors = ['Interrupted by server restart', 'Interrupted by server restart (Claude exited)', 'interrupted by server restart',
    ' Interrupted by server restart', 'Some other error', '', null, undefined, 42];
const clearStale = staleErrors.map(error => ({ error: error === undefined ? '<undefined>' : error, result: m.clearStaleRestartError(error) }));
for (const row of clearStale) row.result = 'error' in row.result ? { error: row.result.error } : {};

function task(t) {
    return { type: 'chat', priority: 'normal', status: 'running', createdAt: SHUTDOWN - 60_000, startedAt: SHUTDOWN - 60_000, config: {}, ...t };
}
const collectCases = [
    { running: [], history: [], now: SHUTDOWN, live: [] },
    {
        running: [
            task({ id: 't1', payload: { workspaceId: 'ws-a', provider: 'claude' }, repoId: 'repo' }),
            task({ id: 't2', processId: 'p2', payload: { processId: 'px' }, repoId: 'repo-b' }),
            task({ id: 't3', payload: { processId: 'p3', workspaceId: '  ', provider: '' }, provider: 'codex' }),
            task({ id: 't4', status: 'queued', payload: {} }),
            task({ id: 't5', processId: 'p2', payload: {} }),
            task({ id: 't6', processId: '   ', payload: { processId: 7 }, repoId: 5 }),
            task({ id: 't7' }),
        ],
        history: [
            task({ id: 'h1', status: 'failed', completedAt: SHUTDOWN - 4_000, payload: { processId: 'ph1' } }),
            task({ id: 'h2', status: 'failed', completedAt: SHUTDOWN - 5_000, payload: { processId: 'ph2' } }),
            task({ id: 'h3', status: 'failed', completedAt: SHUTDOWN - 5_001, payload: { processId: 'ph3' } }),
            task({ id: 'h4', status: 'completed', completedAt: SHUTDOWN, payload: { processId: 'ph4' } }),
            task({ id: 'h5', status: 'failed', completedAt: '1', payload: { processId: 'ph5' } }),
            task({ id: 'h6', status: 'failed', completedAt: SHUTDOWN + 9_000, payload: { processId: 'ph6' } }),
            task({ id: 'h7', status: 'failed', completedAt: SHUTDOWN, payload: { processId: 'p2' } }),
        ],
        now: SHUTDOWN,
        live: [{ processId: 'live1', provider: 'claude' }, { processId: 'p2', provider: 'x' }, { processId: '' }, { processId: 3 },
            { processId: 'live2', provider: ' ' }, { processId: 'live1' }],
    },
    { running: [], history: [], now: 1.5, live: [{ processId: 'a' }] },
];
const collect = collectCases.map(c => ({ ...c, result: json(m.collectRestartIntentRuns(c.running, c.history, c.now, c.live)) }));

const at = (ms) => new RealDate(ms).toISOString();
const shutdownCases = [];
const ends = [undefined, '', at(SHUTDOWN - 5_001), at(SHUTDOWN - 5_000), at(SHUTDOWN), at(SHUTDOWN + 15_000), at(SHUTDOWN + 15_001), 'garbage',
    { date: SHUTDOWN + 100 }, { date: SHUTDOWN + 20_000 }, { date: NaN }];
const errors = [undefined, '', 'Claude Code process exited with code 143', 'exit code 137', 'exited code 130', 'Exited With Code 143', 'got SIGKILL',
    'was killed', 'Process orphaned by server restart', 'server is shutting down', 'server restart', 'unkilled', 'rate limited', 'xSIGTERM', 'code 143'];
const requested = [at(SHUTDOWN), 'not a date', at(SHUTDOWN + 10_000)];
const interrupted = [at(SHUTDOWN), 'nope', at(SHUTDOWN - 10_000)];
for (const end of ends) {
    for (const error of errors) {
        for (const requestedAt of requested) {
            for (const interruptedAt of interrupted) {
                const endTime = end && typeof end === 'object' ? new RealDate(end.date) : end;
                shutdownCases.push({
                    endTime: end === undefined ? '<undefined>' : end,
                    error: error === undefined ? '<undefined>' : error,
                    requestedAt, interruptedAt,
                    result: m.failedByShutdown({ endTime, error }, { interruptedAt }, requestedAt),
                });
            }
        }
    }
}

function chat(id, overrides = {}) {
    return {
        id, type: 'clarification', status: 'failed', startTime: new RealDate(SHUTDOWN - 60_000), endTime: new RealDate(SHUTDOWN + 360),
        error: 'Claude Code process exited with code 143', metadata: { type: 'chat', workspaceId: 'sandbox-a' }, ...overrides,
    };
}
function encodeProc(p) {
    if (!p) return p;
    const out = { ...p };
    for (const key of ['startTime', 'endTime']) if (out[key] instanceof RealDate) out[key] = { date: out[key].getTime() };
    return out;
}
const classifyScenarios = [
    {
        name: 'mixed',
        intent: { version: 1, id: 'i', reason: 'shutdown', requestedAt: at(SHUTDOWN), pid: 1, runs: [
            { processId: 'a', taskId: 'a', interruptedAt: at(SHUTDOWN), workspaceId: 'sandbox-a' },
            { processId: 'gone', taskId: 'g', interruptedAt: at(SHUTDOWN) },
            { processId: 'arch', taskId: 'x', interruptedAt: at(SHUTDOWN) },
            { processId: 'moved', taskId: 'x', interruptedAt: at(SHUTDOWN), workspaceId: 'ws-old' },
            { processId: 'removed', taskId: 'x', interruptedAt: at(SHUTDOWN) },
            { processId: 'removed2', taskId: 'x', interruptedAt: at(SHUTDOWN), workspaceId: 'sandbox-gone' },
            { processId: 'run', taskId: 'x', interruptedAt: at(SHUTDOWN) },
            { processId: 'cancelling', taskId: 'x', interruptedAt: at(SHUTDOWN) },
            { processId: 'cancelled', taskId: 'x', interruptedAt: at(SHUTDOWN) },
            { processId: 'done', taskId: 'x', interruptedAt: at(SHUTDOWN) },
            { processId: 'queued', taskId: 'x', interruptedAt: at(SHUTDOWN) },
            { processId: 'odd', taskId: 'x', interruptedAt: at(SHUTDOWN) },
            { processId: 'early', taskId: 'x', interruptedAt: at(SHUTDOWN) },
            { processId: 'late-real', taskId: 'x', interruptedAt: at(SHUTDOWN) },
            { processId: 'late-term', taskId: 'x', interruptedAt: at(SHUTDOWN) },
            { processId: 'already', taskId: 'x', interruptedAt: at(SHUTDOWN) },
            { processId: 'orphan', taskId: 'x', interruptedAt: at(SHUTDOWN) },
            { processId: 'noerr', taskId: 'x', interruptedAt: at(SHUTDOWN) },
            { processId: 'throws', taskId: 'x', interruptedAt: at(SHUTDOWN) },
            { processId: 'nows', taskId: 'x', interruptedAt: at(SHUTDOWN), workspaceId: 'ws-z' },
            { processId: 'wsnum', taskId: 'x', interruptedAt: at(SHUTDOWN), workspaceId: 'sandbox-gone' },
            { processId: 'updfail', taskId: 'x', interruptedAt: at(SHUTDOWN) },
        ] },
        procs: {
            a: chat('a'),
            arch: chat('arch', { archived: true }),
            moved: chat('moved', { metadata: { workspaceId: 'ws-new' } }),
            removed: chat('removed', { metadata: { workspaceId: 'sandbox-gone' } }),
            removed2: chat('removed2', { metadata: {} }),
            run: chat('run', { status: 'running' }),
            cancelling: chat('cancelling', { status: 'cancelling' }),
            cancelled: chat('cancelled', { status: 'cancelled' }),
            done: chat('done', { status: 'completed' }),
            queued: chat('queued', { status: 'queued' }),
            odd: chat('odd', { status: 'weird' }),
            early: chat('early', { endTime: new RealDate(SHUTDOWN - 6_000) }),
            'late-real': chat('late-real', { endTime: new RealDate(SHUTDOWN + 60_000), error: 'rate limited' }),
            'late-term': chat('late-term', { endTime: new RealDate(SHUTDOWN + 60_000), error: 'got SIGTERM' }),
            already: chat('already', { error: 'Interrupted by server restart (x)' }),
            orphan: chat('orphan', { error: 'Process orphaned by server restart' }),
            noerr: chat('noerr', { error: undefined, endTime: at(SHUTDOWN + 10) }),
            nows: chat('nows', { metadata: { workspaceId: '   ' } }),
            wsnum: chat('wsnum', { metadata: { workspaceId: 12 } }),
            updfail: chat('updfail'),
        },
        throwing: ['throws'],
        failingUpdates: ['updfail'],
        workspaces: ['ws-old', 'ws-new', 'ws-z', 'sandbox-a'],
    },
];
async function runClassify(s) {
    const calls = [];
    const store = {
        async getProcess(id) { calls.push(['get', id]); if (s.throwing.includes(id)) throw new Error('boom'); return s.procs[id]; },
        async updateProcess(id, updates) { calls.push(['update', id, updates]); if (s.failingUpdates.includes(id)) throw new Error('nope'); },
    };
    const result = await m.classifyRestartIntent(s.intent, {
        store,
        workspaceExists: (id) => { calls.push(['exists', id]); return !id.startsWith('sandbox-') || s.workspaces.includes(id); },
    });
    const procs = {};
    for (const [k, v] of Object.entries(s.procs)) procs[k] = encodeProc(v);
    return { name: s.name, intent: s.intent, procs, throwing: s.throwing, failingUpdates: s.failingUpdates, workspaces: s.workspaces, calls, result };
}

// Intent file scenarios.
function tmpRoot() { return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'restart-intent-golden-'))); }
function readTree(dir) {
    const out = {};
    const walk = (d, rel) => {
        let entries;
        try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
            const r = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory()) walk(path.join(d, e.name), r);
            else out[r] = fs.readFileSync(path.join(d, e.name), 'utf8');
        }
    };
    walk(dir, '');
    return out;
}
function normalizeIntent(text) {
    return text.replace(new RegExp(`"pid":${process.pid}(?=[,}])`, 'g'), '"pid":"<pid>"').replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>');
}
function norm(v) {
    if (v === undefined) return null;
    if (v && typeof v === 'object' && !Array.isArray(v) && !('version' in v)) {
        const out = {};
        for (const [k, text] of Object.entries(v)) out[k] = normalizeIntent(text);
        return out;
    }
    return JSON.parse(normalizeIntent(JSON.stringify(v)));
}
const fileSteps = {
    read: (dir) => m.readRestartIntent(dir),
    write: (dir, a) => m.writeRestartIntent(dir, a.reason, a.runs, a.now),
    record: (dir, a) => m.recordRestartIntent(dir, a.queue === null ? undefined : {
        getRunning: () => { if (a.queue.runningThrows) throw new Error('x'); return a.queue.running; },
        getHistory: () => { if (a.queue.historyThrows) throw new Error('x'); return a.queue.history; },
    }, a.reason, a.now, a.live === undefined ? undefined : () => { if (a.live === 'throw') throw new Error('x'); return a.live; }),
    startup: (dir, a) => m.recordStartupRecovery(dir, a.swept, a.now),
    clear: (dir, a) => m.clearRestartIntent(dir, a.id),
    clearRead: (dir) => { const i = m.readRestartIntent(dir); if (i) m.clearRestartIntent(dir, i.id); return i; },
    put: (dir, a) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'restart-intent.json'), a.text.split('<pid>').join(String(process.pid))); },
};
const run = (processId, extra = {}) => ({ processId, taskId: `t-${processId}`, interruptedAt: at(SHUTDOWN), ...extra });
const fileScenarios = [
    { name: 'missing', steps: [['read'], ['clear', { id: 'x' }], ['startup', { swept: [], now: SHUTDOWN }]] },
    { name: 'write-merge-clear', steps: [
        ['write', { reason: 'shutdown', runs: [run('a', { workspaceId: 'w' }), run('b')], now: SHUTDOWN }],
        ['read'],
        ['write', { reason: 'restart', runs: [run('b', { taskId: 'other' }), run('c', { provider: 'claude' })], now: SHUTDOWN + 1000 }],
        ['read'],
        ['clear', { id: 'not-it' }],
        ['clearRead'],
        ['read'],
    ] },
    { name: 'restart-stays', steps: [
        ['write', { reason: 'restart', runs: [], now: SHUTDOWN }],
        ['write', { reason: 'shutdown', runs: [run('x')], now: SHUTDOWN + 5 }],
        ['read'],
    ] },
    { name: 'other-pid', steps: [
        ['put', { text: JSON.stringify({ version: 1, id: 'old', reason: 'restart', requestedAt: at(SHUTDOWN - 99), pid: 1, runs: [run('o', { extra: { a: 1 }, zz: 'kept' })] }) }],
        ['read'],
        ['write', { reason: 'shutdown', runs: [run('n')], now: SHUTDOWN }],
        ['read'],
    ] },
    { name: 'same-pid-earlier', steps: [
        ['put', { text: `{"pid":<pid>,"runs":[],"requestedAt":"${at(SHUTDOWN - 50)}","version":1,"reason":"shutdown","id":"keep-id"}` }],
        ['write', { reason: 'restart', runs: [], now: SHUTDOWN }],
        ['read'],
    ] },
    { name: 'corrupt', steps: [
        ['put', { text: '{not json' }], ['read'],
        ['put', { text: '{"version":2,"requestedAt":"x","runs":[]}' }], ['read'],
        ['put', { text: '{"version":1,"requestedAt":5,"runs":[]}' }], ['read'],
        ['put', { text: '{"version":1,"requestedAt":"x","runs":{}}' }], ['read'],
        ['put', { text: 'null' }], ['read'],
        ['put', { text: '[]' }], ['read'],
        ['put', { text: '{"version":1,"requestedAt":"r","runs":[null,1,{"processId":"a"},{"processId":"b","taskId":"t","interruptedAt":"i"},{"processId":"c","taskId":2,"interruptedAt":"i"}],"pid":"12","id":"  ","reason":"RESTART"}' }], ['read'],
        ['put', { text: '{"version":1,"requestedAt":"r","runs":[],"pid":"abc","id":5}' }], ['read'],
        ['put', { text: '{"version":1,"requestedAt":"r","runs":[],"pid":true,"id":"z","reason":"restart"}' }], ['read'],
        ['put', { text: '{"version":1,"requestedAt":"r","runs":[],"pid":-3.5}' }], ['read'],
        ['put', { text: '{"version":1,"requestedAt":"r","runs":[],"pid":null}' }], ['read'],
        ['put', { text: '\ufeff{"version":1,"requestedAt":"r","runs":[]}' }], ['read'],
        ['put', { text: '{"version":1,"requestedAt":"r","runs":[],"version":1}' }], ['read'],
        ['put', { text: '{"version":1,"requestedAt":"r","runs":[{"processId":"d","taskId":"t","interruptedAt":"i","processId":"e"}]}' }], ['read'],
    ] },
    { name: 'corrupt-then-write', steps: [['put', { text: 'garbage' }], ['write', { reason: 'shutdown', runs: [run('a')], now: SHUTDOWN }], ['read']] },
    { name: 'record', steps: [
        ['record', { queue: { running: [task({ id: 'r1', payload: { workspaceId: 'w', provider: 'p' } })], history: [task({ id: 'h1', status: 'failed', completedAt: SHUTDOWN - 1, payload: {} })] }, reason: 'shutdown', now: SHUTDOWN, live: [{ processId: 'l', provider: 'c' }] }],
        ['read'],
    ] },
    { name: 'record-throwing', steps: [
        ['record', { queue: { runningThrows: true, history: [task({ id: 'h1', status: 'failed', completedAt: SHUTDOWN, payload: {} })] }, reason: 'restart', now: SHUTDOWN, live: 'throw' }],
        ['read'],
        ['record', { queue: { running: [task({ id: 'r9', payload: {} })], historyThrows: true }, reason: 'shutdown', now: SHUTDOWN + 1, live: [{ processId: 'l2' }] }],
        ['read'],
        ['record', { queue: null, reason: 'shutdown', now: SHUTDOWN + 2 }],
        ['read'],
    ] },
    { name: 'startup', steps: [
        ['startup', { swept: ['a', 'b', 'a'], now: SHUTDOWN }],
        ['read'],
        ['startup', { swept: ['b', 'c'], now: SHUTDOWN + 1000 }],
        ['read'],
        ['startup', { swept: ['a', 'c'], now: SHUTDOWN + 2000 }],
        ['clearRead'],
        ['startup', { swept: [], now: SHUTDOWN + 3000 }],
    ] },
    { name: 'startup-keeps-restart', steps: [
        ['put', { text: JSON.stringify({ version: 1, id: 'k', reason: 'restart', requestedAt: at(SHUTDOWN), pid: 1, runs: [run('a')] }) }],
        ['startup', { swept: ['b'], now: SHUTDOWN + 9 }],
    ] },
    { name: 'nested-dir', sub: 'deep/er', steps: [['write', { reason: 'shutdown', runs: [], now: SHUTDOWN }], ['read']] },
    { name: 'dir-is-file', sub: 'file', pre: 'file', steps: [['write', { reason: 'shutdown', runs: [], now: SHUTDOWN }], ['startup', { swept: ['a'], now: SHUTDOWN }], ['read']] },
];
function runFileScenario(s) {
    const root = tmpRoot();
    try {
        if (s.pre === 'file') fs.writeFileSync(path.join(root, 'file'), 'x');
        const dir = s.sub ? path.join(root, ...s.sub.split('/')) : root;
        const steps = s.steps.map(([op, args]) => {
            const result = fileSteps[op](dir, args || {});
            return { op, args: args || {}, result: op === 'put' ? null : norm(result), tree: norm(readTree(root)) };
        });
        return { name: s.name, sub: s.sub, pre: s.pre, steps };
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

// ---------------------------------------------------------------------------
// Auto-compact decisions
// ---------------------------------------------------------------------------

const settingsBodies = [undefined, null, 5, 'x', [], [1], {}, { enabled: true }, { enabled: 'yes', thresholdTokens: 5 },
    { enabled: true, thresholdTokens: 0 }, { enabled: true, thresholdTokens: -1 }, { enabled: true, thresholdTokens: 1.5 },
    { enabled: true, thresholdTokens: 2 ** 53 }, { enabled: true, thresholdTokens: 2 ** 53 - 1 }, { enabled: false, thresholdTokens: 10 },
    { enabled: true, thresholdTokens: '10' }, { enabled: true, thresholdTokens: 10, thresholdPercent: 50 },
    { enabled: true, thresholdPercent: null }, { thresholdPercent: 1, enabled: true, thresholdTokens: 3 },
    { enabled: true, thresholdTokens: 10, extra: 1, paused: { reason: 'failures' } }, { enabled: true, thresholdTokens: 1e21 },
    { enabled: true, thresholdTokens: 1 }];
const parse = settingsBodies.map(body => ({ body: body === undefined ? '<undefined>' : body, result: m.parseAutoCompactSettings(body) }));
const readAuto = [undefined, {}, { autoCompact: null }, ...settingsBodies.filter(b => b !== undefined).map(b => ({ type: 'chat', autoCompact: b }))]
    .map(metadata => ({ metadata: metadata === undefined ? '<undefined>' : metadata, result: json(m.readAutoCompact(metadata)) }));
const providers = ['copilot', 'claude', 'codex', 'freehand', 'opencode', ''];
const natively = [];
for (const provider of providers) for (const codex of [undefined, false, true]) {
    natively.push({ provider, codex: codex === undefined ? null : codex, result: m.compactsNatively(provider, codex === undefined ? {} : { codexBackgroundCompaction: codex }) });
}
const nativeOptions = [];
const states = [undefined, { enabled: true, thresholdTokens: 600 }, { enabled: true, thresholdTokens: 10 }, { enabled: true, thresholdTokens: 5000 },
    { enabled: false, thresholdTokens: 600 }, { enabled: true, thresholdTokens: 0 }, { enabled: true, thresholdTokens: 125 }, { enabled: true, thresholdTokens: 333 },
    { enabled: true, thresholdTokens: 555 }, { enabled: true, thresholdTokens: 1 }, { enabled: true, thresholdTokens: 445 }];
const limits = ['<none>', 1000, 0, -5, '1000', 1, 777, null];
for (const provider of providers) for (const codex of [undefined, true]) for (const state of states) for (const limit of limits) {
    const proc = limit === '<none>' && state === undefined ? undefined
        : { ...(limit === '<none>' ? {} : { tokenLimit: limit }), metadata: { type: 'chat', ...(state ? { autoCompact: state } : {}) } };
    nativeOptions.push({ provider, codex: codex === undefined ? null : codex, proc: proc === undefined ? '<undefined>' : proc,
        result: m.nativeCompactionOptions(provider, proc, codex === undefined ? {} : { codexBackgroundCompaction: codex }) });
}
const usage = [undefined, null, 0, -1, 5, 1.5, NaN, Infinity, '5'].map(v => ({ value: v === undefined ? '<undefined>' : (typeof v === 'number' && !Number.isFinite(v) ? String(v) : v), result: m.contextUsageTokens({ currentTokens: v }) ?? null }));

const baseState = { enabled: true, thresholdTokens: 100, updatedAt: 'u', taskId: 'task-1', lastEvaluatedTurnIndex: 3 };
const settleStates = [baseState, { ...baseState, consecutiveFailures: 1 }, { consecutiveFailures: 5, ...baseState, lastResult: { outcome: 'failed', at: 'old' } },
    { ...baseState, paused: { reason: 'failures', at: 'p' } }, { enabled: true, thresholdTokens: 1 }];
const outcomes = ['succeeded', 'failed', 'insufficient', 'unsupported', 'cancelled'];
const detailsList = [undefined, {}, { turnIndex: 3, error: 'x', tokensBefore: 10, tokensAfter: 5, tokenLimit: 9 }, { error: 'e', turnIndex: 0 }];
const settle = [];
for (const state of settleStates) for (const outcome of outcomes) for (const details of detailsList) {
    settle.push({ state, outcome, details: details === undefined ? '<undefined>' : details, result: json(m.settleAutoCompactState(state, outcome, details)) });
}
const cancelled = [];
const cancelMetas = [{ type: 'chat' }, { type: 'chat', autoCompact: baseState }, { autoCompact: { ...baseState, taskId: undefined } },
    { a: 1, autoCompact: { enabled: 'x', thresholdTokens: 1, taskId: 'task-1' } }, { autoCompact: { ...baseState, consecutiveFailures: 1 }, z: 2 }];
for (const metadata of cancelMetas) for (const taskId of ['task-1', 'other']) {
    const result = m.autoCompactCancelledMetadata(metadata, taskId);
    cancelled.push({ metadata, taskId, same: result === metadata, result: json(result) });
}

// Store-driven decisions, through fake stores that record every write.
function fakeStore(proc, opts = {}) {
    const writes = [];
    let gets = 0;
    return {
        writes,
        async getProcess() { gets++; if (opts.getThrowsAfter !== undefined && gets > opts.getThrowsAfter) throw new Error('store read failed'); return proc ? JSON.parse(JSON.stringify(proc)) : undefined; },
        async updateProcess(id, updates) { writes.push(json(updates)); if (opts.updateThrows) throw new Error('store write failed'); },
    };
}
const turns = (spec) => spec.map((t, i) => ({ role: t[0], turnIndex: t[1] ?? i, ...(t[2] ? { streaming: true } : {}), ...(t[3] ? { displayOnly: true } : {}), content: '' }));
const enabled = { enabled: true, thresholdTokens: 100, updatedAt: 'u' };
const checkCases = [
    { name: 'no-bridge', bridge: null, proc: { id: 'p', metadata: { type: 'chat', autoCompact: enabled } } },
    { name: 'not-found', bridge: {}, proc: undefined },
    { name: 'unsupported', bridge: {}, proc: { id: 'p', metadata: { type: 'chat', autoCompact: { enabled: true } } } },
    { name: 'null-state', bridge: {}, proc: { id: 'p', metadata: { type: 'chat', autoCompact: null } } },
    { name: 'disabled', bridge: {}, proc: { id: 'p', metadata: { type: 'chat', autoCompact: { ...enabled, enabled: false } } } },
    { name: 'no-state', bridge: {}, proc: { id: 'p', metadata: { type: 'chat' } } },
    { name: 'no-metadata', bridge: {}, proc: { id: 'p' } },
    { name: 'native-copilot', bridge: {}, proc: { id: 'p', activeProviderSession: { provider: 'copilot' }, metadata: { autoCompact: enabled } } },
    { name: 'native-claude-meta', bridge: {}, proc: { id: 'p', metadata: { provider: 'claude', autoCompact: enabled } } },
    { name: 'codex-bg', bridge: {}, settings: { codexBackgroundCompaction: true }, proc: { id: 'p', metadata: { provider: 'codex', autoCompact: enabled } } },
    { name: 'paused', bridge: {}, proc: { id: 'p', metadata: { autoCompact: { ...enabled, paused: { reason: 'failures', at: 'x' } } } } },
    { name: 'no-response', bridge: {}, proc: { id: 'p', metadata: { autoCompact: enabled }, conversationTurns: turns([['user']]) } },
    { name: 'streaming', bridge: {}, proc: { id: 'p', metadata: { autoCompact: enabled }, conversationTurns: turns([['user'], ['assistant', 1], ['assistant', 2, true]]) } },
    { name: 'display-only-skipped', bridge: {}, proc: { id: 'p', metadata: { autoCompact: { ...enabled, lastEvaluatedTurnIndex: 1 } }, currentTokens: 500, conversationTurns: turns([['user'], ['assistant', 1], ['assistant', 2, false, true]]) } },
    { name: 'evaluated', bridge: {}, proc: { id: 'p', metadata: { autoCompact: { ...enabled, lastEvaluatedTurnIndex: 5 } }, conversationTurns: turns([['user'], ['assistant', 5]]) } },
    { name: 'unknown-usage', bridge: {}, proc: { id: 'p', metadata: { autoCompact: enabled }, conversationTurns: turns([['assistant', 0]]) } },
    { name: 'negative-usage', bridge: {}, proc: { id: 'p', metadata: { autoCompact: enabled }, currentTokens: -1, conversationTurns: turns([['assistant', 0]]) } },
    { name: 'below', bridge: {}, proc: { id: 'p', metadata: { autoCompact: enabled }, currentTokens: 100, conversationTurns: turns([['assistant', 0]]) } },
    { name: 'compacting-task', bridge: {}, proc: { id: 'p', metadata: { autoCompact: { ...enabled, taskId: 'live' }, x: 1 }, currentTokens: 101, conversationTurns: turns([['assistant', 4]]) },
        getTask: { live: 'running' } },
    { name: 'compacting-meta', bridge: {}, proc: { id: 'p', metadata: { autoCompact: enabled, compaction: { state: 'queued', taskId: 'm' } }, currentTokens: 101, conversationTurns: turns([['assistant', 4]]) } },
    { name: 'compacting-find', bridge: {}, find: true, proc: { id: 'p', metadata: { autoCompact: enabled }, currentTokens: 101, conversationTurns: turns([['assistant', 4]]) } },
    { name: 'stale-own-completed', bridge: {}, proc: { id: 'p', currentTokens: 101, metadata: { autoCompact: { ...enabled, taskId: 'old', lastEvaluatedTurnIndex: 1, consecutiveFailures: 1 }, compaction: { taskId: 'old', state: 'completed' } }, conversationTurns: turns([['assistant', 1]]) } },
    { name: 'stale-own-cancelled', bridge: {}, proc: { id: 'p', currentTokens: 101, metadata: { autoCompact: { ...enabled, taskId: 'old', lastEvaluatedTurnIndex: 1 }, compaction: { taskId: 'old', state: 'cancelled', error: 'c' } }, conversationTurns: turns([['assistant', 1]]) } },
    { name: 'stale-own-failed', bridge: {}, proc: { id: 'p', currentTokens: 10, metadata: { autoCompact: { ...enabled, taskId: 'old', consecutiveFailures: 1 }, compaction: { taskId: 'old', state: 'failed', error: 'boom' } }, conversationTurns: turns([['assistant', 1]]) } },
    { name: 'stale-other-task', bridge: {}, proc: { id: 'p', currentTokens: 10, metadata: { autoCompact: { ...enabled, taskId: 'old' }, compaction: { taskId: 'new', state: 'queued' } }, conversationTurns: turns([['assistant', 1]]) } },
    { name: 'stale-own-running', bridge: {}, proc: { id: 'p', currentTokens: 10, metadata: { autoCompact: { ...enabled, taskId: 'old' }, compaction: { taskId: 'old', state: 'running' } }, conversationTurns: turns([['assistant', 1]]) } },
    { name: 'bridge-gettask-gone', bridge: {}, getTask: {}, proc: { id: 'p', currentTokens: 10, metadata: { autoCompact: { ...enabled, taskId: 'old' }, compaction: { taskId: 'old', state: 'running' } }, conversationTurns: turns([['assistant', 1]]) } },
    { name: 'bridge-gettask-queued', bridge: {}, getTask: { old: 'queued' }, proc: { id: 'p', currentTokens: 10, metadata: { autoCompact: { ...enabled, taskId: 'old' } }, conversationTurns: turns([['assistant', 1]]) } },
    { name: 'claim', bridge: {}, getThrowsAfter: 1, proc: { id: 'p', currentTokens: 101, metadata: { type: 'chat', autoCompact: { ...enabled, lastEvaluatedTurnIndex: 1 }, other: true }, conversationTurns: turns([['user'], ['assistant', 2]]) } },
    { name: 'claim-after-stale', bridge: {}, getThrowsAfter: 1, proc: { id: 'p', currentTokens: 101, metadata: { autoCompact: { ...enabled, taskId: 'old', consecutiveFailures: 1 } }, conversationTurns: turns([['assistant', 2]]) } },
    { name: 'claim-no-index', bridge: {}, getThrowsAfter: 1, proc: { id: 'p', currentTokens: 1e9, metadata: { autoCompact: enabled }, conversationTurns: turns([['assistant', 0]]) } },
    { name: 'persist-fails', bridge: {}, updateThrows: true, proc: { id: 'p', currentTokens: 101, metadata: { autoCompact: enabled }, conversationTurns: turns([['assistant', 0]]) } },
];
async function runCheck(c) {
    // Codex without background compaction is the provider CoC compacts itself.
    if (c.proc && !c.proc.activeProviderSession && !c.name.startsWith('native') && c.name !== 'codex-bg') {
        c = { ...c, proc: { ...c.proc, activeProviderSession: { provider: 'codex' } } };
    }
    const store = fakeStore(c.proc, { getThrowsAfter: c.getThrowsAfter, updateThrows: c.updateThrows });
    const bridge = c.bridge === null ? undefined : {
        enqueue: () => { throw new Error('enqueue called'); },
        ...(c.getTask ? { getTask: (id) => (c.getTask[id] ? { status: c.getTask[id] } : undefined) } : {}),
        findCompactionTask: () => (c.find ? { id: 'found' } : undefined),
    };
    const result = await attempt(() => m.maybeAutoCompactAfterResponse(store, bridge, 'p', undefined, c.settings));
    return { ...c, writes: store.writes, result };
}
const settleCompactionCases = [
    { name: 'none', proc: undefined, taskId: 't', result: {} },
    { name: 'no-state', proc: { id: 'p', metadata: {} }, taskId: 't', result: {} },
    { name: 'mismatch', proc: { id: 'p', metadata: { autoCompact: { ...enabled, taskId: 'x' } } }, taskId: 't', result: {} },
    { name: 'success', proc: { id: 'p', currentTokens: 50, tokenLimit: 1000, metadata: { autoCompact: { ...enabled, taskId: 't', lastEvaluatedTurnIndex: 4, consecutiveFailures: 1 }, compaction: { taskId: 't', state: 'completed' } } }, taskId: 't', result: { tokensBefore: 900 } },
    { name: 'insufficient', proc: { id: 'p', currentTokens: 150, metadata: { autoCompact: { ...enabled, taskId: 't' }, compaction: { taskId: 't', state: 'completed' } } }, taskId: 't', result: {} },
    { name: 'success-unknown-usage', proc: { id: 'p', metadata: { autoCompact: { ...enabled, taskId: 't' }, compaction: { taskId: 't', state: 'completed' } } }, taskId: 't', result: {} },
    { name: 'failed-record', proc: { id: 'p', currentTokens: 50, metadata: { autoCompact: { ...enabled, taskId: 't', consecutiveFailures: 1 }, compaction: { taskId: 't', state: 'failed', error: 'oops' } } }, taskId: 't', result: {} },
    { name: 'error', proc: { id: 'p', currentTokens: 50, metadata: { autoCompact: { ...enabled, taskId: 't' }, compaction: { taskId: 't', state: 'completed', error: 'rec' } } }, taskId: 't', result: { error: 'given' } },
    { name: 'empty-error', proc: { id: 'p', currentTokens: 50, metadata: { autoCompact: { ...enabled, taskId: 't' }, compaction: { taskId: 't', state: 'completed' } } }, taskId: 't', result: { error: '' } },
    { name: 'unsupported', proc: { id: 'p', currentTokens: 50, tokenLimit: 0, metadata: { autoCompact: { ...enabled, taskId: 't' } } }, taskId: 't', result: { unsupported: true, tokensBefore: 0 } },
    { name: 'admission-failed', proc: { id: 'p', currentTokens: 50, metadata: { autoCompact: { ...enabled, lastEvaluatedTurnIndex: 2 } } }, result: { error: 'enqueue failed' } },
    { name: 'admission-failed-own', proc: { id: 'p', currentTokens: 50, metadata: { autoCompact: { ...enabled }, compaction: { state: 'completed' } } }, result: {} },
];
async function runSettleCompaction(c) {
    const store = fakeStore(c.proc);
    const result = await attempt(() => m.settleAutoCompaction(store, 'p', c.taskId, c.result));
    return { ...c, input: c.result, taskId: c.taskId ?? null, writes: store.writes, result };
}
const saveCases = [
    { name: 'invalid', proc: { id: 'p', metadata: {} }, settings: { enabled: true } },
    { name: 'missing', proc: undefined, settings: { enabled: true, thresholdTokens: 5 } },
    { name: 'first', proc: { id: 'p' }, settings: { enabled: true, thresholdTokens: 5 } },
    { name: 'first-meta', proc: { id: 'p', metadata: { type: 'x', a: 1 } }, settings: { enabled: false, thresholdTokens: 5, extra: 1 } },
    { name: 'unchanged', proc: { id: 'p', metadata: { autoCompact: { thresholdTokens: 5, enabled: true, updatedAt: 'old', consecutiveFailures: 1, paused: { reason: 'failures' }, taskId: 't' } } }, settings: { enabled: true, thresholdTokens: 5 } },
    { name: 'changed', proc: { id: 'p', metadata: { autoCompact: { thresholdTokens: 5, enabled: true, updatedAt: 'old', consecutiveFailures: 1, paused: { reason: 'failures' } } } }, settings: { enabled: true, thresholdTokens: 6 } },
    { name: 'from-invalid', proc: { id: 'p', metadata: { autoCompact: { enabled: 'x', paused: 1 } } }, settings: { enabled: true, thresholdTokens: 6 } },
];
async function runSave(c) {
    const store = fakeStore(c.proc);
    const result = await attempt(() => m.saveAutoCompactSettings(store, 'p', undefined, c.settings));
    return { ...c, writes: store.writes, result };
}
const resumeCases = [
    { name: 'missing', proc: undefined },
    { name: 'no-state', proc: { id: 'p', metadata: {} } },
    { name: 'invalid', proc: { id: 'p', metadata: { autoCompact: { enabled: true } } } },
    { name: 'null', proc: { id: 'p', metadata: { autoCompact: null } } },
    { name: 'paused', proc: { id: 'p', metadata: { autoCompact: { paused: { reason: 'failures' }, enabled: true, thresholdTokens: 5, consecutiveFailures: 2 }, z: 1 } } },
    { name: 'clean', proc: { id: 'p', metadata: { autoCompact: { enabled: true, thresholdTokens: 5 } } } },
];
async function runResume(c) {
    const store = fakeStore(c.proc);
    const result = await attempt(() => m.resumeAutoCompact(store, 'p', undefined));
    return { ...c, writes: store.writes, result };
}
const orchestratorCases = [
    { name: 'missing', proc: undefined, threshold: 100 },
    { name: 'not-orchestrator', proc: { id: 'p', metadata: { type: 'chat' } }, threshold: 100 },
    { name: 'truthy-not-true', proc: { id: 'p', metadata: { orchestrator: 1 } }, threshold: 100 },
    { name: 'has-setting', proc: { id: 'p', metadata: { orchestrator: true, autoCompact: { enabled: false, thresholdTokens: 3 } } }, threshold: 100 },
    { name: 'has-null-setting', proc: { id: 'p', metadata: { orchestrator: true, autoCompact: null } }, threshold: 100 },
    { name: 'bad-threshold', proc: { id: 'p', metadata: { orchestrator: true } }, threshold: 0 },
    { name: 'fraction', proc: { id: 'p', metadata: { orchestrator: true } }, threshold: 1.5 },
    { name: 'ok', proc: { id: 'p', status: 'completed', metadata: { type: 'chat', orchestrator: true, x: [1] } }, threshold: 100000 },
];
async function runOrchestrator(c) {
    const store = fakeStore(c.proc);
    const result = await attempt(() => m.ensureOrchestratorAutoCompact(store, 'p', c.threshold));
    return { ...c, writes: store.writes, result };
}

// ---------------------------------------------------------------------------
// Stale tasks
// ---------------------------------------------------------------------------

const staleTasks = [
    { id: 'a' },
    { id: 'b', startedAt: 0, processId: 'pb' },
    { id: 'c', startedAt: NOW - 1000, config: { timeoutMs: 0 }, processId: 'pc' },
    { id: 'd', startedAt: NOW - 1000, config: { timeoutMs: 1000 }, processId: 'pd' },
    { id: 'e', startedAt: NOW - 1001, config: { timeoutMs: 1000 }, processId: 'pe' },
    { id: 'f', startedAt: NOW - 301_000, config: { timeoutMs: 1000 }, processId: 'pf' },
    { id: 'g', startedAt: NOW - 301_001, config: { timeoutMs: 1000 }, processId: 'pg', displayName: 'G' },
    { id: 'h', startedAt: NOW - 10 * 3_600_000 - 61_000, processId: 'ph' },
    { id: 'i', startedAt: NOW - 3_600_000, config: {}, type: 'chat' },
    { id: 'j', startedAt: NOW - 3_700_000, config: { timeoutMs: null } },
    { id: 'k', startedAt: NOW - 59_999, config: { timeoutMs: 1 } },
    { id: 'l', startedAt: NOW + 5_000, config: { timeoutMs: 1 } },
    { id: 'm', startedAt: NOW - 400_000, config: { timeoutMs: 1 }, processId: '' },
    { id: 'n', startedAt: NOW - 3_599_999, config: { timeoutMs: 1 }, processId: 'pn' },
    { id: 'o', startedAt: NOW - 86_400_000 * 3, config: { timeoutMs: 1 }, processId: 'po' },
    { id: 'p', startedAt: NOW - 200, config: { timeoutMs: 100 }, processId: 'pp' },
];
async function runStale(options, withStore) {
    const failed = [];
    const updates = [];
    const queue = { getRunning: () => staleTasks, forceFailTask: (id, error) => failed.push({ id, error }) };
    const store = withStore ? {
        async updateProcess(id, u) { updates.push({ id, updates: json(u) }); },
        async getConversationTurns() { return []; },
    } : undefined;
    const detector = new m.StaleTaskDetector(queue, store, options);
    const write = process.stderr.write;
    process.stderr.write = () => true;
    try {
        const marked = await detector.detectAndMarkStale();
        const markUpdates = updates.splice(0);
        const failedCount = await detector.detectAndFailStale();
        return { options, withStore, marked, markUpdates, failedCount, failed, failUpdates: updates };
    } finally {
        process.stderr.write = write;
    }
}

// ---------------------------------------------------------------------------
// Output pruner
// ---------------------------------------------------------------------------

const prunerScenarios = [
    { name: 'no-repos', files: {}, ids: ['a'] },
    { name: 'repos-is-file', files: { repos: 'x' }, ids: [] },
    { name: 'orphans', files: {
        'repos/ws1/outputs/keep.md': '1', 'repos/ws1/outputs/gone.md': '2', 'repos/ws1/outputs/keep': '3', 'repos/ws1/outputs/gone.log.txt': '4',
        'repos/ws1/outputs/.hidden': '5', 'repos/ws1/outputs/keep.tar.gz': '6', 'repos/ws1/other.txt': '7',
        'repos/ws2/outputs/q.md': '8', 'repos/ws2/notes.md': '9', 'repos/ws3/x': '', 'repos/file.md': 'f',
        'repos/ws4/outputs/sub/keep.md': 's', 'repos/ws4/outputs/dir.md/a': 'd', 'repos/ws4/outputs/.md': 'e', 'repos/ws4/outputs/é😀.md': 'u',
    }, ids: ['keep', 'q', 'gone.log', 'keep.tar', 'é😀'] },
    { name: 'empty', files: { 'repos/ws/outputs/.keepdir/': '' }, ids: [] },
    { name: 'queue', files: { 'queue.json': JSON.stringify({ version: 3, pending: [{ id: 't1', processId: 'p1' }, { id: 't2', processId: 'gone' }, { id: 't3' }, { id: 't4', processId: '' }, { id: 't5', processId: null }],
        history: [{ id: 'h1', processId: 'gone2', extra: { deep: [1, 2.5, 'x'] } }, { id: 'h2', processId: 'p1' }], other: { z: 'é\u2028' }, n: 1e21 }) }, ids: ['p1'] },
    { name: 'queue-unchanged', files: { 'queue.json': '{"pending":[{"id":"a","processId":"p1"}],  "history": 5}' }, ids: ['p1'] },
    { name: 'queue-history-only', files: { 'queue.json': '{"history":[{"processId":"x"},{"processId":"p"}],"pending":{}}' }, ids: ['p'] },
    { name: 'queue-corrupt', files: { 'queue.json': '{bad' }, ids: [] },
    { name: 'queue-null', files: { 'queue.json': 'null' }, ids: [] },
    { name: 'queue-array', files: { 'queue.json': '[1]' }, ids: [] },
    { name: 'queue-missing', files: {}, ids: [] },
    { name: 'queue-numbers', files: { 'queue.json': '{"pending":[{"processId":"x","n":1.0,"m":-0,"big":12345678901234567890,"e":1e-7}],"history":[]}' }, ids: [] },
    { name: 'queue-nonobject-entries', files: { 'queue.json': '{"pending":[{"processId":0},{"processId":true},{"processId":"keep"},{"processId":"drop"}]}' }, ids: ['keep'] },
];
async function runPruner(s) {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'output-pruner-golden-')));
    try {
        for (const [rel, content] of Object.entries(s.files)) {
            const full = path.join(root, ...rel.split('/').filter(Boolean));
            if (rel.endsWith('/')) { fs.mkdirSync(full, { recursive: true }); continue; }
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, content);
        }
        const store = { async getProcessIds() { return s.ids; } };
        const pruner = new m.OutputPruner(store, root);
        const orphans = await attempt(() => pruner.cleanupOrphans());
        const afterOrphans = readTree(root);
        const queue = await attempt(() => pruner.cleanupStaleQueueEntries());
        return { ...s, orphans, afterOrphans, queue, afterQueue: readTree(root) };
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

(async () => {
    const golden = {
        now: NOW_ISO,
        restart: {
            clearStale, collect, failedByShutdown: shutdownCases,
            classify: await Promise.all(classifyScenarios.map(runClassify)),
            files: fileScenarios.map(runFileScenario),
        },
        autoCompact: {
            parse: parse.map(r => ({ ...r, result: json(r.result) })), read: readAuto, natively, nativeOptions, usage, settle, cancelled,
            check: [], settleCompaction: [], save: [], resume: [], orchestrator: [],
        },
        stale: [
            await runStale({}, true),
            await runStale({ gracePeriodMs: 0, defaultTimeoutMs: 1000 }, true),
            await runStale({ gracePeriodMs: 60_000, defaultTimeoutMs: 0 }, false),
        ],
        pruner: [],
    };
    for (const c of checkCases) golden.autoCompact.check.push(await runCheck(c));
    for (const c of settleCompactionCases) golden.autoCompact.settleCompaction.push(await runSettleCompaction(c));
    for (const c of saveCases) golden.autoCompact.save.push(await runSave(c));
    for (const c of resumeCases) golden.autoCompact.resume.push(await runResume(c));
    for (const c of orchestratorCases) golden.autoCompact.orchestrator.push(await runOrchestrator(c));
    for (const s of prunerScenarios) golden.pruner.push(await runPruner(s));
    fs.writeFileSync(path.join(__dirname, 'golden.json'), `${JSON.stringify(json(golden), null, 1)}\n`);
    console.log('wrote golden.json');
})();
