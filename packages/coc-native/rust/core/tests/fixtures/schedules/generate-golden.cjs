#!/usr/bin/env node
// Records what coc's pre-port cron, wakeup and schedule-run stores, repo
// schedule overrides, `on:` block parser and repo schedule loader answered
// for the scenarios in this file, as golden.json. Run with the pre-port coc
// build (and a coc-native addon that still has its pre-port helpers):
//   node generate-golden.cjs <path to packages/coc/dist>
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const dist = process.argv[2];
if (!dist) throw new Error('usage: generate-golden.cjs <coc dist dir>');
const server = path.resolve(dist, 'server');
const { NativeDatabase } = require(require.resolve('@plusplusoneplusplus/coc-native', { paths: [dist] }));
const yaml = require(require.resolve('js-yaml', { paths: [dist] }));
const { CronStore } = require(path.join(server, 'cron/cron-store.js'));
const { WakeupStore } = require(path.join(server, 'cron/wakeup-store.js'));
const { SqliteScheduleRunPersistence } = require(path.join(server, 'schedule/sqlite-schedule-run-persistence.js'));
const { RepoScheduleOverrideStore } = require(path.join(server, 'schedule/repo-schedule-overrides.js'));
const on = require(path.join(server, 'schedule/repo-schedule-on.js'));
const { loadRepoSchedulesAsync } = require(path.join(server, 'schedule/repo-schedule-loader.js'));
const { getServerLogger } = require(path.join(server, 'logging/server-logger.js'));

const plain = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
function attempt(fn) {
    try {
        return { ok: plain(fn()) };
    } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
    }
}

// The schema forge's initializeDatabase gives `schedule_runs`.
const SCHEDULE_RUNS_SQL = `CREATE TABLE IF NOT EXISTS schedule_runs (
    id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL, repo_id TEXT NOT NULL, started_at TEXT NOT NULL,
    completed_at TEXT, status TEXT NOT NULL, trigger TEXT NOT NULL DEFAULT 'cron', summary TEXT,
    error TEXT, duration_ms INTEGER, process_id TEXT, task_id TEXT)`;
const LEGACY_CRONS_SQL = `CREATE TABLE crons (
    id TEXT PRIMARY KEY, process_id TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
    interval_ms INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL,
    last_tick_at TEXT, next_tick_at TEXT, tick_count INTEGER NOT NULL DEFAULT 0,
    consecutive_failures INTEGER NOT NULL DEFAULT 0, expires_at TEXT NOT NULL, paused_reason TEXT,
    prompt TEXT NOT NULL DEFAULT '', model TEXT);
    INSERT INTO crons (id, process_id, interval_ms, created_at, expires_at) VALUES ('legacy', 'p0', 5000, '2025-01-01T00:00:00.000Z', '2025-01-04T00:00:00.000Z')`;

// ---------------------------------------------------------------------------
// Store scenarios: each step is [store, method, ...args]; 'exec' runs SQL.
// ---------------------------------------------------------------------------

function cron(i, extra = {}) {
    return {
        id: `cron_${i}`,
        processId: `proc_${i % 3}`,
        description: `Cron ${i}`,
        intervalMs: 60000 * (i + 1),
        status: 'active',
        createdAt: `2026-01-0${(i % 9) + 1}T00:00:00.000Z`,
        lastTickAt: null,
        nextTickAt: '2026-01-01T00:01:00.000Z',
        tickCount: 0,
        consecutiveFailures: 0,
        expiresAt: '2026-01-04T00:00:00.000Z',
        pausedReason: null,
        prompt: 'check status',
        model: null,
        ...extra,
    };
}
function wakeup(i, extra = {}) {
    return {
        id: `wakeup_${i}`,
        processId: `proc_${i % 2}`,
        prompt: `wake ${i}`,
        model: i % 2 ? 'gpt-5' : null,
        status: 'pending',
        createdAt: `2026-02-0${(i % 9) + 1}T00:00:00.000Z`,
        firesAt: `2026-02-1${9 - (i % 9)}T00:00:00.000Z`,
        firedAt: null,
        failureReason: null,
        ...extra,
    };
}
function run(i, extra = {}) {
    return {
        id: `run_${i}`,
        scheduleId: `sch_${i % 2}`,
        repoId: `repo_${i % 3 === 0 ? 'a' : 'b'}`,
        startedAt: `2026-03-01T09:${String(i).padStart(2, '0')}:00Z`,
        status: ['completed', 'failed', 'running', 'missed'][i % 4],
        trigger: 'cron',
        ...extra,
    };
}

