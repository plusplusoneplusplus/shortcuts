// Generates golden.json from forge's queue runtime as it was before the
// executor's concurrency slots, cancel marks and failure rules and the
// registry's repository keys moved to Rust (`forge_queue::executor` and
// `forge_queue::registry`):
//   node generate-golden.cjs golden.json path/to/pre-port/forge/dist/index.js
// The pre-port build is forge's `dist` at origin/main 82eb73f480.
//
// The golden keeps, per scenarios.json entry, the trace replay.cjs records:
// - `registry`: each call's result and the registry events it emitted;
// - `executor`: each step's result, the executor and manager events with
//   their virtual time, and a snapshot after it, including `slots`, what
//   the two concurrency limiters held (`[limit, running]`);
// - `options`: the concurrency an executor reports after construction and
//   after each setter, with its slots, or the error thrown.
// forge's `test/queue/queue-runtime-parity.test.ts` replays all three
// against the current forge; `core/tests/forge_queue_runtime.rs` replays the
// registry keys and `options` against the Rust types directly.
'use strict';

const fs = require('fs');
const path = require('path');
const { runRegistryScenario, runExecutorScenario, runOptionsCase } = require('./replay.cjs');

const [, , outFile = path.join(__dirname, 'golden.json'), forgePath] = process.argv;
if (!forgePath) {
    console.error('usage: node generate-golden.cjs golden.json path/to/pre-port/forge/dist/index.js');
    process.exit(2);
}
const forge = require(path.resolve(forgePath));
const scenarios = JSON.parse(fs.readFileSync(path.join(__dirname, 'scenarios.json'), 'utf8'));

/** The pre-port executor's two `ConcurrencyLimiter`s. */
const inspect = executor => ({
    shared: [executor.sharedLimiter.limit, executor.sharedLimiter.runningCount],
    exclusive: [executor.exclusiveLimiter.limit, executor.exclusiveLimiter.runningCount],
});

(async () => {
    const golden = { registry: [], executor: [], options: [] };
    for (const scenario of scenarios.registry) {
        golden.registry.push({ name: scenario.name, trace: runRegistryScenario(forge, scenario) });
    }
    for (const scenario of scenarios.executor) {
        const trace = await runExecutorScenario(forge, scenario, inspect);
        // A second run must match: the virtual clock makes traces deterministic.
        const again = await runExecutorScenario(forge, scenario, inspect);
        if (JSON.stringify(trace) !== JSON.stringify(again)) throw new Error(`nondeterministic: ${scenario.name}`);
        golden.executor.push({ name: scenario.name, trace });
    }
    for (const testCase of scenarios.options) {
        golden.options.push(runOptionsCase(forge, testCase, inspect));
    }
    fs.writeFileSync(outFile, JSON.stringify(golden, null, 1) + '\n');
    console.log(`wrote ${outFile}: ${golden.registry.length} registry, ${golden.executor.length} executor, ${golden.options.length} options`);
})().catch(error => {
    console.error(error);
    process.exit(1);
});
