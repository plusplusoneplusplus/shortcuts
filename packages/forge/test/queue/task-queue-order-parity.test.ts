/**
 * TaskQueueManager end to end against the manager it was before its queue
 * order and running set moved to Rust (coc-native's `NativeTaskQueueState`).
 *
 * `golden.json` holds each scenario's trace as the pre-port manager played
 * it: every call's result, the events it emitted, the queue, running set and
 * history, and the order the native state must hold after it. The same
 * `replay.cjs` plays it here against the current manager, and after every
 * step checks that what the native state holds matches the task objects.
 */

import * as fs from 'fs';
import { createRequire } from 'module';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import { TaskQueueManager } from '../../src/queue';
import type { NativeQueueOrderItem, NativeTaskQueueState } from '@plusplusoneplusplus/coc-native';

// The fixture lives with the Rust tests in coc-native; locate that package
// through module resolution rather than a path into its source tree.
const nativeEntry = createRequire(__filename).resolve('@plusplusoneplusplus/coc-native');
const fixtureDir = path.join(path.resolve(path.dirname(nativeEntry), '..', '..'),
    'rust', 'core', 'tests', 'fixtures', 'queue_order');
const scenarios = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'scenarios.json'), 'utf8'));
const golden = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'golden.json'), 'utf8'));
const { runScenario } = createRequire(__filename)(path.join(fixtureDir, 'replay.cjs'));

interface OrderState {
    queue: Record<string, unknown>[];
    running: Record<string, unknown>[];
    history: { id: string; status: string }[];
}

/** An item as the native order holds it, spelled as the replay projects it. */
function stored({ status, entry }: NativeQueueOrderItem): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(entry)) if (value !== undefined && value !== null) out[key] = value;
    if (status !== undefined && status !== null) out.status = status;
    return out;
}

/** The native order matches the task objects: queued items field for field. */
function checkSynced(manager: unknown, observed: OrderState): void {
    const state = (manager as { state: NativeTaskQueueState }).state;
    expect(state.queuedItems().map(stored)).toEqual(observed.queue);
    // Running tasks are re-read when an admission plans, since the executor
    // rebinds their process in place; ids and statuses always match.
    const brief = (item: Record<string, unknown>) => [item.id, item.status];
    expect(state.runningItems().map(stored).map(brief)).toEqual(observed.running.map(brief));
    expect(state.historyStatuses()).toEqual(observed.history);
}

describe('TaskQueueManager order parity with the pre-port manager', () => {
    it('plays every recorded scenario', () => {
        expect(golden.scenarios.map((s: { name: string }) => s.name))
            .toEqual(scenarios.map((s: { name: string }) => s.name));
    });

    for (const [i, scenario] of scenarios.entries()) {
        it(scenario.name, () => {
            const trace = JSON.parse(JSON.stringify(runScenario(TaskQueueManager, scenario, undefined, checkSynced)));
            expect(trace).toEqual(golden.scenarios[i].trace);
        });
    }

    it('re-reads a running task the executor rebound before planning an admission', () => {
        const manager = new TaskQueueManager();
        manager.enqueue({ id: 'c1', type: 'chat', priority: 'normal', payload: {}, config: {} });
        const running = manager.markStarted('c1')!;
        running.processId = 'p1';
        manager.enqueue({ id: 'f1', processId: 'p1', type: 'custom', priority: 'normal', payload: {}, config: {} });
        expect(manager.getTask('f1')!.config.processPredecessorId).toBe('c1');
        expect(manager.peek()).toBeUndefined();
        manager.markCompleted('c1');
        expect(manager.peek()?.id).toBe('f1');
    });
});
