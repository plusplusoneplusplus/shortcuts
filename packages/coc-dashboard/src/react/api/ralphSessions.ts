/**
 * Ralph sessions (journal read, attention count, continue, new loop, resume,
 * answer, stop, submit PR, iteration cap) over ChatService's Ralph RPCs,
 * aimed at the same server (and through the same fetch) as the clone-aware
 * `CocClient` the caller holds.
 *
 * `ralphSessions(client)` keeps the old `client.workspaces` method names and
 * answers (`RalphSessionResponse`, `RalphContinueResponse`, ...) so the Ralph
 * panes keep their result handling. Connect errors throw as plain `Error`s
 * with the server's message and the HTTP `status` the old route sent (404 for
 * a missing session, 409 for a wrong phase, 400 for bad input).
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { ChatService, createRalphFacade } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { RalphContinueRequest, RalphContinueResponse, RalphInputSubmitRequest, RalphNewLoopResponse, RalphResumeRequest, RalphResumeResponse, RalphSessionResponse, RalphStopResponse, RalphSubmitPrResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { targetOf } from './notesGit';
import { createRpcClient } from './rpc';

const STATUS: Partial<Record<Code, number>> = { [Code.InvalidArgument]: 400, [Code.NotFound]: 404, [Code.FailedPrecondition]: 409 };

async function call<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        if (error instanceof ConnectError) {
            throw Object.assign(new Error(error.rawMessage || error.message), { status: STATUS[error.code] ?? 500 });
        }
        throw error;
    }
}

export function ralphSessions(client: CocClient) {
    let facade: ReturnType<typeof createRalphFacade> | undefined;
    const ralph = () => (facade ??= createRalphFacade(createRpcClient(ChatService, targetOf(client))));
    return {
        ralphSession: (workspaceId: string, sessionId: string, options?: { signal?: AbortSignal }): Promise<RalphSessionResponse> =>
            call(() => ralph().ralphSession(workspaceId, sessionId, options?.signal ? { signal: options.signal } : undefined) as unknown as Promise<RalphSessionResponse>),
        ralphAttention: (workspaceId: string): Promise<{ count: number }> => call(() => ralph().ralphAttention(workspaceId)),
        continueRalphSession: (workspaceId: string, sessionId: string, request: RalphContinueRequest = {}): Promise<RalphContinueResponse> =>
            call(() => ralph().continueRalphSession(workspaceId, sessionId, request)),
        startNewRalphLoop: (workspaceId: string, sessionId: string, request: { newGoal: string; additionalIterations?: number }): Promise<RalphNewLoopResponse> =>
            call(() => ralph().startNewRalphLoop(workspaceId, sessionId, request)),
        resumeRalphSession: (workspaceId: string, sessionId: string, request: RalphResumeRequest = {}): Promise<RalphResumeResponse> =>
            call(() => ralph().resumeRalphSession(workspaceId, sessionId, request)),
        submitRalphInput: (workspaceId: string, sessionId: string, request: RalphInputSubmitRequest): Promise<RalphResumeResponse> =>
            call(() => ralph().submitRalphInput(workspaceId, sessionId, request)),
        stopRalphSession: (workspaceId: string, sessionId: string): Promise<RalphStopResponse> => call(() => ralph().stopRalphSession(workspaceId, sessionId)),
        submitRalphPr: (workspaceId: string, sessionId: string): Promise<RalphSubmitPrResponse> =>
            call(() => ralph().submitRalphPr(workspaceId, sessionId) as Promise<RalphSubmitPrResponse>),
        setRalphMaxIterations: (workspaceId: string, sessionId: string, maxIterations: number): Promise<{ maxIterations?: number }> =>
            call(() => ralph().setRalphMaxIterations(workspaceId, sessionId, maxIterations)),
    };
}

export type RalphSessionsApi = ReturnType<typeof ralphSessions>;
