/**
 * Tests for batched AskUserInline responses.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { Code, ConnectError } from '@connectrpc/connect';
import { AskUserInline } from '../../../../src/react/features/chat/AskUserInline';
import type { AskUserBatch, AskUserQuestion } from '../../../../src/react/features/chat/hooks/useChatSSE';
import { registerCloneBaseUrls, resetCloneRegistryForTests } from '../../../../src/react/repos/cloneRegistry';
import { getAskUserDraft } from '../../../../src/react/features/chat/hooks/useAskUserDraftStore';
import { runLlmToolSync } from '@plusplusoneplusplus/coc-native';

// The approval options come from the server's native prompt itself, so a rename
// there fails this suite instead of silently changing what the user sees.
const approvalOptions = (kind: 'dangerous-command' | 'llm-tool') =>
    runLlmToolSync<{ options: { value: string; label: string; description: string }[] }>('askUser.approval', { kind }).options;
const ASK_USER_APPROVAL_OPTIONS = approvalOptions('dangerous-command');
const ASK_USER_LLM_TOOL_APPROVAL_OPTIONS = approvalOptions('llm-tool');

const mocks = vi.hoisted(() => {
    const processes = { askUserResponse: vi.fn() };
    // AnswerQuestion requests, read back as the (chatId, { batchId, answers }) the
    // card used to post, so the expectations below stay readable.
    const fromProto = (a: Record<string, unknown>) => {
        const { questionId, text, yes, options, note, ...rest } = a;
        const answer = yes !== undefined ? yes : options !== undefined ? options : text;
        return { questionId, ...(answer !== undefined ? { answer } : {}), ...rest, ...(note ? { note } : {}) };
    };
    const chatRpc = {
        answerQuestion: vi.fn((req: { chatId: string; batchId: string; answers: Record<string, unknown>[] }) =>
            processes.askUserResponse(req.chatId, { batchId: req.batchId, answers: req.answers.map(fromProto) })),
    };
    return { processes, chatRpc };
});

vi.mock('../../../../src/react/api/cocClient', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../../src/react/api/cocClient')>();
    return {
        ...actual,
        getSpaCocClient: () => ({ chatRpc: mocks.chatRpc }),
    };
});

beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    resetCloneRegistryForTests();
    mocks.processes.askUserResponse.mockReset().mockResolvedValue({ ok: true });
});

function makeQuestion(overrides: Partial<AskUserQuestion> = {}): AskUserQuestion {
    return {
        batchId: 'batch-1',
        questionId: 'q-1',
        question: 'Pick a color',
        type: 'select',
        options: [
            { value: 'red', label: 'Red' },
            { value: 'blue', label: 'Blue' },
        ],
        turnIndex: 1,
        index: 0,
        batchSize: 1,
        ...overrides,
    };
}

function makeBatch(questions: AskUserQuestion[] = [makeQuestion()]): AskUserBatch {
    return { batchId: questions[0]?.batchId ?? 'batch-1', questions };
}

describe('AskUserInline', () => {
    it('badges the recommended option', () => {
        render(<AskUserInline batch={makeBatch([makeQuestion({ recommended: 1 })])} processId="proc-1" onAnswered={vi.fn()} />);
        const badges = screen.getAllByTestId('ask-user-option-recommended');
        expect(badges).toHaveLength(1);
        expect(badges[0].closest('label')).toHaveTextContent('Blue');
    });

    it('shows no badge when nothing is recommended', () => {
        render(<AskUserInline batch={makeBatch([makeQuestion({ type: 'multi-select' })])} processId="proc-1" onAnswered={vi.fn()} />);
        expect(screen.queryByTestId('ask-user-option-recommended')).toBeNull();
    });

    it('renders all questions in one card', () => {
        render(
            <AskUserInline
                batch={makeBatch([
                    makeQuestion(),
                    makeQuestion({ questionId: 'q-2', question: 'Why?', type: 'text', options: undefined, index: 1, batchSize: 2 }),
                ])}
                processId="proc-1"
                onAnswered={vi.fn()}
            />,
        );
        expect(screen.getByText('Pick a color')).toBeInTheDocument();
        expect(screen.getByText('Why?')).toBeInTheDocument();
        expect(screen.getAllByTestId('ask-user-question')).toHaveLength(2);
    });

    it('submits a batch with answers in question order', async () => {
        const onAnswered = vi.fn();
        render(
            <AskUserInline
                batch={makeBatch([
                    makeQuestion({ batchSize: 2 }),
                    makeQuestion({ questionId: 'q-2', question: 'Continue?', type: 'yes-no', options: undefined, index: 1, batchSize: 2 }),
                ])}
                processId="proc-1"
                onAnswered={onAnswered}
            />,
        );

        fireEvent.click(screen.getByDisplayValue('blue'));
        fireEvent.click(screen.getByTestId('ask-user-yes-radio'));
        fireEvent.click(screen.getByTestId('ask-user-submit-all-btn'));

        await waitFor(() => {
            expect(mocks.processes.askUserResponse).toHaveBeenCalledWith(
                'proc-1',
                {
                    batchId: 'batch-1',
                    answers: [
                        { questionId: 'q-1', answer: 'blue' },
                        { questionId: 'q-2', answer: true },
                    ],
                },
            );
        });
        expect(onAnswered).toHaveBeenCalled();
    });

    it('submits skip-all for every question', async () => {
        const onAnswered = vi.fn();
        render(
            <AskUserInline
                batch={makeBatch([
                    makeQuestion({ batchSize: 2 }),
                    makeQuestion({ questionId: 'q-2', question: 'Continue?', type: 'confirm', options: undefined, index: 1, batchSize: 2 }),
                ])}
                processId="proc-1"
                onAnswered={onAnswered}
            />,
        );

        fireEvent.click(screen.getByTestId('ask-user-skip-all-btn'));

        await waitFor(() => {
            expect(mocks.processes.askUserResponse).toHaveBeenCalledWith(
                'proc-1',
                {
                    batchId: 'batch-1',
                    answers: [
                        { questionId: 'q-1', skipped: true },
                        { questionId: 'q-2', skipped: true },
                    ],
                },
            );
        });
        // Reported as dismissed, so a mirrored card can say so.
        await waitFor(() => expect(onAnswered).toHaveBeenCalledWith(true));
    });

    it('closes the card when nothing waits for the batch any more (404)', async () => {
        mocks.processes.askUserResponse.mockRejectedValueOnce(new ConnectError('Question batch not found or already answered', Code.NotFound));
        const onAnswered = vi.fn();
        render(<AskUserInline batch={makeBatch()} processId="proc-1" onAnswered={onAnswered} />);

        fireEvent.click(screen.getByTestId('ask-user-skip-all-btn'));

        await waitFor(() => expect(onAnswered).toHaveBeenCalledTimes(1));
    });

    it('supports skipping an individual question', async () => {
        render(
            <AskUserInline
                batch={makeBatch([
                    makeQuestion({ batchSize: 2 }),
                    makeQuestion({ questionId: 'q-2', question: 'Why?', type: 'text', options: undefined, index: 1, batchSize: 2 }),
                ])}
                processId="proc-1"
                onAnswered={vi.fn()}
            />,
        );

        fireEvent.click(screen.getByDisplayValue('red'));
        fireEvent.change(screen.getAllByTestId('ask-user-question-disposition')[1], { target: { value: 'skip' } });
        fireEvent.click(screen.getByTestId('ask-user-submit-all-btn'));

        await waitFor(() => {
            expect(mocks.processes.askUserResponse).toHaveBeenCalledWith(
                'proc-1',
                {
                    batchId: 'batch-1',
                    answers: [
                        { questionId: 'q-1', answer: 'red' },
                        { questionId: 'q-2', skipped: true },
                    ],
                },
            );
        });
    });

    it('marks a need-more-context question complete and shows an optional note field', () => {
        render(
            <AskUserInline
                batch={makeBatch([makeQuestion({ type: 'text', options: undefined })])}
                processId="proc-1"
                onAnswered={vi.fn()}
            />,
        );
        const submitBtn = screen.getByTestId('ask-user-submit-all-btn') as HTMLButtonElement;
        expect(submitBtn.disabled).toBe(true);

        fireEvent.change(screen.getByTestId('ask-user-question-disposition'), { target: { value: 'needs-context' } });

        expect(submitBtn.disabled).toBe(false);
        expect(screen.getByTestId('ask-user-deferred-note-input')).toBeInTheDocument();
        expect(screen.getByText(/explain the missing context/i)).toBeInTheDocument();
    });

    it('submits deferred metadata with currently answerable questions', async () => {
        const onAnswered = vi.fn();
        render(
            <AskUserInline
                batch={makeBatch([
                    makeQuestion({ batchSize: 3 }),
                    makeQuestion({ questionId: 'q-2', question: 'Continue?', type: 'yes-no', options: undefined, index: 1, batchSize: 3 }),
                    makeQuestion({ questionId: 'q-3', question: 'Which deployment target?', type: 'text', options: undefined, index: 2, batchSize: 3 }),
                ])}
                processId="proc-1"
                onAnswered={onAnswered}
            />,
        );

        fireEvent.click(screen.getByDisplayValue('blue'));
        fireEvent.click(screen.getByTestId('ask-user-yes-radio'));
        fireEvent.change(screen.getAllByTestId('ask-user-question-disposition')[2], { target: { value: 'needs-context' } });
        fireEvent.change(screen.getByTestId('ask-user-deferred-note-input'), { target: { value: '  What targets are available?  ' } });
        fireEvent.click(screen.getByTestId('ask-user-submit-all-btn'));

        await waitFor(() => {
            expect(mocks.processes.askUserResponse).toHaveBeenCalledWith(
                'proc-1',
                {
                    batchId: 'batch-1',
                    answers: [
                        { questionId: 'q-1', answer: 'blue' },
                        { questionId: 'q-2', answer: true },
                        {
                            questionId: 'q-3',
                            deferred: true,
                            reason: 'needs-context',
                            note: 'What targets are available?',
                        },
                    ],
                },
            );
        });
        expect(onAnswered).toHaveBeenCalled();
    });

    describe('reply keyboard submission', () => {
        function renderDeferred(questions = [makeQuestion()]) {
            const onAnswered = vi.fn();
            const bubbledKey = vi.fn();
            render(<div onKeyDown={bubbledKey}><AskUserInline batch={makeBatch(questions)} processId="proc-1" onAnswered={onAnswered} /></div>);
            fireEvent.change(screen.getAllByTestId('ask-user-question-disposition')[0], { target: { value: 'needs-context' } });
            return { note: screen.getByTestId('ask-user-deferred-note-input'), onAnswered, bubbledKey };
        }

        it.each(['Enter', 'button'])('submits the same deferred batch via %s and clears the draft', async method => {
            const { note, onAnswered, bubbledKey } = renderDeferred([
                makeQuestion({ batchSize: 3 }),
                makeQuestion({ questionId: 'q-2', type: 'text', options: undefined, index: 1, batchSize: 3 }),
                makeQuestion({ questionId: 'q-3', index: 2, batchSize: 3 }),
            ]);
            fireEvent.change(note, { target: { value: '  Explain targets\nand permissions  ' } });
            fireEvent.change(screen.getByTestId('ask-user-text-input'), { target: { value: '  answer  ' } });
            fireEvent.change(screen.getAllByTestId('ask-user-question-disposition')[2], { target: { value: 'skip' } });
            if (method === 'Enter') {
                expect(fireEvent.keyDown(note, { key: 'Enter' })).toBe(false);
                expect(bubbledKey).not.toHaveBeenCalled();
            } else {
                fireEvent.click(screen.getByTestId('ask-user-submit-all-btn'));
            }
            await waitFor(() => expect(onAnswered).toHaveBeenCalledTimes(1));
            expect(mocks.processes.askUserResponse).toHaveBeenCalledExactlyOnceWith('proc-1', {
                batchId: 'batch-1',
                answers: [
                    { questionId: 'q-1', deferred: true, reason: 'needs-context', note: 'Explain targets\nand permissions' },
                    { questionId: 'q-2', answer: 'answer' },
                    { questionId: 'q-3', skipped: true },
                ],
            });
            expect(getAskUserDraft('proc-1', 'batch-1')).toBeNull();
        });

        it.each([
            { key: 'Enter', shiftKey: true },
            { key: 'Enter', isComposing: true },
            { key: 'Enter', keyCode: 229 },
            { key: 'a' },
        ])('leaves multiline/composition/non-submit keys alone: %j', event => {
            const { note } = renderDeferred();
            fireEvent.change(note, { target: { value: 'Explain targets' } });
            expect(note.tagName).toBe('TEXTAREA');
            expect(fireEvent.keyDown(note, event)).toBe(true);
            expect(mocks.processes.askUserResponse).not.toHaveBeenCalled();
        });

        it.each(['', '   '])('preserves the optional empty deferred note (%j)', async value => {
            const { note, onAnswered } = renderDeferred();
            fireEvent.change(note, { target: { value } });
            fireEvent.keyDown(note, { key: 'Enter' });
            await waitFor(() => expect(onAnswered).toHaveBeenCalledTimes(1));
            expect(mocks.processes.askUserResponse).toHaveBeenCalledExactlyOnceWith('proc-1', {
                batchId: 'batch-1', answers: [{ questionId: 'q-1', deferred: true, reason: 'needs-context' }],
            });
        });

        it('does not bypass an incomplete required answer elsewhere in the batch', () => {
            const { note } = renderDeferred([
                makeQuestion({ batchSize: 2 }),
                makeQuestion({ questionId: 'q-2', type: 'text', options: undefined, index: 1, batchSize: 2 }),
            ]);
            fireEvent.change(note, { target: { value: 'Explain targets' } });
            fireEvent.change(screen.getByTestId('ask-user-text-input'), { target: { value: '   ' } });
            expect(screen.getByTestId('ask-user-submit-all-btn')).toBeDisabled();
            fireEvent.keyDown(note, { key: 'Enter' });
            expect(mocks.processes.askUserResponse).not.toHaveBeenCalled();
        });

        it('blocks same-tick, loading, repeated-key and accepted response duplicates', async () => {
            let resolve!: (value: { ok: boolean }) => void;
            mocks.processes.askUserResponse.mockImplementation(() => new Promise(done => { resolve = done; }));
            const { note, onAnswered } = renderDeferred();
            fireEvent.keyDown(note, { key: 'Enter', repeat: true });
            expect(mocks.processes.askUserResponse).not.toHaveBeenCalled();
            // Dispatch before React can render disabled controls, as well as after.
            act(() => {
                note.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
                note.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
                screen.getByTestId('ask-user-submit-all-btn').click();
                screen.getByTestId('ask-user-skip-all-btn').click();
            });
            expect(mocks.processes.askUserResponse).toHaveBeenCalledTimes(1);
            expect(note).toBeDisabled();
            expect(screen.getByText('Submitting...')).toBeInTheDocument();
            expect(screen.getByTestId('ask-user-submit-all-btn')).toBeDisabled();
            expect(screen.getByTestId('ask-user-skip-all-btn')).toBeDisabled();
            fireEvent.keyDown(note, { key: 'Enter' });
            await act(async () => resolve({ ok: true }));
            fireEvent.keyDown(note, { key: 'Enter' });
            fireEvent.click(screen.getByTestId('ask-user-submit-all-btn'));
            expect(mocks.processes.askUserResponse).toHaveBeenCalledTimes(1);
            expect(onAnswered).toHaveBeenCalledTimes(1);
            expect(note).toBeDisabled();
        });

        it('keeps the draft and permits retry after failure', async () => {
            mocks.processes.askUserResponse.mockRejectedValueOnce(new Error('network'));
            const { note, onAnswered } = renderDeferred();
            fireEvent.change(note, { target: { value: 'Explain targets' } });
            fireEvent.keyDown(note, { key: 'Enter' });
            await waitFor(() => expect(note).not.toBeDisabled());
            expect(onAnswered).not.toHaveBeenCalled();
            expect(getAskUserDraft('proc-1', 'batch-1')?.answers['q-1'].note).toBe('Explain targets');
            expect(screen.getByRole('alert')).toHaveTextContent('The answer was not sent. Try again.');
            fireEvent.keyDown(note, { key: 'Enter' });
            await waitFor(() => expect(onAnswered).toHaveBeenCalledTimes(1));
            expect(mocks.processes.askUserResponse).toHaveBeenCalledTimes(2);
            expect(screen.queryByTestId('ask-user-submit-error')).toBeNull();
        });

        it('shows why the server refused the answer and keeps the entered answer', async () => {
            mocks.processes.askUserResponse.mockRejectedValueOnce(new ConnectError('Answer is too long', Code.InvalidArgument));
            const onAnswered = vi.fn();
            render(<AskUserInline batch={makeBatch([makeQuestion({ type: 'yes-no', options: undefined })])} processId="proc-1" onAnswered={onAnswered} />);
            fireEvent.click(screen.getByTestId('ask-user-no-radio'));
            fireEvent.click(screen.getByTestId('ask-user-submit-all-btn'));
            expect(await screen.findByTestId('ask-user-submit-error')).toHaveTextContent('Answer is too long');
            expect(onAnswered).not.toHaveBeenCalled();
            expect(screen.getByTestId('ask-user-no-radio')).toBeChecked();
            expect(screen.getByTestId('ask-user-submit-all-btn')).not.toBeDisabled();
        });

        it.each(['remote-a', 'remote-b'])('routes Enter through the owning workspace client (%s)', async workspaceId => {
            const baseUrl = workspaceId === 'remote-a' ? 'http://remote-a.test' : 'http://remote-b.test';
            registerCloneBaseUrls([{ workspaceId, baseUrl }]);
            const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({}), {
                status: 200, headers: { 'Content-Type': 'application/json' },
            }));
            const onAnswered = vi.fn();
            render(<AskUserInline batch={makeBatch()} processId="proc-1" workspaceId={workspaceId} onAnswered={onAnswered} />);
            fireEvent.change(screen.getByTestId('ask-user-question-disposition'), { target: { value: 'needs-context' } });
            fireEvent.change(screen.getByTestId('ask-user-deferred-note-input'), { target: { value: 'Explain targets' } });
            fireEvent.keyDown(screen.getByTestId('ask-user-deferred-note-input'), { key: 'Enter' });
            await waitFor(() => expect(onAnswered).toHaveBeenCalledTimes(1));
            const [url, init] = fetchSpy.mock.calls[0];
            expect(String(url)).toBe(`${baseUrl}/rpc/coc.v1.ChatService/AnswerQuestion`);
            const body = typeof init?.body === 'string' ? init.body : new TextDecoder().decode(init?.body as Uint8Array);
            expect(JSON.parse(body)).toEqual({ chatId: 'proc-1', batchId: 'batch-1', answers: [{ questionId: 'q-1', deferred: true, reason: 'needs-context', note: 'Explain targets' }] });
            expect(mocks.processes.askUserResponse).not.toHaveBeenCalled();
        });

        it.each(['text', 'custom'])('preserves ordinary %s answer Enter submission and validation', async kind => {
            const onAnswered = vi.fn();
            render(<AskUserInline batch={makeBatch([makeQuestion(kind === 'text' ? { type: 'text', options: undefined } : {})])} processId="proc-1" onAnswered={onAnswered} />);
            if (kind === 'custom') fireEvent.click(screen.getByTestId('ask-user-custom-radio'));
            const input = screen.getByTestId(kind === 'text' ? 'ask-user-text-input' : 'ask-user-custom-input');
            fireEvent.change(input, { target: { value: '   ' } });
            fireEvent.keyDown(input, { key: 'Enter' });
            expect(mocks.processes.askUserResponse).not.toHaveBeenCalled();
            fireEvent.change(input, { target: { value: '  answer  ' } });
            fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
            expect(mocks.processes.askUserResponse).not.toHaveBeenCalled();
            fireEvent.keyDown(input, { key: 'Enter' });
            await waitFor(() => expect(onAnswered).toHaveBeenCalledTimes(1));
            expect(mocks.processes.askUserResponse).toHaveBeenCalledExactlyOnceWith('proc-1', {
                batchId: 'batch-1', answers: [{ questionId: 'q-1', answer: 'answer' }],
            });
        });
    });

    it('restores draft answers and defer notes for the same process and batch after remount', async () => {
        const batch = makeBatch([
            makeQuestion({ questionId: 'q-1', question: 'Why?', type: 'text', options: undefined, batchSize: 2 }),
            makeQuestion({ questionId: 'q-2', question: 'Target?', type: 'text', options: undefined, index: 1, batchSize: 2 }),
        ]);
        const { unmount } = render(
            <AskUserInline
                batch={batch}
                processId="proc-1"
                onAnswered={vi.fn()}
            />,
        );

        fireEvent.change(screen.getAllByTestId('ask-user-text-input')[0], { target: { value: 'draft answer' } });
        fireEvent.change(screen.getAllByTestId('ask-user-question-disposition')[1], { target: { value: 'needs-context' } });
        fireEvent.change(screen.getByTestId('ask-user-deferred-note-input'), { target: { value: 'Need available targets' } });
        await waitFor(() => {
            const draft = getAskUserDraft('proc-1', 'batch-1');
            expect(draft?.answers['q-1'].value).toBe('draft answer');
            expect(draft?.answers['q-2'].disposition).toBe('needs-context');
        });

        unmount();
        render(
            <AskUserInline
                batch={batch}
                processId="proc-1"
                onAnswered={vi.fn()}
            />,
        );

        expect(screen.getByTestId('ask-user-text-input')).toHaveValue('draft answer');
        expect(screen.getAllByTestId('ask-user-question-disposition')[1]).toHaveValue('needs-context');
        expect(screen.getByTestId('ask-user-deferred-note-input')).toHaveValue('Need available targets');
    });

    it('does not leak drafts between processes with the same batch id', async () => {
        const batch = makeBatch([makeQuestion({ type: 'text', options: undefined })]);
        const firstRender = render(
            <AskUserInline
                batch={batch}
                processId="proc-1"
                onAnswered={vi.fn()}
            />,
        );
        fireEvent.change(screen.getByTestId('ask-user-text-input'), { target: { value: 'process one answer' } });
        await waitFor(() => {
            expect(getAskUserDraft('proc-1', 'batch-1')?.answers['q-1'].value).toBe('process one answer');
        });

        firstRender.unmount();
        const secondRender = render(
            <AskUserInline
                batch={batch}
                processId="proc-2"
                onAnswered={vi.fn()}
            />,
        );
        expect(screen.getByTestId('ask-user-text-input')).toHaveValue('');

        secondRender.unmount();
        render(
            <AskUserInline
                batch={batch}
                processId="proc-1"
                onAnswered={vi.fn()}
            />,
        );
        expect(screen.getByTestId('ask-user-text-input')).toHaveValue('process one answer');
    });

    it('clears an older draft when the same process receives a replacement batch id', async () => {
        const firstBatch = makeBatch([makeQuestion({ type: 'text', options: undefined })]);
        const secondBatch = makeBatch([
            makeQuestion({ batchId: 'batch-2', questionId: 'q-2', question: 'New question?', type: 'text', options: undefined }),
        ]);
        const { unmount } = render(
            <AskUserInline
                batch={firstBatch}
                processId="proc-1"
                onAnswered={vi.fn()}
            />,
        );
        fireEvent.change(screen.getByTestId('ask-user-text-input'), { target: { value: 'stale answer' } });
        await waitFor(() => {
            expect(getAskUserDraft('proc-1', 'batch-1')?.answers['q-1'].value).toBe('stale answer');
        });

        unmount();
        render(
            <AskUserInline
                batch={secondBatch}
                processId="proc-1"
                onAnswered={vi.fn()}
            />,
        );

        await waitFor(() => {
            expect(getAskUserDraft('proc-1', 'batch-1')).toBeNull();
        });
        expect(screen.getByTestId('ask-user-text-input')).toHaveValue('');
    });

    it('clears the draft after successful submission', async () => {
        const batch = makeBatch([makeQuestion({ type: 'text', options: undefined })]);
        render(
            <AskUserInline
                batch={batch}
                processId="proc-1"
                onAnswered={vi.fn()}
            />,
        );
        fireEvent.change(screen.getByTestId('ask-user-text-input'), { target: { value: 'answer to submit' } });
        await waitFor(() => {
            expect(getAskUserDraft('proc-1', 'batch-1')?.answers['q-1'].value).toBe('answer to submit');
        });

        fireEvent.click(screen.getByTestId('ask-user-submit-all-btn'));

        await waitFor(() => {
            expect(mocks.processes.askUserResponse).toHaveBeenCalled();
            expect(getAskUserDraft('proc-1', 'batch-1')).toBeNull();
        });
    });

    it('clears the draft after successful skip-all', async () => {
        const batch = makeBatch([makeQuestion({ type: 'text', options: undefined })]);
        render(
            <AskUserInline
                batch={batch}
                processId="proc-1"
                onAnswered={vi.fn()}
            />,
        );
        fireEvent.change(screen.getByTestId('ask-user-text-input'), { target: { value: 'answer before skip' } });
        await waitFor(() => {
            expect(getAskUserDraft('proc-1', 'batch-1')?.answers['q-1'].value).toBe('answer before skip');
        });

        fireEvent.click(screen.getByTestId('ask-user-skip-all-btn'));

        await waitFor(() => {
            expect(mocks.processes.askUserResponse).toHaveBeenCalled();
            expect(getAskUserDraft('proc-1', 'batch-1')).toBeNull();
        });
    });

    it('keeps submit-all disabled until required answers are complete', () => {
        render(
            <AskUserInline
                batch={makeBatch([makeQuestion({ type: 'text', options: undefined })])}
                processId="proc-1"
                onAnswered={vi.fn()}
            />,
        );
        const submitBtn = screen.getByTestId('ask-user-submit-all-btn') as HTMLButtonElement;
        expect(submitBtn.disabled).toBe(true);

        fireEvent.change(screen.getByTestId('ask-user-text-input'), { target: { value: '  answer  ' } });
        expect(submitBtn.disabled).toBe(false);
    });

    it('submits custom select text as a trimmed answer', async () => {
        render(
            <AskUserInline
                batch={makeBatch()}
                processId="proc-1"
                onAnswered={vi.fn()}
            />,
        );
        fireEvent.click(screen.getByTestId('ask-user-custom-radio'));
        fireEvent.change(screen.getByTestId('ask-user-custom-input'), { target: { value: '  green  ' } });
        fireEvent.click(screen.getByTestId('ask-user-submit-all-btn'));

        await waitFor(() => {
            expect(mocks.processes.askUserResponse).toHaveBeenCalledWith(
                'proc-1',
                { batchId: 'batch-1', answers: [{ questionId: 'q-1', answer: 'green' }] },
            );
        });
    });

    it('silently handles API failure without calling onAnswered', async () => {
        mocks.processes.askUserResponse.mockRejectedValue(new Error('network'));
        const onAnswered = vi.fn();
        render(
            <AskUserInline
                batch={makeBatch([makeQuestion({ type: 'yes-no', options: undefined })])}
                processId="proc-1"
                onAnswered={onAnswered}
            />,
        );

        fireEvent.click(screen.getByTestId('ask-user-no-radio'));
        fireEvent.click(screen.getByTestId('ask-user-submit-all-btn'));

        await waitFor(() => {
            expect(mocks.processes.askUserResponse).toHaveBeenCalled();
        });
        expect(onAnswered).not.toHaveBeenCalled();
    });

    describe('dark-mode styling', () => {
        it('gives yes-no option labels a dark-mode text color so they stay readable on the dark card', () => {
            render(
                <AskUserInline
                    batch={makeBatch([makeQuestion({ type: 'yes-no', options: undefined })])}
                    processId="proc-1"
                    onAnswered={vi.fn()}
                />,
            );
            const yesLabel = screen.getByTestId('ask-user-yes-radio').closest('label');
            const noLabel = screen.getByTestId('ask-user-no-radio').closest('label');
            expect(yesLabel?.className).toContain('dark:text-[#cccccc]');
            expect(noLabel?.className).toContain('dark:text-[#cccccc]');
        });

        it('gives confirm option labels a dark-mode text color', () => {
            render(
                <AskUserInline
                    batch={makeBatch([makeQuestion({ type: 'confirm', options: undefined })])}
                    processId="proc-1"
                    onAnswered={vi.fn()}
                />,
            );
            const confirmLabel = screen.getByTestId('ask-user-confirm-radio').closest('label');
            const cancelLabel = screen.getByTestId('ask-user-cancel-radio').closest('label');
            expect(confirmLabel?.className).toContain('dark:text-[#cccccc]');
            expect(cancelLabel?.className).toContain('dark:text-[#cccccc]');
        });
    });

    describe('markdown rendering', () => {
        it('renders bold and inline code in the question text', () => {
            render(
                <AskUserInline
                    batch={makeBatch([
                        makeQuestion({
                            question: 'Pick the **best** option for `useState` hooks',
                        }),
                    ])}
                    processId="proc-1"
                    onAnswered={vi.fn()}
                />,
            );
            const md = screen.getByTestId('ask-user-question-markdown');
            expect(md.querySelector('strong')?.textContent).toBe('best');
            expect(md.querySelector('code')?.textContent).toBe('useState');
        });

        it('renders an ordered list when the question contains numbered items', () => {
            render(
                <AskUserInline
                    batch={makeBatch([
                        makeQuestion({
                            question: 'Choose one:\n\n1. First\n2. Second\n3. Third',
                        }),
                    ])}
                    processId="proc-1"
                    onAnswered={vi.fn()}
                />,
            );
            const md = screen.getByTestId('ask-user-question-markdown');
            const ol = md.querySelector('ol');
            expect(ol).not.toBeNull();
            expect(ol?.querySelectorAll('li')).toHaveLength(3);
            expect(ol?.querySelectorAll('li')[0].textContent).toContain('First');
        });

        it('renders markdown inside select option labels', () => {
            render(
                <AskUserInline
                    batch={makeBatch([
                        makeQuestion({
                            options: [
                                { value: 'red', label: '**Red** option', description: 'Use the `red` value' },
                                { value: 'blue', label: 'Blue' },
                            ],
                        }),
                    ])}
                    processId="proc-1"
                    onAnswered={vi.fn()}
                />,
            );
            const labels = screen.getAllByTestId('ask-user-option-label');
            expect(labels[0].querySelector('strong')?.textContent).toBe('Red');
            const desc = screen.getByTestId('ask-user-option-description');
            expect(desc.querySelector('code')?.textContent).toBe('red');
        });

        it('sanitizes <script> tags and javascript: URLs', () => {
            render(
                <AskUserInline
                    batch={makeBatch([
                        makeQuestion({
                            question: 'Hi <script>window.__pwn=1<\/script> [click](javascript:alert(1))',
                        }),
                    ])}
                    processId="proc-1"
                    onAnswered={vi.fn()}
                />,
            );
            const md = screen.getByTestId('ask-user-question-markdown');
            expect(md.querySelector('script')).toBeNull();
            // The script tag must appear as escaped text, not as an executing element.
            expect(md.innerHTML).not.toMatch(/<script/i);
            expect((window as unknown as { __pwn?: unknown }).__pwn).toBeUndefined();
            const link = md.querySelector('a');
            expect(link).not.toBeNull();
            expect(link!.getAttribute('href')).toBe('#');
            expect(link!.getAttribute('href')).not.toMatch(/^javascript:/i);
        });

        it('does not let select option labels inject script tags', () => {
            render(
                <AskUserInline
                    batch={makeBatch([
                        makeQuestion({
                            options: [
                                { value: 'a', label: 'A <script>window.__pwn2=1<\/script>' },
                            ],
                        }),
                    ])}
                    processId="proc-1"
                    onAnswered={vi.fn()}
                />,
            );
            const label = screen.getByTestId('ask-user-option-label');
            expect(label.querySelector('script')).toBeNull();
            expect((window as unknown as { __pwn2?: unknown }).__pwn2).toBeUndefined();
        });
    });

    describe('compact layout', () => {
        it('puts submit/skip in the header above the questions, not in a trailing footer', () => {
            render(
                <AskUserInline batch={makeBatch()} processId="proc-1" onAnswered={vi.fn()} />,
            );

            const submit = screen.getByTestId('ask-user-submit-all-btn');
            const skip = screen.getByTestId('ask-user-skip-all-btn');
            const question = screen.getByTestId('ask-user-question');

            // DOCUMENT_POSITION_FOLLOWING === 4: the question comes after the buttons.
            expect(submit.compareDocumentPosition(question) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
            expect(skip.compareDocumentPosition(question) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        });

        it('labels the actions for a single question and pluralizes for a batch', () => {
            const { unmount } = render(
                <AskUserInline batch={makeBatch()} processId="proc-1" onAnswered={vi.fn()} />,
            );
            expect(screen.getByTestId('ask-user-submit-all-btn')).toHaveTextContent('Submit');
            expect(screen.getByTestId('ask-user-submit-all-btn')).not.toHaveTextContent('Submit all');
            expect(screen.getByTestId('ask-user-skip-all-btn')).toHaveTextContent('Dismiss');
            expect(screen.getByTestId('ask-user-inline')).toHaveTextContent('1 question');
            unmount();

            render(
                <AskUserInline
                    batch={makeBatch([
                        makeQuestion({ batchSize: 2 }),
                        makeQuestion({ questionId: 'q-2', question: 'Why?', type: 'text', options: undefined, index: 1, batchSize: 2 }),
                    ])}
                    processId="proc-2"
                    onAnswered={vi.fn()}
                />,
            );
            expect(screen.getByTestId('ask-user-submit-all-btn')).toHaveTextContent('Submit all');
            expect(screen.getByTestId('ask-user-skip-all-btn')).toHaveTextContent('Dismiss');
            expect(screen.getByTestId('ask-user-inline')).toHaveTextContent('2 questions');
        });

        it('keeps Skip for a set with a sensitive input, which a tool call waits on', () => {
            render(
                <AskUserInline
                    batch={makeBatch([makeQuestion({ type: 'sensitive-input', options: undefined, sink: 'browser.cookies', sinkArgs: { domain: 'example.com' } })])}
                    processId="proc-3"
                    onAnswered={vi.fn()}
                />,
            );
            expect(screen.getByTestId('ask-user-skip-all-btn')).toHaveTextContent('Skip');
            expect(screen.getByTestId('ask-user-skip-all-btn')).not.toHaveTextContent('Dismiss');
        });

        it('drops the nested question card for a single question but keeps it for a batch', () => {
            const { unmount } = render(
                <AskUserInline batch={makeBatch()} processId="proc-1" onAnswered={vi.fn()} />,
            );
            expect(screen.getByTestId('ask-user-question').className).toBe('');
            unmount();

            render(
                <AskUserInline
                    batch={makeBatch([
                        makeQuestion({ batchSize: 2 }),
                        makeQuestion({ questionId: 'q-2', question: 'Why?', type: 'text', options: undefined, index: 1, batchSize: 2 }),
                    ])}
                    processId="proc-2"
                    onAnswered={vi.fn()}
                />,
            );
            for (const card of screen.getAllByTestId('ask-user-question')) {
                expect(card.className).toContain('border');
            }
        });

        it('renders the option description inline on the option row with the full text as a tooltip', () => {
            const description = 'User creates a named group and checks member repos from the registered workspace list';
            render(
                <AskUserInline
                    batch={makeBatch([
                        makeQuestion({ options: [{ value: 'manual', label: 'Manual creation', description }] }),
                    ])}
                    processId="proc-1"
                    onAnswered={vi.fn()}
                />,
            );

            const desc = screen.getByTestId('ask-user-option-description');
            // Inline (a <span>, not a block <div>) so it shares the row with the label.
            expect(desc.tagName).toBe('SPAN');
            expect(desc.querySelector('p')).toBeNull();
            // No truncation - the description wraps with the label instead of being cut off.
            expect(desc.className).not.toContain('truncate');

            const label = screen.getByTestId('ask-user-option-label');
            const row = label.closest('label');
            expect(row).not.toBeNull();
            expect(row).toContainElement(desc);
            expect(row!.getAttribute('title')).toBe(description);
        });

        it('renders multi-select option descriptions inline too', () => {
            render(
                <AskUserInline
                    batch={makeBatch([
                        makeQuestion({
                            type: 'multi-select',
                            options: [{ value: 'a', label: 'Alpha', description: 'the first one' }],
                        }),
                    ])}
                    processId="proc-1"
                    onAnswered={vi.fn()}
                />,
            );
            const desc = screen.getByTestId('ask-user-option-description');
            expect(desc.tagName).toBe('SPAN');
            expect(screen.getByTestId('ask-user-option-label').closest('label')!.getAttribute('title')).toBe('the first one');
        });

        it('still submits normally through the compact header controls', async () => {
            const onAnswered = vi.fn();
            render(
                <AskUserInline batch={makeBatch()} processId="proc-1" onAnswered={onAnswered} />,
            );

            fireEvent.click(screen.getByDisplayValue('blue'));
            fireEvent.click(screen.getByTestId('ask-user-submit-all-btn'));

            await waitFor(() => {
                expect(mocks.processes.askUserResponse).toHaveBeenCalledWith('proc-1', {
                    batchId: 'batch-1',
                    answers: [{ questionId: 'q-1', answer: 'blue' }],
                });
            });
            expect(onAnswered).toHaveBeenCalled();
        });
    });

    describe('overflow containment', () => {
        const LONG_LABEL = 'Refactor the workspace registration pipeline so every clone reuses the shared credential resolver';
        const LONG_DESCRIPTION = 'This option rewrites the resolver, migrates every caller, and backfills the persisted clone records in one pass';

        it('wraps a long select option onto multiple lines instead of truncating or spilling past the card', () => {
            render(
                <AskUserInline
                    batch={makeBatch([
                        makeQuestion({ options: [{ value: 'long', label: LONG_LABEL, description: LONG_DESCRIPTION }] }),
                    ])}
                    processId="proc-1"
                    onAnswered={vi.fn()}
                />,
            );

            const label = screen.getByTestId('ask-user-option-label');
            // shrink-0 would let the label push the row wider than the card.
            expect(label.className).not.toContain('shrink-0');
            expect(label.className).toContain('min-w-0');
            // Words are never cut - the text wraps onto extra rows.
            expect(label.className).not.toContain('truncate');

            const desc = screen.getByTestId('ask-user-option-description');
            expect(desc.className).not.toContain('truncate');

            // Label and description share one shrinkable, wrapping text column.
            const textColumn = label.parentElement!;
            expect(textColumn).toContainElement(desc);
            expect(textColumn.className).toContain('min-w-0');
            expect(textColumn.className).toContain('flex-1');
            expect(textColumn.className).toContain('[overflow-wrap:anywhere]');

            const row = label.closest('label')!;
            expect(row.className).toContain('min-w-0');
            expect(row.className).toContain('w-full');
            expect(row.getAttribute('title')).toBe(LONG_DESCRIPTION);
        });

        it('applies the same shrink rules to multi-select option rows', () => {
            render(
                <AskUserInline
                    batch={makeBatch([
                        makeQuestion({
                            type: 'multi-select',
                            options: [{ value: 'long', label: LONG_LABEL, description: LONG_DESCRIPTION }],
                        }),
                    ])}
                    processId="proc-1"
                    onAnswered={vi.fn()}
                />,
            );

            const label = screen.getByTestId('ask-user-option-label');
            expect(label.className).not.toContain('shrink-0');
            expect(label.className).not.toContain('truncate');
            expect(label.parentElement!.className).toContain('flex-1');
            expect(label.closest('label')!.className).toContain('min-w-0');
        });

        it('keeps the option list column shrinkable inside the card', () => {
            render(
                <AskUserInline
                    batch={makeBatch([makeQuestion({ options: [{ value: 'long', label: LONG_LABEL }] })])}
                    processId="proc-1"
                    onAnswered={vi.fn()}
                />,
            );
            const optionColumn = screen.getByTestId('ask-user-option-label').closest('label')!.parentElement!;
            expect(optionColumn.className).toContain('min-w-0');
        });

        it('clips anything that still overflows the card and wraps the header', () => {
            render(
                <AskUserInline
                    batch={makeBatch([makeQuestion({ options: [{ value: 'long', label: LONG_LABEL }] })])}
                    processId="proc-1"
                    onAnswered={vi.fn()}
                />,
            );
            const card = screen.getByTestId('ask-user-inline');
            expect(card.className).toContain('overflow-hidden');
            // Header controls wrap onto a second line rather than pushing out of the card.
            const header = screen.getByText('The AI needs your input').closest('div')!;
            expect(header.className).toContain('flex-wrap');
        });

        it('still selects a long option by click', () => {
            render(
                <AskUserInline
                    batch={makeBatch([
                        makeQuestion({
                            options: [
                                { value: 'long', label: LONG_LABEL, description: LONG_DESCRIPTION },
                                { value: 'blue', label: 'Blue' },
                            ],
                        }),
                    ])}
                    processId="proc-1"
                    onAnswered={vi.fn()}
                />,
            );
            const radio = screen.getByDisplayValue('long') as HTMLInputElement;
            fireEvent.click(radio);
            expect(radio.checked).toBe(true);
        });
    });

    describe('project access card', () => {
        const card = (approval: Partial<Extract<AskUserQuestion['approval'], { kind: 'project-access' }>> = {}) => makeBatch([makeQuestion({
            options: [{ value: 'allow', label: 'Allow' }, { value: 'deny', label: "Don't Allow" }],
            approval: {
                kind: 'project-access', projectName: 'Main', item: 'github', name: 'acme/app',
                location: 'https://github.com/acme/app', readOnly: false, ...approval,
            },
        })]);

        it.each([['allow'], ['deny']])('answers with one click on %s', async value => {
            const onAnswered = vi.fn();
            const batch = card();
            mocks.processes.askUserResponse.mockResolvedValue(undefined);
            render(<AskUserInline batch={batch} processId="proc-1" onAnswered={onAnswered} />);
            expect(screen.getByTestId('project-access-card').textContent).toContain('Add this repository to Main?');
            expect(screen.queryByTestId('ask-user-submit-all-btn')).toBeNull();
            fireEvent.click(screen.getByTestId(`project-access-${value}`));
            await waitFor(() => expect(onAnswered).toHaveBeenCalled());
            expect(mocks.processes.askUserResponse).toHaveBeenCalledExactlyOnceWith('proc-1', {
                batchId: batch.batchId, answers: [{ questionId: batch.questions[0].questionId, answer: value }],
            });
        });

        it('shows a folder\'s full path, its computer and read-only access', () => {
            render(<AskUserInline batch={card({ item: 'folder', name: 'notes', location: '/work/notes', machine: 'studio', readOnly: true })} processId="proc-1" onAnswered={vi.fn()} />);
            const text = screen.getByTestId('project-access-card').textContent;
            expect(text).toContain('Add this folder to Main?');
            expect(text).toContain('/work/notes');
            expect(text).toContain('on studio');
            expect(screen.getByTestId('project-access-scope').textContent).toContain('Read only');
        });
    });

    describe('dangerous-command approval prompt', () => {
        // Mirrors what `askApproval()` in ask-user-tool.ts puts on the wire.
        function makeApprovalQuestion(overrides: Partial<Extract<AskUserQuestion['approval'], { kind: 'dangerous-command' }>> = {}): AskUserQuestion {
            const command = 'rm -rf /tmp/demo-dir';
            return makeQuestion({
                question: `Allow this command to run?\n\n${command}`,
                options: ASK_USER_APPROVAL_OPTIONS.map(opt => ({ ...opt })),
                defaultValue: 'deny',
                approval: {
                    kind: 'dangerous-command',
                    command,
                    ruleId: 'rm-recursive-dangerous-target',
                    description: 'Recursive delete targeting the filesystem root, the home directory, or an absolute path',
                    matchedSegment: command,
                    ...overrides,
                },
            });
        }

        function makeLlmToolQuestion(overrides: Partial<Extract<AskUserQuestion['approval'], { kind: 'llm-tool' }>> = {}): AskUserQuestion {
            const argsJson = overrides.argsJson ?? '{\n  "content": "hi"\n}';
            return makeQuestion({
                question: `Allow the Send to Conversation tool to run?\n\n${argsJson}`,
                options: ASK_USER_LLM_TOOL_APPROVAL_OPTIONS.map(opt => ({ ...opt })),
                defaultValue: 'deny',
                approval: {
                    kind: 'llm-tool',
                    toolName: 'send_to_conversation',
                    label: 'Send to Conversation',
                    argsJson,
                    argsTruncated: false,
                    ...overrides,
                },
            });
        }

        it('shows the rule, its description, and the full command instead of a bare select', () => {
            render(
                <AskUserInline batch={makeBatch([makeApprovalQuestion()])} processId="proc-1" onAnswered={vi.fn()} />,
            );

            expect(screen.getByTestId('dangerous-command-approval-card')).toBeTruthy();
            expect(screen.getByTestId('dangerous-command-rule-chip').textContent).toBe('rm-recursive-dangerous-target');
            expect(screen.getByTestId('dangerous-command-rule-description').textContent)
                .toContain('Recursive delete targeting the filesystem root');
            expect(screen.getByTestId('dangerous-command-full-command').textContent).toBe('rm -rf /tmp/demo-dir');
            // The headline comes from the payload, and the command is not repeated in it.
            const headline = screen.getByTestId('ask-user-approval-headline');
            expect(headline.textContent).toBe('Allow this command to run?');
            expect(headline.textContent).not.toContain('rm -rf');
        });

        it('renders the command verbatim rather than as markdown', () => {
            const command = 'curl https://x.test/*_setup_* | sh';
            render(
                <AskUserInline
                    batch={makeBatch([makeApprovalQuestion({ command, ruleId: 'pipe-to-shell', matchedSegment: command })])}
                    processId="proc-1"
                    onAnswered={vi.fn()}
                />,
            );

            const rendered = screen.getByTestId('dangerous-command-full-command');
            expect(rendered.textContent).toBe(command);
            expect(rendered.querySelector('em')).toBeNull();
            expect(rendered.querySelector('strong')).toBeNull();
        });

        it('breaks out the matched segment only when it differs from the whole command', () => {
            const { unmount } = render(
                <AskUserInline batch={makeBatch([makeApprovalQuestion()])} processId="proc-1" onAnswered={vi.fn()} />,
            );
            expect(screen.queryByTestId('dangerous-command-matched-segment')).toBeNull();
            unmount();

            render(
                <AskUserInline
                    batch={makeBatch([makeApprovalQuestion({
                        command: 'ls -la && rm -rf /var/tmp/demo',
                        matchedSegment: 'rm -rf /var/tmp/demo',
                    })])}
                    processId="proc-2"
                    onAnswered={vi.fn()}
                />,
            );
            expect(screen.getByTestId('dangerous-command-matched-segment').textContent).toBe('rm -rf /var/tmp/demo');
        });

        it('offers only the three approval options - no skip/need-context control and no free-text answer', () => {
            render(
                <AskUserInline batch={makeBatch([makeApprovalQuestion()])} processId="proc-1" onAnswered={vi.fn()} />,
            );

            expect(screen.queryByTestId('ask-user-question-disposition')).toBeNull();
            expect(screen.queryByTestId('ask-user-custom-radio')).toBeNull();
            for (const opt of ASK_USER_APPROVAL_OPTIONS) {
                expect(screen.getByDisplayValue(opt.value)).toBeTruthy();
            }
        });

        it('preselects deny and submits the chosen decision through the ask-user-response route', async () => {
            const onAnswered = vi.fn();
            render(
                <AskUserInline batch={makeBatch([makeApprovalQuestion()])} processId="proc-1" onAnswered={onAnswered} />,
            );

            expect((screen.getByDisplayValue('deny') as HTMLInputElement).checked).toBe(true);

            fireEvent.click(screen.getByDisplayValue('approve-session'));
            fireEvent.click(screen.getByTestId('ask-user-submit-all-btn'));

            await waitFor(() => {
                expect(mocks.processes.askUserResponse).toHaveBeenCalledWith('proc-1', {
                    batchId: 'batch-1',
                    answers: [{ questionId: 'q-1', answer: 'approve-session' }],
                });
            });
            expect(onAnswered).toHaveBeenCalled();
        });

        it('does not render the dangerous-command card for an llm-tool approval', () => {
            render(
                <AskUserInline batch={makeBatch([makeLlmToolQuestion()])} processId="proc-1" onAnswered={vi.fn()} />,
            );
            expect(screen.queryByTestId('dangerous-command-approval-card')).toBeNull();
            expect(screen.getByTestId('ask-user-approval-headline').textContent)
                .toBe('Allow the Send to Conversation tool to run?');
        });

        it('shows the tool label, name, and verbatim JSON args for an llm-tool approval', () => {
            const argsJson = '{\n  "content": "*not* markdown"\n}';
            render(
                <AskUserInline batch={makeBatch([makeLlmToolQuestion({ argsJson })])} processId="proc-1" onAnswered={vi.fn()} />,
            );
            expect(screen.getByTestId('llm-tool-approval-card')).toBeTruthy();
            expect(screen.getByTestId('llm-tool-approval-label').textContent).toBe('Send to Conversation');
            expect(screen.getByTestId('llm-tool-approval-name-chip').textContent).toBe('send_to_conversation');
            const args = screen.getByTestId('llm-tool-approval-args');
            expect(args.textContent).toBe(argsJson);
            expect(args.querySelector('em')).toBeNull();
            expect(screen.queryByTestId('llm-tool-approval-args-toggle')).toBeNull();
            expect(screen.queryByTestId('llm-tool-approval-args-truncated')).toBeNull();
            expect(screen.queryByTestId('ask-user-question-disposition')).toBeNull();
        });

        it('folds args past 20 lines and expands them on demand', () => {
            const lines = Array.from({ length: 25 }, (_, i) => `line-${i + 1}`);
            render(
                <AskUserInline
                    batch={makeBatch([makeLlmToolQuestion({ argsJson: lines.join('\n') })])}
                    processId="proc-1"
                    onAnswered={vi.fn()}
                />,
            );
            const args = screen.getByTestId('llm-tool-approval-args');
            expect(args.textContent).toBe(lines.slice(0, 20).join('\n'));
            const toggle = screen.getByTestId('llm-tool-approval-args-toggle');
            expect(toggle.textContent).toBe('Show 5 more lines');
            fireEvent.click(toggle);
            expect(screen.getByTestId('llm-tool-approval-args').textContent).toBe(lines.join('\n'));
            expect(screen.getByTestId('llm-tool-approval-args-toggle').textContent).toBe('Show less');
        });

        it('notes when the server truncated the args', () => {
            render(
                <AskUserInline batch={makeBatch([makeLlmToolQuestion({ argsTruncated: true })])} processId="proc-1" onAnswered={vi.fn()} />,
            );
            expect(screen.getByTestId('llm-tool-approval-args-truncated')).toBeTruthy();
        });

        it('submits an llm-tool decision through the ask-user-response route', async () => {
            const onAnswered = vi.fn();
            render(
                <AskUserInline batch={makeBatch([makeLlmToolQuestion()])} processId="proc-1" onAnswered={onAnswered} />,
            );
            expect((screen.getByDisplayValue('deny') as HTMLInputElement).checked).toBe(true);
            fireEvent.click(screen.getByDisplayValue('approve-once'));
            fireEvent.click(screen.getByTestId('ask-user-submit-all-btn'));
            await waitFor(() => {
                expect(mocks.processes.askUserResponse).toHaveBeenCalledWith('proc-1', {
                    batchId: 'batch-1',
                    answers: [{ questionId: 'q-1', answer: 'approve-once' }],
                });
            });
        });

        it('leaves an ordinary question rendering exactly as before', () => {
            render(
                <AskUserInline batch={makeBatch([makeQuestion()])} processId="proc-1" onAnswered={vi.fn()} />,
            );
            expect(screen.queryByTestId('dangerous-command-approval-card')).toBeNull();
            expect(screen.getByTestId('ask-user-question-markdown')).toBeTruthy();
            expect(screen.getByTestId('ask-user-question-disposition')).toBeTruthy();
            expect(screen.getByTestId('ask-user-custom-radio')).toBeTruthy();
        });
    });
});


describe('textarea draft editing', () => {
    const draft = 'Hi Alex,\n\nThanks!';
    const batch = () => makeBatch([makeQuestion({ type: 'textarea', options: undefined, defaultValue: draft })]);
    const mount = () => render(<AskUserInline batch={batch()} processId="textarea-process" onAnswered={vi.fn()} />);

    it('prefills the draft, keeps plain Enter local, and restores edits across remounts', async () => {
        const view = mount();
        const input = screen.getByTestId('ask-user-textarea-input');
        expect(input).toHaveValue(draft);
        expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(true);
        expect(mocks.processes.askUserResponse).not.toHaveBeenCalled();
        fireEvent.change(input, { target: { value: draft + '\nEdited' } });
        view.unmount();
        mount();
        expect(screen.getByTestId('ask-user-textarea-input')).toHaveValue(draft + '\nEdited');
        fireEvent.click(screen.getByText('Reset to draft'));
        expect(screen.getByTestId('ask-user-textarea-input')).toHaveValue(draft);
        expect(screen.queryByText('Reset to draft')).not.toBeInTheDocument();
    });

    it.each([{ ctrlKey: true }, { metaKey: true }])('submits the exact edited answer with %j+Enter', async modifier => {
        mount();
        const input = screen.getByTestId('ask-user-textarea-input');
        const answer = '  Hi Alex,\n\nEdited text  ';
        fireEvent.change(input, { target: { value: answer } });
        fireEvent.keyDown(input, { key: 'Enter', ...modifier });
        await waitFor(() => expect(mocks.processes.askUserResponse).toHaveBeenCalledWith('textarea-process', {
            batchId: 'batch-1', answers: [{ questionId: 'q-1', answer }],
        }));
    });

    it('blocks IME, 229, repeat, empty and oversized submissions', () => {
        mount();
        const input = screen.getByTestId('ask-user-textarea-input');
        fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true, isComposing: true });
        fireEvent.keyDown(input, { key: 'Enter', metaKey: true, keyCode: 229 });
        fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true, repeat: true });
        expect(mocks.processes.askUserResponse).not.toHaveBeenCalled();
        for (const value of ['', 'é'.repeat(16385)]) {
            fireEvent.change(input, { target: { value } });
            expect(screen.getByTestId('ask-user-submit-all-btn')).toBeDisabled();
            fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
            expect(mocks.processes.askUserResponse).not.toHaveBeenCalled();
        }
    });

    it('requires an answer when no draft exists', () => {
        render(<AskUserInline batch={makeBatch([makeQuestion({ type: 'textarea', options: undefined })])} processId="empty" onAnswered={vi.fn()} />);
        expect(screen.getByTestId('ask-user-textarea-input')).toHaveValue('');
        expect(screen.getByTestId('ask-user-submit-all-btn')).toBeDisabled();
    });
});
