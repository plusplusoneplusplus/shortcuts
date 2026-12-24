import { describe, expect, it } from 'vitest';
import {
    decideRalphFinalCheckActions,
} from '@plusplusoneplusplus/coc-native';

const NOW = '2026-06-03T00:00:00.000Z';

const baseInput = {
    taskId: 'task-1',
    processId: 'process-1',
    workspaceId: 'ws-1',
    sessionId: 'ralph-1',
    checkIndex: 1,
    loopIndex: 1,
    sourceIteration: 4,
    maxGapFixLoops: 3,
    nowIso: NOW,
    adapterContext: { scheduleId: 'schedule-1', scheduleRunId: 'run-1' },
};

function repairedCheckRecord(checkIndex: number) {
    return {
        checkIndex,
        loopIndex: 1,
        sourceIteration: 4,
        startedAt: NOW,
        status: 'running' as const,
        repairAttempted: true,
    };
}

describe('decideRalphFinalCheckActions', () => {
    it('does not reuse another checkIndex\'s repair attempt', () => {
        const decision = decideRalphFinalCheckActions({
            ...baseInput,
            checkIndex: 2,
            responseText: 'No structured result here.',
            session: { finalChecks: [repairedCheckRecord(1)] },
        });

        expect(decision.actions.some(a => a.type === 'requestFinalCheckRepair')).toBe(true);
    });
});
