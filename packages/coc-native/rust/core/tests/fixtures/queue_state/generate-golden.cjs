// Generates golden.json from forge's TaskQueueManager as it was before its
// scheduling state (pauses, cooldowns, drain mode, paused repositories, busy
// conversations) moved to Rust (`queue_state`):
//   node generate-golden.cjs golden.json path/to/pre-port/task-queue-manager.js
// The pre-port build is forge's `dist/queue/task-queue-manager.js` at the
// commit before the port (a5a20309).
//
// The golden keeps:
// - `scenarios[].trace`: what the manager did and the state it reported after
//   every step, replayed end to end by forge's
//   `test/queue/task-queue-state-parity.test.ts` against the new manager;
// - `transitions`: every state operation the old manager performed while
//   playing them, as the state before (a `QueueStateSnapshot`), the operation
//   in the terms of `TaskQueueState`, its answer and the state after.
//   Instrumenting the old manager's methods and its `runningProcessIds` and
//   `executionReservations` collections records them.
//   `core/tests/queue_state.rs` replays them against the core and
//   `test/queue-state-boundary.test.ts` through the wrapper.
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

const isMarker = item => !!item && item.kind === 'pause-marker';

/** The projection forge's manager builds for Rust (`QueueSchedulerEntry`). */
function project(m, item) {
    if (isMarker(item)) return { marker: true, id: item.id };
    const entry = {
        id: item.id,
        frozen: !!item.frozen,
        admitted: !!item.admitted,
        respectBarriers: !!(item.config && item.config.respectQueueBarriers),
    };
    if (typeof item.priority === 'string') entry.priority = item.priority;
    if (typeof item.createdAt === 'number') entry.createdAt = item.createdAt;
    if (typeof item.processId === 'string' && item.processId) entry.processId = item.processId;
    const owner = item.processId ?? (item.payload && item.payload.processId)
        ?? (item.type === 'chat' ? `queue_${item.id}` : undefined);
    if (typeof owner === 'string') entry.ownerProcessId = owner;
    const pred = item.config && item.config.processPredecessorId;
    if (typeof pred === 'string') entry.predecessorId = pred;
    if (pred) {
        const found = m.getTask(pred);
        if (found && typeof found.status === 'string') entry.predecessorStatus = found.status;
    }
    if (typeof item.frozenUntil === 'number') entry.frozenUntil = item.frozenUntil;
    if (m.isExclusiveFn) entry.exclusive = !!m.isExclusiveFn(item);
    const injected = m.getTaskRepoId ? m.getTaskRepoId(item) : undefined;
    const repo = injected ?? item.repoId;
    if (typeof repo === 'string' && repo) entry.repoId = repo;
    if (typeof injected === 'string' && injected) entry.pausedRepoId = injected;
    const chain = item.config && item.config.prGate && item.config.prGate.chainId;
    if (typeof chain === 'string') entry.chainId = chain;
    if (typeof item.continuationOfSessionId === 'string' && item.continuationOfSessionId) {
        entry.continuationOf = item.continuationOfSessionId;
    }
    return entry;
}

const projectQueue = m => m.queue.map(item => project(m, item));

/** The old manager's fields as a `QueueStateSnapshot` (absent = undefined). */
function snapshot(m) {
    const out = {
        paused: m.paused,
        autopilotPaused: m.autopilotPaused,
        draining: m.draining,
        pausedRepos: [...m.pausedRepos],
        runningProcessIds: [...m.runningProcessIds],
        executionReservations: [...m.executionReservations].map(([taskId, processId]) => ({ taskId, processId })),
    };
    const optional = {
        pausedUntil: m.pausedUntil,
        autopilotPausedUntil: m.autopilotPausedUntil,
        allDelayMinutes: m.taskDelayMinutes.get('all'),
        autopilotDelayMinutes: m.taskDelayMinutes.get('autopilot'),
        allLastEndAt: m.lastTaskEndAt.get('all'),
        autopilotLastEndAt: m.lastTaskEndAt.get('autopilot'),
    };
    for (const [key, value] of Object.entries(optional)) {
        if (value !== undefined) out[key] = value;
    }
    return out;
}

const transitions = [];
const seen = new Set();
function record(value) {
    const key = JSON.stringify(value);
    if (seen.has(key)) return;
    seen.add(key);
    transitions.push(value);
}

const changed = (a, b) => JSON.stringify(a) !== JSON.stringify(b);

