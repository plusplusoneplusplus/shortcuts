/**
 * Queue persistence scenarios shared by `generate-golden.cjs` (run against
 * the pre-port TypeScript) and coc's `queue-persistence-golden.test.ts`
 * (run against the Rust port through coc's glue).
 *
 * `run(scenario, deps)` seeds an in-memory database, drives
 * `SqliteQueuePersistence` over a real `RepoQueueRegistry` behind a minimal
 * router, and returns a JSON-safe record: router calls, every queue's state
 * and the rows left in the database. Time is pinned to `NOW`; generated
 * task ids are renamed in order of appearance.
 */
'use strict';

const { EventEmitter } = require('events');
const path = require('path');

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

function task(id, extra = {}) {
    return { id, type: 'custom', priority: 'normal', status: 'queued', createdAt: NOW - 1000, payload: {}, config: {}, ...extra };
}

function chat(id, repoId, extra = {}) {
    return task(id, {
        type: 'chat',
        repoId,
        payload: { kind: 'chat', prompt: `Prompt ${id}`, workspaceId: repoId, ...(extra.payload ?? {}) },
        ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'payload')),
    });
}

function proc(id, workspaceId, status, metadata) {
    return { id, workspaceId, status, metadata };
}

const scenarios = [
    {
        name: 'restore pause states: active, expired, delays, gate, repo pause',
        seed: {
            repoPaths: [['ws-a', '/repo/a'], ['ws-b', '/repo/b'], ['ws-c', '/repo/c'], ['ws-d', '/repo/d']],
            repoStates: [
                { repoId: 'ws-a', isPaused: true, pauseReason: { taskId: 't1', displayName: 'Failed task', failedAt: '2026-01-01T00:00:00.000Z' } },
                { repoId: 'ws-b', control: { queuePaused: true, queuePausedUntil: NOW + HOUR, autopilotPaused: true, autopilotPausedUntil: NOW - HOUR, taskDelayMinutes: 5 } },
                { repoId: 'ws-c', control: { queuePaused: true, queuePausedUntil: NOW - 1, autopilotPaused: false, autopilotTaskDelayMinutes: 30 } },
                { repoId: 'ws-d', control: { queuePaused: true, autopilotPaused: true } },
                { repoId: 'ws-orphan', control: { queuePaused: true, queuePausedUntil: NOW - HOUR, autopilotPaused: false } },
                { repoId: 'ws-a2', isPaused: false },
            ],
        },
        restore: true,
    },
    {
        name: 'restore gate',
        seed: {
            repoPaths: [['ws-g', '/repo/g']],
            repoStates: [{ repoId: 'ws-g', gate: { chainId: 'chain-1', implementTaskId: 'impl-1', activatedAt: NOW - 5000, submissionStatus: 'pending' } }],
        },
        restore: true,
    },
    {
        name: 'restore queued items, markers, compaction and unmapped repos',
        seed: {
            repoPaths: [['ws-a', '/repo/a'], ['ws-b', '/repo/b']],
            processes: [
                proc('proc-compact', 'ws-a', 'completed', { type: 'chat', note: 'keep' }),
                proc('proc-other-ws', 'ws-b', 'completed', { type: 'chat' }),
            ],
            items: [
                { item: task('q1', { repoId: 'ws-a', displayName: 'First' }), position: 0 },
                { item: { kind: 'pause-marker', id: 'marker-1', createdAt: NOW - 500, durationHours: 2, scope: 'autopilot' }, repoId: 'ws-a', position: 1 },
                { item: task('q2', { repoId: 'ws-a', processId: 'proc-compact', payload: { kind: 'compact', customInstructions: 'Keep the plan' } }), position: 2 },
                { item: task('q3', { repoId: 'ws-b', processId: 'proc-other-ws', payload: { kind: 'compact' } }), position: 0 },
                { item: task('q4', { repoId: 'ws-b', payload: { kind: 'chat', prompt: 'x', context: { autoProviderRouting: { requested: true, provider: 'claude', junk: 1, warnings: ['w', 2] }, other: 1 } } }), position: 1 },
                { item: task('q5', { repoId: 'ws-missing' }), position: 0 },
                { item: task('q6', { repoId: 'ws-missing', frozen: true }), position: 1 },
            ],
        },
        restore: true,
    },
    ...['fail', 'requeue', 'requeue-if-retriable', undefined].map(policy => ({
        name: `restore running tasks under ${policy ?? 'default'} policy`,
        policy,
        seed: {
            repoPaths: [['ws-a', '/repo/a']],
            items: [
                { item: task('r1', { repoId: 'ws-a', status: 'running', startedAt: NOW - 100 }) },
                { item: task('r2', { repoId: 'ws-a', status: 'running', retryCount: 1, config: { retryAttempts: 3 } }) },
                { item: task('r3', { repoId: 'ws-a', status: 'running', retryCount: 3, config: { retryAttempts: 3 } }) },
                { item: task('r4', { repoId: 'ws-missing', status: 'running' }) },
                { item: chat('r5', 'ws-a', { status: 'running', payload: { processId: 'proc-existing' }, processId: 'proc-existing' }) },
            ],
        },
        restore: true,
    })),
    {
        name: 'restore interrupted compaction',
        seed: {
            repoPaths: [['ws-a', '/repo/a']],
            processes: [
                proc('proc-c', 'ws-a', 'running', { type: 'chat', compaction: { state: 'running', taskId: 'c1', priorStatus: 'failed' } }),
                proc('proc-d', 'ws-a', 'running', { type: 'chat', compaction: { state: 'running', taskId: 'other' } }),
            ],
            items: [
                { item: task('c1', { repoId: 'ws-a', status: 'running', processId: 'proc-c', payload: { kind: 'compact' } }) },
                { item: task('c2', { repoId: 'ws-a', status: 'running', processId: 'proc-d', payload: { kind: 'compact' } }) },
            ],
        },
        restore: true,
    },
    {
        name: 'restore never-started and admitted chats',
        policy: 'fail',
        retained: { 'ws-a': ['ch3'] },
        seed: {
            repoPaths: [['ws-a', '/repo/a']],
            processes: [
                proc('queue_ch2', 'ws-a', 'running', { type: 'chat', queueTaskId: 'ch2' }),
                proc('queue_ch4', 'ws-a', 'cancelled', { type: 'chat', queueTaskId: 'ch4' }),
            ],
            turns: [{ processId: 'queue_ch2', turnIndex: 0, role: 'assistant' }, { processId: 'queue_ch2', turnIndex: 3, role: 'user' }],
            items: [
                { item: chat('ch1', 'ws-a', { status: 'running' }) },
                { item: chat('ch3', 'ws-a', { status: 'running' }) },
            ],
        },
        restore: true,
    },
    {
        name: 'restore requeued admitted chat resumes from its first user turn',
        policy: 'requeue',
        seed: {
            repoPaths: [['ws-a', '/repo/a']],
            processes: [
                proc('queue_ch2', 'ws-a', 'running', { type: 'chat', queueTaskId: 'ch2' }),
                proc('queue_ch4', 'ws-a', 'cancelling', { type: 'chat', queueTaskId: 'ch4' }),
            ],
            turns: [{ processId: 'queue_ch2', turnIndex: 0, role: 'assistant' }, { processId: 'queue_ch2', turnIndex: 3, role: 'user' }, { processId: 'queue_ch2', turnIndex: 5, role: 'user' }],
            items: [
                { item: chat('ch2', 'ws-a', { status: 'running', processId: 'queue_ch2' }) },
                { item: chat('ch4', 'ws-a', { status: 'running' }) },
            ],
        },
        restore: true,
    },
    ...[
        ['process identity', chat('bad1', 'ws-a', { status: 'running', processId: 'queue_other' }), []],
        ['workspace identity', chat('bad2', 'ws-a', { status: 'running' }), [proc('queue_bad2', 'ws-b', 'running', { type: 'chat', queueTaskId: 'bad2' })]],
        ['admission identity', chat('bad3', 'ws-a', { status: 'running' }), [proc('queue_bad3', 'ws-a', 'running', { type: 'chat', queueTaskId: 'other' })]],
        ['origin turn', chat('bad4', 'ws-a', { status: 'running' }), [proc('queue_bad4', 'ws-a', 'running', { type: 'chat', queueTaskId: 'bad4' })]],
    ].map(([what, item, processes]) => ({
        name: `restore refuses a chat with a mismatched ${what}`,
        policy: 'requeue',
        seed: { repoPaths: [['ws-a', '/repo/a']], processes, items: [{ item }] },
        restore: true,
    })),
    {
        name: 'restore keeps retained terminal rows and cleans the rest',
        policy: 'fail',
        retained: { 'ws-a': ['t2', 'r1'], 'ws-b': 'throw' },
        seed: {
            repoPaths: [['ws-a', '/repo/a']],
            items: [
                { item: task('t1', { repoId: 'ws-a', status: 'completed', completedAt: NOW - 10 }) },
                { item: task('t2', { repoId: 'ws-a', status: 'failed', error: 'boom' }) },
                { item: task('t3', { repoId: 'ws-b', status: 'cancelled' }) },
                { item: task('t4', { status: 'completed' }) },
                { item: task('r1', { repoId: 'ws-a', status: 'running' }) },
            ],
        },
        restore: true,
    },
    {
        name: 'restore without a retention policy cleans every terminal row',
        seed: {
            repoPaths: [],
            items: [
                { item: task('t1', { repoId: 'ws-a', status: 'completed' }) },
                { item: task('t2', { status: 'failed' }) },
            ],
        },
        restore: true,
    },
    {
        name: 'change events: tasks, markers, reorder, freeze, admit, cancel, clear',
        ops: [
            ['register', 'ws-a', '/repo/a'],
            ['enqueue', '/repo/a', { id: 'e1', type: 'custom', priority: 'normal', payload: { a: 1 }, config: {}, repoId: 'ws-a' }],
            ['enqueue', '/repo/a', { id: 'e2', type: 'custom', priority: 'low', payload: { b: 2 }, config: {} }],
            ['enqueue', '/repo/a', { id: 'e3', type: 'chat', priority: 'high', payload: { kind: 'chat', prompt: 'hi' }, config: {}, repoId: 'ws-a' }],
            ['marker', '/repo/a', 0, 1, 'all'],
            ['moveToTop', '/repo/a', 'e2'],
            ['freeze', '/repo/a', 'e1'],
            ['admit', '/repo/a', 'e3'],
            ['update', '/repo/a', 'e3', { displayName: 'Renamed' }],
            ['cancel', '/repo/a', 'e2'],
            ['removeMarkers', '/repo/a'],
            ['snapshot'],
            ['enqueue', '/repo/b', { id: 'f1', type: 'custom', priority: 'normal', payload: {}, config: {} }],
            ['clear', '/repo/a'],
        ],
    },
    {
        name: 'change events: pause controls and repo state',
        ops: [
            ['register', 'ws-a', '/repo/a'],
            ['enqueue', '/repo/a', { id: 'p1', type: 'custom', priority: 'normal', payload: {}, config: {}, repoId: 'ws-a' }],
            ['pause', '/repo/a', NOW + HOUR],
            ['pauseAutopilot', '/repo/a'],
            ['taskDelay', '/repo/a', 'all', 10],
            ['taskDelay', '/repo/a', 'autopilot', 15],
            ['skipDelay', '/repo/a', 'all'],
            ['snapshot'],
            ['resume', '/repo/a'],
            ['pauseRepo', '/repo/a', 'ws-a', { taskId: 'p1', displayName: 'Failed', failedAt: '2026-01-01T00:00:00.000Z' }],
            ['snapshot'],
            ['resumeRepo', '/repo/a', 'ws-a'],
            ['resumeAutopilot', '/repo/a'],
            ['register', 'ws-a', '/repo/a-moved'],
        ],
    },
    {
        name: 'change events then restart round-trip',
        ops: [
            ['register', 'ws-a', '/repo/a'],
            ['enqueue', '/repo/a', { id: 'z1', type: 'custom', priority: 'normal', payload: { n: 1 }, config: {}, repoId: 'ws-a' }],
            ['enqueue', '/repo/a', { id: 'z2', type: 'custom', priority: 'normal', payload: { n: 2 }, config: {}, repoId: 'ws-a' }],
            ['marker', '/repo/a', 0, undefined, undefined],
            ['pause', '/repo/a', undefined],
            ['restart'],
        ],
    },
];

