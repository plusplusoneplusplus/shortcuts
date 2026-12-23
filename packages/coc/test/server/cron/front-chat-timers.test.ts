/** Crons and wake-ups with coc-server's timers: what this process tells it and does for it. */
import { describe, expect, it, vi } from 'vitest';
import { NativeCronStore, NativeDatabase, NativeWakeupStore } from '@plusplusoneplusplus/coc-native';
import { initializeDatabase, type ProcessStore, type TaskQueueManager } from '@plusplusoneplusplus/forge';
import type { CronEntry } from '../../../src/server/cron/cron-types';
import { createEnqueueWakeup } from '../../../src/server/cron/enqueue-wakeup';
import { chatTimersFrontRegistration, FrontChatTimers } from '../../../src/server/cron/front-chat-timers';
import type { WakeupEntry } from '../../../src/server/cron/wakeup-types';

const CRON: CronEntry = {
    id: 'cron_1', processId: 'queue_task1', description: 'Look', intervalMs: 60_000, status: 'active', createdAt: '2026-01-01T00:00:00.000Z',
    lastTickAt: null, nextTickAt: '2026-01-01T00:01:00.000Z', tickCount: 0, consecutiveFailures: 0, expiresAt: '2026-01-04T00:00:00.000Z',
    pausedReason: null, prompt: 'Check', model: null, workspaceId: 'ws',
};

function setUp() {
    const db = new NativeDatabase(':memory:');
    initializeDatabase(db);
    const crons = new NativeCronStore<CronEntry>(db);
    const wakeups = new NativeWakeupStore<WakeupEntry>(db);
    const call = vi.fn(async () => null);
    const enqueue = vi.fn();
    const executeFollowUp = vi.fn(async () => {});
    const [emit, emitWakeup] = [vi.fn(), vi.fn()];
    const timers = new FrontChatTimers({
        crons, wakeups, emit, emitWakeup, executeFollowUp,
        processStore: { getProcess: async () => ({ metadata: { mode: 'autopilot' } }) } as unknown as ProcessStore,
        queueManager: { getTask: () => undefined, enqueue } as unknown as TaskQueueManager,
        resolveWorkspaceId: async () => 'ws',
    }, { call } as never);
    const front = chatTimersFrontRegistration({ chatTimers: timers });
    const wake = (wakeupId: string) => createEnqueueWakeup({ store: wakeups, executor: timers.wakeups })({ processId: 'p', prompt: 'Go on', delayMs: 1000, wakeupId, model: 'm' });
    return { crons, wakeups, call, enqueue, executeFollowUp, emit, emitWakeup, timers, front, wake };
}

describe('chat timers kept by coc-server', () => {
    it('stores a change first, then names it', async () => {
        const { crons, wakeups, call, emitWakeup, timers, wake } = setUp();
        crons.insert(CRON);
        timers.crons.armTimer(CRON);
        timers.crons.disarmTimer(CRON.id);
        await timers.crons.onTickComplete(CRON.id, false);
        wake('wakeup_1');
        expect(wakeups.getById('wakeup_1')?.status).toBe('pending');
        expect(timers.wakeups.fireNow('wakeup_1', 'It merged.')).toBe(true);
        expect(timers.wakeups.cancel('wakeup_1')).toBe(true);
        expect(emitWakeup).toHaveBeenCalledWith({ type: 'wakeup-cancelled', wakeup: expect.objectContaining({ status: 'cancelled' }) });
        expect(timers.wakeups.cancel('wakeup_1')).toBe(false);
        expect(timers.wakeups.fireNow('wakeup_1')).toBe(false);
        timers.crons.shutdownAll();
        expect(call.mock.calls).toEqual([
            ['chat_timers', 'changed', { kind: 'cron', id: 'cron_1' }],
            ['chat_timers', 'changed', { kind: 'cron', id: 'cron_1' }],
            ['chat_timers', 'cron_done', { id: 'cron_1', success: false }],
            ['chat_timers', 'changed', { kind: 'wakeup', id: 'wakeup_1' }],
            ['chat_timers', 'fire_now', { id: 'wakeup_1', note: 'It merged.' }],
            ['chat_timers', 'changed', { kind: 'wakeup', id: 'wakeup_1' }],
            ['chat_timers', 'stop', {}],
        ]);
    });

    it('sends the messages coc-server asks for', async () => {
        const { crons, enqueue, executeFollowUp, front, wake } = setUp();
        const { queries } = front;
        crons.insert(CRON);
        wake('wakeup_1');
        expect(await queries!['chat-timers-on']({})).toBe(true);
        expect(await queries!['cron-fire']({ id: 'cron_1' })).toBe(true);
        expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
            displayName: '[Cron] Look', repoId: 'ws',
            payload: expect.objectContaining({ prompt: 'Check', mode: 'autopilot', processId: 'queue_task1', context: { cronId: 'cron_1', source: 'cron' } }),
        }));
        await expect(queries!['cron-fire']({ id: 'none' })).rejects.toThrow('no cron none');
        expect(await queries!['cron-fire']({})).toBeUndefined();

        expect(await queries!['wakeup-fire']({ id: 'wakeup_1', note: 'It merged.' })).toEqual({});
        expect(executeFollowUp).toHaveBeenCalledWith('p', 'It merged.\n\nGo on', undefined, 'autopilot', undefined, undefined, undefined, 'm', { source: 'wakeup', wakeupId: 'wakeup_1' });
        executeFollowUp.mockRejectedValueOnce(new Error('no such chat'));
        expect(await queries!['wakeup-fire']({ id: 'wakeup_1', note: null })).toEqual({ error: 'no such chat' });
    });

    it('tells the pages what coc-server changed', async () => {
        const { crons, emit, emitWakeup, front, wake } = setUp();
        crons.insert(CRON);
        wake('wakeup_1');
        const { handle } = front.events!['chat-timer-changed'];
        await handle({ type: 'cron-tick', id: 'cron_1' });
        await handle({ type: 'wakeup-fired', id: 'wakeup_1' });
        await handle({ type: 'cron-tick', id: 'none' });
        expect(emit.mock.calls).toEqual([[{ type: 'cron-tick', cron: expect.objectContaining({ id: 'cron_1' }) }]]);
        expect(emitWakeup.mock.calls).toEqual([[{ type: 'wakeup-fired', wakeup: expect.objectContaining({ id: 'wakeup_1' }) }]]);
    });

    it('keeps coc-server\'s clocks off while crons are off', async () => {
        expect(await chatTimersFrontRegistration({ chatTimers: undefined }).queries!['chat-timers-on']({})).toBe(false);
    });
});
