import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent, act } from '@testing-library/react';
import type { ReactNode } from 'react';
import { ConversationTurnBubble, interruptionKind } from '../../src/react/features/chat/conversation/ConversationTurnBubble';
import type { ClientConversationTurn } from '../../src/react/types/dashboard';
import { PROMPT_NOT_DELIVERED_REASON } from '@plusplusoneplusplus/coc-shared/coc';

vi.mock('../../src/react/hooks/preferences/useDisplaySettings', () => ({
    useDisplaySettings: () => ({ showReportIntent: false, toolCompactness: 0, groupSingleLineMessages: true }),
}));

vi.mock('../../src/react/shared/MarkdownView', () => ({
    MarkdownView: ({ html }: { html: string }) => (
        <div data-testid="markdown-view" className="markdown-body" dangerouslySetInnerHTML={{ __html: html }} />
    ),
}));

vi.mock('../../src/react/features/chat/conversation/tool-calls/ToolCallView', () => ({
    ToolCallView: ({ toolCall, children }: { toolCall: { id: string; toolName?: string; name?: string; status?: string }; children?: ReactNode }) => (
        <div
            data-testid="tool-call-view"
            data-tool-id={toolCall.id}
            data-tool-name={toolCall.toolName ?? toolCall.name}
            data-tool-status={toolCall.status}
        >
            {children}
        </div>
    ),
}));

function makeTurn(overrides: Partial<ClientConversationTurn> = {}): ClientConversationTurn {
    return {
        role: 'assistant',
        content: 'Partial answer before timeout.',
        timestamp: '2026-01-15T14:19:00Z',
        streaming: false,
        interrupted: true,
        interruptionReason: 'Request timed out after 90000ms',
        timeline: [
            {
                type: 'content',
                timestamp: '2026-01-15T14:19:01Z',
                content: 'Partial answer before timeout.',
            },
        ],
        ...overrides,
    };
}

