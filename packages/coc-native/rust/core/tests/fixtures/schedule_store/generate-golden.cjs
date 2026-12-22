#!/usr/bin/env node
// Records what coc's pre-port schedule YAML writers answered: js-yaml's
// `dump` (lineWidth 120 and -1) over many values, ScheduleYamlPersistence's
// writes, deletes and JSON migration, the manager's `.github/schedules/`
// writer and the snapshot repository's schedule files and `schedule_runs`
// rows. Run with the pre-port coc build:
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
const { ScheduleYamlPersistence, getScheduleYamlDir } = require(path.join(server, 'schedule/schedule-yaml-persistence.js'));
const { ScheduleManager } = require(path.join(server, 'schedule/schedule-manager.js'));
const { ScheduleSnapshotRepository } = require(path.join(server, 'schedule/schedule-snapshot-repository.js'));
const { getServerLogger } = require(path.join(server, 'logging/server-logger.js'));

// ---------------------------------------------------------------------------
// js-yaml dump
// ---------------------------------------------------------------------------

const strings = [
    '', ' ', 'a', 'plain', 'Test Schedule', 'hello world', 'sch_abc123', '0 9 * * *', '*/5 * * * *',
    'true', 'false', 'True', 'FALSE', 'yes', 'No', 'on', 'Off', 'y', 'N', 'null', 'Null', 'NULL', '~',
    '0', '1', '-1', '+1', '012', '0x1F', '0xG', '0b101', '0b', '0o17', '0o8', '-0', '1.5', '.5', '1.', '1e5',
    '1E-5', '-.inf', '.inf', '+.Inf', '.nan', '.NaN', 'inf', 'nan', '1_000', '1:30', '-1:30:00.5', '190:20:30',
    '1'.repeat(400), '0x' + 'f'.repeat(300), '9'.repeat(309), '9'.repeat(308), '1e400',
    '2026-02-18', '2026-02-18T09:00:00Z', '2026-02-18T09:00:00.000Z', '2026-2-8 9:00:00', '2026-02-18t09:00:00 +05:30',
    '2026-02-18 09:00:00.5 -5', '2026-02-1', '<<', '<', '<<<',
    '-', '-a', '- a', '?', '?a', ':', ':a', 'a:', 'a:b', 'a: b', 'a #b', 'a#b', '#a', 'a ', ' a', 'a  b',
    ',a', '[a]', '{a}', 'a,b', 'a[0]', 'a{b}', '&a', '*a', '!a', '|a', '>a', "'a", '"a', '%a', '@a', '`a',
    "it's", 'say "hi"', 'back\\slash', 'tab\there', 'cr\rhere', 'nul\u0000x', 'bell\u0007', 'esc\u001b',
    'del\u007f', 'nel\u0085', 'nbsp\u00a0x', 'ls\u2028x', 'ps\u2029x', 'bom\ufeffx', '\ufeff', 'ctl\u0001x',
    'caf\u00e9', '\u4e2d\u6587', 'emoji \ud83d\ude00', '\ud83d\ude00', '\ue000', '\ufffd', '\ufffe',
    'line1\nline2', 'line1\nline2\n', 'line1\nline2\n\n', '\n', '\n\n', 'a\n', '\na', ' leading\nspace',
    '\n leading', 'trailing \nx', 'x\n  indented\ny', 'multi\n\nblank\n\nlines',
    'Review the PR.\nThen summarize:\n- one\n- two\n',
    'word '.repeat(30).trim(), 'word '.repeat(30), 'x'.repeat(130), 'x'.repeat(130) + ' y',
    ('long line of text that goes on and on ' .repeat(5)) + '\nshort',
    'short\n' + 'folded words '.repeat(20) + '\n\n' + 'more words here '.repeat(12),
    ' ' + 'lead '.repeat(40), 'a'.repeat(100) + ' ' + 'b'.repeat(100), 'w '.repeat(70),
    'one  two   three '.repeat(10), 'tail space line '.repeat(9) + '\n', 'x\r\ny',
    '\t', 'a\tb\nc', 'k'.repeat(1030), 'p: q '.repeat(30), 'hash # inside '.repeat(10),
    'a\u0085b\nc', 'e\u2028\n', 'quote\'s and "dq" '.repeat(10) + '\nend',
];

