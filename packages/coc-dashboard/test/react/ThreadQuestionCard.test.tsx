/**
 * A waiting project thread's questions under its result in the project chat:
 * read from the thread's server, answered there, and closed once answered.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { THREAD_RESULT_INSTRUCTIONS, THREAD_RESULT_PREFIX } from '@plusplusoneplusplus/coc-shared/coc';

const get = vi.fn();
vi.mock('../../src/react/api/chatReads', () => ({ chatReads: () => ({ get }) }));
const client = {};
vi.mock('../../src/react/repos/cloneRouting', () => ({ useCocClient: () => client }));
vi.mock('../../src/react/features/chat/AskUserInline', () => ({
    AskUserInline: ({ batch, processId, workspaceId, onAnswered }: any) => (
        <div data-testid="ask-card" data-batch={batch.batchId} data-chat={processId} data-route={workspaceId}>
            {batch.questions.map((q: any) => q.question).join(', ')}
            <button type="button" onClick={onAnswered}>Submit</button>
            <button type="button" onClick={() => onAnswered(true)}>Dismiss</button>
        </div>
    ),
}));

import { RelayRow } from '../../src/react/features/chat/conversation/RelayRow';
import { relayItemFromTurn, type RelayItem } from '../../src/react/features/chat/conversation/relayMessages';
import { RelayThreadProvider, type RelayThreadHost, type RelayThreadQuestions } from '../../src/react/features/chat/conversation/relayThreadContext';

const question = (batchId: string, questionId: string, text: string) => ({ batchId, questionId, question: text, type: 'text', turnIndex: 1, index: 0, batchSize: 1 });

const answered = (batchId: string, more: object = {}) => ({
    id: `${batchId}-q`, batchId, question: 'Which?', answer: 'SQLite', chosen: [1], typed: '', skipped: false,
    options: [{ label: 'Postgres' }, { label: 'SQLite', description: 'One file, no server.' }], ...more,
});

function waitingItem(askBatchId = 'b1'): RelayItem {
    const content = `${THREAD_RESULT_INSTRUCTIONS}\n\n${THREAD_RESULT_PREFIX}\n${JSON.stringify({
        title: 'Pick a DB', outcome: 'waiting', summary: 'Postgres or SQLite?', askBatchId, links: ['#t/1'],
        thread: { workspaceId: 'sandbox-1', processId: 'p1', threadId: 'l1' } })}`;
    return relayItemFromTurn({ role: 'user', content, timeline: [] } as any)!;
}

function host(source: Partial<RelayThreadQuestions> = {}): RelayThreadHost {
    return {
        titleFor: () => undefined,
        open: () => true,
        questionsFor: thread => (thread.chatId === 'p1' ? { chatId: 'p1', workspaceId: 'sandbox-1', route: 'clone-key', open: 1, ...source } : undefined),
    };
}

beforeEach(() => get.mockReset());
afterEach(cleanup);

describe('waiting thread result', () => {
    it('carries the thread chat, link id and question set', () => {
        expect(waitingItem()).toMatchObject({ waiting: true, askBatchId: 'b1', target: { chatId: 'p1', threadId: 'l1' } });
    });
});

describe('ThreadQuestionCard', () => {
    it('shows the thread\'s open question set under the row, routed to the thread\'s server', async () => {
        get.mockResolvedValue({ process: { pendingAskUser: [question('b1', 'q1', 'Postgres or SQLite?')] } });
        render(<RelayThreadProvider value={host()}><RelayRow items={[waitingItem()]} /></RelayThreadProvider>);
        const card = await screen.findByTestId('ask-card');
        expect(card.dataset).toMatchObject({ batch: 'b1', chat: 'p1', route: 'clone-key' });
        expect(get).toHaveBeenCalledWith('p1', { workspace: 'sandbox-1', exclude: ['conversation'] });
    });

    it('keeps the question and the choice once answered, after a submit here or in the thread', async () => {
        get.mockResolvedValueOnce({ process: { pendingAskUser: [question('b1', 'q1', 'Which?')] } });
        const { rerender } = render(<RelayThreadProvider value={host()}><RelayRow items={[waitingItem()]} /></RelayThreadProvider>);
        await screen.findByTestId('ask-card');
        get.mockResolvedValue({ process: { answeredQuestions: [answered('b0', { question: 'Older?' }), answered('b1')] } });
        await act(async () => { fireEvent.click(screen.getByText('Submit')); });
        const card = await screen.findByTestId('thread-question-answered');
        expect(card).toHaveTextContent('Which? SQLiteOne file, no server.');
        expect(card).not.toHaveTextContent('Postgres');
        expect(card).not.toHaveTextContent('Older?');

        // Answered in the thread: the listing's count changes and the card re-reads.
        get.mockResolvedValueOnce({ process: { pendingAskUser: [question('b1', 'q1', 'Which?')] } });
        rerender(<RelayThreadProvider value={host({ open: 2 })}><RelayRow items={[waitingItem()]} /></RelayThreadProvider>);
        await screen.findByTestId('ask-card');
        get.mockResolvedValue({ process: { answeredQuestions: [answered('b0', { question: 'Older?' }), answered('b1')] } });
        rerender(<RelayThreadProvider value={host({ open: 0 })}><RelayRow items={[waitingItem()]} /></RelayThreadProvider>);
        await screen.findByTestId('thread-question-answered');
    });

    it('shows a typed answer, and a skipped question without a tick', async () => {
        get.mockResolvedValue({ process: { answeredQuestions: [
            answered('b1', { id: 'a', question: 'Name?', answer: 'Skiff', typed: 'Skiff', chosen: [], options: [] }),
            answered('b1', { id: 'b', question: 'Why?', answer: 'Skipped', chosen: [], skipped: true }),
        ] } });
        render(<RelayThreadProvider value={host()}><RelayRow items={[waitingItem()]} /></RelayThreadProvider>);
        expect(await screen.findByTestId('thread-question-answered')).toHaveTextContent('Name? SkiffWhy? Skipped');
        expect(screen.getAllByTestId('answered-tick')).toHaveLength(1);
    });

    it('says Dismissed once the set is dismissed here', async () => {
        get.mockResolvedValueOnce({ process: { pendingAskUser: [question('b1', 'q1', 'Which?')] } });
        render(<RelayThreadProvider value={host()}><RelayRow items={[waitingItem()]} /></RelayThreadProvider>);
        await screen.findByTestId('ask-card');
        get.mockResolvedValue({ process: { pendingAskUser: [] } });
        await act(async () => { fireEvent.click(screen.getByText('Dismiss')); });
        expect(await screen.findByTestId('thread-question-closed')).toHaveTextContent('Dismissed');
    });

    it('leaves a later question set to the result that reported it', async () => {
        get.mockResolvedValue({ process: { pendingAskUser: [question('b2', 'q2', 'Newer?')] } });
        render(<RelayThreadProvider value={host()}><RelayRow items={[waitingItem('b1')]} /></RelayThreadProvider>);
        await screen.findByTestId('thread-question-closed');
        expect(screen.queryByTestId('ask-card')).toBeNull();
    });

    it('shows nothing outside a view that lists the thread', async () => {
        render(<RelayRow items={[waitingItem()]} />);
        await waitFor(() => expect(get).not.toHaveBeenCalled());
        expect(screen.queryByTestId('thread-question-card')).toBeNull();
    });
});
