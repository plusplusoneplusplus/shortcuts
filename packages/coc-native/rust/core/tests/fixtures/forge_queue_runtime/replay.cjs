// Plays scenarios.json through forge's queue runtime: the RepoQueueRegistry
// (`registry` scenarios) and the QueueExecutor driving a TaskQueueManager
// (`executor` scenarios). Used by generate-golden.cjs against the pre-port
// forge build and by forge's test/queue/queue-runtime-parity.test.ts against
// the current one, so it reads only the public API (plus an optional
// `inspect(executor)` hook for the concurrency slots).
//
// Executor scenarios run on a virtual clock: setTimeout, setInterval and
// Date.now are replaced while a scenario plays, and `advance` runs the timers
// due in order, letting promise callbacks settle after each. Settling an
// execution (`resolve`, `fail`, `throw`) first moves the clock on until the
// executor has started it. The trace is the same on every host and every run.
//
// Registry scenarios name paths by the scenario input they resolve to
// (`@<input>`, the first input in the scenario that `path.resolve`s to the
// same path on this host), so the trace holds on POSIX and Windows alike.
'use strict';

const path = require('path');

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const REGISTRY_EVENTS = [
    'queueChange', 'taskAdded', 'taskRemoved', 'taskUpdated', 'taskStarted', 'taskCompleted',
    'taskFailed', 'taskCancelled', 'paused', 'resumed', 'drain-started', 'drain-cancelled',
    'repoAdded', 'repoRemoved', 'cleared',
];
const QUEUE_EVENTS = [
    'change', 'taskAdded', 'taskRemoved', 'taskUpdated', 'taskStarted', 'taskCompleted',
    'taskFailed', 'taskCancelled', 'paused', 'resumed', 'drain-started', 'drain-cancelled',
];

function scenarioPaths(scenario) {
    const paths = [];
    for (const step of scenario.steps) {
        for (const key of ['path', 'from', 'to']) {
            if (typeof step[key] === 'string' && !paths.includes(step[key])) paths.push(step[key]);
        }
    }
    return paths;
}

function runRegistryScenario(forge, scenario) {
    const { RepoQueueRegistry } = forge;
    const inputs = scenarioPaths(scenario);
    const labelPath = p => {
        const input = inputs.find(i => path.resolve(i) === p);
        return input === undefined ? `?${p}` : `@${input}`;
    };
    const queues = [];
    const labelQueue = q => {
        if (q === undefined) return null;
        let i = queues.indexOf(q);
        if (i < 0) { queues.push(q); i = queues.length - 1; }
        return `q${i + 1}`;
    };
    const generated = [];
    const sanitize = value => {
        if (typeof value === 'string' && /^\d{13}-[a-z0-9]+$/.test(value)) {
            if (!generated.includes(value)) generated.push(value);
            return `generated${generated.indexOf(value) + 1}`;
        }
        if (typeof value === 'string') return path.isAbsolute(value) ? labelPath(value) : value;
        if (value && typeof value === 'object') {
            if ('timestamp' in value && 'type' in value) return { change: value.type, taskId: sanitize(value.taskId) };
            if (value instanceof Error) return { error: value.message };
            if ('id' in value) return { id: value.id, status: value.status ?? null };
        }
        return value === undefined ? null : value;
    };
    const stats = s => s === undefined ? null : JSON.parse(JSON.stringify(s));

    const registry = new RepoQueueRegistry(scenario.options ?? {});
    const log = [];
    for (const name of REGISTRY_EVENTS) {
        registry.on(name, (...args) => log.push([name, ...args.map(sanitize)]));
    }
    const trace = [];
    for (const step of scenario.steps) {
        log.length = 0;
        let result;
        try {
            switch (step.op) {
                case 'get': result = labelQueue(registry.getQueueForRepo(step.path)); break;
                case 'has': result = registry.hasRepo(step.path); break;
                case 'relocate': registry.relocateRepo(step.from, step.to); result = 'ok'; break;
                case 'remove': result = registry.removeRepo(step.path); break;
                case 'repos': result = registry.getAllRepos().map(labelPath); break;
                case 'queues':
                    result = Array.from(registry.getAllQueues()).map(([p, q]) => [labelPath(p), labelQueue(q)]);
                    break;
                case 'stats': {
                    const s = registry.getStats();
                    const byRepo = {};
                    for (const [p, v] of Object.entries(s.byRepo)) byRepo[labelPath(p)] = stats(v);
                    result = { repoCount: s.repoCount, totals: s.totals, byRepo, keys: Object.keys(s.byRepo).map(labelPath) };
                    break;
                }
                case 'repoStats': result = stats(registry.getRepoStats(step.path)); break;
                case 'call': {
                    const q = queues[Number(step.queue.slice(1)) - 1];
                    result = sanitize(q[step.method](...(step.args ?? [])));
                    break;
                }
                case 'listeners': {
                    const q = queues[Number(step.queue.slice(1)) - 1];
                    result = QUEUE_EVENTS.map(e => q.listenerCount(e));
                    break;
                }
                case 'registryListeners': result = REGISTRY_EVENTS.map(e => registry.listenerCount(e)); break;
                case 'clear': registry.clear(); result = null; break;
                case 'dispose': registry.dispose(); result = null; break;
                default: throw new Error(`unknown registry op ${step.op}`);
            }
        } catch (error) {
            result = { error: error.message };
        }
        trace.push({ step, result: result === undefined ? null : result, events: log.slice() });
    }
    return trace;
}

