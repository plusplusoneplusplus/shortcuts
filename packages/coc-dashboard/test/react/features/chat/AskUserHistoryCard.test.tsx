/**
 * Tests for the compact answered-ask_user history card.
 */

import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { AskUserHistoryCard, hasAskUserHistory } from '../../../../src/react/features/chat/AskUserHistoryCard';
import type { AskUserHistoryToolCall } from '../../../../src/react/features/chat/AskUserHistoryCard';

const OPTIONS = [
    { value: 'manual', label: 'Manual creation', description: 'User creates a named group and checks member repos from the registered workspace list' },
    { value: 'auto', label: 'Auto discovery' },
];

function makeToolCall(
    questions: Array<Record<string, unknown>>,
    answers: Array<Record<string, unknown>>,
): AskUserHistoryToolCall {
    return {
        id: 'call-1',
        toolName: 'ask_user',
        status: 'completed',
        args: { questions },
        result: JSON.stringify({ answers }),
    };
}

function singleSelect(): AskUserHistoryToolCall {
    return makeToolCall(
        [{ questionId: 'q-1', question: 'How are groups created?', type: 'select', options: OPTIONS }],
        [{ questionId: 'q-1', answer: 'manual' }],
    );
}

function twoQuestions(): AskUserHistoryToolCall {
    return makeToolCall(
        [
            { questionId: 'q-1', question: 'How are groups created?', type: 'select', options: OPTIONS },
            { questionId: 'q-2', question: 'Why?', type: 'text' },
        ],
        [
            { questionId: 'q-1', answer: 'manual' },
            { questionId: 'q-2', answer: 'Because.' },
        ],
    );
}

describe('AskUserHistoryCard once answered', () => {
    it('keeps the question and only the chosen option, with its description and a tick', () => {
        render(<AskUserHistoryCard toolCall={singleSelect()} />);
        const card = screen.getByTestId('ask-user-history-card');
        expect(card).toHaveTextContent('How are groups created?');
        expect(card).toHaveTextContent('Manual creation');
        expect(card).toHaveTextContent(OPTIONS[0].description!);
        expect(card).not.toHaveTextContent('Auto discovery');
        expect(screen.getAllByTestId('answered-tick')).toHaveLength(1);
    });

    it('keeps every question asked together, a typed answer included', () => {
        render(<AskUserHistoryCard toolCall={twoQuestions()} />);
        const [first, second] = screen.getAllByTestId('ask-user-history-question');
        expect(first).toHaveTextContent('Manual creation');
        expect(second).toHaveTextContent('Why?');
        expect(second).toHaveTextContent('Because.');
    });

    it('lists each option of a multiple choice, and finds one named by its label', () => {
        render(<AskUserHistoryCard toolCall={makeToolCall(
            [{ questionId: 'q-1', question: 'Which?', type: 'multi-select', options: OPTIONS }],
            [{ questionId: 'q-1', answer: ['manual', 'Auto discovery'] }],
        )} />);
        expect(screen.getAllByTestId('answered-tick')).toHaveLength(2);
        expect(screen.getByTestId('ask-user-history-answer')).toHaveTextContent(OPTIONS[0].description!);
    });

    it.each([[true, 'Yes'], ['yes', 'Yes'], ['false', 'No']])('shows a yes-no answer %s as %s', (answer, label) => {
        render(<AskUserHistoryCard toolCall={makeToolCall([{ question: 'Sure?', type: 'yes-no' }], [{ answer }])} />);
        expect(screen.getByTestId('ask-user-history-answer').textContent).toBe(label);
    });

    it('still renders the answer, skipped and deferred rows', () => {
        const { unmount } = render(<AskUserHistoryCard toolCall={singleSelect()} />);
        const answer = screen.getByTestId('ask-user-history-answer');
        expect(answer).toHaveTextContent('Manual creation');
        expect(answer.getAttribute('data-skipped')).toBe('false');
        expect(answer.getAttribute('data-deferred')).toBe('false');
        unmount();

        const skipped = render(
            <AskUserHistoryCard
                toolCall={makeToolCall(
                    [{ questionId: 'q-1', question: 'How are groups created?', type: 'select', options: OPTIONS }],
                    [{ questionId: 'q-1', skipped: true }],
                )}
            />,
        );
        const skippedRow = screen.getByTestId('ask-user-history-answer');
        expect(skippedRow.getAttribute('data-skipped')).toBe('true');
        expect(skippedRow).toHaveTextContent('Question skipped');
        expect(screen.queryByTestId('answered-tick')).toBeNull();
        skipped.unmount();

        render(
            <AskUserHistoryCard
                toolCall={makeToolCall(
                    [{ questionId: 'q-1', question: 'How are groups created?', type: 'select', options: OPTIONS }],
                    [{ questionId: 'q-1', deferred: true, reason: 'needs-context', note: 'Read the router first.' }],
                )}
            />,
        );
        const deferredRow = screen.getByTestId('ask-user-history-answer');
        expect(deferredRow.getAttribute('data-deferred')).toBe('true');
        expect(screen.getByTestId('ask-user-history-deferred-note')).toHaveTextContent('Read the router first.');
    });
});