const POLICY_NAMES = { fail: 'fail', requeue: 'requeue', 'requeue-if-retriable': 'requeue-if-retriable' };

class FakeRouter extends EventEmitter {
    constructor(registry, calls) {
        super();
        this.registry = registry;
        this.calls = calls;
        this.pathToRepoId = new Map();
        this.repoIdToPath = new Map();
        registry.on('queueChange', (repoPath, event) => {
            this.emit('queueChange', { repoPath, repoId: this.pathToRepoId.get(path.resolve(repoPath)) ?? repoPath, ...event });
        });
    }
    registerRepoId(repoId, rootPath) {
        this.calls.push(['registerRepoId', repoId, rootPath]);
        const previous = this.repoIdToPath.get(repoId);
        this.repoIdToPath.set(repoId, rootPath);
        // Keyed like MultiRepoQueueRouter: by the resolved path, which is what the
        // registry reports (on Windows '/repo/a' resolves to '<drive>:\\repo\\a').
        this.pathToRepoId.set(path.resolve(rootPath), repoId);
        if (previous && previous !== rootPath) {
            this.registry.relocateRepo(previous, rootPath);
            this.emit('repoPathChanged', repoId, rootPath);
        }
    }
    getOrCreateBridge(rootPath) {
        this.calls.push(['getOrCreateBridge', rootPath]);
        this.registry.getQueueForRepo(rootPath);
    }
}

