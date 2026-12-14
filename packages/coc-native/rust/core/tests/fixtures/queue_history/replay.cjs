// Plays one scenarios.json entry through the queue scheduler's replay.cjs and
// adds, after every step, the history as `TaskQueueState` holds it (each
// entry's id and status, newest first), the reachable history statuses a
// predecessor lookup reads, `getStats()` and every repository's pause
// reason. Read from the manager's public API, so it is the same for the
// pre-port manager (which kept history and pause reasons in JavaScript) and
// the manager that keeps them in Rust. Used by generate-golden.cjs and by
// forge's task-queue-history-parity test.
'use strict';

const { runScenario: runSchedulerScenario } = require('../queue_scheduler/replay.cjs');
const { historyStatuses } = require('../queue_order/replay.cjs');

/** Repositories the scenarios pause. */
const REPOS = ['r1', 'r2', 'r3', 'r4', 'r5'];

/** One history entry as the state stores it: its id and string status. */
function historyEntry(task) {
    return { id: task.id, status: typeof task.status === 'string' ? task.status : null };
}

/** The history and pause reasons as `TaskQueueState` holds them. */
function historyState(m) {
    const history = m.getHistory();
    const reasons = {};
    for (const repo of REPOS) {
        const reason = m.getPauseReason(repo);
        if (reason !== undefined) reasons[repo] = JSON.stringify(reason);
    }
    return {
        history: history.map(historyEntry),
        statuses: historyStatuses(history),
        stats: m.getStats(),
        reasons,
    };
}

/**
 * @param check optional `(manager, state) => void`, called after every step
 *   with the state observed then
 */
function runScenario(TaskQueueManager, scenario, instrument, check) {
    const observe = m => {
        const state = historyState(m);
        if (check) check(m, state);
        return state;
    };
    return runSchedulerScenario(TaskQueueManager, scenario, instrument, observe);
}

module.exports = { runScenario, historyEntry, historyState };
