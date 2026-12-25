/**
 * Messages in a row from the orchestrator fold into one "N messages from orchestrator" row.
 *
 * @vitest-environment jsdom
 */
import { createRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ConversationArea } from '../../src/react/features/chat/ConversationArea';
import { orchestratorRuns } from '../../src/react/features/chat/conversation/relayMessages';
import type { ClientConversationTurn } from '../../src/react/types/dashboard';

vi.mock('../../src/react/features/chat/conversation/ConversationTurnBubble', () => ({
    ConversationTurnBubble: (props: any) => <div data-testid="turn">{props.turn.content}</div>,
}));
vi.mock('../../src/react/features/chat/hooks/useMessageNavigation', () => ({
    useMessageNavigation: () => ({ currentTurnIndex: null, navHintVisible: false }),
}));

afterEach(cleanup);

function turn(turnIndex: number, content: string, extra: Partial<ClientConversationTurn> = {}): ClientConversationTurn {
    return { role: 'user', turnIndex, content, timestamp: '2026-01-15T14:19:00Z', timeline: [], ...extra };
}
const from = (turnIndex: number, extra: Partial<ClientConversationTurn> = {}, role = 'orchestrator') =>
    turn(turnIndex, `relayed ${turnIndex}`, { turnSource: { source: 'chat', chatId: 'o', role } as ClientConversationTurn['turnSource'], ...extra });
const reply = (turnIndex: number) => turn(turnIndex, `reply ${turnIndex}`, { role: 'assistant' });

describe('orchestratorRuns', () => {
    it('groups two or more in a row, ended by a reply or a typed message', () => {
        expect(orchestratorRuns([from(0), reply(1), from(2), from(3), from(4), turn(5, 'typed'), from(6), from(7)])).toEqual([[2, 3, 4], [6, 7]]);
    });

    it('leaves out other threads and messages with images', () => {
        expect(orchestratorRuns([from(0), from(1, {}, 'thread'), from(2), from(3, { images: ['a.png'] }), from(4)])).toEqual([]);
    });

    it('starts a new run at the first unread message', () => {
        expect(orchestratorRuns([from(0), from(1), from(2), from(3)], 2)).toEqual([[0, 1], [2, 3]]);
        expect(orchestratorRuns([from(0), from(1), from(2)], 1)).toEqual([[1, 2]]);
    });
});

describe('ConversationArea', () => {
    const area = (turns: ClientConversationTurn[], taskId = 't', extra = {}) => (
        <ConversationArea loading={false} error={null} turns={turns} pendingQueue={[]} isScrolledUp={false} scrollRef={createRef<HTMLDivElement>()}
            onScrollToBottom={() => {}} isPending={false} task={{ status: 'completed' }} fullTask={null} onCancel={() => {}} onMoveToTop={() => {}}
            variant="inline" taskId={taskId} {...extra} />
    );
    const shown = () => screen.queryAllByTestId('turn').map(el => el.textContent);
    const turns = [turn(0, 'typed'), from(1), from(2), reply(3), from(4)];

    it('folds a run and opens it in place', () => {
        render(area(turns));
        expect(shown()).toEqual(['typed', 'reply 3', 'relayed 4']);
        const row = screen.getByTestId('orchestrator-run');
        expect(row.textContent).toBe('2 messages from orchestrator');
        expect(row.getAttribute('aria-expanded')).toBe('false');
        fireEvent.click(row);
        expect(shown()).toEqual(['typed', 'relayed 1', 'relayed 2', 'reply 3', 'relayed 4']);
        fireEvent.click(screen.getByTestId('orchestrator-run'));
        expect(shown()).toEqual(['typed', 'reply 3', 'relayed 4']);
    });

    it('stays open as the run grows, and does not open one in another chat', () => {
        const { rerender } = render(area([from(2), from(3)]));
        fireEvent.click(screen.getByTestId('orchestrator-run'));
        rerender(area([from(1), from(2), from(3), from(4)]));
        expect(shown()).toHaveLength(4);
        rerender(area([from(1), from(2), from(3)], 'other'));
        expect(shown()).toHaveLength(0);
    });

    it('shows every message while selecting', () => {
        render(area(turns, 't', { isSelecting: true, selectedTurns: new Set() }));
        expect(shown()).toHaveLength(5);
    });
});
