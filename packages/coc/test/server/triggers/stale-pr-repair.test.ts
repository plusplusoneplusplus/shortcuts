/**
 * Outdated CI auto-fix requests: a fix request buffered behind a running turn
 * is re-checked against the PR right before it would run, and dropped (no turn)
 * when a newer commit was pushed or the PR merged/closed. Uses the real
 * `CiFailureEvaluator` + `TriggerManager` over a fake PR status provider.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { NativeDatabase as Database } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore, TaskQueueManager, type PendingMessage, type ProcessStore } from '@plusplusoneplusplus/forge';
import { CLITaskExecutor } from '../../../src/server/queue/queue-executor-bridge';
import { createMockSDKService } from '../../helpers/mock-sdk-service';
import { TriggerStore } from '../../../src/server/triggers/trigger-store';
import { TriggerManager, type ActionExecutor } from '../../../src/server/triggers/trigger-manager';
import type { CiPrChecksSnapshot } from '@plusplusoneplusplus/coc-native';
import { CiFailureEvaluator } from '../../../src/server/triggers/ci-failure-evaluator';
import type { Trigger } from '../../../src/server/triggers/trigger-types';
import { dropStalePrRepairs, triggerWakeOf } from '../../../src/server/processes/stale-pr-repair';
import { createSchedulerStub } from '../../helpers/background-scheduler-stub';

const BASE = Date.parse('2026-01-01T00:00:00.000Z');
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

function makeTrigger(): Trigger {
    return {
        id: 'trigger_1', workspaceId: 'ws_a', processId: 'proc_a', status: 'active',
        event: {
            type: 'condition-monitor', monitor: 'ci-failure', originId: 'origin_1', prId: '42',
            pollIntervalMs: 60_000, lastSeenChecks: { build: 'success', lint: 'success' }, attemptSha: 'aaa',
        },
        action: { type: 'send-message', processId: 'proc_a', prompt: 'fix the CI', mode: 'autopilot' },
        inFlight: false, createdAt: '2026-01-01T00:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z',
        lastTickAt: null, nextTickAt: null, revision: 1,
    };
}

/** A fake chat that is mid-turn: every delivered fix request is buffered. */
function harness(options: { failDelivery?: boolean } = {}) {
    const pr: CiPrChecksSnapshot = {
        prStatus: 'open', prNumber: 42, headRef: 'feature', headSha: 'aaa', checksHeadSha: 'aaa',
        checks: [{ id: 'build', name: 'build', status: 'failure' }, { id: 'lint', name: 'lint', status: 'success' }],
    };
    let readError: Error | undefined;
    const fetcher = vi.fn(async () => {
        if (readError) throw readError;
        return structuredClone(pr);
    });
    const pending: PendingMessage[] = [];
    const store = {
        getProcess: vi.fn(async () => ({ id: 'proc_a', pendingMessages: [...pending] })),
        removePendingMessage: vi.fn(async (_processId: string, id: string) => {
            const index = pending.findIndex(message => message.id === id);
            if (index >= 0) pending.splice(index, 1);
            return [...pending];
        }),
    } as unknown as ProcessStore;
    const execute = vi.fn<ActionExecutor['execute']>(async (trigger, _action, prompt) => {
        if (options.failDelivery) throw new Error('chat busy');
        if (trigger.event.monitor !== 'ci-failure') return;
        pending.push({ id: `pm-${pending.length}`, content: prompt, createdAt: new Date(BASE).toISOString(),
            context: { source: 'trigger', triggerId: trigger.id, deliveryId: trigger.event.repairDelivery!.id } });
    });
    const triggers = new TriggerStore(new Database(':memory:'));
    const timer = createSchedulerStub('trigger:', () => clock.t);
    const clock = { t: BASE };
    const manager = new TriggerManager({
        store: triggers, scheduler: timer.scheduler,
        resolveEvaluator: () => new CiFailureEvaluator(fetcher),
        actionExecutor: { execute },
        readPrHead: () => fetcher(),
        now: () => clock.t,
    });
    triggers.insert(makeTrigger());
    manager.arm(triggers.getById('trigger_1')!);
    const tick = async () => { timer._fire('trigger_1'); await flush(); };
    const trigger = () => triggers.getById('trigger_1')!;
    const failReads = (error: Error | undefined) => { readError = error; };
    return { pr, pending, store, execute, manager, tick, trigger, clock, failReads };
}

