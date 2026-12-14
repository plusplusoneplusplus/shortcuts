// Generates golden.json from forge's TaskQueueManager as it was before its
// history bookkeeping and pause reasons moved to Rust (`queue_state`'s
// `QueueHistory` and pause reasons):
//   node generate-golden.cjs golden.json path/to/pre-port/task-queue-manager.js
// The pre-port build is forge's `dist/queue/task-queue-manager.js` at the
// commit before the port (92c8a693).
//
// The golden keeps:
// - `scenarios[].trace`: what the manager did and the history, reachable
//   statuses, stats and pause reasons after every step (`replay.cjs`),
//   replayed end to end by forge's `test/queue/task-queue-history-parity.test.ts`;
// - `history`: every change the old manager made to its history array, as
//   the entries (id and status, newest first) before and after, the
//   operation (`add` with the manager's `keepHistory`/`maxHistorySize`,
//   `remove` or `sync` of the newest entry with an id, `clear`) and the
//   reachable statuses and status counts after it;
// - `reasons`: every repository pause, resume and reset, as the paused
//   repositories and pause reasons (JSON, in `Map` order) before and after.
// `core/tests/queue_history.rs` and `test/queue-history-boundary.test.ts`
// replay the last two.
'use strict';

const fs = require('fs');
const path = require('path');
const { runScenario, historyEntry } = require('./replay.cjs');
const { historyStatuses } = require('../queue_order/replay.cjs');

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
    ['queue_order', require('../queue_order/replay.cjs').runScenario],
];

const history = [];
const reasons = [];
const seen = new Set();
function record(list, value) {
    const key = JSON.stringify(value);
    if (seen.has(key)) return;
    seen.add(key);
    list.push(value);
}

const entries = m => m.history.map(historyEntry);
const counts = list => ({
    completed: list.filter(t => t.status === 'completed').length,
    failed: list.filter(t => t.status === 'failed').length,
    cancelled: list.filter(t => t.status === 'cancelled').length,
    total: list.length,
});
function recordHistory(m, before, op) {
    const after = entries(m);
    if (op.op !== 'add' && JSON.stringify(before) === JSON.stringify(after) && op.op !== 'clear') return;
    record(history, { before, ...op, after, statuses: historyStatuses(after), counts: counts(after) });
}

const reasonState = m => ({
    paused: m.state.pausedRepos(),
    reasons: [...m.pauseReasons].map(([repo, reason]) => [repo, JSON.stringify(reason)]),
});

function instrument(m) {
    const proto = Object.getPrototypeOf(m);
    m.addToHistory = function (task) {
        const before = entries(this);
        proto.addToHistory.call(this, task);
        recordHistory(this, before, {
            op: 'add', keep: !!this.options.keepHistory, maxSize: Number(this.options.maxHistorySize),
            id: task.id, status: historyEntry(task).status,
        });
    };
    // Each removes the newest entry with the id, if any.
    for (const name of ['requeueFromHistory', 'reActivate', 'removeHistoryEntry']) {
        m[name] = function (id) {
            const before = entries(this);
            const result = proto[name].call(this, id);
            recordHistory(this, before, { op: 'remove', id });
            return result;
        };
    }
    m.clearHistory = function () {
        const before = entries(this);
        proto.clearHistory.call(this);
        recordHistory(this, before, { op: 'clear' });
    };
    m.updateTask = function (id, updates) {
        const before = entries(this);
        const inQueue = this.findQueued(id) !== undefined;
        const inRunning = this.running.has(id);
        const result = proto.updateTask.call(this, id, updates);
        if (!inQueue && !inRunning) {
            const task = this.history.find(t => t.id === id);
            if (task) recordHistory(this, before, { op: 'sync', id, status: historyEntry(task).status });
        }
        return result;
    };

    const wrapReason = (name, describe) => {
        m[name] = function (...args) {
            const before = reasonState(this);
            const result = proto[name].apply(this, args);
            record(reasons, { before, ...describe(args), after: reasonState(this) });
            return result;
        };
    };
    wrapReason('pauseRepo', ([repoId, reason]) => ({
        op: 'pauseRepo', repoId, reason: reason ? JSON.stringify(reason) : null,
    }));
    wrapReason('resumeRepo', ([repoId]) => ({ op: 'resumeRepo', repoId }));
    wrapReason('reset', () => ({ op: 'reset' }));
}

const golden = {
    scenarios: scenarios.map(scenario => ({
        name: scenario.name,
        trace: runScenario(TaskQueueManager, scenario, instrument),
    })),
    history,
    reasons,
};
for (const [dir, run] of others) {
    for (const scenario of read(`../${dir}/scenarios.json`)) run(TaskQueueManager, scenario, instrument);
}
fs.writeFileSync(outFile, JSON.stringify(golden, null, 1) + '\n');
console.log(`wrote ${outFile}: ${golden.scenarios.length} scenarios, history=${history.length} reasons=${reasons.length}`);
