// Generates golden.json from forge's TaskQueueManager as it was before its
// task bookkeeping moved to Rust (`queue_state`'s transitions, cancel
// relinking, stats and admission rollback):
//   node generate-golden.cjs golden.json path/to/pre-port/task-queue-manager.js
// The pre-port build is forge's `dist/queue/task-queue-manager.js` at the
// commit before the port (25b52a9a).
//
// The golden keeps:
// - `scenarios[].trace`: what the manager did (results, events in order,
//   queue, running set, history) and the order, stats and task counts after
//   every step (`replay.cjs`), replayed end to end by forge's
//   `test/queue/task-queue-taskstore-parity.test.ts`;
// - `transitions`: every move of a task between the queue, the running set
//   and the history (start, finish, retry, requeue, return, re-activate) as
//   the native state before and after, with the task's process and
//   exclusivity at the call;
// - `relinks`: every cancellation of a queued task, as the queue before,
//   the task's predecessor and the successors the old code relinked;
// - `stats`: every `getStats()` answer, with the native state it read;
// - `rollbacks`: every failed admission, as the native state before, the
//   admitted entry and the state after the rollback.
// `core/tests/queue_taskstore.rs` and `test/queue-taskstore-boundary.test.ts`
// replay the last four.
'use strict';

const fs = require('fs');
const path = require('path');
const { runScenario } = require('./replay.cjs');

const [, , outFile = path.join(__dirname, 'golden.json'), managerPath] = process.argv;
if (!managerPath) {
    console.error('usage: node generate-golden.cjs golden.json path/to/pre-port/task-queue-manager.js');
    process.exit(2);
}
const { TaskQueueManager } = require(path.resolve(managerPath));
const read = name => JSON.parse(fs.readFileSync(path.join(__dirname, name), 'utf8'));
const scenarios = read('scenarios.json');
const others = ['queue_scheduler', 'queue_state', 'queue_gates', 'queue_order', 'queue_history']
    .map(dir => [dir, require(`../${dir}/replay.cjs`).runScenario]);

/** Defined values only, as JSON keeps them. */
const plain = value => JSON.parse(JSON.stringify(value, (_k, v) => (v === null ? undefined : v)));

/** An order item's fields and status. */
function item({ status, entry }) {
    return { ...plain(entry), status: status ?? null };
}

/** The native state, without keys. */
function dump(m) {
    const s = m.state;
    return {
        state: plain(s.snapshot()),
        queue: s.queuedItems().map(item),
        running: s.runningItems().map(item),
        history: s.historyItems().map(({ id, status }) => ({ id, status: status ?? null })),
        gates: [...s.repoGates()].map(([repoId, gate]) => [repoId, gate.chainId, gate.implementTaskId]),
        reasons: [...s.pauseReasons()].map(([repoId, reason]) => [repoId, JSON.stringify(reason)]),
        limits: { keep: !!m.options.keepHistory, maxSize: Number(m.options.maxHistorySize) },
    };
}

const golden = { scenarios: [], transitions: [], relinks: [], stats: [], rollbacks: [] };
const seen = new Set();
function record(kind, value) {
    const key = kind + JSON.stringify(value);
    if (seen.has(key)) return;
    seen.add(key);
    golden[kind].push(value);
}

/** The task's process and exclusivity, as the manager reads them at the call. */
function taskFacts(m, task) {
    return {
        id: task.id,
        processId: task.processId || null,
        exclusive: m.isExclusiveFn ? !!m.isExclusiveFn(task) : false,
    };
}

function instrument(m) {
    const proto = Object.getPrototypeOf(m);
    const queued = id => m.state.findQueued(id, 'task') !== undefined;
    const inHistory = id => m.state.findHistory(id) !== undefined;

    const transitions = ['markStarted', 'markCompleted', 'markFailed', 'forceFailTask', 'forceFailRunning',
        'markRetry', 'requeueFromHistory', 'returnToHistory', 'reActivate', 'cancelTask'];
    for (const name of transitions) {
        m[name] = function (...args) {
            const id = args[0];
            const where = name === 'forceFailRunning' ? 'running'
                : queued(id) ? 'queue' : this.running.has(id) ? 'running' : inHistory(id) ? 'history' : 'none';
            const before = dump(this);
            const tasks = name === 'forceFailRunning'
                ? [...this.running.values()].map(t => taskFacts(this, t))
                : this.getTask(id) ? [taskFacts(this, this.getTask(id))] : [];
            const relinked = [];
            const listener = event => { if (event.type === 'updated' && event.taskId !== id) relinked.push(event.taskId); };
            const relink = name === 'cancelTask' && where === 'queue';
            if (relink) this.on('change', listener);
            const now = Date.now();
            let result;
            try {
                result = proto[name].apply(this, args);
            } finally {
                if (relink) this.off('change', listener);
            }
            const after = dump(this);
            if (relink) {
                const task = before.queue.find(e => !e.marker && e.id === id);
                record('relinks', { queue: before.queue, id, predecessorId: task.predecessorId ?? null, relinked, after: after.queue });
            }
            record('transitions', {
                op: name, args: plain(args.map(a => (a instanceof Error ? a.message : a))), where, now, tasks,
                result: result === undefined ? null : typeof result === 'object' ? true : result, before, after,
            });
            return result;
        };
    }

    m.getStats = function () {
        const now = Date.now();
        const stats = proto.getStats.call(this);
        record('stats', { now, state: dump(this), stats: plain(stats) });
        return stats;
    };

    let admitted;
    m.insertTask = function (task) {
        proto.insertTask.call(this, task);
        admitted = { ...plain(this.project(task)), status: 'queued' };
    };
    m.enqueue = function (...args) {
        const before = dump(this);
        admitted = undefined;
        try {
            return proto.enqueue.apply(this, args);
        } catch (error) {
            if (admitted) {
                record('rollbacks', { before, entry: admitted, error: error.message, after: dump(this) });
            }
            throw error;
        }
    };
}

golden.scenarios = scenarios.map(scenario => ({
    name: scenario.name,
    trace: runScenario(TaskQueueManager, scenario, instrument),
}));
for (const [dir, run] of others) {
    for (const scenario of read(`../${dir}/scenarios.json`)) run(TaskQueueManager, scenario, instrument);
}
fs.writeFileSync(outFile, JSON.stringify(golden, null, 1) + '\n');
console.log(`wrote ${outFile}: ${golden.scenarios.length} scenarios, transitions=${golden.transitions.length} ` +
    `relinks=${golden.relinks.length} stats=${golden.stats.length} rollbacks=${golden.rollbacks.length}`);
