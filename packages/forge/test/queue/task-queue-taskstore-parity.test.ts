/**
 * TaskQueueManager end to end against the manager it was before a task's
 * moves between the queue, the running set and the history, cancel
 * relinking, admission rollback and the stats moved to Rust
 * (coc-native's `NativeTaskQueueState`).
 *
 * `golden.json` holds each scenario's trace as the pre-port manager played
 * it on a virtual clock: every call's result, the events it emitted in
 * order, the queue, running set and history, and the order, stats and task
 * counts after it. The same `replay.cjs` plays it here against the current
 * manager.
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
    'rust', 'core', 'tests', 'fixtures', 'queue_taskstore');
const scenarios = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'scenarios.json'), 'utf8'));
const golden = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'golden.json'), 'utf8'));
const { runScenario } = createRequire(__filename)(path.join(fixtureDir, 'replay.cjs'));

describe('TaskQueueManager task bookkeeping parity with the pre-port manager', () => {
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

    it('keys stats as before: deadlines listed with their minutes, reasons only when set', () => {
        const manager = new TaskQueueManager();
        expect(Object.keys(manager.getStats())).toEqual([
            'queued', 'running', 'completed', 'failed', 'cancelled', 'total', 'isPaused', 'pausedUntil',
            'isDraining', 'pausedRepos', 'isAutopilotPaused', 'autopilotPausedUntil',
        ]);
        manager.setTaskDelayMinutes('all', 1);
        manager.pauseRepo('r', { type: 'manual' } as never);
        const stats = manager.getStats();
        expect(Object.keys(stats).slice(12)).toEqual(['taskDelayMinutes', 'taskDelayUntil', 'pauseReason']);
        expect(stats.taskDelayUntil).toBeUndefined();
        expect(stats.pauseReason).toEqual({ type: 'manual' });
    });

    it('resolves idle waiters once the last running task finishes', async () => {
        const manager = new TaskQueueManager();
        manager.enqueue({ id: 'a', type: 'custom', priority: 'normal', payload: {}, config: {} });
        let idle = false;
        const waiting = manager.waitUntilIdle().then(() => { idle = true; });
        manager.markStarted('a');
        await Promise.resolve();
        expect(idle).toBe(false);
        manager.markCompleted('a');
        await waiting;
        expect(idle).toBe(true);
        await manager.waitUntilIdle();
    });
});