describe('textarea answer history', () => {
    it.each([true, false])('shows literal multi-line text and edited=%s', edited => {
        const text = ' Hi <Alex>\n\n**literal**  ';
        render(<AskUserHistoryCard toolCall={makeToolCall([{ question: 'Review draft', type: 'textarea', defaultValue: text }], [{ answer: text, edited }])} />);
        expect(screen.getByText(edited ? 'Edited' : 'Sent as drafted')).toBeInTheDocument();
        expect(screen.getByTestId('ask-user-history-answer').querySelector('pre')?.textContent).toBe(text);
    });

    it('collapses long drafts and lets the user expand them', () => {
        render(<AskUserHistoryCard toolCall={makeToolCall([{ question: 'Review draft', type: 'textarea' }], [{ answer: 'line\n'.repeat(10), edited: true }])} />);
        const pre = screen.getByTestId('ask-user-history-answer').querySelector('pre');
        expect(pre).toHaveStyle({ overflow: 'hidden' });
        fireEvent.click(screen.getByText('Show more'));
        expect(screen.getByText('Show less')).toHaveAttribute('aria-expanded', 'true');
        expect(pre).not.toHaveStyle({ overflow: 'hidden' });
    });
});

describe('AskUserHistoryCard for a posted question', () => {
    it('shows the questions as sent, with no answer rows', () => {
        render(<AskUserHistoryCard toolCall={{
            id: 'call-posted',
            toolName: 'ask_user',
            status: 'completed',
            args: { questions: [{ questionId: 'q-1', question: 'How are groups created?', type: 'select', options: OPTIONS }] },
            result: JSON.stringify({ status: 'posted', batchId: 'b-1', questionIds: ['q-1'], guidance: 'later' }),
        }} />);
        expect(screen.getByTestId('ask-user-history-status')).toHaveTextContent('Sent');
        expect(screen.getByTestId('ask-user-history-question')).toHaveTextContent('How are groups created?');
        expect(screen.queryByTestId('ask-user-history-answer')).toBeNull();
    });
});

describe('AskUserHistoryCard for a close call', () => {
    function closeCall(closed: Array<Record<string, unknown>>): AskUserHistoryToolCall {
        return {
            id: 'call-close', toolName: 'ask_user', status: 'completed',
            args: { close: closed.map(item => ({ questionId: item.questionId, answer: item.answer })) },
            result: JSON.stringify({ status: 'closed', closed, notFound: [] }),
        };
    }

    it('shows a question the user answered in the composer as answered in chat', () => {
        const call = closeCall([{ questionId: 'q-os', question: 'Which OS?', answer: 'Ubuntu', reason: 'answered-in-chat' }]);
        expect(hasAskUserHistory(call)).toBe(true);
        render(<AskUserHistoryCard toolCall={call} />);
        expect(screen.getByTestId('ask-user-closed-card')).toBeTruthy();
        expect(screen.getByText('Answered in chat')).toBeTruthy();
        expect(screen.getByText('Which OS?')).toBeTruthy();
        expect(screen.getByText('Ubuntu')).toBeTruthy();
    });

    it('shows a dropped question as closed', () => {
        render(<AskUserHistoryCard toolCall={closeCall([{ questionId: 'q-1', question: 'Name it?', reason: 'no-longer-needed' }])} />);
        expect(screen.getByText('No longer needed')).toBeTruthy();
    });

    it('renders nothing special for a close call that closed nothing', () => {
        expect(hasAskUserHistory(closeCall([]))).toBe(false);
    });
});
