/**
 * The QueueExecutor and RepoQueueRegistry end to end against forge as it was
 * before the executor's concurrency slots, cancel marks and failure rules
 * and the registry's repository keys moved to Rust (coc-native's
 * `NativeQueueExecutorState` and `NativeRepoQueueKeys`).
 *
 * `golden.json` holds what the pre-port forge did: each registry call's
 * result and events; each executor step's result, the executor and manager
 * events on a virtual clock, and a snapshot after it, including what the
 * two concurrency slots held; and the concurrency each executor reported
 * after construction and each setter. The same `replay.cjs` plays them here.
 */

import * as fs from 'fs';
import { createRequire } from 'module';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import { CancellationError } from '@plusplusoneplusplus/coc-core/runtime/cancellation';
import * as forgeExports from '../../src';
import type { NativeQueueExecutorState } from '@plusplusoneplusplus/coc-native';

// The fixture lives with the Rust tests in coc-native; locate that package
// through module resolution rather than a path into its source tree.
const nativeEntry = createRequire(__filename).resolve('@plusplusoneplusplus/coc-native');
const fixtureDir = path.join(path.resolve(path.dirname(nativeEntry), '..', '..'),
    'rust', 'core', 'tests', 'fixtures', 'forge_queue_runtime');
const scenarios = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'scenarios.json'), 'utf8'));
const golden = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'golden.json'), 'utf8'));
// Task executors throw coc-core's CancellationError to report a cancel.
const forge = { ...forgeExports, CancellationError };
const { runRegistryScenario, runExecutorScenario, runOptionsCase } =
    createRequire(__filename)(path.join(fixtureDir, 'replay.cjs'));

/** What the executor's native slots hold, shaped as the old limiters read. */
function inspect(executor: unknown): unknown {
    const counts = (executor as { state: NativeQueueExecutorState }).state.counts();
    return {
        shared: [counts.sharedLimit, counts.sharedRunning],
        exclusive: [counts.exclusiveLimit, counts.exclusiveRunning],
    };
}

const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

describe('RepoQueueRegistry parity with the pre-port registry', () => {
    it('plays every recorded scenario', () => {
        expect(golden.registry.map((s: { name: string }) => s.name))
            .toEqual(scenarios.registry.map((s: { name: string }) => s.name));
    });

    for (const [i, scenario] of scenarios.registry.entries()) {
        it(scenario.name, () => {
            expect(plain(runRegistryScenario(forge, scenario))).toEqual(golden.registry[i].trace);
        });
    }
});

describe('QueueExecutor parity with the pre-port executor', () => {
    it('plays every recorded scenario', () => {
        expect(golden.executor.map((s: { name: string }) => s.name))
            .toEqual(scenarios.executor.map((s: { name: string }) => s.name));
    });

    for (const [i, scenario] of scenarios.executor.entries()) {
        it(scenario.name, async () => {
            const trace = plain(await runExecutorScenario(forge, scenario, inspect));
            expect(trace).toEqual(golden.executor[i].trace);
        // Hour-long virtual pauses poll every 100 ms of virtual time; slow runners need room.
        }, 60_000);
    }

    it('sizes and resizes its slots as the pre-port executor did', () => {
        const got = scenarios.options.map((testCase: unknown) => plain(runOptionsCase(forge, testCase, inspect)));
        expect(got).toEqual(golden.options);
    });
});