describe('ConversationTurnBubble — interrupted assistant turns', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it('renders a timeout banner without replacing the preserved partial transcript', () => {
        const { container, getByTestId } = render(
            <ConversationTurnBubble turn={makeTurn()} />,
        );

        expect(getByTestId('interrupted-turn-banner')).toBeTruthy();
        expect(getByTestId('interrupted-turn-title').textContent).toBe('Timed out');
        expect(getByTestId('interrupted-turn-body').textContent).toContain('timed out');
        expect(getByTestId('interrupted-turn-reason').textContent).toContain('Request timed out');
        expect(container.querySelector('.chat-message.interrupted')).toBeTruthy();
        expect(container.querySelector('[data-testid="markdown-view"]')?.textContent).toContain('Partial answer before timeout.');
        expect(container.querySelector('[data-testid="error-strip"]')).toBeNull();
    });

    it('says a server restart cut the turn off, not a timeout', () => {
        for (const reason of ['Process orphaned by server restart', 'Interrupted by server restart (Claude Code process exited with code 143)']) {
            const { getByTestId, unmount } = render(
                <ConversationTurnBubble turn={makeTurn({ interruptionReason: reason })} />,
            );
            expect(getByTestId('interrupted-turn-banner').getAttribute('data-kind')).toBe('restart');
            expect(getByTestId('interrupted-turn-title').textContent).toBe('Server restarted');
            expect(getByTestId('interrupted-turn-body').textContent).toContain('server restarted');
            expect(getByTestId('interrupted-turn-banner').textContent).not.toContain('timed out');
            expect(getByTestId('interrupted-turn-reason').textContent).toBe(reason);
            unmount();
        }
    });

    it('does not call an unknown early end a timeout', () => {
        const { getByTestId } = render(
            <ConversationTurnBubble turn={makeTurn({ interruptionReason: 'Model not available' })} />,
        );
        expect(getByTestId('interrupted-turn-title').textContent).toBe('Partial response preserved');
        expect(getByTestId('interrupted-turn-banner').textContent).not.toContain('timed out');
    });

    it('shows a message the agent never took as not delivered, with Retry', () => {
        const onContinue = vi.fn();
        const { getByTestId } = render(
            <ConversationTurnBubble
                turn={makeTurn({ content: '', interruptionReason: PROMPT_NOT_DELIVERED_REASON })}
                onContinueInterrupted={onContinue}
            />,
        );
        expect(getByTestId('interrupted-turn-banner').getAttribute('data-kind')).toBe('not-delivered');
        expect(getByTestId('interrupted-turn-title').textContent).toBe('Message not delivered');
        expect(getByTestId('interrupted-turn-body').textContent).toContain('Retry sends the same message again');
        const retry = getByTestId('interrupted-turn-continue-btn');
        expect(retry.textContent).toContain('Retry');
        expect(retry.textContent).not.toContain('Continue');
        fireEvent.click(retry);
        expect(onContinue).toHaveBeenCalledTimes(1);
    });

    it('classifies stored interruption reasons', () => {
        expect(interruptionKind(PROMPT_NOT_DELIVERED_REASON)).toBe('not-delivered');
        expect(interruptionKind('Stopped by user')).toBe('stopped');
        expect(interruptionKind('Process cancelled')).toBe('stopped');
        expect(interruptionKind('Process orphaned by server restart')).toBe('restart');
        expect(interruptionKind('Claude Code process exited with code 143')).toBe('restart');
        expect(interruptionKind('Request timed out after 90000ms')).toBe('timeout');
        expect(interruptionKind('Task timed out after 1800000ms')).toBe('timeout');
        expect(interruptionKind('Claude Code process exited with code 1')).toBe('other');
        expect(interruptionKind(undefined)).toBe('other');
    });

    it('says the user stopped the turn instead of a timeout', () => {
        const { getByTestId, queryByTestId, container } = render(
            <ConversationTurnBubble turn={makeTurn({ interruptionReason: 'Stopped by user' })} />,
        );

        expect(getByTestId('interrupted-turn-title').textContent).toBe('Stopped');
        expect(getByTestId('interrupted-turn-banner').textContent).not.toContain('timed out');
        expect(queryByTestId('interrupted-turn-reason')).toBeNull();
        expect(container.querySelector('[data-testid="markdown-view"]')?.textContent).toContain('Partial answer before timeout.');
    });

    it('puts the banner after what the turn wrote, for a stop and for other early ends', () => {
        for (const interruptionReason of ['Stopped by user', 'Request timed out after 90000ms']) {
            const { getByTestId, container, unmount } = render(
                <ConversationTurnBubble turn={makeTurn({ interruptionReason, content: 'CHERRY', timeline: [{ type: 'content', timestamp: '2026-01-15T14:19:01Z', content: 'CHERRY' }] })} />,
            );
            const text = container.querySelector('[data-testid="markdown-view"]')!;
            const banner = getByTestId('interrupted-turn-banner');
            expect(text.compareDocumentPosition(banner) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
            unmount();
        }
    });

    it('renders the restart action inside the banner only when provided', () => {
        const { getByTestId, queryByTestId, rerender } = render(<ConversationTurnBubble turn={makeTurn()} />);
        expect(queryByTestId('interrupted-turn-restart')).toBeNull();

        rerender(
            <ConversationTurnBubble
                turn={makeTurn()}
                interruptedAction={<button data-testid="restart-action">Restart</button>}
            />,
        );
        const restart = getByTestId('interrupted-turn-restart');
        expect(getByTestId('interrupted-turn-banner').contains(restart)).toBe(true);
        expect(restart.querySelector('[data-testid="restart-action"]')).toBeTruthy();
    });

    it('aligns the continue and restart controls in one action row', () => {
        const { getByTestId } = render(
            <ConversationTurnBubble
                turn={makeTurn()}
                onContinueInterrupted={vi.fn()}
                interruptedAction={<button data-testid="restart-action">Restart</button>}
            />,
        );

        const actions = getByTestId('interrupted-turn-actions');
        expect(actions.classList.contains('flex')).toBe(true);
        expect(actions.classList.contains('items-center')).toBe(true);
        expect(actions.contains(getByTestId('interrupted-turn-continue-btn'))).toBe(true);
        expect(actions.contains(getByTestId('interrupted-turn-restart'))).toBe(true);
    });

    it('keeps already emitted tool-call history visible with the interrupted turn', () => {
        const { getByTestId } = render(
            <ConversationTurnBubble
                turn={makeTurn({
                    timeline: [
                        {
                            type: 'content',
                            timestamp: '2026-01-15T14:19:01Z',
                            content: 'I will inspect the file.',
                        },
                        {
                            type: 'tool-start',
                            timestamp: '2026-01-15T14:19:02Z',
                            toolCall: {
                                id: 'tool-1',
                                toolName: 'bash',
                                args: { command: 'echo hi', description: 'Echo greeting' },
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
                                args: { command: 'echo hi', description: 'Echo greeting' },
                                result: 'hi',
                                status: 'completed',
                                startTime: '2026-01-15T14:19:02Z',
                                endTime: '2026-01-15T14:19:03Z',
                            },
                        },
                    ],
                })}
            />,
        );

        const toolView = getByTestId('tool-call-view');
        expect(toolView.getAttribute('data-tool-name')).toBe('bash');
        expect(toolView.getAttribute('data-tool-status')).toBe('completed');
        expect(getByTestId('interrupted-turn-banner')).toBeTruthy();
    });

    it('focuses the normal follow-up path when Continue / retry is clicked', async () => {
        const onContinue = vi.fn();
        const { getByTestId } = render(
            <ConversationTurnBubble turn={makeTurn()} onContinueInterrupted={onContinue} />,
        );

        await act(async () => {
            fireEvent.click(getByTestId('interrupted-turn-continue-btn'));
        });

        expect(onContinue).toHaveBeenCalledTimes(1);
    });

    it('does not render the interrupted banner for normal assistant turns or user turns', () => {
        const normal = render(<ConversationTurnBubble turn={makeTurn({ interrupted: false })} />);
        expect(normal.queryByTestId('interrupted-turn-banner')).toBeNull();
        normal.unmount();

        const user = render(<ConversationTurnBubble turn={makeTurn({ role: 'user' })} />);
        expect(user.queryByTestId('interrupted-turn-banner')).toBeNull();
    });
});
