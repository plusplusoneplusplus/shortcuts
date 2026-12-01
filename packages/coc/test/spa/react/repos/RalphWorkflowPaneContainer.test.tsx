/**
 * @vitest-environment jsdom
 *
 * Tests for `RalphWorkflowPaneContainer` — the integration shim that
 * wires `useRalphSessionView` to the presentational `RalphWorkflowPane`.
 *
 * Verifies:
 *   - shows the loading state until the fetch resolves
 *   - renders the workflow pane with header + iteration nodes once data
 *     is available
 *   - clicking an iteration node calls `onSelectIteration` with the
 *     matching `processId` from the journal record
 *   - falls back to `ralph:<sessionId>:<iter>` when the record is missing
 *   - the close button calls `onClose`
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const ralphSessionMock = vi.fn();
const resumeRalphSessionMock = vi.fn();
const continueRalphSessionMock = vi.fn();
const submitRalphPrMock = vi.fn();
const stopRalphSessionMock = vi.fn();
const { mockModalSelection } = vi.hoisted(() => ({
    mockModalSelection: vi.fn(),
}));

vi.mock('../../../../src/server/spa/client/react/api/cocClient', () => ({
    getSpaCocClient: () => ({
        workspaces: {
            ralphSession: ralphSessionMock,
            resumeRalphSession: resumeRalphSessionMock,
            continueRalphSession: continueRalphSessionMock,
            submitRalphPr: submitRalphPrMock,
            stopRalphSession: stopRalphSessionMock,
        },
    }),
}));

vi.mock('../../../../src/server/spa/client/react/shared/ModalJobAiControls', () => ({
    useModalJobAiSelection: (options: unknown) => mockModalSelection(options),
    ModalJobAiControls: ({ testIdPrefix = 'modal-job' }: { testIdPrefix?: string }) => (
        <div data-testid={`${testIdPrefix}-ai-controls`} />
    ),
}));

import { RalphWorkflowPaneContainer, selectedIterationFor } from '../../../../src/server/spa/client/react/features/chat/RalphWorkflowPaneContainer';

beforeEach(() => {
    ralphSessionMock.mockReset();
    resumeRalphSessionMock.mockReset();
    resumeRalphSessionMock.mockResolvedValue({
        resumed: true,
        sessionId: 'sess-1',
        workspaceId: 'ws-1',
        taskId: 'task-resumed',
        nextIteration: 3,
        maxIterations: 10,
    });
    continueRalphSessionMock.mockReset();
    continueRalphSessionMock.mockResolvedValue({
        resumed: true,
        sessionId: 'sess-1',
        workspaceId: 'ws-1',
        taskId: 'task-continued',
        nextIteration: 11,
        newMaxIterations: 30,
    });
    submitRalphPrMock.mockReset();
    submitRalphPrMock.mockResolvedValue({
        submitted: true,
        sessionId: 'sess-1',
        taskId: 'task-submit-1',
        submitIndex: 1,
    });
    mockModalSelection.mockReset();
    mockModalSelection.mockReturnValue({
        resolved: { provider: 'copilot' },
        dirty: false,
    });
});

function makeRecord(overrides: any = {}) {
    return {
        sessionId: 'sess-1',
        workspaceId: 'ws-1',
        originalGoal: 'Build feature X',
        maxIterations: 10,
        currentIteration: 2,
        phase: 'complete',
        startedAt: new Date(Date.now() - 60_000).toISOString(),
        completedAt: new Date(Date.now() - 1_000).toISOString(),
        terminalReason: 'RALPH_COMPLETE',
        iterations: [
            {
                iteration: 1,
                taskId: 't-1',
                processId: 'proc-1',
                startedAt: new Date(Date.now() - 50_000).toISOString(),
                endedAt: new Date(Date.now() - 40_000).toISOString(),
                status: 'completed',
                exitSignal: 'RALPH_NEXT',
            },
            {
                iteration: 2,
                taskId: 't-2',
                processId: 'proc-2',
                startedAt: new Date(Date.now() - 30_000).toISOString(),
                endedAt: new Date(Date.now() - 5_000).toISOString(),
                status: 'completed',
                exitSignal: 'RALPH_COMPLETE',
            },
        ],
        ...overrides,
    };
}

describe('RalphWorkflowPaneContainer', () => {
    it('shows the loading state, then the workflow pane with the iteration nodes', async () => {
        ralphSessionMock.mockResolvedValueOnce({
            record: makeRecord(),
            sections: [
                { iteration: 1, signal: 'RALPH_NEXT', timestamp: new Date().toISOString(), body: 'one' },
                { iteration: 2, signal: 'RALPH_COMPLETE', timestamp: new Date().toISOString(), body: 'two' },
            ],
            files: [
                { name: 'progress.md', content: '# Progress' },
            ],
        });

        render(<RalphWorkflowPaneContainer workspaceId="ws-1" sessionId="sess-1" />);
        expect(screen.getByTestId('ralph-workflow-pane-loading')).toBeTruthy();

        await waitFor(() => {
            expect(screen.getByTestId('ralph-workflow-pane')).toBeTruthy();
        });
        expect(screen.getByTestId('ralph-workflow-iteration-count').textContent).toContain('Iteration 2');
        expect(screen.getByTestId('ralph-workflow-terminal-reason').textContent).toMatch(/Completed/);
        expect(screen.getByTestId('ralph-session-file-list').textContent).toContain('progress.md');
    });

    it('shows the empty / not-found state when the fetch fails', async () => {
        const err: any = new Error('not found');
        err.status = 404;
        ralphSessionMock.mockRejectedValueOnce(err);

        render(<RalphWorkflowPaneContainer workspaceId="ws-1" sessionId="sess-1" />);
        await waitFor(() => {
            expect(screen.getByTestId('ralph-workflow-pane-empty')).toBeTruthy();
        });
    });

    it('clicking an iteration node calls onSelectIteration with the recorded processId', async () => {
        ralphSessionMock.mockResolvedValueOnce({
            record: makeRecord(),
            sections: [
                { iteration: 1, signal: 'RALPH_NEXT', timestamp: new Date().toISOString(), body: 'one' },
            ],
        });
        const onSelectIteration = vi.fn();
        render(
            <RalphWorkflowPaneContainer
                workspaceId="ws-1"
                sessionId="sess-1"
                onSelectIteration={onSelectIteration}
            />,
        );
        await waitFor(() => expect(screen.getByTestId('ralph-workflow-pane')).toBeTruthy());

        const node = screen.getByTestId('ralph-workflow-node-1');
        fireEvent.click(node);
        expect(onSelectIteration).toHaveBeenCalledWith('proc-1');
    });

    it('clicking a final-check node calls onSelectIteration with its recorded processId', async () => {
        ralphSessionMock.mockResolvedValueOnce({
            record: makeRecord({
                finalChecks: [
                    {
                        checkIndex: 1,
                        loopIndex: 1,
                        sourceIteration: 2,
                        processId: 'fc-proc-9',
                        startedAt: new Date(Date.now() - 20_000).toISOString(),
                        completedAt: new Date(Date.now() - 10_000).toISOString(),
                        status: 'completed',
                        hasGaps: false,
                    },
                ],
            }),
            sections: [
                { iteration: 1, signal: 'RALPH_NEXT', timestamp: new Date().toISOString(), body: 'one' },
                { iteration: 2, signal: 'RALPH_COMPLETE', timestamp: new Date().toISOString(), body: 'two' },
            ],
        });
        const onSelectIteration = vi.fn();
        render(
            <RalphWorkflowPaneContainer
                workspaceId="ws-1"
                sessionId="sess-1"
                onSelectIteration={onSelectIteration}
            />,
        );
        await waitFor(() => expect(screen.getByTestId('ralph-workflow-pane')).toBeTruthy());

        fireEvent.click(screen.getByTestId('ralph-final-check-node-1'));
        expect(onSelectIteration).toHaveBeenCalledWith('fc-proc-9');
    });

    it('falls back to ralph:<sessionId>:<iter> when the iteration record has no processId', async () => {
        ralphSessionMock.mockResolvedValueOnce({
            record: makeRecord({ iterations: [] }),
            sections: [
                { iteration: 5, signal: 'RALPH_NEXT', timestamp: new Date().toISOString(), body: '' },
            ],
        });
        const onSelectIteration = vi.fn();
        render(
            <RalphWorkflowPaneContainer
                workspaceId="ws-1"
                sessionId="sess-1"
                onSelectIteration={onSelectIteration}
            />,
        );
        await waitFor(() => expect(screen.getByTestId('ralph-workflow-pane')).toBeTruthy());

        fireEvent.click(screen.getByTestId('ralph-workflow-node-5'));
        expect(onSelectIteration).toHaveBeenCalledWith('ralph:sess-1:5');
    });

    it('clicking close calls onClose', async () => {
        ralphSessionMock.mockResolvedValueOnce({ record: makeRecord(), sections: [] });
        const onClose = vi.fn();
        render(
            <RalphWorkflowPaneContainer workspaceId="ws-1" sessionId="sess-1" onClose={onClose} />,
        );
        await waitFor(() => expect(screen.getByTestId('ralph-workflow-pane')).toBeTruthy());
        fireEvent.click(screen.getByTestId('ralph-workflow-close'));
        expect(onClose).toHaveBeenCalled();
    });

    it('Stop session from the status view stops the owner workspace session and refreshes', async () => {
        stopRalphSessionMock.mockReset();
        stopRalphSessionMock.mockResolvedValue({ stopped: true });
        const record = makeRecord({
            workspaceId: 'member-1',
            phase: 'awaiting-input',
            completedAt: undefined,
            terminalReason: undefined,
            pendingInput: {
                iteration: 2,
                requestedAt: new Date().toISOString(),
                request: { context: 'Proceed?', questions: [{ question: 'Proceed?', type: 'confirm', recommendation: 'yes' }] },
            },
        });
        ralphSessionMock.mockResolvedValue({ record, sections: [] });
        render(<RalphWorkflowPaneContainer workspaceId="member-1" sessionId="sess-1" onClose={() => {}} />);
        await waitFor(() => expect(screen.getByTestId('ralph-awaiting-input-stop')).toBeTruthy());
        const fetchesBefore = ralphSessionMock.mock.calls.length;

        fireEvent.click(screen.getByTestId('ralph-awaiting-input-stop'));

        await waitFor(() => expect(stopRalphSessionMock).toHaveBeenCalledWith('member-1', 'sess-1'));
        await waitFor(() => expect(ralphSessionMock.mock.calls.length).toBeGreaterThan(fetchesBefore));
        expect(ralphSessionMock).toHaveBeenLastCalledWith('member-1', 'sess-1');
    });

    it('passes the resolved Resume AI selection to the coc-client request', async () => {
        const resumeDefaults = {
            provider: 'codex',
            model: 'gpt-5.3-codex',
            reasoningEffort: 'medium',
        };
        ralphSessionMock
            .mockResolvedValueOnce({
                record: makeRecord({
                    phase: 'executing',
                    currentIteration: 2,
                    iterations: [
                        {
                            iteration: 1,
                            taskId: 't-1',
                            processId: 'proc-1',
                            startedAt: new Date(Date.now() - 50_000).toISOString(),
                            endedAt: new Date(Date.now() - 40_000).toISOString(),
                            status: 'completed',
                            exitSignal: 'RALPH_NEXT',
                        },
                        {
                            iteration: 2,
                            taskId: 't-2',
                            processId: 'proc-2',
                            startedAt: new Date(Date.now() - 30_000).toISOString(),
                            endedAt: new Date(Date.now() - 5_000).toISOString(),
                            status: 'failed',
                            exitSignal: 'NONE',
                        },
                    ],
                }),
                sections: [
                    { iteration: 1, signal: 'RALPH_NEXT', timestamp: new Date().toISOString(), body: 'one' },
                    { iteration: 2, signal: 'NONE', timestamp: new Date().toISOString(), body: 'two' },
                ],
                resumeDefaults,
                // Stuck executing: last iteration failed, no task in flight → Resume offered.
                hasInFlightTask: false,
            })
            .mockResolvedValueOnce({
                record: makeRecord(),
                sections: [],
            });
        mockModalSelection.mockReturnValue({
            resolved: {
                provider: 'claude',
                model: 'claude-sonnet-4.6',
                reasoningEffort: 'high',
                effortTier: 'low',
            },
            dirty: true,
        });

        render(<RalphWorkflowPaneContainer workspaceId="ws-1" sessionId="sess-1" />);
        await waitFor(() => expect(screen.getByTestId('ralph-workflow-pane')).toBeTruthy());

        fireEvent.click(screen.getByTestId('ralph-workflow-resume'));
        expect(screen.getByTestId('ralph-workflow-resume-ai-controls')).toBeTruthy();
        fireEvent.click(screen.getByTestId('ralph-workflow-resume-confirm-button'));

        await waitFor(() => {
            expect(resumeRalphSessionMock).toHaveBeenCalledWith('ws-1', 'sess-1', {
                provider: 'claude',
                config: {
                    model: 'claude-sonnet-4.6',
                    reasoningEffort: 'high',
                    effortTier: 'low',
                },
            });
        });
        expect(mockModalSelection).toHaveBeenCalledWith({
            workspaceId: 'ws-1',
            mode: 'ralph',
            initialSelection: resumeDefaults,
        });
    });

    it('passes the resolved Continue AI selection to the coc-client request', async () => {
        const resumeDefaults = {
            provider: 'codex',
            model: 'gpt-5.3-codex',
            reasoningEffort: 'medium',
        };
        ralphSessionMock
            .mockResolvedValueOnce({
                record: makeRecord({
                    phase: 'complete',
                    currentIteration: 10,
                    terminalReason: 'CAP_REACHED',
                }),
                sections: [],
                resumeDefaults,
            })
            .mockResolvedValueOnce({
                record: makeRecord(),
                sections: [],
            });
        mockModalSelection.mockReturnValue({
            resolved: {
                provider: 'claude',
                model: 'claude-sonnet-4.6',
                reasoningEffort: 'high',
                effortTier: 'low',
            },
            dirty: true,
        });

        render(<RalphWorkflowPaneContainer workspaceId="ws-1" sessionId="sess-1" />);
        await waitFor(() => expect(screen.getByTestId('ralph-workflow-pane')).toBeTruthy());

        fireEvent.click(screen.getByTestId('ralph-workflow-continue'));
        expect(screen.getByTestId('ralph-workflow-continue-ai-controls')).toBeTruthy();
        fireEvent.click(screen.getByTestId('ralph-workflow-continue-confirm-button'));

        await waitFor(() => {
            expect(continueRalphSessionMock).toHaveBeenCalledWith('ws-1', 'sess-1', {
                additionalIterations: 20,
                provider: 'claude',
                config: {
                    model: 'claude-sonnet-4.6',
                    reasoningEffort: 'high',
                    effortTier: 'low',
                },
            });
        });
        expect(mockModalSelection).toHaveBeenCalledWith({
            workspaceId: 'ws-1',
            mode: 'ralph',
            initialSelection: resumeDefaults,
        });
    });
});

describe('RalphWorkflowPaneContainer submit PR (AC-05)', () => {
    it('clicking Submit PR calls workspaces.submitRalphPr and refreshes the view', async () => {
        // First fetch: completed session, no submits yet. Refresh after the
        // submit: same session with the queued submit record.
        ralphSessionMock.mockResolvedValueOnce({
            record: makeRecord(),
            sections: [],
        });
        ralphSessionMock.mockResolvedValueOnce({
            record: makeRecord({
                submits: [
                    {
                        submitIndex: 1,
                        taskId: 'task-submit-1',
                        startedAt: new Date().toISOString(),
                        status: 'queued',
                    },
                ],
            }),
            sections: [],
        });

        render(<RalphWorkflowPaneContainer workspaceId="ws-1" sessionId="sess-1" />);
        await waitFor(() => expect(screen.getByTestId('ralph-workflow-pane')).toBeTruthy());

        fireEvent.click(screen.getByTestId('ralph-workflow-submit-pr'));
        await waitFor(() => expect(submitRalphPrMock).toHaveBeenCalledWith('ws-1', 'sess-1'));
        // The refresh re-fetched the session and the queued node appeared.
        await waitFor(() => expect(ralphSessionMock).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(screen.getByTestId('ralph-submit-node-1')).toBeTruthy());
        expect(screen.getByTestId('ralph-workflow-submit-pr')).toBeDisabled();
    });

    it('clicking a submit node calls onSelectIteration with its recorded processId', async () => {
        ralphSessionMock.mockResolvedValueOnce({
            record: makeRecord({
                submits: [
                    {
                        submitIndex: 1,
                        taskId: 'task-submit-1',
                        processId: 'submit-proc-7',
                        startedAt: new Date().toISOString(),
                        status: 'running',
                    },
                ],
            }),
            sections: [],
        });
        const onSelectIteration = vi.fn();
        render(
            <RalphWorkflowPaneContainer
                workspaceId="ws-1"
                sessionId="sess-1"
                onSelectIteration={onSelectIteration}
            />,
        );
        await waitFor(() => expect(screen.getByTestId('ralph-workflow-pane')).toBeTruthy());

        fireEvent.click(screen.getByTestId('ralph-submit-node-1'));
        expect(onSelectIteration).toHaveBeenCalledWith('submit-proc-7');
    });
});

describe('RalphWorkflowPaneContainer — selected iteration highlight', () => {
    it('highlights the iteration whose chat the main pane shows, and follows a new selection', async () => {
        ralphSessionMock.mockResolvedValue({ record: makeRecord(), sections: [] });
        const { rerender } = render(
            <RalphWorkflowPaneContainer workspaceId="ws-1" sessionId="sess-1" selectedProcessId="proc-1" />,
        );
        await waitFor(() => expect(screen.getByTestId('ralph-workflow-pane')).toBeTruthy());
        expect(screen.getByTestId('ralph-workflow-node-1').getAttribute('aria-current')).toBe('true');
        expect(screen.getByTestId('ralph-workflow-node-2').getAttribute('aria-current')).toBeNull();

        rerender(<RalphWorkflowPaneContainer workspaceId="ws-1" sessionId="sess-1" selectedProcessId="t-2" />);
        expect(screen.getByTestId('ralph-workflow-node-1').getAttribute('aria-current')).toBeNull();
        expect(screen.getByTestId('ralph-workflow-node-2').getAttribute('aria-current')).toBe('true');

        rerender(<RalphWorkflowPaneContainer workspaceId="ws-1" sessionId="sess-1" selectedProcessId="other-chat" />);
        expect(screen.getByTestId('ralph-workflow-pane').querySelector('[aria-current="true"][data-testid^="ralph-workflow-node-"]')).toBeNull();
    });
});

describe('selectedIterationFor', () => {
    const iterations = [{ iteration: 1, processId: 'proc-1', taskId: 't-1' }, { iteration: 2, processId: 'proc-2', taskId: 't-2' }];
    it('matches a recorded process or task id', () => {
        expect(selectedIterationFor(iterations, 'sess-1', 'proc-2')).toBe(2);
        expect(selectedIterationFor(iterations, 'sess-1', 't-1')).toBe(1);
    });
    it('falls back to the bridge id of this session only', () => {
        expect(selectedIterationFor(iterations, 'sess-1', 'ralph:sess-1:3')).toBe(3);
        expect(selectedIterationFor(iterations, 'sess-1', 'ralph:sess-9:3')).toBeNull();
    });
    it('is null for no selection or an unrelated chat', () => {
        expect(selectedIterationFor(iterations, 'sess-1', null)).toBeNull();
        expect(selectedIterationFor(undefined, 'sess-1', 'proc-1')).toBeNull();
        expect(selectedIterationFor(iterations, 'sess-1', 'chat-x')).toBeNull();
    });
});