const fifty = Array.from({ length: 50 }, (_, i) => ['cron', 'insert', cron(100 + i, { id: `bulk_${String(i).padStart(2, '0')}` })]);

const storeScenarios = [
    {
        name: 'cron crud',
        steps: [
            ['cron', 'insert', cron(1)],
            ['cron', 'insert', cron(2, { workspaceId: 'ws1', model: 'gpt-5', lastTickAt: '2026-01-01T00:00:30.000Z', pausedReason: 'x' })],
            ['cron', 'insert', cron(3, { workspaceId: 'ws1', status: 'paused', intervalMs: 1500.5, tickCount: 7, description: '', prompt: 'ünïcødé ✓ 𝄞' })],
            ['cron', 'insert', cron(4, { workspaceId: 'ws2', nextTickAt: null })],
            ['cron', 'insert', cron(1)],
            ['cron', 'getById', 'cron_1'],
            ['cron', 'getById', 'cron_3'],
            ['cron', 'getById', 'missing'],
            ['cron', 'getByProcess', 'proc_1'],
            ['cron', 'getByProcess', 'nobody'],
            ['cron', 'getByWorkspace', 'ws1'],
            ['cron', 'getActive'],
            ['cron', 'getAll'],
            ['cron', 'update', cron(1, { status: 'paused', pausedReason: 'user-paused', nextTickAt: null, tickCount: 3, consecutiveFailures: 2, workspaceId: 'ws9', processId: 'ignored', createdAt: 'ignored' })],
            ['cron', 'getById', 'cron_1'],
            ['cron', 'update', cron(2, { workspaceId: undefined, model: undefined })],
            ['cron', 'getById', 'cron_2'],
            ['cron', 'update', cron(77)],
            ['cron', 'getAll'],
        ],
    },
    {
        name: 'cron active limit',
        steps: [
            ...fifty,
            ['cron', 'insert', cron(200)],
            ['cron', 'insert', cron(201, { status: 'paused' })],
            ['cron', 'getActive'],
        ],
    },
    {
        name: 'cron legacy table gains workspace_id',
        steps: [
            ['exec', LEGACY_CRONS_SQL],
            ['cron', 'getAll'],
            ['cron', 'insert', cron(5, { workspaceId: 'ws5' })],
            ['cron', 'getAll'],
        ],
    },
    {
        name: 'wakeup lifecycle',
        steps: [
            ['wakeup', 'insert', wakeup(1)],
            ['wakeup', 'insert', wakeup(2, { workspaceId: 'ws1' })],
            ['wakeup', 'insert', wakeup(3, { workspaceId: 'ws1' })],
            ['wakeup', 'insert', wakeup(4, { status: 'fired', firedAt: '2026-02-01T00:00:00.000Z' })],
            ['wakeup', 'insert', wakeup(1)],
            ['wakeup', 'getById', 'wakeup_1'],
            ['wakeup', 'getById', 'nope'],
            ['wakeup', 'getPending'],
            ['wakeup', 'getByProcess', 'proc_0'],
            ['wakeup', 'getByWorkspace', 'ws1'],
            ['wakeup', 'markFired', 'wakeup_1', '2026-02-20T00:00:00.000Z'],
            ['wakeup', 'markFired', 'wakeup_1', '2026-02-21T00:00:00.000Z'],
            ['wakeup', 'markFailed', 'wakeup_2', 'boom', '2026-02-20T01:00:00.000Z'],
            ['wakeup', 'markFailed', 'wakeup_2', 'again', '2026-02-20T02:00:00.000Z'],
            ['wakeup', 'cancel', 'wakeup_3'],
            ['wakeup', 'cancel', 'wakeup_3'],
            ['wakeup', 'cancel', 'missing'],
            ['wakeup', 'getAll'],
            ['wakeup', 'insert', wakeup(5)],
            ['wakeup', 'pruneTerminalBefore', '2026-02-03T00:00:00.000Z'],
            ['wakeup', 'pruneTerminalBefore', '2027-01-01T00:00:00.000Z'],
            ['wakeup', 'getAll'],
        ],
    },
    {
        name: 'schedule runs',
        maxRuns: 5,
        steps: [
            ['exec', SCHEDULE_RUNS_SQL],
            ...Array.from({ length: 12 }, (_, i) => ['runs', 'upsert', run(i, i % 4 === 0 ? { completedAt: '2026-03-01T10:00:00Z', durationMs: 1000 * i, summary: `s${i}`, processId: `p${i}`, taskId: `t${i}`, error: i === 8 ? 'bad' : undefined, trigger: 'api' } : {})]),
            ['runs', 'loadAll'],
            ['runs', 'upsert', run(3, { status: 'completed', completedAt: '2026-03-01T11:00:00Z', durationMs: 12.5 })],
            ['runs', 'trim', 'repo_b'],
            ['runs', 'loadAll'],
            ['runs', 'trim', 'repo_a'],
            ['runs', 'trim', 'nobody'],
            ['runs', 'loadAll'],
        ],
    },
    {
        name: 'schedule runs default limit',
        steps: [
            ['exec', SCHEDULE_RUNS_SQL],
            ...Array.from({ length: 103 }, (_, i) => ['runs', 'upsert', run(i, { repoId: 'r', scheduleId: 's', startedAt: `2026-04-01T00:00:${String(i % 60).padStart(2, '0')}.${String(i).padStart(3, '0')}Z`, status: i === 0 ? 'running' : 'completed' })]),
            ['runs', 'trim', 'r'],
            ['runs', 'loadAll'],
        ],
    },
];

