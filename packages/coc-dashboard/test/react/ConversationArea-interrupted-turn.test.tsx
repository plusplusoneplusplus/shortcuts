import { describe, it, expect, vi } from 'vitest';
import { render, fireEvent, act } from '@testing-library/react';
import { createRef } from 'react';
import {
    ConversationArea,
    INTERRUPTED_TURN_CONTINUE_MESSAGE,
    INTERRUPTED_TURN_RETRY_MESSAGE,
} from '../../src/react/features/chat/ConversationArea';
import type { ClientConversationTurn } from '../../src/react/types/dashboard';
import { PROMPT_NOT_DELIVERED_REASON } from '@plusplusoneplusplus/coc-shared/coc';

vi.mock('../../src/react/features/chat/conversation/ConversationTurnBubble', () => ({
    ConversationTurnBubble: (props: any) => {
        const toolEventCount = props.turn?.timeline?.filter((item: any) => item.type?.startsWith('tool-')).length ?? 0;
        return (
            <div
                data-testid={`mock-turn-${props.turn?.turnIndex}`}
                data-interrupted={props.turn?.interrupted ? 'true' : 'false'}
            >
                <span>{props.turn?.content ?? ''}</span>
                <span data-testid={`mock-turn-${props.turn?.turnIndex}-tool-events`}>{toolEventCount}</span>
                {props.turn?.interrupted && (
                    <button
                        type="button"
                        data-testid="mock-interrupted-continue"
                        onClick={props.onContinueInterrupted}
                    >
                        Continue / retry
                    </button>
                )}
            </div>
        );
    },
}));

vi.mock('../../src/react/features/chat/hooks/useMessageNavigation', () => ({
    useMessageNavigation: () => ({ currentTurnIndex: null, navHintVisible: false }),
}));

function makeInterruptedTurn(overrides: Partial<ClientConversationTurn> = {}): ClientConversationTurn {
    return {
        role: 'assistant',
        content: 'Partial answer before timeout.',
        timestamp: '2026-01-15T14:19:00Z',
        turnIndex: 1,
        interrupted: true,
        interruptionReason: 'Request timed out after 90000ms',
        timeline: [],
        ...overrides,
    };
}

function makeTurnsAfterFollowUp(): ClientConversationTurn[] {
    return [
        { role: 'user', content: 'Start the task', timestamp: '2026-01-15T14:18:59Z', turnIndex: 0, timeline: [] },
        makeInterruptedTurn({
            timeline: [
                {
                    type: 'content',
                    timestamp: '2026-01-15T14:19:01Z',
                    content: 'Partial answer before timeout.',
                },
                {
                    type: 'tool-start',
                    timestamp: '2026-01-15T14:19:02Z',
                    toolCall: {
                        id: 'tool-1',
                        toolName: 'bash',
                        args: { command: 'echo persisted' },
                        status: 'running',
                        startTime: '2026-01-15T14:19:02Z',
                    },
                },
                {
                    type: 'tool-complete',
                    timestamp: '2026-01-15T14:19:03Z',
                    toolCall: {
                        id: 'tool-1',
                        toolName: 'bash',
                        args: { command: 'echo persisted' },
                        result: 'persisted',
                        status: 'completed',
                        startTime: '2026-01-15T14:19:02Z',
                        endTime: '2026-01-15T14:19:03Z',
                    },
                },
            ],
        }),
        { role: 'user', content: 'Please continue', timestamp: '2026-01-15T14:20:00Z', turnIndex: 2, timeline: [] },
        { role: 'assistant', content: 'Fresh answer after retry.', timestamp: '2026-01-15T14:20:05Z', turnIndex: 3, timeline: [] },
    ];
}

