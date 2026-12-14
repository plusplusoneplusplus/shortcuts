/**
 * Verifies that a visual divider appears between turns when the model changes.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, vi, beforeAll } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ConversationArea, modelSwitchTarget } from '../../../../src/react/features/chat/ConversationArea';
import type { ClientConversationTurn } from '../../../../src/react/types/dashboard';

// scrollIntoView is not implemented in jsdom
beforeAll(() => {
    Element.prototype.scrollIntoView = vi.fn();
});

// Mock dependencies that ConversationArea renders
vi.mock('../../../../src/react/ui', () => ({
    Spinner: () => null,
}));

vi.mock('../../../../src/react/ui/cn', () => ({
    cn: (...classes: any[]) => classes.filter(Boolean).join(' '),
}));

vi.mock('../../../../src/react/features/chat/conversation/ConversationTurnBubble', () => ({
    ConversationTurnBubble: ({ turn }: any) => <div data-testid={`turn-${turn.turnIndex}`}>{turn.content}</div>,
}));

vi.mock('../../../../src/react/queue/PendingTaskInfoPanel', () => ({
    PendingTaskInfoPanel: () => null,
}));

vi.mock('../../../../src/react/features/chat/QueuedBubble', () => ({
    QueuedFollowUps: () => null,
}));

vi.mock('../../../../src/react/features/chat/BackgroundTasksIndicator', () => ({
    BackgroundTasksIndicator: () => null,
}));

vi.mock('../../../../src/react/features/chat/AskUserInline', () => ({
    AskUserInline: () => null,
}));

function makeTurn(overrides: Partial<ClientConversationTurn> & { turnIndex: number }): ClientConversationTurn {
    return {
        role: 'user',
        content: `Turn ${overrides.turnIndex}`,
        timeline: [],
        ...overrides,
    };
}

const baseProps = {
    loading: false,
    error: null,
    pendingQueue: [],
    isScrolledUp: false,
    scrollRef: { current: null } as any,
    onScrollToBottom: vi.fn(),
    isPending: false,
    task: { status: 'completed' },
    fullTask: null,
    onCancel: vi.fn(),
    onMoveToTop: vi.fn(),
    variant: 'inline' as const,
    taskId: 'task-1',
};

describe('ConversationArea model-change divider', () => {
    it('renders no divider when no model fields are present', () => {
        const turns = [
            makeTurn({ turnIndex: 0, role: 'user' }),
            makeTurn({ turnIndex: 1, role: 'assistant' }),
            makeTurn({ turnIndex: 2, role: 'user' }),
            makeTurn({ turnIndex: 3, role: 'assistant' }),
        ];

        render(<ConversationArea {...baseProps} turns={turns} />);
        expect(screen.queryByTestId('model-change-divider')).toBeNull();
    });

    it('renders no divider when model is the same across turns', () => {
        const turns = [
            makeTurn({ turnIndex: 0, role: 'user', model: 'gpt-5.4' }),
            makeTurn({ turnIndex: 1, role: 'assistant' }),
            makeTurn({ turnIndex: 2, role: 'user', model: 'gpt-5.4' }),
        ];

        render(<ConversationArea {...baseProps} turns={turns} />);
        expect(screen.queryByTestId('model-change-divider')).toBeNull();
    });

    it('renders divider when model changes between user turns', () => {
        const turns = [
            makeTurn({ turnIndex: 0, role: 'user', model: 'gpt-5.4' }),
            makeTurn({ turnIndex: 1, role: 'assistant' }),
            makeTurn({ turnIndex: 2, role: 'user', model: 'claude-sonnet-4.6' }),
        ];

        render(<ConversationArea {...baseProps} turns={turns} />);
        const divider = screen.getByTestId('model-change-divider');
        expect(divider).toBeTruthy();
        expect(divider.textContent).toContain('claude-sonnet-4.6');
    });

    it('renders no divider for the first turn with a model', () => {
        const turns = [
            makeTurn({ turnIndex: 0, role: 'user', model: 'gpt-5.4' }),
            makeTurn({ turnIndex: 1, role: 'assistant' }),
        ];

        render(<ConversationArea {...baseProps} turns={turns} />);
        expect(screen.queryByTestId('model-change-divider')).toBeNull();
    });

    it('renders divider when switching from default model (no model field) to explicit model', () => {
        const turns = [
            makeTurn({ turnIndex: 0, role: 'user' }),
            makeTurn({ turnIndex: 1, role: 'assistant' }),
            makeTurn({ turnIndex: 2, role: 'user', model: 'gpt-5.4' }),
        ];

        render(<ConversationArea {...baseProps} turns={turns} />);
        const divider = screen.getByTestId('model-change-divider');
        expect(divider).toBeTruthy();
        expect(divider.textContent).toContain('gpt-5.4');
    });

    it('renders multiple dividers for multiple model changes', () => {
        const turns = [
            makeTurn({ turnIndex: 0, role: 'user', model: 'gpt-5.4' }),
            makeTurn({ turnIndex: 1, role: 'assistant' }),
            makeTurn({ turnIndex: 2, role: 'user', model: 'claude-sonnet-4.6' }),
            makeTurn({ turnIndex: 3, role: 'assistant' }),
            makeTurn({ turnIndex: 4, role: 'user', model: 'gpt-5.4' }),
        ];

        render(<ConversationArea {...baseProps} turns={turns} />);
        const dividers = screen.getAllByTestId('model-change-divider');
        expect(dividers).toHaveLength(2);
        expect(dividers[0].textContent).toContain('claude-sonnet-4.6');
        expect(dividers[1].textContent).toContain('gpt-5.4');
    });

    it('renders no divider when replies resend the same selection and the provider reports a resolved model', () => {
        // The composer resends its model on every reply; assistant turns record
        // the effective model, which differs for aliases and `auto`.
        const turns = [
            makeTurn({ turnIndex: 0, role: 'user', model: 'auto' }),
            makeTurn({ turnIndex: 1, role: 'assistant', model: 'gpt-5.4' }),
            makeTurn({ turnIndex: 2, role: 'user', model: 'auto' }),
            makeTurn({ turnIndex: 3, role: 'assistant', model: 'gpt-5.4' }),
            makeTurn({ turnIndex: 4, role: 'user', model: 'auto' }),
            makeTurn({ turnIndex: 5, role: 'assistant', model: 'claude-sonnet-4.6' }),
            makeTurn({ turnIndex: 6, role: 'user', model: 'auto' }),
        ];

        render(<ConversationArea {...baseProps} turns={turns} />);
        expect(screen.queryByTestId('model-change-divider')).toBeNull();
    });

    it('renders no divider for replies that omit the model', () => {
        const turns = [
            makeTurn({ turnIndex: 0, role: 'user', model: 'opus' }),
            makeTurn({ turnIndex: 1, role: 'assistant', model: 'claude-opus-4.5' }),
            makeTurn({ turnIndex: 2, role: 'user' }),
            makeTurn({ turnIndex: 3, role: 'assistant', model: 'claude-opus-4.5' }),
        ];

        render(<ConversationArea {...baseProps} turns={turns} />);
        expect(screen.queryByTestId('model-change-divider')).toBeNull();
    });

    it('renders a divider for a real change even when assistant turns report resolved models', () => {
        const turns = [
            makeTurn({ turnIndex: 0, role: 'user', model: 'opus' }),
            makeTurn({ turnIndex: 1, role: 'assistant', model: 'claude-opus-4.5' }),
            makeTurn({ turnIndex: 2, role: 'user', model: 'opus' }),
            makeTurn({ turnIndex: 3, role: 'assistant', model: 'claude-opus-4.5' }),
            makeTurn({ turnIndex: 4, role: 'user', model: 'gpt-5.4' }),
            makeTurn({ turnIndex: 5, role: 'assistant', model: 'gpt-5.4' }),
            makeTurn({ turnIndex: 6, role: 'user', model: 'gpt-5.4' }),
        ];

        render(<ConversationArea {...baseProps} turns={turns} />);
        const dividers = screen.getAllByTestId('model-change-divider');
        expect(dividers).toHaveLength(1);
        expect(dividers[0].textContent).toContain('gpt-5.4');
    });
});

describe('modelSwitchTarget', () => {
    it('compares with the previous selection, not the reported model', () => {
        const turns = [
            makeTurn({ turnIndex: 0, role: 'user', model: 'auto' }),
            makeTurn({ turnIndex: 1, role: 'assistant', model: 'gpt-5.4' }),
            makeTurn({ turnIndex: 2, role: 'user', model: 'auto' }),
        ];
        expect(modelSwitchTarget(turns, 2)).toBeUndefined();
    });

    it('uses the reported model when the previous message ran on the default', () => {
        const turns = [
            makeTurn({ turnIndex: 0, role: 'user' }),
            makeTurn({ turnIndex: 1, role: 'assistant', model: 'gpt-5.4' }),
            makeTurn({ turnIndex: 2, role: 'user', model: 'gpt-5.4' }),
            makeTurn({ turnIndex: 3, role: 'assistant', model: 'gpt-5.4' }),
            makeTurn({ turnIndex: 4, role: 'user', model: 'claude-sonnet-4.6' }),
        ];
        expect(modelSwitchTarget(turns, 2)).toBeUndefined();
        expect(modelSwitchTarget(turns, 4)).toBe('claude-sonnet-4.6');
    });

    it('ignores assistant turns, turns without a model and the first turn', () => {
        const turns = [
            makeTurn({ turnIndex: 0, role: 'user', model: 'gpt-5.4' }),
            makeTurn({ turnIndex: 1, role: 'assistant', model: 'claude-sonnet-4.6' }),
            makeTurn({ turnIndex: 2, role: 'user' }),
        ];
        expect(modelSwitchTarget(turns, 0)).toBeUndefined();
        expect(modelSwitchTarget(turns, 1)).toBeUndefined();
        expect(modelSwitchTarget(turns, 2)).toBeUndefined();
    });
});
