/**
 * TaskQueueManager end to end against the manager it was before its history
 * bookkeeping and pause reasons moved to Rust (coc-native's
 * `NativeTaskQueueState`).
 *
 * `golden.json` holds each scenario's trace as the pre-port manager played
 * it: every call's result, the events it emitted, the queue, running set and
 * history, and after it the history entries, reachable statuses,
 * `getStats()` and every pause reason. The same `replay.cjs` plays it here
 * against the current manager, and after every step checks that the native
 * history matches the task objects the manager keeps.
 */

import * as fs from 'fs';
import { createRequire } from 'module';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import { TaskQueueManager } from '../../src/queue';
import type { NativeTaskQueueState } from '@plusplusoneplusplus/coc-native';

// The fixture lives with the Rust tests in coc-native; locate that package
// through module resolution rather than a path into its source tree.
const nativeEntry = createRequire(__filename).resolve('@plusplusoneplusplus/coc-native');
const fixtureDir = path.join(path.resolve(path.dirname(nativeEntry), '..', '..'),
    'rust', 'core', 'tests', 'fixtures', 'queue_history');
const scenarios = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'scenarios.json'), 'utf8'));
const golden = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'golden.json'), 'utf8'));
const { runScenario } = createRequire(__filename)(path.join(fixtureDir, 'replay.cjs'));

interface HistoryState {
    history: { id: string; status: string | null }[];
}

/** The native history matches the task objects, entry by entry. */
function checkSynced(manager: unknown, observed: HistoryState): void {
    const { state, history } = manager as { state: NativeTaskQueueState; history: Map<number, { id: string }> };
    const items = state.historyItems();
    expect(items.map(({ id, status }) => ({ id, status: status ?? null }))).toEqual(observed.history);
    expect(items.map(({ key }) => history.get(key)?.id)).toEqual(observed.history.map(e => e.id));
    // Trimmed and removed entries leave no task objects behind.
    expect(history.size).toBe(items.length);
}

describe('TaskQueueManager history parity with the pre-port manager', () => {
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

    it('hands out pause reasons as copies of what was paused with', () => {
        const manager = new TaskQueueManager();
        const reason = { taskId: 't1', displayName: 'failed', failedAt: '2024-01-01' };
        manager.pauseRepo('r1', reason);
        expect(manager.getPauseReason('r1')).toEqual(reason);
        expect(manager.getStats().pauseReason).toEqual(reason);
        expect(JSON.stringify(manager.getPauseReason('r1'))).toBe(JSON.stringify(reason));
    });
});
