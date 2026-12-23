import { describe, expect, it } from 'vitest';
import { decideRalphIterationActions, type RalphIterationAction } from '@plusplusoneplusplus/coc-native';

const baseInput = {
    taskId: 'task-1',
    processId: 'queue_task-1',
    workspaceId: 'ws-1',
    sessionId: 'ralph-1',
    originalGoal: 'Complete the goal.',
    currentIteration: 1,
    maxIterations: 3,
    adapterContext: { scheduleId: 'schedule-1', scheduleRunId: 'run-1' },
    iterationStartMs: 1234,
};

function action<T extends RalphIterationAction['type']>(
    actions: RalphIterationAction<typeof baseInput.adapterContext>[],
    type: T,
): Extract<RalphIterationAction<typeof baseInput.adapterContext>, { type: T }> {
    const found = actions.find(item => item.type === type);
    expect(found).toBeDefined();
    return found as Extract<RalphIterationAction<typeof baseInput.adapterContext>, { type: T }>;
}

describe('decideRalphIterationActions', () => {
    it('recovers RALPH_NEXT from the journal and still flags manual-verification-only stagnation', () => {
        // The response carries the progress block (so the body is stagnation-classified)
        // but drops the trailing token; the journal supplies the RALPH_NEXT signal.
        const decision = decideRalphIterationActions({
            ...baseInput,
            currentIteration: 2,
            maxIterations: 5,
            responseText: [
                'Autonomous work is done.',
                '',
                'RALPH_PROGRESS:',
                'Files: src/a.ts, test/a.test.ts',
                'Decisions: implementation, tests, and build are complete.',
                'Remaining: manual verification only - user should run the product demo.',
            ].join('\n'),
            recentProgressSections: [
                {
                    iteration: 2,
                    signal: 'RALPH_NEXT',
                    body: [
                        'Files: src/a.ts, test/a.test.ts',
                        'Decisions: implementation, tests, and build are complete.',
                        'Remaining: manual verification only - user should run the product demo.',
                    ].join('\n'),
                },
            ],
        });

        expect(decision).toMatchObject({
            signal: 'RALPH_NEXT',
            shouldContinue: false,
            terminalReason: 'MANUAL_VERIFICATION_ONLY',
            completionReason: 'manual-verification-only',
            progressClassification: 'manualVerificationOnly',
        });
        expect(decision.actions.map(item => item.type)).toEqual([
            'recordIteration',
            'surfaceTerminalReason',
            'enqueueFinalCheck',
        ]);
    });

    it('stays NO_SIGNAL when the journal section belongs to a different iteration', () => {
        const decision = decideRalphIterationActions({
            ...baseInput,
            currentIteration: 3,
            responseText: 'No inline token.',
            recentProgressSections: [
                { iteration: 2, signal: 'RALPH_COMPLETE', body: 'earlier iteration' },
            ],
        });

        expect(decision).toMatchObject({
            signal: 'NONE',
            terminalReason: 'NO_SIGNAL',
        });
        expect(action(decision.actions, 'completeSession')).toMatchObject({
            terminalReason: 'NO_SIGNAL',
        });
    });
});