function runStoreScenario(scenario) {
    const db = new NativeDatabase(':memory:');
    let cronStore, wakeupStore, runStore;
    const get = (kind) => {
        if (kind === 'cron') return (cronStore ??= new CronStore(db));
        if (kind === 'wakeup') return (wakeupStore ??= new WakeupStore(db));
        return (runStore ??= new SqliteScheduleRunPersistence(db, scenario.maxRuns));
    };
    const results = scenario.steps.map(([kind, method, ...args]) => {
        if (kind === 'exec') return attempt(() => { db.exec(method); });
        return attempt(() => {
            const value = get(kind)[method](...args);
            if (value instanceof Map) {
                return [...value.entries()].map(([key, runs]) => {
                    const [repoId, scheduleId] = key.split('\0');
                    return { repoId, scheduleId, runs };
                });
            }
            return value;
        });
    });
    db.close();
    return { ...scenario, steps: plain(scenario.steps), results };
}

// ---------------------------------------------------------------------------
// Repo schedule overrides
// ---------------------------------------------------------------------------

const api = { tokenHash: 'abc123', createdAt: '2026-05-01T00:00:00.000Z' };
const overrideScenarios = [
    { name: 'missing file', steps: [['load']] },
    {
        name: 'status and api',
        steps: [
            ['setStatus', 'repo:b', 'active'], ['load'], ['setApi', 'repo:a', api], ['setStatus', 'repo:a', 'paused'],
            ['setApi', 'repo:b', undefined], ['setApi', 'repo:a', undefined], ['setStatus', 'repo:a', undefined],
            ['remove', 'repo:missing'], ['remove', 'repo:b'], ['load'],
        ],
    },
    {
        name: 'save keeps order and unknown fields',
        steps: [
            ['save', { 'repo:z': { status: 'active', extra: { n: 1.5, list: [1, 'x', null] } }, 'repo:a': {}, 'repo:é': { api } }],
            ['load'], ['setStatus', 'repo:a', 'active'], ['setStatus', 'repo:z', 'paused'], ['setApi', 'repo:é', undefined], ['load'],
        ],
    },
    { name: 'corrupt file', raw: '{ not json', steps: [['load'], ['setStatus', 'repo:x', 'active'], ['load']] },
    { name: 'empty object file', raw: '{}', steps: [['load'], ['remove', 'repo:x']] },
    { name: 'escapes', steps: [['setStatus', 'repo:"q"\\\n\t\u0001<', 'active'], ['load']] },
];

