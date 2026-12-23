import { describe, expect, it } from 'vitest';
import {
    decideRalphIterationActions,
} from '@plusplusoneplusplus/coc-native';

const baseInput = {
    taskId: 'task-2',
    processId: 'queue_task-2',
    workspaceId: 'ws-1',
    sessionId: 'ralph-1',
    originalGoal: 'Complete the goal.',
    currentIteration: 2,
    maxIterations: 5,
    iterationStartMs: 99,
};

describe('decideRalphIterationActions — RALPH_NEEDS_INPUT', () => {
    it('still recovers an earlier decisive section when a later NEEDS_INPUT section exists', () => {
        const decision = decideRalphIterationActions({
            ...baseInput,
            responseText: 'No inline token.',
            recentProgressSections: [
                { iteration: 2, signal: 'RALPH_NEXT', body: 'Remaining: more' },
                { iteration: 2, signal: 'RALPH_NEEDS_INPUT', body: 'Remaining: answer' },
            ],
        });
        expect(decision.signal).toBe('RALPH_NEXT');
    });
});
