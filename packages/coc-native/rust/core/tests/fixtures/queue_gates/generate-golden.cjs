// Generates golden.json from forge's TaskQueueManager as it was before its
// repository gates moved to Rust (`queue_state`'s `RepoGates`):
//   node generate-golden.cjs golden.json path/to/pre-port/task-queue-manager.js
// The pre-port build is forge's `dist/queue/task-queue-manager.js` at the
// commit before the port (253cb512).
//
// The golden keeps:
// - `scenarios[].trace`: what the manager did and the gates `getRepoGates()`
//   reported after every step (key order and persisted JSON included),
//   replayed end to end by forge's `test/queue/task-queue-gates-parity.test.ts`
//   against the new manager;
// - `transitions`: every gate operation the old manager performed while
//   playing them, in the terms of `TaskQueueState`'s gate methods, as the
//   gates before, the operation, its answer and the gates after.
//   `core/tests/queue_gates.rs` replays them against the core and
//   `test/queue-gates-boundary.test.ts` through the wrapper.
//
// A gate is recorded as a `RepoGateRecord`: its defined values plus `keys`,
// the object's own keys in order (a key assigned `undefined` stays listed).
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
const scenarios = JSON.parse(fs.readFileSync(path.join(__dirname, 'scenarios.json'), 'utf8'));

/** A gate (or an update) as keys in order plus its defined values. */
function rec(gate) {
    const out = { keys: Object.keys(gate) };
    for (const [key, value] of Object.entries(gate)) {
        if (value !== undefined) out[key] = Array.isArray(value) ? [...value] : value;
    }
    return out;
}

const gates = m => [...m.repoGates].map(([repoId, gate]) => ({ repoId, gate: rec(gate) }));

const transitions = [];
const seen = new Set();
function record(value) {
    const key = JSON.stringify(value);
    if (seen.has(key)) return;
    seen.add(key);
    transitions.push(value);
}

function instrument(m) {
    const proto = Object.getPrototypeOf(m);
    let quiet = 0;
    /** Run `fn` with nested gate operations unrecorded. */
    const inner = fn => {
        quiet++;
        try {
            return fn();
        } finally {
            quiet--;
        }
    };

    // Deletions outside releaseRepoGate are the admission rollback.
    class Gates extends Map {
        delete(repoId) {
            const gate = this.get(repoId);
            const before = gates(m);
            const result = super.delete(repoId);
            if (this.onDelete) {
                this.onDelete();
            } else if (!quiet && gate) {
                record({ op: 'release', args: [repoId, null], before, after: gates(m), result: rec(gate) });
            }
            return result;
        }
    }
    m.repoGates = new Gates(m.repoGates);

    m.activateGateFromTask = function (task) {
        const chainId = task.config && task.config.prGate && task.config.prGate.chainId;
        const repoId = this.resolveTaskRepoId(task);
        if (quiet || typeof chainId !== 'string' || !chainId || typeof repoId !== 'string' || !repoId) {
            return proto.activateGateFromTask.call(this, task);
        }
        const before = gates(this);
        const had = this.repoGates.has(repoId);
        try {
            return proto.activateGateFromTask.call(this, task);
        } finally {
            record({
                op: 'activate', args: [repoId, chainId, task.id], before, after: gates(this),
                result: had ? null : rec(this.repoGates.get(repoId)),
            });
        }
    };

    function aroundUpdate(self, args, run) {
        const [repoId] = args;
        const before = gates(self);
        let changed = false;
        try {
            changed = inner(run);
            return changed;
        } finally {
            record({
                op: 'update', args, before, after: gates(self),
                result: changed ? rec(self.repoGates.get(repoId)) : null,
            });
        }
    }
    m.updateRepoGate = function (repoId, chainId, implementTaskId, updates) {
        if (quiet) return proto.updateRepoGate.call(this, repoId, chainId, implementTaskId, updates);
        return aroundUpdate(this, [repoId, chainId, implementTaskId, rec(updates)],
            () => proto.updateRepoGate.call(this, repoId, chainId, implementTaskId, updates));
    };
    // A submission matches the chain only: the new code passes no task id.
    m.recordRepoGateSubmission = function (repoId, chainId, submission) {
        return aroundUpdate(this, [repoId, chainId, null, rec(submission)],
            () => proto.recordRepoGateSubmission.call(this, repoId, chainId, submission));
    };

    // The release itself ends at the deletion; promoting a successor is an
    // activation of its own.
    m.releaseRepoGate = function (repoId, chainId) {
        const before = gates(this);
        const active = this.repoGates.get(repoId);
        let after = before;
        let released = false;
        this.repoGates.onDelete = () => {
            after = gates(this);
            released = true;
            this.repoGates.onDelete = undefined;
        };
        try {
            return proto.releaseRepoGate.call(this, repoId, chainId);
        } finally {
            this.repoGates.onDelete = undefined;
            record({
                op: 'release', args: [repoId, chainId === undefined ? null : chainId], before, after,
                result: released ? rec(active) : null,
            });
        }
    };

    m.restoreRepoGate = function (repoId, gate) {
        const before = gates(this);
        const result = proto.restoreRepoGate.call(this, repoId, gate);
        record({ op: 'restore', args: [repoId, rec(gate)], before, after: gates(this), result: null });
        return result;
    };

    m.reset = function () {
        const before = gates(this);
        const result = proto.reset.call(this);
        record({ op: 'reset', args: [], before, after: gates(this), result: null });
        return result;
    };
}

const golden = {
    scenarios: scenarios.map(scenario => ({
        name: scenario.name,
        trace: runScenario(TaskQueueManager, scenario, instrument),
    })),
    transitions,
};
const counts = {};
for (const t of transitions) counts[t.op] = (counts[t.op] || 0) + 1;
fs.writeFileSync(outFile, JSON.stringify(golden, null, 1) + '\n');
console.log(`wrote ${outFile}:`, JSON.stringify(counts));
