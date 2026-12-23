#!/usr/bin/env node
// Records what coc's pre-port queue code answered, as golden.json:
// - `validators`: `server/queue/queue-ops.ts`' request checks (pause scope,
//   durationHours, pause deadlines, task delays, pause markers, positions,
//   fail reasons, the task-type filter), driven through `createQueueOps`
//   over a stub router so each case records either the value a check handed
//   the queue manager or the QueueOpError status and message.
// - `history`: `queue-ops`' history merge (in-memory rows first, then
//   persisted summaries not already seen; type and status filters; newest
//   first; the limit), as indices into memory rows followed by persisted rows.
// - `repoPaths`: `MultiRepoQueueRouter`'s repo id <-> path registry
//   (`registerRepoId`, `getRepoIdForPath`, the id -> path lookup), as step
//   scripts with the relocations and `repoPathChanged` events they caused.
//   Each script runs under both path flavours: posix (with a fixed cwd) and
//   win32 (the bundle loaded with `path` mapped to `path.win32`).
//
// Values JSON cannot hold are tagged: {"$":"undefined"}, {"$":"NaN"},
// {"$":"Infinity"}, {"$":"-Infinity"}, {"$":"-0"}.
//
// Run against an esbuild bundle of the pre-port sources:
//   esbuild entry.ts --bundle --platform=node --format=cjs --packages=external --outfile=pre-port.cjs
// where entry.ts re-exports createQueueOps and QueueOpError (queue-ops),
// MultiRepoQueueRouter, serializeReadTask (routes/queue-stats) and
// processToHistorySummary (shared/process-history-mapper); then, from
// packages/coc,
//   NODE_PATH=<repo>/node_modules node generate-golden.cjs pre-port.cjs
'use strict';
const fs = require('fs');
const path = require('path');
const Module = require('module');

const bundlePath = process.argv[2];
if (!bundlePath) throw new Error('usage: generate-golden.cjs <pre-port bundle>');
const bundleFile = path.resolve(bundlePath);
const ts = require(bundleFile);

const NOW = 1_800_000_000_000;
const POSIX_CWD = '/work/cwd';
const WIN32_CWD = 'C:\\work\\cwd';

function enc(v) {
    if (v === undefined) return { $: 'undefined' };
    if (typeof v === 'number') {
        if (Number.isNaN(v)) return { $: 'NaN' };
        if (v === Infinity) return { $: 'Infinity' };
        if (v === -Infinity) return { $: '-Infinity' };
        if (Object.is(v, -0)) return { $: '-0' };
    }
    return v;
}

/** What the coc-native wrapper hands Rust for an unknown value. */
function input(v) {
    return {
        kind: v === null ? 'null' : typeof v,
        ...(typeof v === 'number' ? { number: enc(v) } : {}),
        text: String(v),
    };
}

function quiet(fn) {
    const write = process.stderr.write;
    process.stderr.write = () => true;
    const now = Date.now;
    Date.now = () => NOW;
    const restore = () => { process.stderr.write = write; Date.now = now; };
    try {
        const out = fn();
        if (out && typeof out.then === 'function') return out.finally(restore);
        restore();
        return out;
    } catch (error) {
        restore();
        throw error;
    }
}

function fakeManager(calls, history = []) {
    const stats = () => ({
        queued: 0, running: 0, completed: 0, failed: 0, cancelled: 0, total: 0,
        isPaused: false, isAutopilotPaused: false, isDraining: false,
    });
    return {
        getStats: stats,
        pause: until => calls.push(['pause', enc(until)]),
        pauseAutopilot: until => calls.push(['pauseAutopilot', enc(until)]),
        setTaskDelayMinutes: (scope, delay) => calls.push(['setTaskDelayMinutes', scope, enc(delay)]),
        skipTaskDelay: scope => calls.push(['skipTaskDelay', scope]),
        insertPauseMarker: (afterIndex, durationHours, scope) => {
            calls.push(['insertPauseMarker', enc(afterIndex), enc(durationHours), enc(scope)]);
            return 'marker-1';
        },
        moveToPosition: (id, position) => { calls.push(['moveToPosition', enc(position)]); return true; },
        getPosition: () => 1,
        freezeTask: (id, durationHours) => { calls.push(['freezeTask', enc(durationHours)]); return true; },
        getTask: id => ({ id, status: 'running', processId: undefined }),
        forceFailRunning: reason => { calls.push(['forceFailRunning', reason]); return 0; },
        forceFailTask: (id, reason) => { calls.push(['forceFailTask', reason]); return true; },
        getRunning: () => [],
        getHistory: () => history,
        getQueueItems: () => [],
        getQueued: () => [],
        isPaused: () => false,
    };
}

