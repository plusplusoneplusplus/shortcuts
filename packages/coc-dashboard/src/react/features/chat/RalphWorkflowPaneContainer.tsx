/**
 * RalphWorkflowPaneContainer — wires the presentational
 * `RalphWorkflowPane` to the `useRalphSessionView` hook plus the host
 * RepoChatTab callbacks (close, iteration → chat detail).
 *
 * Iteration nodes link to a queue process id encoded as
 * `ralph:<sessionId>:<iteration>`; that's the convention used when the
 * bridge enqueues an iteration. Clicking a node calls `onSelectIteration`
 * with that id so the host can switch the chat detail pane.
 *
 * Final-check and PR-submit nodes carry their own recorded `processId`, so
 * the pane's `onSelectFinalCheck` / `onSelectSubmit` are wired straight to
 * the host `onSelectIteration` (process-id) callback without the
 * iteration→process-id translation.
 */

import type React from 'react';
import { useCallback } from 'react';
import {
    buildRalphContinueRequest,
    buildRalphResumeRequest,
    RalphWorkflowPane,
} from './RalphWorkflowPane';
import { useRalphSessionView } from './useRalphSessionView';
import { useCocClient } from '../../repos/cloneRouting';
import type { ResolvedModalJobAiSelection } from '../../shared/ModalJobAiControls';
import type { RalphInputAnswer } from './RalphAwaitingInputNode';
import { ralphSessions } from '../../api/ralphSessions';

export interface RalphWorkflowPaneContainerProps {
    workspaceId: string;
    sessionId: string;
    onClose?: () => void;
    /** Called with the queue process id of the clicked iteration so the
     *  host can swap the right pane to the chat detail view. */
    onSelectIteration?: (processId: string) => void;
    /** The chat process the main pane shows; its iteration is highlighted. */
    selectedProcessId?: string | null;
    /** Optional file name decoded from a Ralph session deep-link. */
    selectedFileName?: string;
    /** Called when the user selects a session file. */
    onSelectFile?: (fileName: string) => void;
    now?: number;
}

export function RalphWorkflowPaneContainer(
    props: RalphWorkflowPaneContainerProps,
): React.ReactElement {
    const {
        workspaceId,
        sessionId,
        onClose,
        onSelectIteration,
        selectedProcessId = null,
        selectedFileName,
        onSelectFile,
        now,
    } = props;
    // AC-07: Ralph continue/new-loop/resume target the selected clone's server.
    const cloneClient = useCocClient(workspaceId);
    const { view, refresh } = useRalphSessionView(workspaceId, sessionId);

    const handleSelectIteration = useCallback(
        (iteration: number) => {
            if (!onSelectIteration) return;
            const rec = view?.record.iterations.find((r) => r.iteration === iteration);
            // Prefer the recorded process id; fall back to the synthesised
            // queue id used by the bridge when the journal entry is missing
            // a processId for any reason.
            const pid = rec?.processId ?? `ralph:${sessionId}:${iteration}`;
            onSelectIteration(pid);
        },
        [onSelectIteration, view, sessionId],
    );

    const handleContinue = useCallback(
        async (additionalIterations: number, aiSelection?: ResolvedModalJobAiSelection) => {
            await ralphSessions(cloneClient).continueRalphSession(
                workspaceId,
                sessionId,
                buildRalphContinueRequest(additionalIterations, aiSelection),
            );
            refresh();
        },
        [workspaceId, sessionId, refresh, cloneClient],
    );

    const handleNewLoop = useCallback(
        async (newGoal: string, additionalIterations: number) => {
            await ralphSessions(cloneClient).startNewRalphLoop(workspaceId, sessionId, {
                newGoal,
                additionalIterations,
            });
            refresh();
        },
        [workspaceId, sessionId, refresh, cloneClient],
    );

    const handleResume = useCallback(
        async (aiSelection?: ResolvedModalJobAiSelection) => {
            await ralphSessions(cloneClient).resumeRalphSession(
                workspaceId,
                sessionId,
                buildRalphResumeRequest(aiSelection),
            );
            refresh();
        },
        [workspaceId, sessionId, refresh, cloneClient],
    );

    const handleSubmitPr = useCallback(
        async () => {
            await ralphSessions(cloneClient).submitRalphPr(workspaceId, sessionId);
            refresh();
        },
        [workspaceId, sessionId, refresh, cloneClient],
    );

    const handleSubmitInput = useCallback(
        async (answers: RalphInputAnswer[], note: string | undefined) => {
            await ralphSessions(cloneClient).submitRalphInput(workspaceId, sessionId, {
                answers,
                ...(note ? { note } : {}),
            });
            refresh();
        },
        [workspaceId, sessionId, refresh, cloneClient],
    );

    const handleStopSession = useCallback(
        async () => {
            await ralphSessions(cloneClient).stopRalphSession(workspaceId, sessionId);
            refresh();
        },
        [workspaceId, sessionId, refresh, cloneClient],
    );

    return (
        <RalphWorkflowPane
            workspaceId={workspaceId}
            sessionId={sessionId}
            view={view}
            onClose={onClose}
            onSelectIteration={onSelectIteration ? handleSelectIteration : undefined}
            selectedIteration={selectedIterationFor(view?.record.iterations, sessionId, selectedProcessId)}
            onSelectFinalCheck={onSelectIteration}
            onSelectSubmit={onSelectIteration}
            onSubmitPr={handleSubmitPr}
            onContinue={handleContinue}
            onNewLoop={handleNewLoop}
            onResume={handleResume}
            onSubmitInput={handleSubmitInput}
            onStopSession={handleStopSession}
            selectedFileName={selectedFileName}
            onSelectFile={onSelectFile}
            now={now}
        />
    );
}

/**
 * The iteration a selected chat belongs to. The chat list selects by task or
 * process id, so either recorded id matches; the bridge's synthesised
 * `ralph:<sessionId>:<n>` id is the fallback.
 */
export function selectedIterationFor(
    iterations: ReadonlyArray<{ iteration: number; processId?: string; taskId?: string }> | undefined,
    sessionId: string,
    processId: string | null,
): number | null {
    if (!processId) return null;
    const recorded = iterations?.find((rec) => rec.processId === processId || rec.taskId === processId);
    if (recorded) return recorded.iteration;
    const match = /^ralph:(.+):(\d+)$/.exec(processId);
    return match && match[1] === sessionId ? Number(match[2]) : null;
}
