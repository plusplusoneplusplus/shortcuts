// Generates golden.json from forge's TaskQueueManager as it was before its
// queue order and running set moved to Rust (`queue_state`'s `QueueOrder`):
//   node generate-golden.cjs golden.json path/to/pre-port/task-queue-manager.js
// The pre-port build is forge's `dist/queue/task-queue-manager.js` at the
// commit before the port (1d81c8b3).
//
// The golden keeps:
// - `scenarios[].trace`: what the manager did and the order `TaskQueueState`
//   must hold after every step (`replay.cjs`), replayed end to end by forge's
//   `test/queue/task-queue-order-parity.test.ts` against the new manager;
// - `decisions`: every scheduling decision the old manager made while
//   playing these scenarios and those of `queue_scheduler`, `queue_state` and
//   `queue_gates`, as the order it would have stored (each item's fields and
//   status, the running tasks, the reachable history statuses), the
//   scheduling state and gates, the arguments and the answer the old code
//   reached over its per-call projection. The old manager looked a
//   predecessor's status up on every call; the stored order derives it.
//   `core/tests/queue_order.rs` replays them against the core and
//   `test/queue-order-boundary.test.ts` through the wrapper.
'use strict';

const fs = require('fs');
const path = require('path');
const { runScenario, project, orderState } = require('./replay.cjs');
const { isMarker } = require('../queue_scheduler/replay.cjs');

const [, , outFile = path.join(__dirname, 'golden.json'), managerPath] = process.argv;
if (!managerPath) {
    console.error('usage: node generate-golden.cjs golden.json path/to/pre-port/task-queue-manager.js');
    process.exit(2);
}
const { TaskQueueManager } = require(path.resolve(managerPath));
const read = name => JSON.parse(fs.readFileSync(path.join(__dirname, name), 'utf8'));
const scenarios = read('scenarios.json');
const others = [
    ['queue_scheduler', require('../queue_scheduler/replay.cjs').runScenario],
    ['queue_state', require('../queue_state/replay.cjs').runScenario],
    ['queue_gates', require('../queue_gates/replay.cjs').runScenario],
];

/** Defined values only, as JSON keeps them. */
const plain = value => JSON.parse(JSON.stringify(value, (_k, v) => (v === null ? undefined : v)));

const order = m => orderState(m, m.queue, [...m.running.values()], m.history);
const context = m => ({
    state: plain(m.state.snapshot()),
    gates: [...m.state.repoGates()].map(([repoId, gate]) => [repoId, gate.chainId, gate.implementTaskId]),
});

const decisions = { insert: [], pick: [], admission: [], gate: [], sweep: [], delay: [], skip: [] };
const seen = new Set();
function record(kind, value) {
    const key = kind + JSON.stringify(value);
    if (seen.has(key)) return;
    seen.add(key);
    decisions[kind].push(value);
}

function instrument(m) {
    const proto = Object.getPrototypeOf(m);
    const state = m.state;
    const wrapState = (name, describe) => {
        const original = state[name].bind(state);
        state[name] = (...args) => {
            const before = { order: order(m), ...context(m) };
            const result = original(...args);
            describe(before, args, result);
            return result;
        };
    };
    wrapState('pickNext', (before, [, mode, now], index) =>
        record('pick', { ...before, mode, now, index: index ?? null }));
    wrapState('sweep', (before, [, now], result) =>
        record('sweep', { ...before, now, result: plain(result) }));
    wrapState('taskDelayUntil', (before, [scope, , now], result) =>
        record('delay', { ...before, scope, now, result: result ?? null }));
    wrapState('skipTaskDelay', (before, [scope, , now], result) =>
        record('skip', { ...before, scope, now, result, after: plain(state.snapshot()) }));

    let inserting = 0;
    m.insertTask = function (task) {
        const before = order(this);
        const projected = project(this, task);
        inserting++;
        try {
            proto.insertTask.call(this, task);
        } finally {
            inserting--;
        }
        record('insert', { order: before, route: true, task: projected, index: this.queue.indexOf(task) });
    };
    m.insertByPriority = function (task) {
        if (inserting) return proto.insertByPriority.call(this, task);
        const before = order(this);
        const projected = project(this, task);
        proto.insertByPriority.call(this, task);
        record('insert', { order: before, route: false, task: projected, index: this.queue.indexOf(task) });
    };

    // The plan reads the queue after enqueue's sweep, which changes only
    // freezes; the dependency links it writes show what it decided.
    m.enqueue = function (input, options) {
        const before = order(this);
        const items = [...this.queue];
        const previous = items.map(item => (isMarker(item) || !item.config ? undefined : item.config.processPredecessorId));
        const hasKey = !!input.config && 'processPredecessorId' in input.config;
        const id = proto.enqueue.call(this, input, options);
        const task = this.getTask(id);
        if (task && task.processId) {
            const beforeQueued = !!(options && options.beforeQueuedProcessTasks);
            const heads = [];
            items.forEach((item, i) => {
                if (!isMarker(item) && item.config && item.config.processPredecessorId === id && previous[i] !== id) heads.push(i);
            });
            const setPredecessor = beforeQueued || (!hasKey && 'processPredecessorId' in task.config);
            const result = { setPredecessor, heads };
            if (setPredecessor && task.config.processPredecessorId !== undefined) {
                result.predecessorId = task.config.processPredecessorId;
            }
            record('admission', {
                order: before, processId: task.processId, hasPredecessorKey: hasKey, beforeQueued, result,
            });
        }
        return id;
    };

    m.releaseRepoGate = function (repoId, chainId) {
        const active = this.state.repoGate(repoId);
        const before = order(this);
        const items = [...this.queue];
        let promoted;
        this.activateGateFromTask = function (task) {
            promoted = task;
            return proto.activateGateFromTask.call(this, task);
        };
        try {
            const released = proto.releaseRepoGate.call(this, repoId, chainId);
            if (released) {
                record('gate', {
                    order: before, repoId, releasedChain: active.chainId,
                    index: promoted === undefined ? null : items.indexOf(promoted),
                });
            }
            return released;
        } finally {
            delete this.activateGateFromTask;
        }
    };
}

const golden = {
    scenarios: scenarios.map(scenario => ({
        name: scenario.name,
        trace: runScenario(TaskQueueManager, scenario, instrument),
    })),
    decisions,
};
for (const [dir, run] of others) {
    for (const scenario of read(`../${dir}/scenarios.json`)) run(TaskQueueManager, scenario, instrument);
}
fs.writeFileSync(outFile, JSON.stringify(golden, null, 1) + '\n');
const counts = Object.entries(decisions).map(([k, v]) => `${k}=${v.length}`).join(' ');
console.log(`wrote ${outFile}: ${golden.scenarios.length} scenarios, decisions ${counts}`);
