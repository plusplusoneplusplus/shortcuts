import { create } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import { describe, expect, it } from 'vitest';
import { QueueItemSchema, QueueScope, QueueStatsSchema } from '@plusplusoneplusplus/coc-api';
import { queueItemRow, queueStatsRest, queueTaskFromRow, queueTaskRow } from '../../src/server/rpc/queue-messages';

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
        const value = { id: 'm1', createdAt: timestampFromMs(5), durationHours: 2, scope: QueueScope.AUTOPILOT };
        expect(queueItemRow(create(QueueItemSchema, { kind: { case: 'pauseMarker', value } })))
            .toEqual({ kind: 'pause-marker', id: 'm1', createdAt: 5, durationHours: 2, scope: 'autopilot' });
    });

    it('gives stats, including the repo gate and pause times', () => {
        const stats = create(QueueStatsSchema, { queued: 1, completed: 2, total: 3, paused: true, pausedUntil: timestampFromMs(1_770_000_000_000),
            pauseSource: 'manual', taskDelayMinutes: 15, repoGate: { chainId: 'c', implementTaskId: 'i', prNumber: 7 } });
        expect(queueStatsRest(stats)).toEqual({ queued: 1, running: 0, completed: 2, failed: 0, cancelled: 0, total: 3, isPaused: true,
            pausedUntil: 1_770_000_000_000, isDraining: false, isAutopilotPaused: false, pauseSource: 'manual', taskDelayMinutes: 15,
            repoGate: { chainId: 'c', implementTaskId: 'i', prNumber: 7 } });
    });
});
