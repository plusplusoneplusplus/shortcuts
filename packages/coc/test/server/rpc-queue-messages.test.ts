import { describe, expect, it } from 'vitest';
import { QueueScope } from '@plusplusoneplusplus/coc-api';
import {
    queueItemFromRow, queueItemRow, queueStatsFromRest, queueStatsRest, queueTaskFromRow, queueTaskRow,
} from '../../src/server/rpc/queue-messages';

describe('queue row converters', () => {
    it('round-trips a task row through QueueTask', () => {
        const row = { id: 't1', processId: 'queue_t1', repoId: 'ws', type: 'chat', priority: 'high', status: 'queued', createdAt: 1_770_000_000_000,
            displayName: 'Do it', frozen: true, frozenUntil: 1_770_000_360_000, payload: { prompt: 'hi' }, config: {}, extra: undefined };
        const task = queueTaskFromRow(row, 2);
        expect(task).toMatchObject({ id: 't1', chatId: 'queue_t1', repoId: 'ws', priority: 'high', frozen: true, position: 2 });
        const back = queueTaskRow(task);
        expect(back).toEqual({ ...row, extra: undefined, frozenUntil: 1_770_000_360_000 });
        expect('extra' in back).toBe(false);
    });

    it('keeps pause markers apart from tasks', () => {
        const marker = { kind: 'pause-marker', id: 'm1', createdAt: 5, durationHours: 2, scope: 'autopilot' };
        const item = queueItemFromRow(marker, -1);
        expect(item.kind.case).toBe('pauseMarker');
        expect(item.kind.case === 'pauseMarker' && item.kind.value.scope).toBe(QueueScope.AUTOPILOT);
        expect(queueItemRow(item)).toEqual(marker);
    });

    it('round-trips stats, including the repo gate and pause times', () => {
        const stats = { queued: 1, running: 0, completed: 2, failed: 0, cancelled: 0, total: 3, isPaused: true, pausedUntil: 1_770_000_000_000,
            isDraining: false, isAutopilotPaused: false, pauseSource: 'manual', taskDelayMinutes: 15,
            repoGate: { chainId: 'c', implementTaskId: 'i', prNumber: 7 } };
        expect(queueStatsRest(queueStatsFromRest(stats))).toEqual(stats);
    });

});
