/**
 * Unit tests for `TriggerManager` — the generic event→action core:
 * arm/tick/fire, disarm, restore-from-persistence, in-flight suppression,
 * evaluator-requested auto-disarm, and TTL expiry.
 *
 * Uses an in-memory SQLite-backed `TriggerStore`, a fake timer registry, and
 * fake evaluator/action-executor.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NativeDatabase as Database } from '@plusplusoneplusplus/coc-native';
import { TriggerStore } from '../../../src/server/triggers/trigger-store';
import { BASE_MOVED_RECHECK_MS, TriggerManager } from '../../../src/server/triggers/trigger-manager';
import type {
    EvaluationOutcome,
    EventEvaluator,
    ActionExecutor,
    TriggerManagerDeps,
} from '../../../src/server/triggers/trigger-manager';
import type { PrMergedMonitorEvent, Trigger, TriggerAction, TriggerEvent } from '../../../src/server/triggers/trigger-types';
import { createSchedulerStub } from '../../helpers/background-scheduler-stub';

// ============================================================================
// Helpers & fakes
// ============================================================================

const BASE = Date.parse('2026-01-01T00:00:00.000Z');

function makeTrigger(overrides: Partial<Trigger> = {}): Trigger {
    return {
        id: overrides.id ?? 'trigger_1',
        workspaceId: overrides.workspaceId ?? 'ws_a',
        processId: overrides.processId ?? 'proc_a',
        status: overrides.status ?? 'active',
        event: overrides.event ?? {
            type: 'condition-monitor',
            monitor: 'ci-failure',
            originId: 'origin_1',
            prId: '42',
            pollIntervalMs: 60_000,
            lastSeenChecks: { build: 'success' },
        },
        action: overrides.action ?? {
            type: 'send-message',
            processId: 'proc_a',
            prompt: 'fix the CI',
            mode: 'autopilot',
        },
        inFlight: overrides.inFlight ?? false,
        createdAt: overrides.createdAt ?? '2026-01-01T00:00:00.000Z',
        expiresAt: 'expiresAt' in overrides ? overrides.expiresAt! : '2099-01-01T00:00:00.000Z',
        lastTickAt: 'lastTickAt' in overrides ? overrides.lastTickAt! : null,
        nextTickAt: 'nextTickAt' in overrides ? overrides.nextTickAt! : null,
        revision: overrides.revision ?? 1,
        ...(overrides.binding ? { binding: overrides.binding } : {}),
    };
}


function fakeEvaluator(outcome: EvaluationOutcome | (() => EvaluationOutcome)): EventEvaluator {
    return {
        evaluate: vi.fn(async () => (typeof outcome === 'function' ? outcome() : outcome)),
    };
}

type ActionCall = { trigger: Trigger; action: TriggerAction; prompt: string; prAutoFix?: Parameters<ActionExecutor['execute']>[3] };

function fakeActionExecutor(): ActionExecutor & { calls: ActionCall[] } {
    const calls: ActionCall[] = [];
    return {
        calls,
        execute: vi.fn(async (trigger, action, prompt, prAutoFix) => { calls.push({ trigger, action, prompt, prAutoFix }); }),
    };
}

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

interface Harness {
    store: TriggerStore;
    timer: ReturnType<typeof createSchedulerStub>;
    manager: TriggerManager;
    action: ReturnType<typeof fakeActionExecutor>;
    clock: { t: number };
}

function makeManager(
    evaluator: EventEvaluator,
    opts: {
        action?: ReturnType<typeof fakeActionExecutor>;
        emit?: TriggerManagerDeps['emit'];
        notify?: TriggerManagerDeps['notify'];
        steer?: TriggerManagerDeps['steer'];
        onPrSettled?: TriggerManagerDeps['onPrSettled'];
    } = {},
): Harness {
    const store = new TriggerStore(new Database(':memory:'));
    const timer = createSchedulerStub('trigger:', () => clock.t);
    const action = opts.action ?? fakeActionExecutor();
    const clock = { t: BASE };
    const manager = new TriggerManager({
        store,
        scheduler: timer.scheduler,
        resolveEvaluator: () => evaluator,
        actionExecutor: action,
        emit: opts.emit,
        ...(opts.notify ? { notify: opts.notify } : {}),
        ...(opts.steer ? { steer: opts.steer } : {}),
        ...(opts.onPrSettled ? { onPrSettled: opts.onPrSettled } : {}),
        now: () => clock.t,
    });

    return { store, timer, manager, action, clock };
}

// ============================================================================
// Tests
// ============================================================================

describe('TriggerManager', () => {
    let h: Harness;

    it('delivers an evaluator notice to the owner thread once, and retries while deferred', async () => {
        const notify = vi.fn<NonNullable<TriggerManagerDeps['notify']>>()
            .mockResolvedValueOnce(false)
            .mockResolvedValue(true);
        h = makeManager({ evaluate: vi.fn(async t => ({
            fire: false, event: t.event,
            ...(t.event.monitor === 'ci-failure' && t.event.conflictNoticeKey === 'k' ? {} : { notice: { key: 'k', text: 'Auto-fix gave up' } }),
        })) }, { notify });
        h.store.insert(makeTrigger());
        h.manager.arm(h.store.getById('trigger_1')!);
        h.timer._fire('trigger_1');
        await flush();
        expect(notify).toHaveBeenCalledTimes(1);
        expect(h.store.getById('trigger_1')!.event).not.toHaveProperty('conflictNoticeKey');
        h.timer._fire('trigger_1');
        await flush();
        expect(notify).toHaveBeenCalledTimes(2);
        const [trigger, receipt, text] = notify.mock.calls[1];
        expect(trigger.id).toBe('trigger_1');
        expect(receipt).toMatch(/^pr-repair-notice:trigger_1:[0-9a-f]{16}$/);
        expect(text).toBe('Auto-fix gave up');
        expect(h.store.getById('trigger_1')!.event).toMatchObject({ conflictNoticeKey: 'k' });
        h.timer._fire('trigger_1');
        await flush();
        expect(notify).toHaveBeenCalledTimes(2);
    });

    it('keeps the PR auto-fix marker on the durable receipt and hands it to delivery beside the unchanged prompt', async () => {
        const prAutoFix = { kind: 'conflict' as const, prNumber: '1623', prUrl: 'https://github.com/o/r/pull/1623' };
        h = makeManager({ evaluate: vi.fn(async t => ({ fire: true, event: t.event, actionPrompt: 'Repair prompt', prAutoFix })) });
        h.store.insert(makeTrigger());
        await h.manager.repairNow('trigger_1');
        expect(h.action.calls).toHaveLength(1);
        expect(h.action.calls[0].prompt).toBe('Repair prompt');
        expect(h.action.calls[0].prAutoFix).toEqual(prAutoFix);
        const event = h.store.getById('trigger_1')!.event;
        if (event.monitor !== 'ci-failure') throw new Error('Expected CI monitor');
        expect(event.repairDelivery).toMatchObject({ prompt: 'Repair prompt', prAutoFix });
    });

    it('does not release a new PR repair writer on a stale or unqualified completion callback', async () => {
        h = makeManager({ evaluate: vi.fn(async t => ({ fire: true, event: t.event })) });
        h.store.insert(makeTrigger());
        await h.manager.repairNow('trigger_1');
        const event = h.store.getById('trigger_1')!.event;
        if (event.monitor !== 'ci-failure') throw new Error('Expected CI monitor');
        h.manager.onActionComplete('trigger_1', true, 'older-receipt');
        h.manager.onActionComplete('trigger_1', true);
        expect(h.store.getById('trigger_1')?.inFlight).toBe(true);
        h.manager.onActionComplete('trigger_1', true, event.repairDelivery?.id);
        expect(h.store.getById('trigger_1')?.inFlight).toBe(false);
    });
    it('serializes manual and automatic repairs across clones of a provider-qualified PR', async () => {
        const event = { ...makeTrigger().event, prKey: 'github:github.com:example/repo:42' };
        h = makeManager({ evaluate: vi.fn(async t => ({ fire: true, event: t.event, actionPrompt: 'Repair' })) });
        const first = makeTrigger({ id: 'one', event });
        const other = makeTrigger({ id: 'two', workspaceId: 'clone', processId: 'other', event: { ...event } });
        h.store.insert(first);
        h.store.insert(other);
        await h.manager.repairNow(first.id);
        await expect(h.manager.repairNow(other.id)).rejects.toThrow('writer');
        expect(h.action.calls).toHaveLength(1);
        expect(h.store.getById(other.id)?.inFlight).toBe(false);
        h.manager.onActionComplete(first.id, true, h.action.calls[0].trigger.event.repairDelivery?.id);
        await h.manager.repairNow(other.id);
        expect(h.action.calls).toHaveLength(2);
    });

    it('does not conflate the same PR number on different providers or repositories', async () => {
        h = makeManager({ evaluate: vi.fn(async t => ({ fire: true, event: t.event })) });
        for (const [id, prKey] of [
            ['gh', 'github:github.com:example/repo:42'],
            ['ado', 'ado:dev.azure.com:org/project/repo:42'],
            ['other', 'github:github.com:example/other:42'],
        ]) {
            const trigger = makeTrigger({ id, event: { ...makeTrigger().event, originId: id, prKey } });
            h.store.insert(trigger);
            await h.manager.repairNow(id);
        }
        expect(h.action.calls).toHaveLength(3);
    });

    it('keeps a stopped monitor writer reserved until its already admitted repair completes', async () => {
        const event = { ...makeTrigger().event, prKey: 'github:github.com:example/repo:42' };
        h = makeManager({ evaluate: vi.fn(async t => ({ fire: true, event: t.event })) });
        h.store.insert(makeTrigger({ id: 'stopped', status: 'disarmed', event, inFlight: true }));
        h.store.insert(makeTrigger({ id: 'new', event }));
        await expect(h.manager.repairNow('new')).rejects.toThrow('writer');
        h.manager.onActionComplete('stopped', true);
        await h.manager.repairNow('new');
        expect(h.action.calls).toHaveLength(1);
    });

    it('suppresses duplicate asynchronous evaluation/admission on the same monitor', async () => {
        let release!: () => void;
        const wait = new Promise<void>(resolve => { release = resolve; });
        h = makeManager({ evaluate: vi.fn(async t => { await wait; return { fire: true, event: t.event }; }) });
        h.store.insert(makeTrigger());
        const first = h.manager.repairNow('trigger_1');
        await expect(h.manager.repairNow('trigger_1')).rejects.toThrow('already in flight');
        release();
        await first;
        expect(h.action.calls).toHaveLength(1);
    });

    it('releases failed delivery admission with a visible backoff but not an unbounded repair loop', async () => {
        const action = fakeActionExecutor();
        action.execute = vi.fn().mockRejectedValue(new Error('No permission'));
        const event = { ...makeTrigger().event, conflictAwaitingHead: 'head', conflictAttempts: { key: 1 } };
        h = makeManager(fakeEvaluator({ fire: true, event }), { action });
        h.store.insert(makeTrigger());
        await expect(h.manager.repairNow('trigger_1')).rejects.toThrow('No permission');
        expect(h.store.getById('trigger_1')).toMatchObject({ inFlight: true, event: {
            conflictAttempts: { key: 1 }, repairDelivery: { state: 'pending', attempts: 1, retryAt: BASE + 120_000 },
            repairStatus: expect.stringContaining('delivery failed'),
        } });
        h.timer._fire('trigger_1');
        await flush();
        expect(action.execute).toHaveBeenCalledTimes(1);
        h.clock.t = BASE + 120_000;
        h.timer._fire('trigger_1');
        await flush();
        expect(action.execute).toHaveBeenCalledTimes(2);
        expect(h.store.getById('trigger_1')).toMatchObject({ event: {
            repairDelivery: { state: 'blocked', attempts: 2 }, repairStatus: expect.stringContaining('exhausted'),
        } });
        h.timer._fire('trigger_1');
        await flush();
        expect(action.execute).toHaveBeenCalledTimes(2);
    });

    it('deduplicates conflict history across monitors even after the previous writer finishes', async () => {
        const key = 'provider/head/base';
        h = makeManager({ evaluate: vi.fn(async t => ({
            fire: true, event: { ...t.event, conflictAttemptKey: key, conflictAwaitingHead: 'head' },
            repairKind: 'conflict',
        })) });
        const event = { ...makeTrigger().event, prKey: 'github:host:example/repo:42' };
        h.store.insert(makeTrigger({ id: 'previous', event: { ...event, conflictAttempts: { [key]: 1 } } }));
        h.store.insert(makeTrigger({ id: 'duplicate', event }));
        await expect(h.manager.repairNow('duplicate')).rejects.toThrow('already has a repair attempt');
        expect(h.action.calls).toHaveLength(0);
        expect(h.store.getById('duplicate')).toMatchObject({ event: {
            repairStatus: expect.stringContaining('owner chat'),
        } });
    });

    it.each(['paused', 'disarmed', 'removed'] as const)(
        'does not resurrect a %s rule when an in-flight evaluator fails', async status => {
            const trigger = makeTrigger();
            h = makeManager({ evaluate: vi.fn(async () => {
                if (status === 'removed') h.store.delete(trigger.id);
                else h.store.update({ ...trigger, status, revision: 2, nextTickAt: null });
                throw new Error('Provider read failed');
            }) });
            h.store.insert(trigger);
            h.manager.arm(trigger);
            h.timer._fire(trigger.id);
            await flush();
            expect(h.timer.has(trigger.id)).toBe(false);
            expect(h.store.getById(trigger.id)?.status).toBe(status === 'removed' ? undefined : status);
            expect(h.action.calls).toEqual([]);
        });

    it('does not admit or rearm a wake after shutdown while evaluation is in flight', async () => {
        const trigger = makeTrigger();
        h = makeManager({ evaluate: vi.fn(async () => {
            h.manager.shutdownAll();
            return { fire: true, event: trigger.event };
        }) });
        h.store.insert(trigger);
        h.manager.arm(trigger);
        h.timer._fire(trigger.id);
        await flush();
        expect(h.action.calls).toEqual([]);
        expect(h.timer.has(trigger.id)).toBe(false);
        expect(h.store.getById(trigger.id)).toEqual(trigger);
    });

    describe('arm + tick → fire', () => {
        beforeEach(() => {
            const failing: TriggerEvent = {
                type: 'condition-monitor', monitor: 'ci-failure', originId: 'o', prId: '42',
                pollIntervalMs: 60_000, lastSeenChecks: { build: 'failure' },
            };
            h = makeManager(fakeEvaluator({ fire: true, event: failing, actionPrompt: 'go fix PR 42' }));
        });

        it('arms a timer and, on tick, fires the action and sets the in-flight guard', async () => {
            const trigger = makeTrigger();
            h.store.insert(trigger);
            h.manager.arm(trigger);
            expect(h.timer.has('trigger_1')).toBe(true);

            h.timer._fire('trigger_1');
            await flush();

            expect(h.action.calls).toHaveLength(1);
            expect(h.action.calls[0].prompt).toBe('go fix PR 42');
            const persisted = h.store.getById('trigger_1')!;
            expect(persisted.inFlight).toBe(true);
            expect(persisted.event.lastSeenChecks).toEqual({ build: 'failure' });
            expect(persisted.nextTickAt).toBe(new Date(BASE + 60_000).toISOString());
            // Reschedules another tick after firing.
            expect(h.timer.has('trigger_1')).toBe(true);
        });

        it('emits a trigger-fired change event', async () => {
            const emit = vi.fn();
            h = makeManager(
                fakeEvaluator({ fire: true, event: makeTrigger().event }),
                { emit },
            );
            const trigger = makeTrigger();
            h.store.insert(trigger);
            h.manager.arm(trigger);
            h.timer._fire('trigger_1');
            await flush();
            expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'trigger-fired' }));
        });

        it('does not fire when status is not active', async () => {
            const trigger = makeTrigger({ status: 'active' });
            h.store.insert(trigger);
            h.manager.arm(trigger);
            // Flip to paused after arming, before the tick.
            h.store.update({ ...trigger, status: 'paused' });
            h.timer._fire('trigger_1');
            await flush();
            expect(h.action.calls).toHaveLength(0);
        });
    });

    describe('disarm', () => {
        it('cancels the timer without mutating persisted state', () => {
            h = makeManager(fakeEvaluator({ fire: false, event: makeTrigger().event }));
            const trigger = makeTrigger();
            h.store.insert(trigger);
            h.manager.arm(trigger);
            expect(h.timer.has('trigger_1')).toBe(true);

            h.manager.disarm('trigger_1');
            expect(h.timer.has('trigger_1')).toBe(false);
            expect(h.store.getById('trigger_1')!.status).toBe('active');
        });
    });

    describe('restore (armAll)', () => {
        it('re-arms active triggers using persisted nextTickAt', () => {
            h = makeManager(fakeEvaluator({ fire: false, event: makeTrigger().event }));
            // nextTickAt 30s in the future from BASE.
            const nextTickAt = new Date(BASE + 30_000).toISOString();
            h.store.insert(makeTrigger({ id: 'active_1', status: 'active', nextTickAt }));
            h.store.insert(makeTrigger({ id: 'paused_1', status: 'paused', nextTickAt }));

            h.manager.armAll();

            expect(h.timer.has('active_1')).toBe(true);
            expect(h.timer._delay('active_1')).toBe(30_000);
            // Non-active triggers are not armed.
            expect(h.timer.has('paused_1')).toBe(false);
        });

        it('fires immediately for an overdue persisted nextTickAt', () => {
            h = makeManager(fakeEvaluator({ fire: false, event: makeTrigger().event }));
            const overdue = new Date(BASE - 5_000).toISOString();
            h.store.insert(makeTrigger({ id: 'active_1', status: 'active', nextTickAt: overdue }));
            h.manager.armAll();
            expect(h.timer._delay('active_1')).toBe(0);
        });
    });

    describe('in-flight suppression', () => {
        it('suppresses a fire while a fix is in flight, then allows it once complete', async () => {
            const failing: TriggerEvent = {
                type: 'condition-monitor', monitor: 'ci-failure', originId: 'o', prId: '42',
                pollIntervalMs: 60_000, lastSeenChecks: { build: 'failure' },
            };
            h = makeManager(fakeEvaluator({ fire: true, event: failing }));
            const trigger = makeTrigger();
            h.store.insert(trigger);
            h.manager.arm(trigger);

            // First tick fires.
            h.timer._fire('trigger_1');
            await flush();
            expect(h.action.calls).toHaveLength(1);
            expect(h.store.getById('trigger_1')!.inFlight).toBe(true);

            // Second tick while in flight is suppressed and does NOT advance state.
            h.timer._fire('trigger_1');
            await flush();
            expect(h.action.calls).toHaveLength(1);
            // Event state preserved so the pending failure is re-detected later.
            expect(h.store.getById('trigger_1')!.event.lastSeenChecks).toEqual({ build: 'failure' });

            // The in-flight fix completes.
            h.manager.onActionComplete('trigger_1', true, h.action.calls[0].trigger.event.repairDelivery?.id);
            expect(h.store.getById('trigger_1')!.inFlight).toBe(false);

            // Next tick fires again.
            h.timer._fire('trigger_1');
            await flush();
            expect(h.action.calls).toHaveLength(2);
        });
    });

    describe('auto-disarm', () => {
        it('terminally disarms when the evaluator requests it (e.g. PR merged/closed)', async () => {
            h = makeManager(fakeEvaluator({
                fire: false,
                event: makeTrigger().event,
                autoDisarm: { status: 'disarmed', reason: 'PR merged' },
            }));
            const trigger = makeTrigger();
            h.store.insert(trigger);
            h.manager.arm(trigger);

            h.timer._fire('trigger_1');
            await flush();

            const persisted = h.store.getById('trigger_1')!;
            expect(persisted.status).toBe('disarmed');
            expect(persisted.nextTickAt).toBeNull();
            expect(h.timer.has('trigger_1')).toBe(false);
            expect(h.action.calls).toHaveLength(0);
        });
    });

    describe('PR merged or closed', () => {
        it('tells the owner right away and re-checks the other monitored PRs of the same origin soon', async () => {
            const onPrSettled = vi.fn<NonNullable<TriggerManagerDeps['onPrSettled']>>();
            h = makeManager(fakeEvaluator({
                fire: false, event: makeTrigger().event,
                autoDisarm: { status: 'disarmed', reason: 'PR merged' },
                settled: { status: 'merged', prNumber: '42' },
            }), { onPrSettled });
            const later = new Date(BASE + 50_000).toISOString();
            h.store.insert(makeTrigger());
            h.store.insert(makeTrigger({ id: 'sibling', nextTickAt: later }));
            h.store.insert(makeTrigger({ id: 'other_origin', nextTickAt: later, event: {
                type: 'condition-monitor', monitor: 'ci-failure', originId: 'origin_2', prId: '7', pollIntervalMs: 60_000, lastSeenChecks: {},
            } }));
            h.manager.arm(h.store.getById('trigger_1')!);

            await h.timer._fire('trigger_1');
            await flush();

            expect(onPrSettled).toHaveBeenCalledTimes(1);
            expect(onPrSettled.mock.calls[0][0].id).toBe('trigger_1');
            expect(onPrSettled.mock.calls[0][1]).toEqual({ status: 'merged', prNumber: '42' });
            expect(h.store.getById('trigger_1')!.status).toBe('disarmed');
            expect(h.store.getById('sibling')!.nextTickAt).toBe(new Date(BASE + BASE_MOVED_RECHECK_MS).toISOString());
            expect(h.timer._delay('sibling')).toBe(BASE_MOVED_RECHECK_MS);
            expect(h.store.getById('other_origin')!.nextTickAt).toBe(later);
            expect(h.timer.has('other_origin')).toBe(false);
        });

        it('does not move other monitors forward when the PR closed without merging', async () => {
            const onPrSettled = vi.fn<NonNullable<TriggerManagerDeps['onPrSettled']>>();
            h = makeManager(fakeEvaluator({
                fire: false, event: makeTrigger().event,
                autoDisarm: { status: 'disarmed', reason: 'PR closed' },
                settled: { status: 'closed', prNumber: '42' },
            }), { onPrSettled });
            const later = new Date(BASE + 50_000).toISOString();
            h.store.insert(makeTrigger());
            h.store.insert(makeTrigger({ id: 'sibling', nextTickAt: later }));
            h.manager.arm(h.store.getById('trigger_1')!);

            await h.timer._fire('trigger_1');
            await flush();

            expect(onPrSettled).toHaveBeenCalledWith(expect.objectContaining({ id: 'trigger_1' }), { status: 'closed', prNumber: '42' });
            expect(h.store.getById('sibling')!.nextTickAt).toBe(later);
        });

        it('a failing owner wake never breaks the tick', async () => {
            h = makeManager(fakeEvaluator({
                fire: false, event: makeTrigger().event,
                autoDisarm: { status: 'disarmed', reason: 'PR merged' },
                settled: { status: 'merged', prNumber: '42' },
            }), { onPrSettled: () => { throw new Error('boom'); } });
            h.store.insert(makeTrigger());
            h.manager.arm(h.store.getById('trigger_1')!);
            await h.timer._fire('trigger_1');
            await flush();
            expect(h.store.getById('trigger_1')!.status).toBe('disarmed');
        });
    });

    describe('conflict heads-up steered into the running turn', () => {
        const headsUp = { key: 'conflict-key', text: 'PR #42 now has a merge conflict' };
        const evaluator = (): EventEvaluator => ({ evaluate: vi.fn(async t => ({
            fire: false, event: t.event,
            ...(t.event.monitor === 'ci-failure' && t.event.conflictSteerKey === headsUp.key ? {} : { headsUp }),
        })) });

        it('steers once with a stable receipt and remembers the key', async () => {
            const steer = vi.fn<NonNullable<TriggerManagerDeps['steer']>>().mockResolvedValue(true);
            h = makeManager(evaluator(), { steer });
            h.store.insert(makeTrigger({ inFlight: true }));
            h.manager.arm(h.store.getById('trigger_1')!);

            await h.timer._fire('trigger_1');
            await flush();
            await h.timer._fire('trigger_1');
            await flush();

            expect(steer).toHaveBeenCalledTimes(1);
            const [trigger, receipt, text] = steer.mock.calls[0];
            expect(trigger.id).toBe('trigger_1');
            expect(receipt).toMatch(/^pr-conflict-steer:trigger_1:[0-9a-f]{16}$/);
            expect(text).toBe(headsUp.text);
            expect(h.store.getById('trigger_1')!.event).toMatchObject({ conflictSteerKey: headsUp.key });
            expect(h.action.calls).toHaveLength(0);
        });

        it('keeps the steered key when the same tick retries a waiting repair delivery', async () => {
            const steer = vi.fn<NonNullable<TriggerManagerDeps['steer']>>().mockResolvedValue(true);
            h = makeManager(evaluator(), { steer });
            const base = makeTrigger().event;
            h.store.insert(makeTrigger({ inFlight: true, event: { ...base, repairDelivery: {
                id: 'delivery_1', prompt: 'Repair', state: 'pending', attempts: 0,
            } } as TriggerEvent }));
            h.manager.arm(h.store.getById('trigger_1')!);

            await h.timer._fire('trigger_1');
            await flush();

            expect(steer).toHaveBeenCalledTimes(1);
            expect(h.action.calls).toHaveLength(1);
            expect(h.store.getById('trigger_1')!.event).toMatchObject({ conflictSteerKey: headsUp.key });
        });

        it('asks again on the next tick while no turn is running to take it', async () => {
            const steer = vi.fn<NonNullable<TriggerManagerDeps['steer']>>()
                .mockResolvedValueOnce(false)
                .mockRejectedValueOnce(new Error('unavailable'))
                .mockResolvedValue(true);
            h = makeManager(evaluator(), { steer });
            h.store.insert(makeTrigger());
            h.manager.arm(h.store.getById('trigger_1')!);

            await h.timer._fire('trigger_1');
            await flush();
            expect(h.store.getById('trigger_1')!.event).not.toHaveProperty('conflictSteerKey');
            await h.timer._fire('trigger_1');
            await flush();
            expect(h.store.getById('trigger_1')!.event).not.toHaveProperty('conflictSteerKey');
            await h.timer._fire('trigger_1');
            await flush();
            expect(steer).toHaveBeenCalledTimes(3);
            expect(h.store.getById('trigger_1')!.event).toMatchObject({ conflictSteerKey: headsUp.key });
        });

        it('steers before admitting the conflict repair that fires on the same tick', async () => {
            const order: string[] = [];
            const steer = vi.fn<NonNullable<TriggerManagerDeps['steer']>>(async () => { order.push('steer'); return true; });
            const action = fakeActionExecutor();
            (action.execute as ReturnType<typeof vi.fn>).mockImplementation(async () => { order.push('repair'); });
            h = makeManager({ evaluate: vi.fn(async t => ({
                fire: true, repairKind: 'conflict' as const, actionPrompt: 'Repair the conflict',
                event: { ...t.event, conflictSteerKey: headsUp.key } as TriggerEvent, headsUp,
            })) }, { steer, action });
            h.store.insert(makeTrigger());
            h.manager.arm(h.store.getById('trigger_1')!);

            await h.timer._fire('trigger_1');
            await flush();

            expect(order).toEqual(['steer', 'repair']);
            expect(h.store.getById('trigger_1')!).toMatchObject({ inFlight: true, event: { conflictSteerKey: headsUp.key } });
        });
    });

    describe('TTL expiry', () => {
        it('expires the trigger and stops polling once the TTL elapses', async () => {
            const evaluator = fakeEvaluator({ fire: true, event: makeTrigger().event });
            h = makeManager(evaluator);
            const trigger = makeTrigger({ expiresAt: new Date(BASE + 1_000).toISOString() });
            h.store.insert(trigger);
            h.manager.arm(trigger);

            // Advance the clock past expiry.
            h.clock.t = BASE + 2_000;
            h.timer._fire('trigger_1');
            await flush();

            const persisted = h.store.getById('trigger_1')!;
            expect(persisted.status).toBe('expired');
            expect(persisted.nextTickAt).toBeNull();
            expect(h.timer.has('trigger_1')).toBe(false);
            expect(evaluator.evaluate).not.toHaveBeenCalled();
            expect(h.action.calls).toHaveLength(0);
        });
    });

    describe('no-fire path', () => {
        it('persists the latest observed event state and keeps polling', async () => {
            const greenAgain: TriggerEvent = {
                type: 'condition-monitor', monitor: 'ci-failure', originId: 'o', prId: '42',
                pollIntervalMs: 60_000, lastSeenChecks: { build: 'success', test: 'pending' },
            };
            h = makeManager(fakeEvaluator({ fire: false, event: greenAgain }));
            const trigger = makeTrigger();
            h.store.insert(trigger);
            h.manager.arm(trigger);

            h.timer._fire('trigger_1');
            await flush();

            const persisted = h.store.getById('trigger_1')!;
            expect(h.action.calls).toHaveLength(0);
            expect(persisted.event.lastSeenChecks).toEqual({ build: 'success', test: 'pending' });
            expect(persisted.nextTickAt).toBe(new Date(BASE + 60_000).toISOString());
            expect(h.timer.has('trigger_1')).toBe(true);
        });
    });

    describe('retry-limit notice (AC-05)', () => {
        it('does not fire, persists state, and emits a one-time change event when the cap is reached', async () => {
            const emit = vi.fn();
            const capped: TriggerEvent = {
                type: 'condition-monitor', monitor: 'ci-failure', originId: 'o', prId: '42',
                pollIntervalMs: 60_000, lastSeenChecks: { build: 'failure' },
                attemptSha: 'sha1', attemptCount: 2, attemptNotified: true,
            };
            h = makeManager(
                fakeEvaluator({ fire: false, event: capped, retryLimitReached: true }),
                { emit },
            );
            const trigger = makeTrigger();
            h.store.insert(trigger);
            h.manager.arm(trigger);

            h.timer._fire('trigger_1');
            await flush();

            // No fix enqueued.
            expect(h.action.calls).toHaveLength(0);
            // Capped state persisted; trigger stays armed so a new commit can resume.
            const persisted = h.store.getById('trigger_1')!;
            expect(persisted.status).toBe('active');
            expect(persisted.event.attemptNotified).toBe(true);
            expect(h.timer.has('trigger_1')).toBe(true);
            // Human-facing notice broadcast once.
            expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'trigger-updated' }));
        });
    });

    describe('shutdownAll', () => {
        it('clears all timers without mutating persisted state', () => {
            h = makeManager(fakeEvaluator({ fire: false, event: makeTrigger().event }));
            h.store.insert(makeTrigger({ id: 'a', status: 'active' }));
            h.store.insert(makeTrigger({ id: 'b', status: 'active' }));
            h.manager.armAll();
            expect(h.timer._timers.size).toBe(2);

            h.manager.shutdownAll();
            expect(h.timer._timers.size).toBe(0);
            expect(h.store.getById('a')!.status).toBe('active');
        });
    });

});

