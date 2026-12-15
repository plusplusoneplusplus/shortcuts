// Plays one scenarios.json entry through the queue scheduler's replay.cjs and
// adds, after every step, the scheduling state the manager reports
// (`getStats()`, read with the clock at 0 so nothing expires). Used by
// generate-golden.cjs (with the pre-port manager) and by forge's
// task-queue-state-parity test (with the manager whose state lives in Rust).
'use strict';

const { runScenario: runSchedulerScenario } = require('../queue_scheduler/replay.cjs');

function observe(manager) {
    return manager.getStats();
}

function runScenario(TaskQueueManager, scenario, instrument) {
    return runSchedulerScenario(TaskQueueManager, scenario, instrument, observe);
}

module.exports = { runScenario };