function runOverrideScenario(scenario) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-overrides-'));
    const store = new RepoScheduleOverrideStore(dataDir);
    const file = path.join(dataDir, 'repos', 'repo1', 'repo-schedule-overrides.json');
    if (scenario.raw !== undefined) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, scenario.raw);
    }
    const results = scenario.steps.map(([method, ...args]) => {
        const result = attempt(() => store[method]('repo1', ...args));
        return { ...result, file: fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : null };
    });
    fs.rmSync(dataDir, { recursive: true, force: true });
    return { ...scenario, steps: scenario.steps.map((step) => step.map((v) => (v === undefined ? null : v))), results };
}

// ---------------------------------------------------------------------------
// on: blocks
// ---------------------------------------------------------------------------

const onBlocks = [
    null, 'daily', ['schedule'], {}, { schedule: '0 9 * * 1-5' }, { schedule: '  */5 * * * *  ' }, { schedule: '' },
    { schedule: '   ' }, { schedule: 5 }, { schedule: null },
    { pull_request: null }, { pull_request: { types: ['opened', 'ready_for_review'], base: 'main', labels: { not_one_of: ['skip-review'] } } },
    { issues: { types: ['opened'] }, schedule: '0 0 * * *', pull_request: {} },
    { pull_request: { types: 'opened' } }, { pull_request: 'opened' }, { pull_request: ['x'] }, { push: {} },
    { pull_request: { types: ['bogus'] } }, { pull_request: { bogus: 'x' } },
    { pull_request: { draft: false, title: 3, author: ['a', 2, true] } },
    { pull_request: { title: { contains: 'fix' }, body: { matches: '^WIP' }, head: { starts_with: ['a', 'b'] } } },
    { pull_request: { title: { contains: 'a', matches: 'b' } } }, { pull_request: { title: { nope: 'a' } } },
    { pull_request: { title: {} } }, { pull_request: { title: null } },
    { pull_request: { title: { one_of: [1, 'b'] } } }, { pull_request: { title: { equals: null } } },
    { release: { types: ['published'], tag: { starts_with: 'v' } } }, { workflow_run: { conclusion: 'failure', branch: 'main' } },
    { workflow_run: { types: [] } }, { issues: { labels: { matches: '(' } } },
];
const onCases = onBlocks.map((raw) => ({ raw, result: plain(on.parseOnBlock(raw)) }));

const triggerSets = [
    {},
    { cron: '0 9 * * *' },
    { cron: '', events: [] },
    { events: [{ event: 'pull_request' }] },
    { cron: '1 2 3 4 5', events: [{ event: 'pull_request', actions: ['opened'], filters: [{ field: 'base', op: 'equals', value: 'main' }, { field: 'labels', op: 'one_of', value: ['a', 'b'] }, { field: 'title', op: 'contains', value: 'x' }, { field: 'author', op: 'one_of', value: 'solo' }] }, { event: 'issues', actions: [] }] },
    { events: [{ event: 'issues' }, { event: 'release' }, { event: 'issues', actions: ['opened'] }] },
];
const toOnCases = triggerSets.map((entry) => ({
    entry,
    block: plain(on.toOnBlock(entry)),
    error: on.repoOnBlockError(entry.events),
}));

