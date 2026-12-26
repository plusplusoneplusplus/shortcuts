import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import { createRef } from 'react';
import { ConversationArea } from '../../src/react/features/chat/ConversationArea';
import { emptyReplyDisplay } from '../../src/react/features/chat/conversation/emptyReply';
import { THREAD_RESULT_PREFIX } from '@plusplusoneplusplus/coc-shared/coc';
import type { ClientConversationTurn } from '../../src/react/types/dashboard';

vi.mock('../../src/react/features/chat/conversation/ConversationTurnBubble', () => ({
    ConversationTurnBubble: (props: any) => (
        <div data-testid={`mock-turn-${props.turn?.turnIndex}`} data-note={props.emptyReplyNote ? 'true' : 'false'}>{props.turn?.content ?? ''}</div>
    ),
}));

vi.mock('../../src/react/features/chat/hooks/useMessageNavigation', () => ({
    useMessageNavigation: () => ({ currentTurnIndex: null, navHintVisible: false }),
}));

const NONE = '(No text response)';
const person: ClientConversationTurn = { role: 'user', content: 'hi', turnIndex: 0, timeline: [] };
const report = (payload: object): ClientConversationTurn => ({
    role: 'user', turnIndex: 0, timeline: [],
    content: `<coc-thread-result>\nA thread you started has finished a run.\n</coc-thread-result>\n${THREAD_RESULT_PREFIX}\n${JSON.stringify(payload)}`,
});
// As stored: no turnSource.
const threadResult = report({ title: 'Fix it', outcome: 'completed', summary: 'Done' });
const prNews = report({ title: 'Fix it', outcome: 'running', summary: 'PR opened' });
const fromSource = (turnSource: ClientConversationTurn['turnSource']): ClientConversationTurn => ({ role: 'user', content: 'ping', turnIndex: 0, timeline: [], turnSource });
const fromThread = fromSource({ source: 'chat', role: 'thread', chatId: 't1' });
const wakeup = fromSource({ source: 'wakeup', wakeupId: 'w1' });
const cron = fromSource({ source: 'cron', cronId: 'c1' });
const trigger = fromSource({ source: 'trigger', triggerId: 't1' });
const fromOrchestrator = fromSource({ source: 'chat', role: 'orchestrator', chatId: 'o1' });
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
    it('hides a placeholder reply to a thread result, pull request news or a thread message', () => {
        expect(emptyReplyDisplay([threadResult, reply()], 1)).toBe('hide');
        expect(emptyReplyDisplay([prNews, reply()], 1)).toBe('hide');
        expect(emptyReplyDisplay([fromThread, reply()], 1)).toBe('hide');
    });
    it.each([
        ['a person', person],
        ['a wake-up', wakeup],
        ['a schedule', cron],
        ['a trigger', trigger],
        ['the orchestrator', fromOrchestrator],
    ])('notes a placeholder reply to %s', (_name, user) => {
        expect(emptyReplyDisplay([user, reply()], 1)).toBe('note');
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
    it('renders no bubble for a thread result', () => {
        const { queryByTestId } = mount([threadResult, reply()]);
        expect(queryByTestId('mock-turn-1')).toBeNull();
    });
    it.each([['a person', person], ['a wake-up', wakeup], ['a schedule', cron], ['a trigger', trigger], ['the orchestrator', fromOrchestrator]])(
        'keeps the bubble, with the note, for %s', (_name, user) => {
            const { getByTestId } = mount([user, reply()]);
            expect(getByTestId('mock-turn-1').getAttribute('data-note')).toBe('true');
        });
    it('keeps a failed reply as it is', () => {
        const { getByTestId } = mount([person, reply({ isError: true })]);
        expect(getByTestId('mock-turn-1').getAttribute('data-note')).toBe('false');
    });
});
