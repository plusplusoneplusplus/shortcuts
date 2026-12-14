// Generates golden.json from forge's TaskQueueManager as it was before its
// scheduling decisions moved to Rust (`queue_scheduler`):
//   node generate-golden.cjs golden.json path/to/pre-port/task-queue-manager.js
// The pre-port build is forge's `dist/queue/task-queue-manager.js` at the
// commit before the port (ca23ab95).
//
// Each scenarios.json entry is played by replay.cjs. The golden keeps:
// - `scenarios[].trace`: what the manager did, replayed end to end by forge's
//   `test/queue/task-queue-scheduler-parity.test.ts` against the new manager;
// - `decisions`: every scheduling decision the old manager made while
//   playing them, as the projection the new manager hands to Rust plus the
//   answer the old code reached. Instrumenting the old manager's private
//   methods records them. `core/tests/queue_scheduler.rs` replays them
//   against the core and `test/queue-scheduler-boundary.test.ts` through the
//   wrapper.
'use strict';

const fs = require('fs');
const path = require('path');
const { runScenario, isMarker } = require('./replay.cjs');

const [, , outFile = path.join(__dirname, 'golden.json'), managerPath] = process.argv;
if (!managerPath) {
    console.error('usage: node generate-golden.cjs golden.json path/to/pre-port/task-queue-manager.js');
    process.exit(2);
}
const { TaskQueueManager } = require(path.resolve(managerPath));
const scenarios = JSON.parse(fs.readFileSync(path.join(__dirname, 'scenarios.json'), 'utf8'));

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
const delay = (m, scope) => {
    const out = {};
    if (m.taskDelayMinutes.has(scope)) out.minutes = m.taskDelayMinutes.get(scope);
    if (m.lastTaskEndAt.has(scope)) out.lastEndAt = m.lastTaskEndAt.get(scope);
    return out;
};

const decisions = { insert: [], pick: [], admission: [], delay: [], gate: [], sweep: [] };
const seen = new Set();
function record(kind, value) {
    const key = kind + JSON.stringify(value);
    if (seen.has(key)) return;
    seen.add(key);
    decisions[kind].push(value);
}

function instrument(m) {
    const proto = Object.getPrototypeOf(m);
    let inserting = 0;
    m.insertTask = function (task) {
        const queue = projectQueue(this);
        const projected = project(this, task);
        inserting++;
        try {
            proto.insertTask.call(this, task);
        } finally {
            inserting--;
        }
        record('insert', { route: true, queue, task: projected, index: this.queue.indexOf(task) });
    };
    m.insertByPriority = function (task) {
        if (inserting) return proto.insertByPriority.call(this, task);
        const queue = projectQueue(this);
        const projected = project(this, task);
        proto.insertByPriority.call(this, task);
        record('insert', { route: false, queue, task: projected, index: this.queue.indexOf(task) });
    };
    for (const mode of ['peek', 'dequeue']) {
        m[mode] = function () {
            this.sweepExpiries();
            const before = [...this.queue];
            const queue = projectQueue(this);
            const now = Date.now();
            const ctx = {
                busyProcessIds: [...this.runningProcessIds, ...this.executionReservations.values()],
                pausedRepos: [...this.pausedRepos],
                repoGates: [...this.repoGates].map(([repo, gate]) => [repo, gate.chainId]),
                autopilotPaused: this.autopilotPaused,
                allDelay: delay(this, 'all'),
                autopilotDelay: delay(this, 'autopilot'),
                now,
            };
            const item = proto[mode].call(this);
            const index = item === undefined ? null : before.indexOf(item);
            record('pick', { mode, queue, ctx, index });
            return item;
        };
    }
    m.enqueue = function (input, options) {
        const queue = projectQueue(this);
        const running = [...this.running.values()].map(t => project(this, t));
        const before = [...this.queue];
        const previous = before.map(item => (isMarker(item) || !item.config ? undefined : item.config.processPredecessorId));
        const hasKey = !!input.config && 'processPredecessorId' in input.config;
        const id = proto.enqueue.call(this, input, options);
        const task = this.getTask(id);
        if (task && task.processId) {
            const beforeQueued = !!(options && options.beforeQueuedProcessTasks);
            const heads = [];
            before.forEach((item, i) => {
                if (!isMarker(item) && item.config && item.config.processPredecessorId === id && previous[i] !== id) heads.push(i);
            });
            const setPredecessor = beforeQueued || (!hasKey && 'processPredecessorId' in task.config);
            const result = { setPredecessor, heads };
            if (setPredecessor && task.config.processPredecessorId !== undefined) {
                result.predecessorId = task.config.processPredecessorId;
            }
            record('admission', {
                queue, running, processId: task.processId, hasPredecessorKey: hasKey, beforeQueued, result,
            });
        }
        return id;
    };
    m.getTaskDelayUntil = function (scope, now = Date.now()) {
        const result = proto.getTaskDelayUntil.call(this, scope, now);
        record('delay', { queue: projectQueue(this), scope, delay: delay(this, scope), now, result: result ?? null });
        return result;
    };
    m.releaseRepoGate = function (repoId, chainId) {
        const active = this.repoGates.get(repoId);
        const queue = projectQueue(this);
        const before = [...this.queue];
        let promoted;
        this.activateGateFromTask = function (task) {
            promoted = task;
            return proto.activateGateFromTask.call(this, task);
        };
        try {
            const released = proto.releaseRepoGate.call(this, repoId, chainId);
            if (released) {
                record('gate', {
                    queue, repoId, releasedChain: active.chainId,
                    index: promoted === undefined ? null : before.indexOf(promoted),
                });
            }
            return released;
        } finally {
            delete this.activateGateFromTask;
        }
    };
    m.sweepExpiries = function (now = Date.now()) {
        const pauses = {
            paused: this.paused,
            autopilotPaused: this.autopilotPaused,
        };
        if (this.pausedUntil !== undefined) pauses.pausedUntil = this.pausedUntil;
        if (this.autopilotPausedUntil !== undefined) pauses.autopilotPausedUntil = this.autopilotPausedUntil;
        const before = [...this.queue];
        const wasFrozen = before.map(item => !isMarker(item) && !!item.frozen);
        const queue = projectQueue(this);
        const interesting = pauses.pausedUntil !== undefined || pauses.autopilotPausedUntil !== undefined
            || queue.some(e => e.frozenUntil !== undefined);
        proto.sweepExpiries.call(this, now);
        if (!interesting) return;
        const result = {
            resume: pauses.paused && !this.paused,
            resumeAutopilot: pauses.autopilotPaused && !this.autopilotPaused,
            unfreeze: before.map((item, i) => (wasFrozen[i] && !item.frozen ? i : -1)).filter(i => i >= 0),
        };
        record('sweep', { queue, pauses, now, result });
    };
}

const golden = {
    scenarios: scenarios.map(scenario => ({
        name: scenario.name,
        trace: runScenario(TaskQueueManager, scenario, instrument),
    })),
    decisions,
};
fs.writeFileSync(outFile, JSON.stringify(golden, null, 1) + '\n');
const counts = Object.entries(decisions).map(([k, v]) => `${k}=${v.length}`).join(' ');
console.log(`wrote ${outFile}: ${golden.scenarios.length} scenarios, decisions ${counts}`);
