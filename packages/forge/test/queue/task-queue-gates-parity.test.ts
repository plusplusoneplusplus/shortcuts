/**
 * TaskQueueManager end to end against the manager it was before its
 * repository gates moved to Rust (coc-native's `NativeTaskQueueState`).
 *
 * `golden.json` holds each scenario's trace as the pre-port manager played
 * it: every call's result, the events it emitted, the queue, running set and
 * history, and the state `getStats()` reported after it. The same
 * `replay.cjs` plays it here against the current manager.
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
    'rust', 'core', 'tests', 'fixtures', 'queue_gates');
const scenarios = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'scenarios.json'), 'utf8'));
const golden = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'golden.json'), 'utf8'));
const { runScenario } = createRequire(__filename)(path.join(fixtureDir, 'replay.cjs'));
const gate = { chainId: 'c1', implementTaskId: 't1' };

describe('TaskQueueManager gate parity with the pre-port manager', () => {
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

    it('hands out copies of the gates', () => {
        const manager = new TaskQueueManager();
        manager.restoreRepoGate('r1', { ...gate, commitShas: ['a'] });
        const copy = manager.getRepoGate('r1')!;
        copy.commitShas!.push('b');
        manager.getRepoGates().get('r1')!.reason = 'changed';
        expect(manager.getRepoGate('r1')).toEqual({ ...gate, commitShas: ['a'] });
    });

    it('emits gate events only for real changes', () => {
        const manager = new TaskQueueManager();
        const changes: string[] = [];
        manager.on('change', (event: { type: string }) => changes.push(event.type));
        manager.restoreRepoGate('r1', gate);
        expect(manager.recordRepoGateBaseline('r1', 'c2', 't1', 'sha')).toBe(false);
        expect(manager.recordRepoGateSubmission('r2', 'c1', { submissionStatus: 'pending' })).toBe(false);
        expect(manager.releaseRepoGate('r1', 'c2')).toBe(false);
        expect(changes).toEqual([]);
        expect(manager.recordRepoGateSubmission('r1', 'c1', { submissionStatus: 'pending' })).toBe(true);
        expect(manager.releaseRepoGate('r1')).toBe(true);
        expect(changes).toEqual(['repo-gate-updated', 'repo-gate-released']);
    });
});
