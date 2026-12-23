// Plays one scenarios.json entry against a TaskQueueManager class and returns
// its trace: after every step the call's result, the events it emitted, the
// queue, running set and history (from the queue scheduler's replay.cjs),
// and the order the native state holds, the stats and the task counts.
// Read from the manager's public API, so it is the same for the manager
// before its task bookkeeping (transitions, cancel relinking, stats, admission
// rollback) moved to Rust and after. Used by generate-golden.cjs and by
// forge's task-queue-taskstore-parity test.
//
// Scenario steps may also call these helpers, added to the manager:
// - `mutateTask(id, path, value)`: writes a field (a dotted path) on the task
//   object `getTask` returns, as the executor does when it binds a running
//   task to its process;
// - `failOnChange(type)`: the next `change` event of that type throws, as a
//   failing persistence listener does;
// - `swapBotControl(id, expected, replacement)`: `replaceBotControl`, where
//   `"$current"` stands for the task's current control object and
//   `"$undefined"` for `undefined`.
'use strict';

const { runScenario: runSchedulerScenario } = require('../queue_scheduler/replay.cjs');
const { orderState } = require('../queue_order/replay.cjs');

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
    m.swapBotControl = (id, expected, replacement) => {
        const current = m.getTask(id)?.botControl;
        const value = v => (v === '$current' ? current : v === '$undefined' ? undefined : v);
        return m.replaceBotControl(id, value(expected), value(replacement));
    };
}

/**
 * @param instrument optional `(manager) => void`, called before the first step
 */
function runScenario(TaskQueueManager, scenario, instrument) {
    const setup = m => {
        addHelpers(m);
        if (instrument) instrument(m);
    };
    const observe = m => ({
        order: orderState(m, m.getQueueItems(), m.getRunning(), m.getHistory()),
        stats: m.getStats(),
        counts: m.getTaskCounts(),
    });
    return runSchedulerScenario(TaskQueueManager, scenario, setup, observe);
}

module.exports = { runScenario };
