/** Pull request watches that coc-server owns: what this process tells it and does for it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { FrontPrWatches, prWatchesFrontRegistration, type FrontPrWatchesDeps } from '../../../src/server/triggers/front-pr-watches';
import { TriggerStore } from '../../../src/server/triggers/trigger-store';
import type { ConditionMonitorEvent, Trigger } from '../../../src/server/triggers/trigger-types';

const EVENT: ConditionMonitorEvent = {
    type: 'condition-monitor', monitor: 'ci-failure', originId: 'o', prId: '7', pollIntervalMs: 60_000, lastSeenChecks: { b: 'success', a: 'failure' },
    repairDelivery: { id: 'r1', prompt: 'Fix CI', state: 'pending', attempts: 1, headSha: 'abc', prAutoFix: { kind: 'ci', prNumber: '7' } },
};
const WATCH: Trigger = {
    id: 'trigger_1', workspaceId: 'ws', processId: 'chat', status: 'active', event: EVENT, inFlight: true,
    action: { type: 'send-message', processId: 'chat', prompt: 'Fix', mode: 'autopilot' },
    createdAt: '2026-01-01T00:00:00.000Z', expiresAt: null, lastTickAt: null, nextTickAt: null, revision: 1,
};

describe('pull request watches kept by coc-server', () => {
    let db: NativeDatabase;
    beforeEach(() => { db = new NativeDatabase(':memory:'); });
    afterEach(() => db.close());

    function setUp(over: Partial<FrontPrWatchesDeps> = {}) {
        const store = new TriggerStore(db);
        store.insert(WATCH);
        const call = vi.fn(async (): Promise<unknown> => null);
        const deps = {
            store,
            resolveEvaluator: () => ({ evaluate: vi.fn(async (trigger: Trigger) => ({ fire: true, event: trigger.event })) }),
            actionExecutor: { execute: vi.fn(async () => {}) },
            emit: vi.fn(), steer: vi.fn(async () => true), notify: vi.fn(async () => false), onPrSettled: vi.fn(),
            readPrHead: async () => ({ prStatus: 'merged' }),
            ...over,
        };
        const watches = new FrontPrWatches(deps, { call } as never);
        return { deps, call, watches, front: prWatchesFrontRegistration({ prWatches: watches }) };
    }

    it('names each change', async () => {
        const { call, watches } = setUp();
        watches.armAll();
        watches.arm(WATCH);
        watches.disarm('trigger_1');
        await watches.onActionComplete('trigger_1', true, 'r1');
        await watches.releaseStaleRepair('trigger_1', 'r1', 'the PR is merged');
        watches.shutdownAll();
        expect(call.mock.calls).toEqual([
            ['pr_watches', 'changed', { id: 'trigger_1' }],
            ['pr_watches', 'changed', { id: 'trigger_1' }],
            ['pr_watches', 'done', { id: 'trigger_1', success: true, deliveryId: 'r1' }],
            ['pr_watches', 'release', { id: 'trigger_1', deliveryId: 'r1', reason: 'the PR is merged' }],
            ['pr_watches', 'stop', {}],
        ]);
    });

    it('says why a repair by hand did not start', async () => {
        const { call, watches } = setUp();
        call.mockResolvedValueOnce({ error: null });
        await watches.repairNow('trigger_1');
        call.mockResolvedValueOnce({ error: 'not signed in' });
        await expect(watches.repairNow('trigger_1')).rejects.toThrow(/^not signed in$/);
    });

    it('still judges a waiting fix here', async () => {
        expect(await setUp().watches.findStaleRepairReason('trigger_1', 'r1')).toBe('the PR is merged');
    });

    it('reads the pull request and reaches the chat for coc-server', async () => {
        const { deps, front } = setUp();
        const queries = front.queries!;
        const trigger = JSON.stringify(WATCH);
        expect(await queries['pr-watch-evaluate']({ trigger, manualCi: false })).toEqual({ outcome: JSON.stringify({ fire: true, event: EVENT }) });
        expect(await queries['pr-watch-deliver']({ trigger })).toEqual({});
        expect(deps.actionExecutor.execute).toHaveBeenCalledWith(WATCH, WATCH.action, 'Fix CI', { kind: 'ci', prNumber: '7' });
        expect(await queries['pr-watch-steer']({ trigger, receiptId: 'n1', text: 'Conflict' })).toBe(true);
        expect(await queries['pr-watch-notify']({ trigger, receiptId: 'n2', text: 'Gave up' })).toBe(false);
        expect(deps.notify).toHaveBeenCalledWith(WATCH, 'n2', 'Gave up');
        const settled = { status: 'merged', prNumber: '7' };
        expect(await queries['pr-watch-settled']({ trigger, settled: JSON.stringify(settled) })).toEqual({});
        expect(deps.onPrSettled).toHaveBeenCalledWith(WATCH, settled);
        front.events!['pr-watch-changed'].handle({ type: 'trigger-fired', id: 'trigger_1' });
        expect(deps.emit).toHaveBeenCalledWith({ type: 'trigger-fired', trigger: expect.objectContaining({ id: 'trigger_1' }) });
    });

    it('answers a failure, and refuses a call without a watch', async () => {
        const { front } = setUp({
            resolveEvaluator: () => ({ evaluate: async () => { throw new Error('not signed in'); } }),
            actionExecutor: { execute: async () => { throw new Error('no such chat'); } },
        });
        const queries = front.queries!;
        const trigger = JSON.stringify(WATCH);
        expect(await queries['pr-watch-evaluate']({ trigger })).toEqual({ error: 'not signed in' });
        expect(await queries['pr-watch-deliver']({ trigger })).toEqual({ error: 'no such chat' });
        expect(await queries['pr-watch-deliver']({})).toBeUndefined();
        await expect(prWatchesFrontRegistration({ prWatches: undefined }).queries!['pr-watch-deliver']({ trigger })).resolves.toEqual({ error: 'coc-server does not own the pull request watches' });
    });
});