describe('outdated CI auto-fix requests', () => {
    it('records the failing head on the fix request', async () => {
        const h = harness();
        await h.tick();
        const event = h.trigger().event;
        expect(event.monitor === 'ci-failure' && event.repairDelivery?.headSha).toBe('aaa');
        expect(triggerWakeOf(h.pending[0])).toEqual({ triggerId: 'trigger_1', deliveryId: expect.any(String) });
    });

    it('skips a waiting request once a newer commit was pushed, and lets the monitor judge the new head', async () => {
        const h = harness();
        await h.tick();
        expect(h.pending).toHaveLength(1);
        Object.assign(h.pr, { headSha: 'bbb', checksHeadSha: 'bbb' });

        expect(await dropStalePrRepairs(h.store, 'proc_a', h.manager)).toBe(1);
        expect(h.pending).toHaveLength(0);
        expect(h.trigger()).toMatchObject({ inFlight: false, event: {
            repairStatus: expect.stringContaining('newer commit bbb'),
        } });
        expect(h.trigger().event).not.toHaveProperty('repairDelivery');

        // The new head still fails on its own: that is a fresh request.
        await h.tick();
        expect(h.execute).toHaveBeenCalledTimes(2);
        expect(h.pending).toHaveLength(1);
    });

    it('skips a waiting request once the PR merged', async () => {
        const h = harness();
        await h.tick();
        h.pr.prStatus = 'merged';
        expect(await dropStalePrRepairs(h.store, 'proc_a', h.manager)).toBe(1);
        expect(h.pending).toHaveLength(0);
        expect(h.trigger().event).toMatchObject({ repairStatus: expect.stringContaining('merged') });
    });

    it('skips a waiting request once the monitor stopped because the PR closed', async () => {
        const h = harness();
        await h.tick();
        h.pr.prStatus = 'closed';
        await h.tick();
        expect(h.trigger().status).toBe('disarmed');
        expect(await dropStalePrRepairs(h.store, 'proc_a', h.manager)).toBe(1);
        expect(h.pending).toHaveLength(0);
    });

    it('delivers a request whose head is still failing, exactly once', async () => {
        const h = harness();
        await h.tick();
        // More failures on the same head while the request waits: no second request.
        h.pr.checks[1].status = 'failure';
        await h.tick();
        await h.tick();
        expect(h.execute).toHaveBeenCalledTimes(1);
        expect(h.pending).toHaveLength(1);

        expect(await dropStalePrRepairs(h.store, 'proc_a', h.manager)).toBe(0);
        expect(h.pending).toHaveLength(1);
        expect(h.trigger().inFlight).toBe(true);
    });

    it('keeps the request when the PR cannot be read', async () => {
        const h = harness();
        await h.tick();
        h.failReads(new Error('rate limited'));
        expect(await dropStalePrRepairs(h.store, 'proc_a', h.manager)).toBe(0);
        expect(h.pending).toHaveLength(1);
    });

    it('leaves other buffered messages alone', async () => {
        const h = harness();
        h.pending.push({ id: 'user', content: 'hello', createdAt: new Date(BASE).toISOString() });
        await h.tick();
        Object.assign(h.pr, { headSha: 'bbb', checksHeadSha: 'bbb' });
        expect(await dropStalePrRepairs(h.store, 'proc_a', h.manager, ['user'])).toBe(0);
        expect(await dropStalePrRepairs(h.store, 'proc_a', h.manager)).toBe(1);
        expect(h.pending.map(message => message.id)).toEqual(['user']);
    });

    it('does not retry delivering a request for a head the PR has moved past', async () => {
        const h = harness({ failDelivery: true });
        await h.tick();
        expect(h.execute).toHaveBeenCalledTimes(1);
        expect(h.trigger()).toMatchObject({ inFlight: true, event: { repairDelivery: { state: 'pending' } } });
        Object.assign(h.pr, { headSha: 'bbb', checksHeadSha: 'bbb', checks: [{ id: 'build', name: 'build', status: 'pending' }] });
        h.clock.t = BASE + 120_000;
        await h.tick();
        expect(h.execute).toHaveBeenCalledTimes(1);
        expect(h.trigger()).toMatchObject({ inFlight: false, event: {
            repairStatus: expect.stringContaining('newer commit bbb'),
        } });
    });
});

describe('draining a buffered fix request after the chat\'s turn', () => {
    let directory: string | undefined;
    let openStore: SqliteProcessStore | undefined;
    afterEach(() => {
        // Windows can't delete the folder while the SQLite file is still open.
        openStore?.close();
        openStore = undefined;
        if (directory) fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    async function setup(staleReason: string | undefined) {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-pr-repair-'));
        const store = new SqliteProcessStore({ dbPath: path.join(directory, 'processes.db') });
        openStore = store;
        await store.addProcess({
            id: 'queue_owner', type: 'chat', status: 'completed', promptPreview: 'Open a PR', startTime: new Date(),
            workingDirectory: directory, metadata: { workspaceId: 'ws', provider: 'copilot' },
        });
        await store.appendPendingMessage('queue_owner', {
            id: 'fix', content: 'The CI for PR #42 is failing', createdAt: new Date(BASE).toISOString(),
            context: { source: 'trigger', triggerId: 'trigger_1', deliveryId: 'delivery_1' },
        });
        const judge = {
            findStaleRepairReason: vi.fn(async () => staleReason),
            releaseStaleRepair: vi.fn(),
            onActionComplete: vi.fn(),
        };
        const queue = new TaskQueueManager();
        const executor = new CLITaskExecutor(store, { aiService: createMockSDKService().service,
            runtime: { getTriggerInfra: () => ({ manager: judge } as never) } });
        executor.setQueueManager(queue);
        const drain = () => (executor as unknown as { drainPendingMessages(id: string, taskId: string): Promise<void> })
            .drainPendingMessages('queue_owner', 'prior-turn');
        return { store, judge, queue, drain };
    }

    it('drops an outdated request without creating a turn', async () => {
        const { store, judge, queue, drain } = await setup('a newer commit bbbbbbb was pushed');
        await drain();
        const proc = await store.getProcess('queue_owner');
        expect(proc?.pendingMessages ?? []).toHaveLength(0);
        expect(proc?.conversationTurns ?? []).toHaveLength(0);
        expect(queue.getAll()).toEqual([]);
        expect(judge.findStaleRepairReason).toHaveBeenCalledWith('trigger_1', 'delivery_1');
        expect(judge.releaseStaleRepair).toHaveBeenCalledWith('trigger_1', 'delivery_1', 'a newer commit bbbbbbb was pushed');
    });

    it('runs a request that still applies', async () => {
        const { store, judge, queue, drain } = await setup(undefined);
        await drain();
        expect(queue.getAll()).toHaveLength(1);
        expect((await store.getProcess('queue_owner'))?.conversationTurns).toHaveLength(1);
        expect(judge.releaseStaleRepair).not.toHaveBeenCalled();
    });
});