function instrument(m) {
    const proto = Object.getPrototypeOf(m);
    /** Record `op(args)` around `run`, with its answer from `answer`. */
    function around(op, args, run, answer, extra = {}) {
        const before = snapshot(m);
        const result = run();
        const after = snapshot(m);
        record({ op, args, ...extra, before, after, result: answer(before, after, result) });
        return result;
    }

    // Mutators whose answer is "did the state change".
    const flags = {
        pause: until => [typeof until === 'number' ? until : null],
        resume: () => [],
        pauseAutopilot: until => [typeof until === 'number' ? until : null],
        resumeAutopilot: () => [],
        enterDrainMode: () => [],
        exitDrainMode: () => [],
        pauseRepo: repoId => [repoId],
        resumeRepo: repoId => [repoId],
    };
    for (const [name, toArgs] of Object.entries(flags)) {
        m[name] = function (...args) {
            return around(name, toArgs(...args), () => proto[name].apply(this, args), (b, a) => changed(b, a));
        };
    }
    m.setTaskDelayMinutes = function (scope, minutes) {
        const before = snapshot(this);
        const result = proto.setTaskDelayMinutes.call(this, scope, minutes); // throws before any change
        const after = snapshot(this);
        record({ op: 'setTaskDelayMinutes', args: [scope, minutes], before, after, result: changed(before, after) });
        return result;
    };
    m.skipTaskDelay = function (scope) {
        const queue = projectQueue(this);
        const now = Date.now();
        return around('skipTaskDelay', [scope], () => proto.skipTaskDelay.call(this, scope),
            (b, a) => changed(b, a), { queue, now });
    };
    m.getTaskDelayUntil = function (scope, now = Date.now()) {
        const queue = projectQueue(this);
        return around('taskDelayUntil', [scope], () => proto.getTaskDelayUntil.call(this, scope, now),
            (b, a, r) => (r === undefined ? null : r), { queue, now });
    };
    m.recordTaskEnd = function (task) {
        const now = Date.now();
        const exclusive = !!(this.isExclusiveFn && this.isExclusiveFn(task));
        return around('recordTaskEnd', [now, exclusive], () => proto.recordTaskEnd.call(this, task), () => null);
    };
    m.reset = function () {
        return around('reset', [], () => proto.reset.call(this), () => null);
    };
    // The sweep only decides; the resumes it applies record themselves.
    m.sweepExpiries = function (now = Date.now()) {
        const queue = projectQueue(this);
        const items = [...this.queue];
        const frozen = items.map(item => !isMarker(item) && !!item.frozen);
        const before = snapshot(this);
        proto.sweepExpiries.call(this, now);
        const after = snapshot(this);
        const unfreeze = [];
        items.forEach((item, i) => {
            if (frozen[i] && !item.frozen) unfreeze.push(i);
        });
        record({
            op: 'sweep', args: [], queue, now, before, after: before,
            result: {
                resume: before.paused && !after.paused,
                resumeAutopilot: before.autopilotPaused && !after.autopilotPaused,
                unfreeze,
            },
        });
    };
    for (const mode of ['peek', 'dequeue']) {
        m[mode] = function () {
            this.sweepExpiries();
            const before = [...this.queue];
            const queue = projectQueue(this);
            const gates = [...this.repoGates].map(([repoId, gate]) => ({ repoId, chainId: gate.chainId }));
            const now = Date.now();
            const state = snapshot(this);
            const item = proto[mode].call(this);
            const index = item === undefined ? null : before.indexOf(item);
            record({ op: 'pickNext', args: [mode], queue, gates, now, before: state, after: state, result: index });
            return item;
        };
    }

    // Busy conversations: the collections the old manager mutated inline.
    class RunningSet extends Set {
        add(processId) {
            if (!this.ready) return super.add(processId);
            const before = snapshot(m);
            super.add(processId);
            record({ op: 'taskStarted', args: [processId], before, after: snapshot(m), result: null });
            return this;
        }
        delete(processId) {
            const before = snapshot(m);
            const result = super.delete(processId);
            record({ op: 'taskEnded', args: [processId], before, after: snapshot(m), result: null });
            return result;
        }
    }
    class Reservations extends Map {
        set(taskId, processId) {
            if (!this.ready) return super.set(taskId, processId);
            const before = snapshot(m);
            super.set(taskId, processId);
            record({ op: 'beginExecution', args: [taskId, processId], before, after: snapshot(m), result: null });
            return this;
        }
        delete(taskId) {
            const before = snapshot(m);
            const result = super.delete(taskId);
            record({ op: 'endExecution', args: [taskId], before, after: snapshot(m), result: null });
            return result;
        }
    }
    const running = new RunningSet(m.runningProcessIds);
    running.ready = true;
    const reservations = new Reservations(m.executionReservations);
    reservations.ready = true;
    m.runningProcessIds = running;
    m.executionReservations = reservations;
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