function makeOps({ history = [], procs, filters } = {}) {
    const calls = [];
    const mgr = fakeManager(calls, history);
    const bridge = {
        registry: { getAllQueues: () => new Map([['/repo', mgr]]) },
        findManagerForTask: () => mgr,
        findExecutorForTask: () => undefined,
        getRepoIdForPath: p => p,
    };
    const store = procs ? {
        getAllProcesses: async filter => { filters?.push(filter); return procs; },
    } : undefined;
    const state = { globalPaused: false, globalAutopilotPaused: false, resumeInProgress: new Set() };
    return { ops: ts.createQueueOps({ bridge, store, state, globalWorkspaceRootPath: undefined }), calls, state };
}

async function outcome(fn) {
    try {
        return { ok: await quiet(fn) };
    } catch (error) {
        if (!(error instanceof ts.QueueOpError)) throw error;
        return { error: { status: error.status, message: error.message } };
    }
}

const UNKNOWNS = [
    undefined, null, NaN, Infinity, -Infinity, -0, 0, -1, 0.5, 1, 1.5, 12, 24, 24.000001, 25, 1440, 1441, 2.5e3,
    '', ' ', '1', '24', 'all', 'autopilot', 'ALL', ' all', true, false, {}, [], [3],
];

async function validators() {
    const out = {
        pauseScope: [], durationHours: [], pauseUntil: [], taskDelay: [], requiredScope: [],
        pauseMarker: [], position: [], failReason: [], typeFilter: [],
    };
    // parsePauseScope (optional) via insertPauseMarker's scope; durationHours via freeze.
    for (const v of UNKNOWNS) {
        const { ops, calls } = makeOps();
        const r = await outcome(() => ops.insertPauseMarker({ afterIndex: 0, scope: v }));
        out.pauseScope.push({ input: input(v), ...(r.error ? { error: r.error } : { scope: enc(calls[0][3]) }) });
    }
    for (const v of UNKNOWNS) {
        const { ops, calls } = makeOps();
        const r = await outcome(() => ops.freeze('t', { durationHours: v }));
        out.durationHours.push({ input: input(v), ...(r.error ? { error: r.error } : { hours: enc(calls[0][1]) }) });
    }
    // pauseUntil via the global pause.
    const untils = [
        undefined, null, NaN, Infinity, NOW, NOW + 1, NOW - 1, NOW + 0.5, 0, -1, '', 'soon',
        new Date(NOW + 60_000).toISOString(), new Date(NOW - 60_000).toISOString(), '2099-01-01', '2000-01-01',
        'Jan 1 2099', '2099-01-01T00:00:00+05:00', String(NOW + 1000), true, {}, [],
    ];
    const pauseInputs = [undefined, {}];
    for (const d of UNKNOWNS) pauseInputs.push({ durationHours: d });
    for (const u of untils) pauseInputs.push({ until: u });
    pauseInputs.push({ durationHours: 1, until: NOW + 1000 }, { durationHours: null, until: null }, { durationHours: 'x', until: 'y' });
    for (const p of pauseInputs) {
        const { ops, state } = makeOps();
        const r = await outcome(() => ops.pause({}, p));
        const hasUntil = p !== undefined && p.until !== undefined;
        out.pauseUntil.push({
            present: p !== undefined,
            durationHours: input(p?.durationHours),
            until: input(p?.until),
            untilParsed: enc(hasUntil && typeof p.until !== 'number' ? Date.parse(String(p.until)) : NaN),
            now: NOW,
            ...(r.error ? { error: r.error } : { until_ms: enc(state.globalPausedUntil) }),
        });
    }
    // setTaskDelay.
    const scopes = [undefined, null, 'all', 'autopilot', 'nope', 1];
    const delays = [undefined, null, NaN, 0, 1, 1.5, 60, 1440, 1441, -1, '5', true, Infinity];
    for (const scope of scopes) {
        for (const delayMinutes of delays) {
            const { ops, calls } = makeOps();
            const r = await outcome(() => ops.setTaskDelay({ scope, delayMinutes }, {}));
            out.taskDelay.push({
                scope: input(scope), delayMinutes: input(delayMinutes),
                ...(r.error ? { error: r.error } : { result: { scope: calls[0][1], delayMinutes: enc(calls[0][2]) } }),
            });
        }
    }
    for (const v of UNKNOWNS) {
        const { ops, calls } = makeOps();
        const r = await outcome(() => ops.skipTaskDelay(v, {}));
        out.requiredScope.push({ input: input(v), ...(r.error ? { error: r.error } : { scope: calls[0][1] }) });
    }
    // insertPauseMarker: afterIndex, then durationHours, then scope.
    const afterIndexes = [undefined, null, NaN, -1, 0, 3, 2.5, '2', Infinity];
    const markerHours = [undefined, 2, 0, 'x'];
    const markerScopes = [undefined, 'autopilot', 'bad'];
    for (const afterIndex of afterIndexes) {
        for (const durationHours of markerHours) {
            for (const scope of markerScopes) {
                const { ops, calls } = makeOps();
                const r = await outcome(() => ops.insertPauseMarker({ afterIndex, durationHours, scope }));
                out.pauseMarker.push({
                    afterIndex: input(afterIndex), durationHours: input(durationHours), scope: input(scope),
                    ...(r.error ? { error: r.error } : {
                        result: { afterIndex: calls[0][1], durationHours: calls[0][2], scope: calls[0][3] },
                        answer: Object.fromEntries(Object.entries(r.ok).map(([k, v]) => [k, enc(v)])),
                    }),
                });
            }
        }
    }
    for (const v of UNKNOWNS) {
        const { ops, calls } = makeOps();
        const r = await outcome(() => ops.moveToPosition('t', v));
        out.position.push({ input: input(v), ...(r.error ? { error: r.error } : { position: enc(calls[0][1]) }) });
    }
    const reasons = [...UNKNOWNS, 'stuck', '  spaced reason \n', '\u00a0\ufeff', '\u2028x\u2029', 'é 😀'];
    for (const v of reasons) {
        const { ops, calls } = makeOps();
        await quiet(() => ops.forceFailRunning(v));
        out.failReason.push({ input: input(v), reason: calls[0][1] });
    }
    const types = [...UNKNOWNS, 'chat', 'custom', 'run-workflow', 'run-script', 'dream-run', 'Chat', 'follow-prompt', 'dreamRun'];
    for (const v of types) {
        const filters = [];
        const { ops } = makeOps({ procs: [], filters });
        const r = await outcome(() => ops.history({ type: v }));
        out.typeFilter.push({ input: input(v), ...(r.error ? { error: r.error } : { type: enc(filters[0].type) }) });
    }
    return out;
}