// ---------------------------------------------------------------------------
// Executor
// ---------------------------------------------------------------------------

const EPOCH = 1_700_000_000_000;

function installClock() {
    const real = {
        setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout,
        setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval,
        now: Date.now, setImmediate: globalThis.setImmediate,
    };
    const clock = { now: EPOCH, seq: 0, timers: new Map() };
    const add = (fn, ms, args, repeat) => {
        const delay = Number(ms) >= 1 ? Number(ms) : 1;
        const id = ++clock.seq;
        clock.timers.set(id, { at: clock.now + delay, seq: id, fn, args, repeat: repeat ? delay : 0 });
        return id;
    };
    const clear = id => { clock.timers.delete(id); };
    globalThis.setTimeout = (fn, ms, ...args) => add(fn, ms, args, false);
    globalThis.setInterval = (fn, ms, ...args) => add(fn, ms, args, true);
    globalThis.clearTimeout = clear;
    globalThis.clearInterval = clear;
    Date.now = () => clock.now;
    const settle = async () => {
        for (let i = 0; i < 3; i++) await new Promise(r => real.setImmediate(r));
    };
    clock.settle = settle;
    clock.advance = async ms => {
        const target = clock.now + ms;
        for (;;) {
            await settle();
            let next;
            for (const t of clock.timers.values()) {
                if (t.at <= target && (!next || t.at < next.at || (t.at === next.at && t.seq < next.seq))) next = t;
            }
            if (!next) break;
            clock.now = next.at;
            if (next.repeat) {
                clock.timers.delete(next.seq);
                next.at += next.repeat;
                next.seq = ++clock.seq;
                clock.timers.set(next.seq, next);
            } else {
                clock.timers.delete(next.seq);
            }
            next.fn(...next.args);
        }
        clock.now = target;
        await settle();
    };
    clock.restore = () => {
        globalThis.setTimeout = real.setTimeout;
        globalThis.clearTimeout = real.clearTimeout;
        globalThis.setInterval = real.setInterval;
        globalThis.clearInterval = real.clearInterval;
        Date.now = real.now;
    };
    return clock;
}

const POLICIES = {
    notAsk: task => task.type !== 'ask',
    autopilot: task => task.type === 'autopilot',
};

const EXECUTOR_EVENTS = [
    'started', 'stopped', 'taskStarted', 'taskCompleted', 'taskFailed', 'taskRetry', 'taskCancelled',
    'pause-marker-reached', 'error', 'drain-start', 'drain-progress', 'drain-complete', 'drain-timeout',
    'startup-delay-start', 'startup-delay-end',
];
const MANAGER_EVENTS = [
    'change', 'taskAdded', 'taskRemoved', 'taskUpdated', 'taskStarted', 'taskCompleted', 'taskFailed',
    'taskCancelled', 'paused', 'resumed', 'autopilot-paused', 'autopilot-resumed', 'repo-paused',
    'repo-resumed', 'drain-started', 'drain-cancelled', 'pause-marker-removed',
];