const numbers = [0, 1, -1, 42, 1.5, -2.25, 0.1, 1e21, 1e-7, 5e-7, 123456789012, 1.7976931348623157e308, 2 ** 53, -1e-300, 3.14159, 100];

function valueCases() {
    const cases = [];
    for (const s of strings) cases.push(s);
    for (const n of numbers) cases.push(n);
    cases.push(true, false, null, [], {}, [[]], [{}], { a: [] }, { a: {} });
    for (const s of strings) cases.push({ [s || 'empty']: s });
    cases.push({ key: strings.slice(0, 40) });
    cases.push({ k: 'v', n: 1, b: true, z: null, arr: [1, 'two', null, false, [3, [4]], { x: 'y', z: [] }], obj: { nested: { deep: 'line1\nline2' } } });
    cases.push([{ a: 1, b: 2 }, { c: [1, 2] }, [[1, 2], [3]], 'x\ny', {}]);
    cases.push({ '': 'empty key', 'on': 'quoted key', 'a b': 1, '1': 'one', 'k:v': 2, '-x': 3, 'line\nkey': 4, ['k'.repeat(1030)]: 'long key', ['m\n'.repeat(3)]: { inner: 1 } });
    cases.push({ list: [{ name: 'a', items: ['x', 'y'] }, { name: 'b', items: [] }] });
    cases.push({
        id: 'sch_test123', name: 'Test Schedule', target: 'pipelines/test/pipeline.yaml', cron: '0 9 * * *',
        params: { key: 'value', multi: 'line1\nline2', number: '42', yes: 'yes' }, onFailure: 'notify', status: 'active',
        createdAt: '2026-02-18T09:00:00Z', targetType: 'prompt', mode: 'autopilot',
        events: [{ event: 'pull_request', actions: ['opened', 'synchronize'], branches: ['main'], labels: ['bot:review'] }],
        api: { tokenHash: 'abc', createdAt: '2026-02-18T09:00:00.000Z' }, chatPolicy: 'one-per-item',
    });
    let deep = 'leaf\nwith ' + 'long words '.repeat(15);
    for (let i = 0; i < 8; i++) deep = i % 2 ? { ['level' + i]: deep } : [deep, 'w '.repeat(60)];
    cases.push(deep);
    return cases;
}

function dumpCases() {
    const out = [];
    for (const value of valueCases()) {
        for (const lineWidth of [120, -1]) {
            out.push({ value, lineWidth, output: yaml.dump(value, { lineWidth }) });
        }
    }
    return out;
}

// ---------------------------------------------------------------------------
// File trees
// ---------------------------------------------------------------------------

function tempRoot(prefix) {
    return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function rel(root, text) {
    return String(text).split(root).join('<root>').replace(/\\/g, '/');
}

function tree(root) {
    const out = [];
    const walk = (dir, prefix) => {
        for (const name of fs.readdirSync(dir).sort()) {
            const full = path.join(dir, name);
            const relPath = prefix ? `${prefix}/${name}` : name;
            if (fs.statSync(full).isDirectory()) {
                out.push({ path: relPath, dir: true });
                walk(full, relPath);
            } else {
                out.push({ path: relPath, content: fs.readFileSync(full, 'utf-8') });
            }
        }
    };
    walk(root, '');
    return out;
}

function setup(root, files) {
    for (const [relPath, content] of Object.entries(files ?? {})) {
        const full = path.join(root, relPath);
        if (content === null) {
            fs.mkdirSync(full, { recursive: true });
        } else {
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, content, 'utf-8');
        }
    }
}