// ── history merge ──────────────────────────────────────────────────────────

function task(id, status, createdAt, completedAt, extra = {}) {
    return { id, type: 'chat', status, createdAt, completedAt, priority: 'normal', payload: { kind: 'chat', prompt: `p-${id}-${status}-${createdAt}` }, config: {}, displayName: `d-${id}-${status}-${createdAt}-${completedAt}`, ...extra };
}
function proc(id, status, end, extra = {}) {
    return { id, type: 'clarification', status, startTime: new Date(1000), ...(end !== undefined ? { endTime: end } : {}), promptPreview: `pp-${id}-${status}`, fullPrompt: `fp-${id}`, metadata: { workspaceId: 'ws' }, ...extra };
}

function historyCases() {
    const base = {
        memory: [
            task('a', 'completed', 100, 500),
            task('b', 'cancelled', 300, undefined),
            task('c', 'failed', 200, 400, { type: 'run-script' }),
            task('a', 'failed', 50, 50),
        ],
        procs: [
            proc('queue_a', 'completed', new Date(900)),
            proc('queue_d', 'completed', new Date(600)),
            proc('e', 'failed', new Date(450), { type: 'chat' }),
            proc('queue_f', 'cancelled', undefined),
            proc('queue_d', 'failed', new Date(700)),
            proc('g', 'completed', new Date(400), { type: 'run-script' }),
        ],
    };
    const ties = {
        memory: [task('t1', 'completed', 10, 100), task('t2', 'completed', 20, 100), task('t3', 'completed', 100, undefined), task('t4', 'completed', 0, undefined)],
        procs: [proc('queue_t5', 'completed', new Date(100)), proc('t6', 'completed', undefined), proc('t7', 'completed', new Date(0))],
    };
    const many = { memory: [], procs: [] };
    for (let i = 0; i < 130; i++) many.memory.push(task(`m${i}`, ['completed', 'failed', 'cancelled'][i % 3], (i * 7919) % 1000, i % 5 === 0 ? undefined : (i * 104729) % 5000));
    for (let i = 0; i < 160; i++) many.procs.push(proc(i % 9 === 0 ? `queue_m${i}` : `p${i}`, ['completed', 'failed', 'cancelled'][i % 3], i % 11 === 0 ? undefined : new Date((i * 7907) % 5000)));
    const queries = [
        {}, { limit: 2 }, { limit: 0 }, { limit: -3 }, { limit: 1.5 }, { limit: 0.5 }, { limit: 500 }, { limit: NaN }, { limit: Infinity },
        { type: 'chat' }, { type: 'run-script' }, { type: 'clarification' }, { type: '' },
        { status: ['failed'] }, { status: ['completed', 'cancelled'] }, { status: [] }, { status: ['nope'] },
        { type: 'chat', status: ['completed'], limit: 1 },
    ];
    const cases = [];
    for (const [name, set] of [['base', base], ['ties', ties], ['many', many], ['empty', { memory: [], procs: [] }], ['memoryOnly', { memory: base.memory }]]) {
        for (const q of (name === 'many' ? [{}, { limit: 50 }, { status: ['failed'] }, { limit: 300 }] : queries)) {
            if (q.type === 'clarification') continue; // not a valid task type: rejected before the merge
            cases.push({ name, set, q });
        }
    }
    return cases;
}

