// Plays one scenarios.json entry through the queue scheduler's replay.cjs,
// with numbers JSON cannot spell (`{ "$num": "NaN" }`, `Infinity`,
// `-Infinity`, `-0`) decoded first, and adds after every step the queued
// items' order fields (`observe`): a task's priority, creation time and
// freeze deadline, a marker's creation time, length and scope. Used by
// generate-golden.cjs (with the pre-port manager) and by forge's
// task-queue-edits-parity test (with the manager whose queue edits run in
// Rust).
'use strict';

const { runScenario: runSchedulerScenario } = require('../queue_scheduler/replay.cjs');

const NUMBERS = { NaN: NaN, Infinity: Infinity, '-Infinity': -Infinity, '-0': -0 };

function decode(arg) {
    if (arg && typeof arg === 'object' && !Array.isArray(arg) && typeof arg.$num === 'string') {
        return NUMBERS[arg.$num];
    }
    return arg;
}

/** `value` as the golden's JSON spells it: the numbers JSON cannot spell as `{ $num }`, `undefined` as null. */
function encode(value) {
    if (typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0))) {
        return { $num: Object.is(value, -0) ? '-0' : String(value) };
    }
    return value === undefined ? null : value;
}

function observe(manager) {
    return manager.getQueueItems().map(item => (item.kind === 'pause-marker'
        ? ['marker', item.createdAt, item.durationHours ?? null, item.scope ?? null]
        : [item.id, item.priority, item.createdAt, item.frozenUntil ?? null]));
}

function runScenario(TaskQueueManager, scenario, instrument) {
    const steps = scenario.steps.map(([op, ...args]) => [op, ...args.map(decode)]);
    const trace = runSchedulerScenario(TaskQueueManager, { ...scenario, steps }, instrument, observe);
    return trace.map((entry, i) => ({ ...entry, step: scenario.steps[i] }));
}

module.exports = { runScenario, decode, encode };