function seed(db, forge, s) {
    const store = new forge.SqliteQueueStore(db);
    db.exec('CREATE TABLE IF NOT EXISTS queue_repo_paths (repo_id TEXT PRIMARY KEY, root_path TEXT NOT NULL)');
    for (const [repoId, rootPath] of s.repoPaths ?? []) {
        db.prepare('INSERT INTO queue_repo_paths (repo_id, root_path) VALUES (?, ?)').run(repoId, rootPath);
    }
    for (const state of s.repoStates ?? []) {
        if (state.isPaused !== undefined) store.setQueueRepoState(state.repoId, state.isPaused, state.pauseReason);
        if (state.control) {
            store.setQueueControlState(state.repoId, { queuePaused: false, autopilotPaused: false, ...state.control });
        }
        if (state.gate) store.setRepoGateState(state.repoId, state.gate);
    }
    for (const p of s.processes ?? []) {
        db.prepare('INSERT INTO processes (id, workspace_id, type, status, start_time, metadata) VALUES (?, ?, ?, ?, ?, ?)')
            .run(p.id, p.workspaceId, 'chat', p.status, new Date(NOW - 5000).toISOString(), JSON.stringify(p.metadata));
    }
    for (const t of s.turns ?? []) {
        db.prepare('INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp) VALUES (?, ?, ?, ?, ?)')
            .run(t.processId, t.turnIndex, t.role, 'x', new Date(NOW - 4000).toISOString());
    }
    for (const { item, repoId, position } of s.items ?? []) {
        if (item.kind === 'pause-marker') store.upsertQueueItem(item, repoId, position);
        else store.upsertQueueTask(item, position);
    }
}