function options(raw) {
    const out = { ...raw };
    if (typeof out.isExclusive === 'string') out.isExclusive = POLICIES[out.isExclusive];
    if (typeof out.getTaskRepoId === 'string') out.getTaskRepoId = t => t.repoId;
    return out;
}

/**
 * @param inspect optional `(executor) => value` added to every snapshot as
 *   `slots`: what the executor's concurrency slots hold.
 */
async function runExecutorScenario(forge, scenario, inspect) {
    const { TaskQueueManager, QueueExecutor, CancellationError } = forge;
    const clock = installClock();
    try {
        const markers = [];
        const sanitize = value => {
            if (value instanceof Error) return { error: value.message, name: value.name };
            if (value && typeof value === 'object') {
                if ('timestamp' in value && 'type' in value) {
                    return { change: value.type, id: value.taskId === undefined ? null : label(value.taskId) };
                }
                if (value.kind === 'pause-marker') return { marker: label(value.id), durationHours: value.durationHours ?? null, scope: value.scope ?? null };
                if ('id' in value && 'status' in value) {
                    return { id: value.id, status: value.status, retryCount: value.retryCount ?? null };
                }
                return JSON.parse(JSON.stringify(value, (k, v) => {
                    if (k === 'failedAt') return '<time>';
                    if (typeof v === 'number' && v >= EPOCH) return `t+${v - EPOCH}`;
                    return v;
                }));
            }
            if (typeof value === 'string') return label(value);
            return value === undefined ? null : value;
        };
        const known = new Set();
        const label = id => {
            if (typeof id !== 'string' || known.has(id)) return id;
            if (/^\d{13}-[a-z0-9]+$/.test(id)) {
                if (!markers.includes(id)) markers.push(id);
                return `marker${markers.indexOf(id) + 1}`;
            }
            return id;
        };
        const log = [];
        const record = (...entry) => log.push([clock.now - EPOCH, ...entry]);

        const manager = new TaskQueueManager(options(scenario.manager ?? {}));
        for (const name of MANAGER_EVENTS) {
            manager.on(name, (...args) => record(`m:${name}`, ...args.map(sanitize)));
        }
        const pending = new Map();
        const taskExecutor = {
            execute(task) {
                record('execute', task.id);
                return new Promise((resolve, reject) => pending.set(task.id, { resolve, reject }));
            },
        };
        if (!scenario.noCancel) taskExecutor.cancel = id => record('cancel', id);
        if (!scenario.noForget) taskExecutor.forgetCancelled = id => record('forget', id);

        let executor;
        const attach = () => {
            for (const name of EXECUTOR_EVENTS) {
                executor.on(name, (...args) => record(`x:${name}`, ...args.map(sanitize)));
            }
        };
        const create = () => {
            executor = new QueueExecutor(manager, taskExecutor, { ...options(scenario.executor ?? {}), autoStart: false });
            attach();
            if (scenario.executor?.autoStart !== false) executor.start();
        };
        const trace = [];
        const settled = {};
        const snapshot = () => {
            const s = manager.getStats();
            const tasks = {};
            for (const t of manager.getAll()) tasks[t.id] = [t.status, t.retryCount ?? null];
            const snap = {
                t: clock.now - EPOCH,
                running: executor ? executor.isRunning() : null,
                concurrency: executor
                    ? [executor.getMaxConcurrency() ?? null, executor.getSharedConcurrency() ?? null, executor.getExclusiveConcurrency() ?? null]
                    : null,
                cancelMarks: executor ? (scenario.ids ?? []).filter(id => executor.isTaskCancelled(id)) : null,
                stats: sanitize({
                    queued: s.queued, running: s.running, completed: s.completed, failed: s.failed,
                    cancelled: s.cancelled, isPaused: s.isPaused, pausedUntil: s.pausedUntil ?? null,
                    isAutopilotPaused: s.isAutopilotPaused, pausedRepos: s.pausedRepos,
                    pauseReason: s.pauseReason ?? null, isDraining: s.isDraining,
                }),
                tasks,
                queue: manager.getQueueItems().map(i => (i.kind === 'pause-marker' ? label(i.id) : i.id)),
                settled: { ...settled },
            };
            if (inspect && executor) snap.slots = inspect(executor);
            return snap;
        };
        // The pending execution of `id`, once the executor has started it:
        // the clock moves on in 10 ms steps until it has.
        const take = async id => {
            for (let i = 0; !pending.has(id); i++) {
                if (i >= 1000) throw new Error(`task ${id} never executed`);
                await clock.advance(10);
            }
            const execution = pending.get(id);
            pending.delete(id);
            return execution;
        };
        if (!scenario.lateCreate) create();
        for (const step of scenario.steps) {
            log.length = 0;
            let result = null;
            try {
                switch (step.op) {
                    case 'create': create(); break;
                    case 'enqueue':
                        result = manager.enqueue({ type: 'chat', priority: 'normal', payload: {}, ...step.task });
                        break;
                    case 'advance': await clock.advance(step.ms); break;
                    case 'resolve':
                        (await take(step.id)).resolve({ success: true, result: step.result, durationMs: 1 });
                        await clock.settle();
                        break;
                    case 'fail':
                        (await take(step.id)).resolve(step.message === undefined
                            ? { success: false, durationMs: 1 }
                            : { success: false, error: new Error(step.message), durationMs: 1 });
                        await clock.settle();
                        break;
                    case 'throw':
                        (await take(step.id)).reject(step.cancel ? new CancellationError() : new Error(step.message));
                        await clock.settle();
                        break;
                    case 'executor': {
                        const out = executor[step.method](...(step.args ?? []));
                        if (out && typeof out.then === 'function') {
                            const name = step.name ?? step.method;
                            settled[name] = 'pending';
                            out.then(v => { settled[name] = sanitize(v); record('settled', name, sanitize(v)); },
                                e => { settled[name] = { rejected: e.message }; record('settled', name, { rejected: e.message }); });
                            await clock.settle();
                        } else {
                            result = sanitize(out);
                        }
                        break;
                    }
                    case 'manager': result = sanitize(manager[step.method](...(step.args ?? []))); break;
                    default: throw new Error(`unknown executor op ${step.op}`);
                }
            } catch (error) {
                result = { error: error.message };
            }
            trace.push({ step, result, events: log.slice(), after: snapshot() });
        }
        if (executor) executor.dispose();
        await clock.settle();
        return trace;
    } finally {
        clock.restore();
    }
}

