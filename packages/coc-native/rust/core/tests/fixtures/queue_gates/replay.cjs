// Plays one scenarios.json entry through the queue scheduler's replay.cjs and
// adds, after every step, the repository gates the manager reports
// (`getRepoGates()`): each gate's key order, as `Object.keys` sees it, and the
// JSON the queue persistence stores. Used by generate-golden.cjs (with the
// pre-port manager) and by forge's task-queue-gates-parity test (with the
// manager whose gates live in Rust).
//
// Scenario steps may also call these helpers, added to the manager:
// - `failOnChange(type)`: the next `change` event of that type throws, as a
//   failing persistence listener does;
// - `gateKeys(repoId)` / `gateJson(repoId)`: `Object.keys` and
//   `JSON.stringify` of `getRepoGate(repoId)`;
// - `mutateGateCopy(repoId)`: writes to the object `getRepoGate` returned,
//   then reads the gate again (top-level fields only: the pre-port copy was
//   shallow, so its `commitShas` array was the stored one, and the caller's;
//   the Rust gates copy arrays both ways and that aliasing is not kept);
// - `recordRepoGateCompletionEntries` / `recordRepoGateSubmissionEntries`:
//   the record calls with the update built from `[key, value]` pairs, where
//   `"$undefined"` is a key present with the value `undefined`;
// - `gateEvents()`: the gate each `repo-gate-*` event carried, as JSON when
//   it was emitted, since the last call.
'use strict';

const { runScenario: runSchedulerScenario } = require('../queue_scheduler/replay.cjs');

const fromEntries = pairs => Object.fromEntries(pairs.map(([k, v]) => [k, v === '$undefined' ? undefined : v]));

function addHelpers(m) {
    let gateEvents = [];
    for (const name of ['repo-gate-activated', 'repo-gate-updated', 'repo-gate-released']) {
        m.on(name, (repoId, gate) => {
            gateEvents.push([name, repoId, JSON.stringify(gate), Object.keys(gate)]);
        });
    }
    m.gateEvents = () => {
        const out = gateEvents;
        gateEvents = [];
        return out;
    };
    m.failOnChange = type => {
        const listener = event => {
            if (event.type !== type) return;
            m.off('change', listener);
            throw new Error(`${type} persistence failed`);
        };
        m.on('change', listener);
    };
    m.gateKeys = repoId => {
        const gate = m.getRepoGate(repoId);
        return gate ? Object.keys(gate) : null;
    };
    m.gateJson = repoId => {
        const gate = m.getRepoGate(repoId);
        return gate ? JSON.stringify(gate) : null;
    };
    m.mutateGateCopy = repoId => {
        const gate = m.getRepoGate(repoId);
        if (gate) {
            gate.chainId = 'mutated';
            gate.reason = 'mutated';
        }
        return m.gateJson(repoId);
    };
    m.recordRepoGateCompletionEntries = (repoId, chainId, taskId, pairs) =>
        m.recordRepoGateCompletion(repoId, chainId, taskId, fromEntries(pairs));
    m.recordRepoGateSubmissionEntries = (repoId, chainId, pairs) =>
        m.recordRepoGateSubmission(repoId, chainId, fromEntries(pairs));
}

function observe(manager) {
    return [...manager.getRepoGates()].map(([repoId, gate]) => ({
        repoId,
        keys: Object.keys(gate),
        json: JSON.stringify(gate),
    }));
}

function runScenario(TaskQueueManager, scenario, instrument) {
    const setup = m => {
        addHelpers(m);
        if (instrument) instrument(m);
    };
    return runSchedulerScenario(TaskQueueManager, scenario, setup, observe);
}

module.exports = { runScenario };