async function history() {
    const sets = {};
    const cases = [];
    for (const { name, set, q } of historyCases()) {
        const memoryRows = await Promise.all(set.memory.map(t => ts.serializeReadTask({ store: undefined }, t, false)));
        const persistedRows = (set.procs ?? []).map(p => ts.processToHistorySummary(p, false));
        const keys = [...memoryRows, ...persistedRows].map(r => JSON.stringify(r));
        if (new Set(keys).size !== keys.length) throw new Error(`history rows of ${name} are not distinct`);
        sets[name] = { hasStore: !!set.procs, memoryRows: JSON.parse(JSON.stringify(memoryRows)), persistedRows: JSON.parse(JSON.stringify(persistedRows)) };
        const { ops } = makeOps({ history: set.memory, procs: set.procs });
        const r = await outcome(() => ops.history(q));
        if (r.error) throw new Error(`history case ${name} failed: ${r.error.message}`);
        const expected = r.ok.history.map(row => {
            const i = keys.indexOf(JSON.stringify(row));
            if (i < 0) throw new Error(`history row not found in ${name}`);
            return i;
        });
        cases.push({
            set: name,
            query: { ...(q.type !== undefined ? { type: q.type } : {}), ...(q.status ? { status: q.status } : {}), ...('limit' in q ? { limit: enc(q.limit) } : {}) },
            expected,
        });
    }
    return { sets, cases };
}

// ── repo id <-> path registry ─────────────────────────────────────────────

function loadRouter(win32) {
    if (!win32) return ts.MultiRepoQueueRouter;
    const load = Module._load;
    Module._load = function (request, parent, isMain) {
        if (request === 'path') return path.win32;
        return load.call(this, request, parent, isMain);
    };
    try {
        delete require.cache[bundleFile];
        return require(bundleFile).MultiRepoQueueRouter;
    } finally {
        Module._load = load;
        delete require.cache[bundleFile];
    }
}

