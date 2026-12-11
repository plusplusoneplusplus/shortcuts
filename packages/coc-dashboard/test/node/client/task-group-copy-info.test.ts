import { describe, expect, it } from 'vitest';
import { buildRalphSessionCopyInfo } from '../../../src/react/features/chat/task-group-copy-info';
import type { RalphSession } from '../../../src/react/features/chat/ralph-session-grouping';

describe('task-group-copy-info', () => {
    it('builds Ralph session info with an ISO timestamp or unknown', () => {
        const session = {
            kind: 'ralph-session',
            sessionId: 's-1',
            phase: 'executing',
            iterations: [{}, {}],
            latestTimestamp: Date.UTC(2026, 0, 3),
        } as unknown as RalphSession;

        expect(buildRalphSessionCopyInfo(session, ['p-1'])).toBe([
            'Ralph session s-1',
            'Phase: executing',
            'Iterations: 2',
            'Updated: 2026-01-03T00:00:00.000Z',
            'Processes:',
            '  - p-1',
        ].join('\n'));

        const stale = { ...session, latestTimestamp: 0 } as unknown as RalphSession;
        expect(buildRalphSessionCopyInfo(stale, [])).toContain('Updated: unknown');
    });
});