// ---------------------------------------------------------------------------
// Executor options and concurrency setters
// ---------------------------------------------------------------------------

/** Constructs an executor with each option set and plays the setters. */
function runOptionsCase(forge, testCase, inspect) {
    const { TaskQueueManager, QueueExecutor } = forge;
    const manager = new TaskQueueManager();
    const readout = executor => {
        const out = {
            max: executor.getMaxConcurrency() ?? null,
            shared: executor.getSharedConcurrency() ?? null,
            exclusive: executor.getExclusiveConcurrency() ?? null,
        };
        if (inspect) out.slots = inspect(executor);
        return out;
    };
    let executor;
    try {
        const opts = { ...testCase.options, autoStart: false };
        for (const key of testCase.explicitUndefined ?? []) opts[key] = undefined;
        executor = new QueueExecutor(manager, { execute: async () => ({ success: true, durationMs: 0 }) }, opts);
    } catch (error) {
        return { created: { error: error.message }, setters: [] };
    }
    const created = readout(executor);
    const setters = [];
    for (const [method, value] of testCase.setters ?? []) {
        try {
            executor[method](value);
            setters.push(readout(executor));
        } catch (error) {
            setters.push({ error: error.message });
        }
    }
    executor.dispose();
    return { created, setters };
}

module.exports = { runRegistryScenario, runExecutorScenario, runOptionsCase };
