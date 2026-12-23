/**
 * Tests for `planRalphSubmit` — the pure derivation that closes a
 * Ralph session's PR-submit commit range and drops already-submitted commits.
 */

import { describe, it, expect } from 'vitest';
import { planRalphSubmit } from '@plusplusoneplusplus/coc-native';
import type { RalphIterationRecord, RalphSessionRecord } from '../../../src/server/ralph/types';

function iter(overrides: Partial<RalphIterationRecord>): RalphIterationRecord {
    return {
        iteration: 1,
        loopIndex: 1,
        taskId: 't',
        processId: 'p',
        startedAt: '2026-08-19T00:00:00Z',
        status: 'completed',
        ...overrides,
    };
}

function session(overrides: Partial<RalphSessionRecord> = {}): RalphSessionRecord {
    return {
        sessionId: 'sess-1',
        workspaceId: 'ws-1',
        originalGoal: 'g',
        maxIterations: 5,
        currentIteration: 1,
        phase: 'complete',
        startedAt: '2026-08-19T00:00:00Z',
        iterations: [],
        ...overrides,
    };
}

describe('planRalphSubmit — endSha', () => {
    it('skips running, failed, and cancelled iterations', () => {
        const rec = session({
            iterations: [
                iter({ iteration: 1, headSha: 'aaa' }),
                iter({ iteration: 2, status: 'failed', headSha: 'bad-1' }),
                iter({ iteration: 3, status: 'cancelled', headSha: 'bad-2' }),
                iter({ iteration: 4, status: 'running', headSha: 'bad-3' }),
            ],
        });

        expect(planRalphSubmit(rec).endSha).toBe('aaa');
    });

    it('is undefined for a legacy session whose iterations carry no headSha', () => {
        const rec = session({ iterations: [iter({ iteration: 1 })] });

        expect(planRalphSubmit(rec).endSha).toBeUndefined();
    });
});