function dumpQueues(registry) {
    const out = [];
    for (const [rootPath, mgr] of registry.getAllQueues()) {
        const stats = mgr.getStats();
        out.push({
            rootPath,
            items: mgr.getQueueItems().map(item => ({ ...item })),
            running: mgr.getRunning().map(t => t.id),
            history: mgr.getHistory().map(t => ({ id: t.id, status: t.status })),
            stats: {
                isPaused: stats.isPaused, pausedUntil: stats.pausedUntil,
                isAutopilotPaused: stats.isAutopilotPaused, autopilotPausedUntil: stats.autopilotPausedUntil,
                taskDelayMinutes: stats.taskDelayMinutes, autopilotTaskDelayMinutes: stats.autopilotTaskDelayMinutes,
                pausedRepos: stats.pausedRepos,
            },
            gates: [...mgr.getRepoGates()].map(([repoId, gate]) => ({ repoId, gate })),
            pauseReasons: (stats.pausedRepos ?? []).map(repoId => ({ repoId, reason: mgr.getPauseReason(repoId) })),
        });
    }
    return out;
}

function dumpDb(db) {
    const rows = sql => db.prepare(sql).all();
    return {
        queueTasks: rows('SELECT * FROM queue_tasks ORDER BY id'),
        repoState: rows('SELECT * FROM queue_repo_state ORDER BY repo_id'),
        repoPaths: rows('SELECT * FROM queue_repo_paths ORDER BY repo_id'),
        processes: rows('SELECT id, workspace_id, status, metadata FROM processes ORDER BY id'),
    };
}

/**
 * Rename generated task ids (`<ms>-<rand>`) in order of appearance, then sort
 * the database's task rows by the new names: their random ids sort differently
 * on every run. Windows spellings of `/repo/…` go back to the recorded ones.
 */
function normalize(value) {
    const ids = new Map();
    const text = JSON.stringify(value, (key, v) => (v === undefined ? '$undefined' : v));
    const renamed = text.replace(/\d{13}-[a-z0-9]{1,9}/g, id => {
        if (!ids.has(id)) ids.set(id, `<generated-${ids.size + 1}>`);
        return ids.get(id);
    });
    const record = JSON.parse(renamed.replace(/[A-Za-z]:\\\\repo\\\\/g, '/repo/'));
    record.db?.queueTasks.sort((a, b) => (a.id < b.id ? -1 : 1));
    return record;
}

/** This computer's spelling of the scenario's `/repo/…` roots: Windows adds a drive. */
function withNativePaths(value) {
    if (typeof value === 'string') return value.startsWith('/repo/') ? path.resolve(value) : value;
    if (Array.isArray(value)) return value.map(withNativePaths);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, withNativePaths(v)]));
}