function entry(id, extra = {}) {
    return {
        id, name: `Schedule ${id}`, target: 'Summarize the repo', cron: '0 9 * * *', params: {},
        onFailure: 'notify', status: 'active', createdAt: '2026-02-18T09:00:00Z', ...extra,
    };
}

const logs = [];
const logger = getServerLogger();
for (const level of ['info', 'warn']) {
    const original = logger[level].bind(logger);
    logger[level] = (obj, msg) => {
        if (typeof msg === 'string' && msg.includes('migrat')) {
            logs.push({ level, msg, repoId: obj?.repoId, count: obj?.count, version: obj?.version, message: obj?.message });
        }
        return original(obj, msg);
    };
}

const REPO = 'repo-1';
const sd = (repo = REPO) => `repos/${repo}/schedules`;
const persistenceScenarios = [
    { name: 'save one schedule', ops: [['saveSchedule', REPO, entry('sch_a')]] },
    { name: 'save overwrites', ops: [['saveSchedule', REPO, entry('sch_a')], ['saveSchedule', REPO, entry('sch_a', { name: 'Renamed', params: { k: 'v' } })]] },
    { name: 'save keeps every field', ops: [['saveSchedule', REPO, entry('sch_full', {
        target: 'Line one\nLine two\n', events: [{ event: 'issues', actions: ['opened'] }], api: { tokenHash: 'h', createdAt: '2026-01-01T00:00:00.000Z' },
        targetType: 'script', outputFolder: '~/out', model: 'gpt-x', mode: 'plan', provider: 'copilot', chatPolicy: 'one-per-item', source: 'user',
        params: { a: '1', b: 'yes', c: '' },
    })]] },
    { name: 'save without cron', ops: [['saveSchedule', REPO, (() => { const e = entry('sch_nocron'); delete e.cron; return e; })()]] },
    { name: 'save repo writes all and deletes orphans', setup: { [`${sd()}/sch_old.yaml`]: 'id: sch_old\n', [`${sd()}/notes.txt`]: 'keep', [`${sd()}/sch_x.yaml.tmp`]: 'tmp' },
        ops: [['saveRepo', REPO, [entry('sch_b'), entry('sch_a')]]] },
    { name: 'save repo empty deletes the directory', ops: [['saveRepo', REPO, [entry('sch_a')]], ['saveRepo', REPO, []]] },
    { name: 'save repo empty keeps a directory with other files', setup: { [`${sd()}/sch_a.yaml`]: 'x', [`${sd()}/other.json`]: '{}' }, ops: [['saveRepo', REPO, []]] },
    { name: 'save repo empty with no directory', ops: [['saveRepo', REPO, []]] },
    { name: 'save repo orphan is a directory', setup: { [`${sd()}/dir.yaml`]: null }, ops: [['saveRepo', REPO, [entry('sch_a')]]] },
    { name: 'save onto a directory path', setup: { [`${sd()}/sch_a.yaml`]: null }, ops: [['saveSchedule', REPO, entry('sch_a')]] },
    { name: 'save when schedules is a file', setup: { [sd()]: 'not a dir' }, ops: [['saveSchedule', REPO, entry('sch_a')]] },
    { name: 'delete schedule', ops: [['saveSchedule', REPO, entry('sch_a')], ['saveSchedule', REPO, entry('sch_b')], ['deleteSchedule', REPO, 'sch_a']] },
    { name: 'delete missing schedule', ops: [['deleteSchedule', REPO, 'sch_missing']] },
    { name: 'delete schedule that is a directory', setup: { [`${sd()}/sch_a.yaml`]: null }, ops: [['deleteSchedule', REPO, 'sch_a']] },
    { name: 'delete repo', setup: { [`${sd()}/a.yaml`]: 'a', [`${sd()}/b.yaml`]: 'b' }, ops: [['deleteRepo', REPO]] },
    { name: 'delete repo leaves other files', setup: { [`${sd()}/a.yaml`]: 'a', [`${sd()}/b.yml`]: 'b' }, ops: [['deleteRepo', REPO]] },
    { name: 'delete repo missing', ops: [['deleteRepo', REPO]] },
    { name: 'delete repo when schedules is a file', setup: { [sd()]: 'file' }, ops: [['deleteRepo', REPO]] },
    { name: 'delete repo with a yaml directory', setup: { [`${sd()}/a.yaml`]: null }, ops: [['deleteRepo', REPO]] },
    { name: 'unicode ids and values', ops: [['saveSchedule', REPO, entry('sch_\u00e9', { name: 'Caf\u00e9 \ud83d\ude00', target: 'on' })]] },
    { name: 'migrate versions', setup: {
        'repos/v1/schedules.json': JSON.stringify({ version: 1, savedAt: 'x', repoId: 'v1', schedules: [entry('sch_1'), entry('sch_2', { targetType: 'script', mode: 'ask' })] }),
        'repos/v2/schedules.json': JSON.stringify({ version: 2, schedules: [{ ...entry('sch_3'), mode: '' }] }, null, 2),
        'repos/v3/schedules.json': JSON.stringify({ version: 3, schedules: [entry('sch_4', { params: { '2': 'b', '1': 'a', x: 'y' } })] }),
        'repos/v4/schedules.json': JSON.stringify({ version: 4, schedules: [entry('sch_5')] }),
        'repos/v0/schedules.json': JSON.stringify({ schedules: [entry('sch_6')] }),
        'repos/empty/schedules.json': JSON.stringify({ version: 3 }),
        'repos/bad/schedules.json': '{ not json',
        'repos/nullstate/schedules.json': 'null',
        'repos/numstate/schedules.json': '5',
        'repos/bom/schedules.json': '\ufeff{"version":3,"schedules":[]}',
        'repos/dupkeys/schedules.json': '{"version":3,"schedules":[{"id":"sch_d","name":"first","name":"second","cron":"* * * * *"}]}',
        'repos/weird/schedules.json': JSON.stringify({ version: 1, schedules: [{ name: 'no id' }, { id: 5, name: 'num id' }, { id: null }] }),
        'repos/strentry/schedules.json': JSON.stringify({ version: 1, schedules: ['text'] }),
        'repos/nullentry/schedules.json': JSON.stringify({ version: 3, schedules: [entry('sch_7'), null] }),
        'repos/nested/schedules/keep.yaml': 'id: keep\n',
        'repos/nojson/other.txt': 'x',
        'repos/file.txt': 'not a dir',
        'repos/existing/schedules.json': JSON.stringify({ version: 3, schedules: [entry('sch_8')] }),
        'repos/existing/schedules/sch_8.yaml': 'old',
        'repos/jsondir/schedules.json/x': 'dir',
        'repos/blocked/schedules.json': JSON.stringify({ version: 3, schedules: [entry('sch_9'), entry('sch_10')] }),
        'repos/blocked/schedules/sch_10.yaml': null,
    }, ops: [['migrateAllFromJson'], ['migrateAllFromJson']] },
    { name: 'migrate without repos', ops: [['migrateAllFromJson']] },
    { name: 'migrate when repos is a file', setup: { repos: 'file' }, ops: [['migrateAllFromJson']] },
];

