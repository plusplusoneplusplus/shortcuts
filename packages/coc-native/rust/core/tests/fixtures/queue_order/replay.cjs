// Plays one scenarios.json entry through the queue scheduler's replay.cjs and
// adds, after every step, the queue order as `TaskQueueState` holds it: each
// queued item's scheduling fields and status, the running tasks' fields, and
// the history statuses a predecessor lookup can still reach. Read from the
// manager's public API, so it is the same for the pre-port manager (which
// kept the order in JavaScript) and the manager whose order lives in Rust.
// Used by generate-golden.cjs and by forge's task-queue-order-parity test.
//
// Scenario steps may also call these helpers, added to the manager:
// - `mutateTask(id, path, value)`: writes a field (`payload.processId`, a
//   dotted path) on the task object `getTask` returns, as the executor does
//   when it binds a running task to its process;
// - `failOnChange(type)`: the next `change` event of that type throws, as a
//   failing persistence listener does.
'use strict';

const { runScenario: runSchedulerScenario, isMarker } = require('../queue_scheduler/replay.cjs');

/**
 * The fields `TaskQueueState` stores for one queue item
 * (`QueueSchedulerEntry`): what a scheduling decision reads, plus the
 * task's status, which a successor's pick reads through its predecessor.
 */
function project(m, item) {
    if (isMarker(item)) return { marker: true, id: item.id };
    const entry = {
        id: item.id,
        frozen: !!item.frozen,
        admitted: !!item.admitted,
        respectBarriers: !!(item.config && item.config.respectQueueBarriers),
    };
    if (typeof item.status === 'string') entry.status = item.status;
    if (typeof item.priority === 'string') entry.priority = item.priority;
    if (typeof item.createdAt === 'number') entry.createdAt = item.createdAt;
    if (typeof item.processId === 'string' && item.processId) entry.processId = item.processId;
    const owner = item.processId ?? (item.payload && item.payload.processId)
        ?? (item.type === 'chat' ? `queue_${item.id}` : undefined);
    if (typeof owner === 'string') entry.ownerProcessId = owner;
    const pred = item.config && item.config.processPredecessorId;
    if (typeof pred === 'string') entry.predecessorId = pred;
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

/**
 * History statuses a predecessor lookup can reach that hold a successor
 * back: per id, the newest history entry's status when it is `queued` or
 * `running` (`getTask` finds the newest; finished statuses hold nothing).
 */
function historyStatuses(history) {
    const seen = new Set();
    const out = [];
    for (const task of history) {
        if (seen.has(task.id)) continue;
        seen.add(task.id);
        if (task.status === 'queued' || task.status === 'running') out.push({ id: task.id, status: task.status });
    }
    return out;
}

/** The order as `TaskQueueState` holds it, from the given items. */
function orderState(m, queue, running, history) {
    return {
        queue: queue.map(item => project(m, item)),
        running: running.map(task => project(m, task)),
        history: historyStatuses(history),
    };
}

function addHelpers(m) {
    m.mutateTask = (id, fieldPath, value) => {
        const keys = fieldPath.split('.');
        let target = m.getTask(id);
        for (const key of keys.slice(0, -1)) target = target[key];
        target[keys[keys.length - 1]] = value;
        // The recorded manager re-read running tasks; the current one is told.
        if (m.amendTask) m.amendTask(m.getTask(id), {});
    };
    m.failOnChange = type => {
        const listener = event => {
            if (event.type !== type) return;
            m.off('change', listener);
            throw new Error(`${type} persistence failed`);
        };
        m.on('change', listener);
    };
}

/**
 * @param check optional `(manager, state) => void`, called after every step
 *   with the order `state` observed then
 */
function runScenario(TaskQueueManager, scenario, instrument, check) {
    const setup = m => {
        addHelpers(m);
        if (instrument) instrument(m);
    };
    const observe = m => {
        const state = orderState(m, m.getQueueItems(), m.getRunning(), m.getHistory());
        if (check) check(m, state);
        return state;
    };
    return runSchedulerScenario(TaskQueueManager, scenario, setup, observe);
}

module.exports = { runScenario, project, historyStatuses, orderState };