// ---------------------------------------------------------------------------
// Repo schedule files
// ---------------------------------------------------------------------------

const files = [
    ['basic.yaml', 'name: Daily\ntarget: do it\non:\n  schedule: "0 9 * * *"\n'],
    ['full.yml', 'name: Full\ntarget: t\ntargetType: script\non:\n  schedule: "*/5 * * * *"\n  pull_request:\n    types: [opened]\n    base: main\nparams:\n  a: "1"\n  b: 2\nonFailure: stop\noutputFolder: out\nmodel: gpt-5\nmode: plan\nprovider: claude\nchatPolicy: one-per-item\n'],
    ['noname.yaml', 'target: x\n'],
    ['empty-name.yaml', 'name: ""\n'],
    ['numeric.yaml', 'name: 42\ntarget: 0\nmodel: 0\noutputFolder: false\nmode: 7\nprovider: nope\nchatPolicy: new-per-run\n'],
    ['list-name.yaml', 'name: [a, [b, c], null, 1.5]\ntarget: {x: 1}\n'],
    ['top-cron.yaml', 'name: Old\ncron: "0 * * * *"\n'],
    ['top-events.yaml', 'name: Old\nevents: []\n'],
    ['bad-on.yaml', 'name: Bad\non:\n  push: {}\n'],
    ['no-on.yaml', 'name: Manual\nparams: [1, 2]\nonFailure: null\ntargetType: null\nmode: ralph\n'],
    ['params-null.yaml', 'name: P\nparams: null\nmode: sentinel\nprovider: freehand\n'],
    ['scalar.yaml', 'just a string\n'],
    ['list.yaml', '- name: a\n'],
    ['nulldoc.yaml', '~\n'],
    ['true-name.yaml', 'name: true\nonFailure: [1]\ntargetType: {a: 1}\n'],
    ['dot.name.v2.yaml', 'name: Dotted\n'],
    ['unicode-é.yaml', 'name: "Ünïcode 𝄞"\ntarget: "line1\\nline2"\nmode: autopilot\nprovider: codex\n'],
    ['float.yaml', 'name: 1e21\ntarget: 0.000001\nmodel: 1.0\n'],
];
const overrideStatus = { 'repo:basic': { status: 'active', api }, 'repo:full': { status: 'stopped' }, 'repo:no-on': {} };

async function loaderCases() {
    const logger = getServerLogger();
    logger.warn = () => {};
    const cases = [];
    for (const [file, text] of files) {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-repo-sched-'));
        const dir = path.join(root, '.github', 'schedules');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, file), text);
        const entries = await loadRepoSchedulesAsync(root, overrideStatus);
        fs.rmSync(root, { recursive: true, force: true });
        const id = 'repo:' + path.basename(file, path.extname(file));
        const entry = entries[0] ? { ...entries[0], createdAt: '<now>' } : null;
        cases.push({
            file,
            parsed: plain(yaml.load(text)),
            overrideStatus: overrideStatus[id]?.status ?? null,
            keys: entries[0] ? Object.keys(entries[0]) : null,
            entry: plain(entry),
        });
    }
    return cases;
}

(async () => {
    const golden = {
        stores: storeScenarios.map(runStoreScenario),
        overrides: overrideScenarios.map(runOverrideScenario),
        onBlocks: onCases,
        toOnBlocks: toOnCases,
        repoFiles: await loaderCases(),
    };
    fs.writeFileSync(path.join(__dirname, 'golden.json'), JSON.stringify(golden, null, 2) + '\n');
    console.log('wrote golden.json');
})();
