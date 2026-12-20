/**
 * A PR merging (or closing) runs its owner thread's earliest pending agent
 * wake-up now, with a note saying why, instead of at its scheduled time.
 */

import { describe, it, expect, vi } from 'vitest';
import { wakeOwnerOnPrSettled } from '../../../src/server/triggers/pr-settled-wake';
import type { WakeupEntry } from '../../../src/server/cron/wakeup-types';

function wakeup(id: string, firesAt: string, extra: Partial<WakeupEntry> = {}): WakeupEntry {
    return {
        id, processId: 'proc_1', prompt: 'check PR', model: null, status: 'pending',
        createdAt: '2026-01-01T03:00:00.000Z', firesAt, firedAt: null, failureReason: null, ...extra,
    };
}

function deps(entries: WakeupEntry[], fired = true) {
    const fireNow = vi.fn((_id: string, _note?: string) => fired);
    return { fireNow, deps: { store: { getByProcess: vi.fn(() => entries) }, executor: { fireNow } } };
}

describe('wakeOwnerOnPrSettled', () => {
    it('runs the earliest pending agent wake-up now, saying why', () => {
        const { deps: d, fireNow } = deps([
            wakeup('wakeup_late', '2026-01-01T04:10:00.000Z'),
            wakeup('wakeup_done', '2026-01-01T03:20:00.000Z', { status: 'fired' }),
            wakeup('usage-retry_x', '2026-01-01T03:30:00.000Z'),
            wakeup('wakeup_next', '2026-01-01T03:39:00.000Z'),
        ]);
        expect(wakeOwnerOnPrSettled(d, 'proc_1', { status: 'merged', prNumber: '2010' })).toBe('wakeup_next');
        expect(d.store.getByProcess).toHaveBeenCalledWith('proc_1');
        expect(fireNow).toHaveBeenCalledTimes(1);
        expect(fireNow).toHaveBeenCalledWith('wakeup_next', 'PR #2010 was merged, so this wake-up (set for 03:39 UTC) runs now.');
    });

    it('leaves a thread with no pending wake-up alone', () => {
        const { deps: d, fireNow } = deps([wakeup('restart-resume_x', '2026-01-01T03:39:00.000Z')]);
        expect(wakeOwnerOnPrSettled(d, 'proc_1', { status: 'closed', prNumber: '7' })).toBeUndefined();
        expect(fireNow).not.toHaveBeenCalled();
    });

    it('reports nothing when the wake-up could not be fired', () => {
        const { deps: d } = deps([wakeup('wakeup_1', '2026-01-01T03:39:00.000Z')], false);
        expect(wakeOwnerOnPrSettled(d, 'proc_1', { status: 'merged', prNumber: '7' })).toBeUndefined();
    });
});
