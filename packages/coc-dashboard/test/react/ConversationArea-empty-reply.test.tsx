import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import { createRef } from 'react';
import { ConversationArea } from '../../src/react/features/chat/ConversationArea';
import { emptyReplyDisplay } from '../../src/react/features/chat/conversation/emptyReply';
import type { ClientConversationTurn } from '../../src/react/types/dashboard';

vi.mock('../../src/react/features/chat/conversation/ConversationTurnBubble', () => ({
    ConversationTurnBubble: (props: any) => (
        <div data-testid={`mock-turn-${props.turn?.turnIndex}`}>{props.turn?.content ?? ''}</div>
    ),
}));

vi.mock('../../src/react/features/chat/hooks/useMessageNavigation', () => ({
    useMessageNavigation: () => ({ currentTurnIndex: null, navHintVisible: false }),
}));

const NONE = '(No text response)';
const person: ClientConversationTurn = { role: 'user', content: 'hi', turnIndex: 0, timeline: [] };
const threadResult: ClientConversationTurn = {
    role: 'user', content: 'result', turnIndex: 0, timeline: [],
    turnSource: { source: 'chat', role: 'thread', chatId: 'c1' },
};
const wakeup: ClientConversationTurn = { ...threadResult, turnSource: { source: 'wakeup', wakeupId: 'w1' } };
const reply = (extra: Partial<ClientConversationTurn> = {}): ClientConversationTurn =>
    ({ role: 'assistant', content: NONE, turnIndex: 1, timeline: [], ...extra });

function mount(turns: ClientConversationTurn[]) {
    return render(
        <ConversationArea
            loading={false} error={null} turns={turns} pendingQueue={[]} isScrolledUp={false}
            scrollRef={createRef<HTMLDivElement>()} onScrollToBottom={() => {}} isPending={false}
            task={{ status: 'completed' }} fullTask={null} onCancel={() => {}} onMoveToTop={() => {}}
            variant="inline" taskId="task-1" inputRef={{ current: { focus: () => {} } }} processError={null}
        />,
    );
}

describe('emptyReplyDisplay', () => {
    it('hides a placeholder reply to an automated message', () => {
        expect(emptyReplyDisplay([threadResult, reply()], 1)).toBe('hide');
        expect(emptyReplyDisplay([wakeup, reply()], 1)).toBe('hide');
    });
    it('notes a placeholder reply to a person', () => {
        expect(emptyReplyDisplay([person, reply()], 1)).toBe('note');
    });
    it('shows failures, tool calls, real text and streaming turns', () => {
        expect(emptyReplyDisplay([person, reply({ isError: true })], 1)).toBe('show');
        expect(emptyReplyDisplay([person, reply({ interrupted: true })], 1)).toBe('show');
        expect(emptyReplyDisplay([threadResult, reply({ streaming: true })], 1)).toBe('show');
        expect(emptyReplyDisplay([threadResult, reply({ content: 'Done.' })], 1)).toBe('show');
        const toolCall = { id: 't', toolName: 'task_complete', args: { summary: 'ok' }, status: 'completed' as const, startTime: '' };
        expect(emptyReplyDisplay([threadResult, reply({ timeline: [{ type: 'tool-complete', timestamp: '', toolCall }] })], 1)).toBe('show');
        expect(emptyReplyDisplay([threadResult, reply({ toolCalls: [toolCall] })], 1)).toBe('show');
    });
});

describe('ConversationArea — placeholder replies', () => {
    it('renders no bubble for an automated message', () => {
        const { queryByTestId } = mount([threadResult, reply()]);
        expect(queryByTestId('mock-turn-1')).toBeNull();
        expect(queryByTestId('empty-reply-note')).toBeNull();
    });
    it('renders the muted note for a person\'s message', () => {
        const { queryByTestId } = mount([person, reply()]);
        expect(queryByTestId('mock-turn-1')).toBeNull();
        expect(queryByTestId('empty-reply-note')?.textContent).toBe('Finished without a written answer.');
    });
    it('keeps a failed reply visible', () => {
        const { queryByTestId } = mount([person, reply({ isError: true })]);
        expect(queryByTestId('mock-turn-1')).not.toBeNull();
    });
});