const POSIX_SCRIPTS = [
    [['register', 'ws1', '/repo/a'], ['idFor', '/repo/a'], ['idFor', '/repo/a/'], ['idFor', '/repo/a/sub/x'], ['idFor', '/repo/ab'], ['idFor', '/repo'], ['pathFor', 'ws1'], ['pathFor', 'nope'], ['idAt', '/repo/a/.']],
    [['register', 'outer', '/w'], ['register', 'inner', '/w/inner'], ['idFor', '/w/inner/deep'], ['idFor', '/w/other'], ['idFor', '/w/inner'], ['idFor', '/w/innerx/y']],
    [['register', 'ws', '/a'], ['register', 'ws', '/a'], ['register', 'ws', '/b'], ['idFor', '/a'], ['idFor', '/b/c'], ['pathFor', 'ws'], ['register', 'ws', '/a/../c/./'], ['pathFor', 'ws'], ['idAt', '/b']],
    [['register', 'one', '/same'], ['register', 'two', '/same'], ['idFor', '/same'], ['pathFor', 'one'], ['pathFor', 'two'], ['register', 'one', '/elsewhere'], ['idFor', '/same'], ['idAt', '/same'], ['pathFor', 'two']],
    [['register', 'rel', 'relative/dir'], ['idFor', 'relative/dir/x'], ['idFor', '/work/cwd/relative/dir'], ['pathFor', 'rel'], ['idFor', '.'], ['idFor', ''], ['register', 'root', '/'], ['idFor', '/anything'], ['idFor', '/']],
    [['register', 'u', '/réps/😀'], ['idFor', '/réps/😀/x'], ['idFor', '//réps//😀//'], ['register', 'u', '/réps/😀/../b'], ['idFor', '/réps/b/y'], ['clear'], ['idFor', '/réps/b'], ['pathFor', 'u']],
];
const WIN32_SCRIPTS = [
    [['register', 'ws1', 'C:\\repo\\a'], ['idFor', 'C:\\repo\\a'], ['idFor', 'c:\\repo\\a'], ['idFor', 'C:/repo/a/sub'], ['idFor', 'C:\\repo\\a\\sub\\x'], ['idFor', 'C:\\repo\\ab'], ['pathFor', 'ws1'], ['idAt', 'C:/repo/a/']],
    [['register', 'outer', 'D:\\w'], ['register', 'inner', 'D:/w/inner'], ['idFor', 'D:\\w\\inner\\deep'], ['idFor', 'D:\\w\\other'], ['register', 'outer', 'E:\\moved'], ['idFor', 'D:\\w\\other'], ['pathFor', 'outer']],
    [['register', 'unc', '\\\\server\\share\\dir'], ['idFor', '\\\\server\\share\\dir\\x'], ['idFor', '//server/share/dir/y'], ['register', 'rel', 'sub\\dir'], ['pathFor', 'rel'], ['idFor', 'sub\\dir\\z']],
];

function runScripts(win32) {
    const Router = loadRouter(win32);
    const scripts = win32 ? WIN32_SCRIPTS : POSIX_SCRIPTS;
    const cwd = process.cwd;
    process.cwd = () => (win32 ? WIN32_CWD : POSIX_CWD);
    try {
        return scripts.map(steps => {
            const relocations = [];
            const registry = {
                on() {},
                relocateRepo: (previous, next) => relocations.push([previous, next]),
                getAllQueues: () => new Map(),
                dispose() {},
            };
            const router = new Router(registry, {}, {});
            const events = [];
            router.on('repoPathChanged', (id, p) => events.push([id, p]));
            return steps.map(([op, a, b]) => {
                relocations.length = 0;
                events.length = 0;
                let result;
                if (op === 'register') router.registerRepoId(a, b);
                else if (op === 'idFor') result = router.getRepoIdForPath(a);
                else if (op === 'pathFor') result = router.repoIdToPath.get(a);
                else if (op === 'idAt') result = router.pathToRepoId.get(path[win32 ? 'win32' : 'posix'].resolve(win32 ? WIN32_CWD : POSIX_CWD, a));
                else if (op === 'clear') { router.repoIdToPath.clear(); router.pathToRepoId.clear(); }
                return {
                    op, args: b === undefined ? (a === undefined ? [] : [a]) : [a, b],
                    result: enc(result),
                    relocations: [...relocations],
                    events: [...events],
                };
            });
        });
    } finally {
        process.cwd = cwd;
    }
}

(async () => {
    const golden = {
        validTaskTypes: null,
        validators: await validators(),
        history: await history(),
        repoPaths: { posix: { cwd: POSIX_CWD, scripts: runScripts(false) }, win32: { cwd: WIN32_CWD, scripts: runScripts(true) } },
    };
    const typeError = golden.validators.typeFilter.find(c => c.error);
    golden.validTaskTypes = typeError.error.message.replace(/^.*Valid types: /, '').split(', ');
    fs.writeFileSync(path.join(__dirname, 'golden.json'), JSON.stringify(golden, null, 1) + '\n');
    console.log('wrote golden.json');
})().catch(error => { console.error(error); process.exit(1); });