function withPinnedClock(fn) {
    const RealDate = Date;
    class PinnedDate extends RealDate {
        constructor(...args) {
            super(...(args.length ? args : [NOW]));
        }
        static now() { return NOW; }
    }
    global.Date = PinnedDate;
    try {
        return fn();
    } finally {
        global.Date = RealDate;
    }
}

function quiet(fn) {
    const write = process.stderr.write;
    const error = console.error;
    const logs = [];
    process.stderr.write = chunk => { logs.push(String(chunk).trimEnd()); return true; };
    console.error = (...args) => { logs.push(args.map(String).join(' ')); };
    try {
        return { value: fn(), logs };
    } finally {
        process.stderr.write = write;
        console.error = error;
    }
}

/**
 * deps: { NativeDatabase, forge, SqliteQueuePersistence }
 */
function run(recorded, deps) {
    const scenario = withNativePaths(recorded);
    return withPinnedClock(() => {
        const { NativeDatabase, forge, SqliteQueuePersistence } = deps;
        const db = new NativeDatabase(':memory:');
        forge.initializeDatabase(db);
        const calls = [];
        const steps = [];
        let registry = new forge.RepoQueueRegistry({ maxQueueSize: 0, keepHistory: true, maxHistorySize: 100 });
        let router = new FakeRouter(registry, calls);
        const retainedCalls = [];
        const options = {};
        if (scenario.policy) options.restartPolicy = POLICY_NAMES[scenario.policy];
        if (scenario.retained) {
            options.getRetainedTerminalTaskIds = workspaceId => {
                retainedCalls.push(workspaceId);
                const ids = scenario.retained[workspaceId];
                if (ids === 'throw') throw new Error('ledger unreadable');
                return new Set(ids ?? []);
            };
        }
        let persistence;
        const { logs } = quiet(() => {
            seed(db, forge, scenario.seed ?? {});
            persistence = new SqliteQueuePersistence(router, db, options);
            if (scenario.restore) {
                try {
                    persistence.restore();
                    steps.push({ restore: 'ok' });
                } catch (error) {
                    steps.push({ restore: 'error', message: error.message });
                }
            }
            for (const op of scenario.ops ?? []) {
                const [name, root, ...args] = op;
                const mgr = () => registry.getQueueForRepo(root);
                switch (name) {
                    case 'register': router.registerRepoId(root, args[0]); break;
                    case 'enqueue': mgr().enqueue(args[0]); break;
                    case 'marker': mgr().insertPauseMarker(args[0], args[1], args[2]); break;
                    case 'moveToTop': mgr().moveToTop(args[0]); break;
                    case 'freeze': mgr().freezeTask(args[0]); break;
                    case 'admit': mgr().admitTask(args[0]); break;
                    case 'update': mgr().updateTask(args[0], args[1]); break;
                    case 'cancel': mgr().cancelTask(args[0]); break;
                    case 'removeMarkers':
                        for (const item of mgr().getQueueItems()) if (item.kind === 'pause-marker') mgr().removePauseMarker(item.id);
                        break;
                    case 'clear': mgr().clear(); break;
                    case 'pause': mgr().pause(args[0]); break;
                    case 'resume': mgr().resume(); break;
                    case 'pauseAutopilot': mgr().pauseAutopilot(args[0]); break;
                    case 'resumeAutopilot': mgr().resumeAutopilot(); break;
                    case 'taskDelay': mgr().setTaskDelayMinutes(args[0], args[1]); break;
                    case 'skipDelay': mgr().skipTaskDelay(args[0]); break;
                    case 'pauseRepo': mgr().pauseRepo(args[0], args[1]); break;
                    case 'resumeRepo': mgr().resumeRepo(args[0]); break;
                    case 'snapshot': steps.push({ db: dumpDb(db) }); break;
                    case 'restart': {
                        persistence.dispose();
                        registry.dispose();
                        registry = new forge.RepoQueueRegistry({ maxQueueSize: 0, keepHistory: true, maxHistorySize: 100 });
                        router = new FakeRouter(registry, calls);
                        persistence = new SqliteQueuePersistence(router, db, options);
                        persistence.restore();
                        break;
                    }
                    default: throw new Error(`unknown op ${name}`);
                }
            }
        });
        const result = normalize({
            calls,
            // The port asks the ledger once per task where the TypeScript
            // could ask twice: compare which workspaces were asked and
            // which lines were logged, not how often.
            retainedCalls: [...new Set(retainedCalls)].sort(),
            steps,
            logs: [...new Set(logs)],
            queues: dumpQueues(registry),
            db: dumpDb(db),
        });
        persistence.dispose();
        registry.dispose();
        db.close();
        return result;
    });
}

module.exports = { scenarios, run, NOW };
