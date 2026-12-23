// Generates golden.json from forge's TaskQueueManager as it was before its
// queue edits moved to Rust: the admission checks (drain mode and the queue
// cap, with their messages), the freeze and task-delay limits (with their
// `RangeError` messages) and a timed freeze's deadline, and the index rules
// of moving a task up, down, to the top or to a position and of inserting a
// pause marker:
//   node generate-golden.cjs golden.json path/to/pre-port/task-queue-manager.js
// The pre-port build is forge's `dist/queue/task-queue-manager.js` at the
// commit before the port (811d32be).
//
// The golden keeps:
// - `scenarios[].trace`: what the manager did and its queued items after
//   every step (`replay.cjs`), replayed end to end by forge's
//   `test/queue/task-queue-edits-parity.test.ts` against the new manager;
// - `edits`: every edit the old manager made while playing them, as the
//   queue before (each item's id and whether it is a marker), the call, its
//   answer and the queue after; `admissions`, `freezes` and `delays`: each
//   check's inputs and the error it threw, if any. `core/tests/queue_edits.rs`
//   replays them against the core and `test/queue-edits-boundary.test.ts`
//   through the wrappers.
'use strict';

const fs = require('fs');
const path = require('path');
const { runScenario, encode } = require('./replay.cjs');

const [, , outFile = path.join(__dirname, 'golden.json'), managerPath] = process.argv;
if (!managerPath) {
    console.error('usage: node generate-golden.cjs golden.json path/to/pre-port/task-queue-manager.js');
    process.exit(2);
}
const { TaskQueueManager } = require(path.resolve(managerPath));
const scenarios = JSON.parse(fs.readFileSync(path.join(__dirname, 'scenarios.json'), 'utf8'));

const golden = { scenarios: [], edits: [], admissions: [], freezes: [], delays: [] };
const seen = new Set();
function record(kind, value) {
    const key = kind + JSON.stringify(value);
    if (seen.has(key)) return;
    seen.add(key);
    golden[kind].push(value);
}

/** The queued items as the native order holds them: id and kind. */
const queue = m => m.state.queuedItems().map(({ entry }) => ({ id: entry.id, marker: !!entry.marker }));

/** Run `call`; its answer, or the error it threw as `{ error, rangeError }`. */
function attempt(call) {
    try {
        return { value: call() };
    } catch (error) {
        return { error: error.message, rangeError: error instanceof RangeError };
    }
}

function instrument(m) {
    const proto = Object.getPrototypeOf(m);
    for (const op of ['moveUp', 'moveDown', 'moveToTop', 'moveToPosition', 'getPosition', 'insertPauseMarker']) {
        m[op] = function (...args) {
            const before = queue(this);
            const outcome = attempt(() => proto[op].apply(this, args));
            const after = queue(this);
            // A marker's id is random; where it went is what the edit decided.
            const result = op === 'insertPauseMarker'
                ? after.findIndex(item => item.id === outcome.value)
                : outcome.value;
            record('edits', { op, args: args.map(encode), before, result, after });
            if ('error' in outcome) throw new Error(outcome.error);
            return outcome.value;
        };
    }
    m.enqueue = function (...args) {
        const draining = this.state.isDraining();
        const taskCount = this.state.queuedTaskCount();
        const outcome = attempt(() => proto.enqueue.apply(this, args));
        record('admissions', {
            draining, taskCount, maxQueueSize: encode(this.options.maxQueueSize), error: outcome.error ?? null,
        });
        if ('error' in outcome) throw new Error(outcome.error);
        return outcome.value;
    };
    m.freezeTask = function (id, durationHours) {
        const now = Date.now();
        const outcome = attempt(() => proto.freezeTask.call(this, id, durationHours));
        const task = outcome.value ? this.getTask(id) : undefined;
        record('freezes', {
            hours: durationHours === undefined ? { $undefined: true } : encode(durationHours),
            now,
            found: outcome.value ?? null,
            until: task ? encode(task.frozenUntil) : null,
            error: outcome.error ?? null,
            rangeError: !!outcome.rangeError,
        });
        if ('error' in outcome) throw new RangeError(outcome.error);
        return outcome.value;
    };
    m.setTaskDelayMinutes = function (scope, minutes) {
        const outcome = attempt(() => proto.setTaskDelayMinutes.call(this, scope, minutes));
        record('delays', { minutes: encode(minutes), error: outcome.error ?? null, rangeError: !!outcome.rangeError });
        if ('error' in outcome) throw new RangeError(outcome.error);
        return outcome.value;
    };
}

for (const scenario of scenarios) {
    // The trace comes from the manager as it is; the records from a second,
    // instrumented run (instrumenting does not change what it does).
    const trace = runScenario(TaskQueueManager, scenario);
    runScenario(TaskQueueManager, scenario, instrument);
    golden.scenarios.push({ name: scenario.name, trace: JSON.parse(JSON.stringify(trace)) });
}

fs.writeFileSync(outFile, `${JSON.stringify(golden, null, 1)}\n`);
console.log(`wrote ${golden.scenarios.length} scenarios, ${golden.edits.length} edits, `
    + `${golden.admissions.length} admissions, ${golden.freezes.length} freezes, ${golden.delays.length} delays to ${outFile}`);
