/**
 * `/goal` check rows on an assistant turn: one row per check between rounds
 * ('goal-check' timeline items), live while the reply streams and kept after.
 */

import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import { ConversationTurnBubble } from '../../src/react/features/chat/conversation/ConversationTurnBubble';
import { describeGoalCheck, goalChecks, upsertGoalCheckTimelineItem } from '../../src/react/features/chat/conversation/goalChecks';
import type { ClientConversationTurn, ClientTimelineItem } from '../../src/react/types/dashboard';

vi.mock('../../src/react/hooks/preferences/useDisplaySettings', () => ({
    useDisplaySettings: () => ({ showReportIntent: false }),
}));

vi.mock('../../src/react/shared/MarkdownView', () => ({
    MarkdownView: ({ html }: { html: string }) => (
        <div data-testid="markdown-view" dangerouslySetInnerHTML={{ __html: html }} />
    ),
}));

const at = '2026-12-13T00:00:00Z';

function reply(timeline: ClientTimelineItem[], streaming = false): ClientConversationTurn {
    return {
        role: 'assistant',
        content: 'Working.',
        timestamp: at,
        streaming,
        timeline: [{ type: 'content', timestamp: at, content: 'Working.' }, ...timeline],
    };
}

describe('goal check rows', () => {
    it('describes each phase', () => {
        expect(describeGoalCheck({ id: 'goal-1', round: 1, phase: 'checking' }, true)).toBe('Round 1 · Checking the goal…');
        expect(describeGoalCheck({ id: 'goal-1', round: 1, phase: 'checking' }, false)).toBe('Round 1 · Goal check did not finish');
        expect(describeGoalCheck({ id: 'goal-2', round: 2, phase: 'not_met', reason: 'lint fails' }, true)).toBe('Round 2 · Not met yet · lint fails');
        expect(describeGoalCheck({ id: 'goal-1', round: 1, phase: 'met', reason: 'all pass' }, false)).toBe('Goal met after 1 round · all pass');
        expect(describeGoalCheck({ id: 'goal-3', round: 3, phase: 'met' }, false)).toBe('Goal met after 3 rounds');
        expect(describeGoalCheck({ id: 'goal-1', round: 1, phase: 'impossible', reason: 'needs Windows' }, false)).toBe('Goal impossible · needs Windows');
        expect(describeGoalCheck({ id: 'goal-1', round: 1, phase: 'error', reason: 'Stopped.' }, false)).toBe('Goal stopped · Stopped.');
    });

    it('upserts a check by id and lists checks in order', () => {
        const checking = upsertGoalCheckTimelineItem([], { id: 'goal-1', round: 1, phase: 'checking' });
        const settled = upsertGoalCheckTimelineItem(checking, { id: 'goal-1', round: 1, phase: 'not_met', reason: 'x' });
        expect(settled).toHaveLength(1);
        const next = upsertGoalCheckTimelineItem(settled, { id: 'goal-2', round: 2, phase: 'met' });
        expect(goalChecks(next).map(c => c.phase)).toEqual(['not_met', 'met']);
    });

    it('renders a row per check under the reply', () => {
        const { getAllByTestId } = render(<ConversationTurnBubble turn={reply([
            { type: 'goal-check', timestamp: at, goalCheck: { id: 'goal-1', round: 1, phase: 'not_met', reason: 'tests not run' } },
            { type: 'goal-check', timestamp: at, goalCheck: { id: 'goal-2', round: 2, phase: 'met', reason: '12 passed' } },
        ])} />);
        const rows = getAllByTestId('goal-check-notice');
        expect(rows.map(r => r.getAttribute('data-phase'))).toEqual(['not_met', 'met']);
        expect(rows[0].textContent).toContain('Round 1 · Not met yet · tests not run');
        expect(rows[1].textContent).toContain('Goal met after 2 rounds · 12 passed');
    });

    it('shows a spinner while a check runs', () => {
        const { getByTestId } = render(<ConversationTurnBubble turn={reply([
            { type: 'goal-check', timestamp: at, goalCheck: { id: 'goal-1', round: 1, phase: 'checking' } },
        ], true)} />);
        expect(getByTestId('goal-check-notice').querySelector('[aria-label="Loading"]')).toBeTruthy();
    });

    it('renders nothing for a reply without goal checks', () => {
        const { queryByTestId } = render(<ConversationTurnBubble turn={reply([])} />);
        expect(queryByTestId('goal-check-notices')).toBeNull();
    });
});