function renderConversationArea(
    inputFocus: () => void,
    turns: ClientConversationTurn[] = [makeInterruptedTurn()],
    processError: string | null = null,
    onSendInterruptedTurnFollowUp?: (message: string) => void,
) {
    return render(
        <ConversationArea
            loading={false}
            error={null}
            turns={turns}
            pendingQueue={[]}
            isScrolledUp={false}
            scrollRef={createRef<HTMLDivElement>()}
            onScrollToBottom={() => {}}
            isPending={false}
            task={{ status: 'failed' }}
            fullTask={null}
            onCancel={() => {}}
            onMoveToTop={() => {}}
            variant="inline"
            taskId="task-1"
            inputRef={{ current: { focus: inputFocus } }}
            onSendInterruptedTurnFollowUp={onSendInterruptedTurnFollowUp}
            processError={processError}
        />,
    );
}

describe('ConversationArea — interrupted turn affordance wiring', () => {
    it('sends the undelivered user message again, as it was, on Retry', async () => {
        const send = vi.fn();
        const turns: ClientConversationTurn[] = [
            { role: 'user', content: 'Earlier request', timestamp: '2026-01-15T14:18:00Z', turnIndex: 0, timeline: [] },
            { role: 'assistant', content: 'Done.', timestamp: '2026-01-15T14:18:30Z', turnIndex: 1, timeline: [] },
            { role: 'user', content: 'Message after Stop', timestamp: '2026-01-15T14:19:00Z', turnIndex: 2, timeline: [] },
            makeInterruptedTurn({ turnIndex: 3, content: '', interruptionReason: PROMPT_NOT_DELIVERED_REASON }),
        ];
        const { getByTestId } = renderConversationArea(vi.fn(), turns, null, send);

        await act(async () => {
            fireEvent.click(getByTestId('mock-interrupted-continue'));
        });

        expect(send).toHaveBeenCalledWith('Message after Stop', turns[2]);
    });

    it('falls back to focusing the normal follow-up input when no send handler is provided', async () => {
        const focus = vi.fn();
        const { getByTestId } = renderConversationArea(focus);

        await act(async () => {
            fireEvent.click(getByTestId('mock-interrupted-continue'));
        });

        expect(focus).toHaveBeenCalledTimes(1);
    });

    it('sends a generic continue follow-up for non-retry-specific interruptions', async () => {
        const focus = vi.fn();
        const sendInterruptedTurnFollowUp = vi.fn();
        const { getByTestId } = renderConversationArea(focus, [makeInterruptedTurn()], null, sendInterruptedTurnFollowUp);

        await act(async () => {
            fireEvent.click(getByTestId('mock-interrupted-continue'));
        });

        expect(sendInterruptedTurnFollowUp).toHaveBeenCalledWith(INTERRUPTED_TURN_CONTINUE_MESSAGE);
        expect(focus).not.toHaveBeenCalled();
    });

    it('sends retry wording for temporary authorization or session interruptions', async () => {
        const sendInterruptedTurnFollowUp = vi.fn();
        const { getByTestId } = renderConversationArea(
            vi.fn(),
            [makeInterruptedTurn({ interruptionReason: 'Copilot session error: Authorization error, you may need to run /login' })],
            null,
            sendInterruptedTurnFollowUp,
        );

        await act(async () => {
            fireEvent.click(getByTestId('mock-interrupted-continue'));
        });

        expect(sendInterruptedTurnFollowUp).toHaveBeenCalledWith(INTERRUPTED_TURN_RETRY_MESSAGE);
    });

    it('keeps a refreshed interrupted turn visible after a later follow-up is appended', () => {
        const { getByTestId } = renderConversationArea(
            vi.fn(),
            makeTurnsAfterFollowUp(),
            'Request timed out after 90000ms',
        );

        const interruptedTurn = getByTestId('mock-turn-1');
        expect(interruptedTurn.getAttribute('data-interrupted')).toBe('true');
        expect(interruptedTurn.textContent).toContain('Partial answer before timeout.');
        expect(getByTestId('mock-turn-1-tool-events').textContent).toBe('2');
        expect(getByTestId('mock-turn-2').textContent).toContain('Please continue');
        expect(getByTestId('mock-turn-3').textContent).toContain('Fresh answer after retry.');
        expect(getByTestId('process-error-banner').textContent).toContain('Request timed out after 90000ms');
    });
});