async function runPersistenceScenario(scenario) {
    const root = tempRoot('coc-sched-yaml-');
    try {
        setup(root, scenario.setup);
        const persistence = new ScheduleYamlPersistence(root);
        const results = [];
        for (const [op, ...args] of scenario.ops) {
            logs.length = 0;
            try {
                await persistence[op](...args);
                results.push({ ok: true, logs: logs.map(l => JSON.parse(JSON.stringify({ ...l, message: l.message === undefined ? undefined : rel(root, l.message) }))) });
            } catch (err) {
                results.push({ error: rel(root, err.message), code: err.code ?? null });
            }
        }
        return { ...scenario, results, tree: tree(root) };
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

// ---------------------------------------------------------------------------
// .github/schedules writer
// ---------------------------------------------------------------------------

const repoEntries = [
    entry('sch_a'),
    entry('sch_b', { targetType: 'prompt', mode: 'autopilot', outputFolder: '~/.coc/repos/ws-1/tasks', model: '', provider: undefined }),
    entry('sch_c', { targetType: 'script', mode: 'plan', outputFolder: '/tmp/out', model: 'm', provider: 'claude', chatPolicy: 'one-per-item', params: { x: 'yes', y: 'line\nbreak' } }),
    (() => { const e = entry('sch_d', { events: [{ event: 'pull_request', actions: ['opened'], branches: ['main', 'release/*'] }, { event: 'workflow_run', workflows: ['CI'], conclusions: ['failure'] }] }); delete e.cron; return e; })(),
    entry('sch_e', { events: [{ event: 'issues', labels: ['bug'] }] }),
    (() => { const e = entry('sch_f'); delete e.cron; return e; })(),
    entry('sch_g', { events: [{ event: 'nope' }] }),
    entry('sch_h', { name: 'on', target: 'x'.repeat(200) + ' ' + 'word '.repeat(40), onFailure: 'stop' }),
    entry('sch_i', { events: [] }),
    entry('sch_j', { api: { tokenHash: 'h', createdAt: 'c' }, status: 'paused', source: 'repo', mode: 'ask' }),
];

async function runRepoYaml() {
    const out = [];
    for (const e of repoEntries) {
        const root = tempRoot('coc-repo-yaml-');
        try {
            let error = null;
            try {
                // Private method; it does not use `this`.
                await ScheduleManager.prototype.writeRepoScheduleYaml.call({}, root, 'stem', e, 'ws-1');
            } catch (err) {
                error = rel(root, err.message);
            }
            out.push({ entry: JSON.parse(JSON.stringify(e)), repoId: 'ws-1', error, tree: tree(root) });
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
    return out;
}

// ---------------------------------------------------------------------------
// Snapshot repository
// ---------------------------------------------------------------------------

const SCHEDULE_RUNS_SQL = `CREATE TABLE IF NOT EXISTS schedule_runs (
    id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL, repo_id TEXT NOT NULL, started_at TEXT NOT NULL,
    completed_at TEXT, status TEXT NOT NULL, trigger TEXT NOT NULL DEFAULT 'cron', summary TEXT,
    error TEXT, duration_ms INTEGER, process_id TEXT, task_id TEXT)`;

const run = (id, extra = {}) => ({ id, scheduleId: 'sch_a', repoId: 'repo-a', startedAt: `2026-01-0${id.length % 9 + 1}T00:00:00.000Z`, status: 'completed', ...extra });
const snapshotScenarios = [
    { name: 'replace writes files and runs', mode: 'writeReplace', snapshots: [
        { repoId: 'repo-a', repoRootPath: '/p/a', schedules: [entry('sch_a'), entry('sch_b', { target: 'line\n' + 'long '.repeat(40) }), { name: 'no id' }, { id: '' }, { id: 5 }, null, 'str'],
          scheduleRuns: [run('r1', { completedAt: '2026-01-01T00:01:00.000Z', durationMs: 60000, processId: 'p1', taskId: 't1', summary: 's', trigger: 'api', error: 'e' }), run('r22', { status: 'failed', durationMs: 1.5 }),
              { id: 'r333' }, { id: '' }, { scheduleId: 'x' }, null, { id: 'r4444', repoId: 'other', scheduleId: 5, startedAt: 7, status: null, durationMs: '9' }] },
        { repoId: '', schedules: [entry('sch_z')], scheduleRuns: [] },
        { repoId: 'repo-b', schedules: [], scheduleRuns: [] },
    ] },
    { name: 'merge keeps existing ids', mode: 'writeMerge', setup: {
        'repos/repo-a/schedules/existing.yaml': 'id: sch_a\nname: old\n',
        'repos/repo-a/schedules/corrupt.yaml': 'id: [unclosed\n',
        'repos/repo-a/schedules/noid.yaml': 'name: x\n',
        'repos/repo-a/schedules/notes.txt': 'id: sch_c\n',
    }, rows: [run('r1', { status: 'running' })], snapshots: [
        { repoId: 'repo-a', schedules: [entry('sch_a'), entry('sch_b'), entry('sch_b', { name: 'dup' }), entry('sch_c')], scheduleRuns: [run('r1', { status: 'completed' }), run('r55')] },
    ] },
    { name: 'replace overwrites existing ids', mode: 'writeReplace', setup: { 'repos/repo-a/schedules/sch_a.yaml': 'old' }, snapshots: [
        { repoId: 'repo-a', schedules: [entry('sch_a')], scheduleRuns: [] },
    ] },
    { name: 'replace fails when schedules is a file', mode: 'writeReplace', setup: { 'repos/repo-a/schedules': 'file' }, snapshots: [
        { repoId: 'repo-a', schedules: [entry('sch_a')], scheduleRuns: [run('r1')] },
        { repoId: 'repo-b', schedules: [entry('sch_b')], scheduleRuns: [] },
    ] },
    { name: 'merge fails on a directory target', mode: 'writeMerge', setup: { 'repos/repo-a/schedules/sch_a.yaml': null }, snapshots: [
        { repoId: 'repo-a', schedules: [entry('sch_b'), entry('sch_a')], scheduleRuns: [run('r1')] },
    ] },
    { name: 'collect only rows', mode: null, rows: [run('r1', { repoId: 'repo-x' }), run('r22', { repoId: 'repo-x', scheduleId: 'sch_b', completedAt: 'c', durationMs: 5, error: 'boom' }), run('r333', { repoId: '' }), run('r4444', { repoId: 'repo-y', startedAt: '2027-01-01T00:00:00.000Z' })], snapshots: [] },
];

function insertRow(db, r) {
    db.prepare(`INSERT INTO schedule_runs (id, schedule_id, repo_id, started_at, completed_at, status, trigger, summary, error, duration_ms, process_id, task_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(r.id, r.scheduleId, r.repoId, r.startedAt, r.completedAt ?? null, r.status, r.trigger ?? 'cron', r.summary ?? null, r.error ?? null, r.durationMs ?? null, r.processId ?? null, r.taskId ?? null);
}

function runSnapshotScenario(scenario) {
    const root = tempRoot('coc-sched-snap-');
    const db = new NativeDatabase(':memory:');
    try {
        db.exec(SCHEDULE_RUNS_SQL);
        for (const r of scenario.rows ?? []) insertRow(db, r);
        setup(root, scenario.setup);
        const store = { getDatabase: () => db };
        const repo = new ScheduleSnapshotRepository();
        const errors = [];
        const written = scenario.mode ? repo[scenario.mode](root, store, scenario.snapshots, errors) : null;
        const collected = repo.collect(root, store);
        return {
            ...scenario,
            written,
            errors: errors.map(e => rel(root, e)),
            tree: tree(root),
            dbRows: db.prepare('SELECT * FROM schedule_runs ORDER BY id').all(),
            collectedRuns: collected.snapshots.map(s => ({ repoId: s.repoId, scheduleRuns: JSON.parse(JSON.stringify(s.scheduleRuns)) })),
            count: repo.countScheduleRuns(store),
        };
    } finally {
        db.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
}

async function main() {
    const golden = {
        dump: dumpCases(),
        persistence: [],
        repoYaml: await runRepoYaml(),
        snapshot: snapshotScenarios.map(runSnapshotScenario),
    };
    for (const scenario of persistenceScenarios) golden.persistence.push(await runPersistenceScenario(scenario));
    // Missing table: count 0, collect empty.
    const db = new NativeDatabase(':memory:');
    const repo = new ScheduleSnapshotRepository();
    golden.missingTable = { count: repo.countScheduleRuns({ getDatabase: () => db }) };
    db.close();
    fs.writeFileSync(path.join(__dirname, 'golden.json'), JSON.stringify(golden, null, 1) + '\n');
}

main().then(() => process.exit(0), err => { console.error(err); process.exit(1); });
