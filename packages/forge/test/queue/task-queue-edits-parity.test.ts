/**
 * TaskQueueManager end to end against the manager it was before its queue
 * edits moved to Rust (coc-native's `NativeTaskQueueState` and the forge
 * queue rules): the admission checks, the freeze and task-delay limits with
 * a timed freeze's deadline, and the index rules of moving a task and of
 * inserting a pause marker.
 *
 * `golden.json` holds each scenario's trace as the pre-port manager played
 * it: every call's result (or the error it threw), the events it emitted,
 * the queue, running set and history, and each queued item's order fields.
 * The same `replay.cjs` plays it here against the current manager.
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
    'rust', 'core', 'tests', 'fixtures', 'queue_edits');
const scenarios = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'scenarios.json'), 'utf8'));
const golden = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'golden.json'), 'utf8'));
const { runScenario } = createRequire(__filename)(path.join(fixtureDir, 'replay.cjs'));

describe('TaskQueueManager edit parity with the pre-port manager', () => {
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

    it('throws a RangeError for a freeze or a cooldown outside the limits', () => {
        const manager = new TaskQueueManager();
        const id = manager.enqueue({ type: 'custom', priority: 'normal', payload: {}, config: {} });
        expect(() => manager.freezeTask(id, 0)).toThrow(RangeError);
        expect(() => manager.freezeTask(id, '2' as unknown as number)).toThrow(RangeError);
        expect(() => manager.setTaskDelayMinutes('all', undefined as unknown as null)).toThrow(RangeError);
        expect(manager.getTask(id)?.frozen).toBeFalsy();
    });

    it('reads an options cap that is not a number as the comparison did', () => {
        const manager = new TaskQueueManager({ maxQueueSize: undefined });
        manager.enqueue({ type: 'custom', priority: 'normal', payload: {}, config: {} });
        expect(manager.size()).toBe(1);
        const capped = new TaskQueueManager({ maxQueueSize: '1' as unknown as number });
        capped.enqueue({ type: 'custom', priority: 'normal', payload: {}, config: {} });
        expect(() => capped.enqueue({ type: 'custom', priority: 'normal', payload: {}, config: {} }))
            .toThrow('Queue is full (max size: 1)');
    });
});
