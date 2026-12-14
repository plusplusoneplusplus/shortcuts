/**
 * TaskQueueManager end to end against the manager it was before its
 * scheduling decisions moved to Rust (coc-native's queue scheduler).
 *
 * `golden.json` holds each scenario's trace as the pre-port manager played
 * it: every call's result, the events it emitted, and the queue, running set
 * and history after it. The same `replay.cjs` plays it here against the
 * current manager.
 */

import * as fs from 'fs';
import { createRequire } from 'module';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import { TaskQueueManager } from '../../src/queue';

// The fixture lives with the Rust tests in coc-native; locate that package
// through module resolution rather than a path into its source tree.
const nativeEntry = createRequire(__filename).resolve('@plusplusoneplusplus/coc-native');
const fixtureDir = path.join(path.resolve(path.dirname(nativeEntry), '..', '..'),
    'rust', 'core', 'tests', 'fixtures', 'queue_scheduler');
const scenarios = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'scenarios.json'), 'utf8'));
const golden = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'golden.json'), 'utf8'));
const { runScenario } = createRequire(__filename)(path.join(fixtureDir, 'replay.cjs'));

describe('TaskQueueManager parity with the pre-port manager', () => {
    it('plays every recorded scenario', () => {
        expect(golden.scenarios.map((s: { name: string }) => s.name))
            .toEqual(scenarios.map((s: { name: string }) => s.name));
    });

    for (const [i, scenario] of scenarios.entries()) {
        it(scenario.name, () => {
            const trace = JSON.parse(JSON.stringify(runScenario(TaskQueueManager, scenario)));
            expect(trace).toEqual(golden.scenarios[i].trace);
        });
    }
});
