/**
 * Ralph sessions (journal read, attention count, continue, new loop, resume,
 * answer, stop, submit PR, iteration cap) as AutomationService automations
 * (ListAutomations ralph, GetAutomation, RunAutomation's ralph actions),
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
import { AutomationService, encodeAutomationId, type RalphAiSelection, type RunAutomationRequest } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from './coc-client';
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

/** The automation id of a repo's Ralph session (matches the server's). */
export const ralphAutomationId = (repoId: string, sessionId: string) => encodeAutomationId(repoId, `ralph:${sessionId}`);

/** The AI choice of a request in the old REST form. */
function ai(req: { provider?: string; config?: { model?: string; reasoningEffort?: string; effortTier?: string }; autoProviderRouting?: boolean } | undefined): Partial<RalphAiSelection> | undefined {
    if (!req) {return undefined;}
    return {
        provider: req.provider ?? '', model: req.config?.model ?? '', reasoningEffort: req.config?.reasoningEffort ?? '',
        effortTier: req.config?.effortTier ?? '', autoProviderRouting: req.autoProviderRouting === true,
    };
}

export function ralphSessions(client: CocClient) {
    let rpcClient: ReturnType<typeof createRpcClient<typeof AutomationService>> | undefined;
    const rpc = () => (rpcClient ??= createRpcClient(AutomationService, targetOf(client)));
    const run = async (workspaceId: string, sessionId: string, ralphAction: RunAutomationRequest['ralphAction']) => {
        const res = await rpc().runAutomation({ id: ralphAutomationId(workspaceId, sessionId), ralphAction } as never);
        const r = res.ralph;
        return { taskId: r?.taskId ?? '', nextIteration: r?.nextIteration ?? 0, maxIterations: r?.maxIterations ?? 0, loopIndex: r?.loopIndex ?? 0, submitIndex: r?.submitIndex ?? 0, session: r?.session };
    };
    return {
        ralphSession: (workspaceId: string, sessionId: string, options?: { signal?: AbortSignal }): Promise<RalphSessionResponse> =>
            call(async () => {
                const { automation } = await rpc().getAutomation({ id: ralphAutomationId(workspaceId, sessionId) }, options?.signal ? { signal: options.signal } : undefined);
                const session = automation?.ralph;
                const d = session?.resumeDefaults;
                const resumeDefaults = d && (d.provider || d.model || d.reasoningEffort)
                    ? { ...(d.provider ? { provider: d.provider } : {}), ...(d.model ? { model: d.model } : {}), ...(d.reasoningEffort ? { reasoningEffort: d.reasoningEffort } : {}) }
                    : undefined;
                return {
                    record: (session?.record ?? {}) as Record<string, unknown>,
                    sections: (session?.sections ?? []).map(x => ({ iteration: x.iteration, signal: x.signal, timestamp: x.timestamp, body: x.body })),
                    files: (session?.files ?? []).map(f => ({ name: f.name, content: f.content })),
                    hasInFlightTask: session?.hasInFlightTask ?? false,
                    ...(resumeDefaults ? { resumeDefaults } : {}),
                } as unknown as RalphSessionResponse;
            }),
        ralphAttention: (workspaceId: string): Promise<{ count: number }> => call(async () => {
            const { automations } = await rpc().listAutomations({ repoId: workspaceId, ralph: true, awaitingInputOnly: true });
            return { count: automations.length };
        }),
        continueRalphSession: (workspaceId: string, sessionId: string, request: RalphContinueRequest = {}): Promise<RalphContinueResponse> =>
            call(async () => {
                const res = await run(workspaceId, sessionId, { case: 'ralphContinue', value: { additionalIterations: request.additionalIterations ?? 0, ai: ai(request) } as never });
                return { resumed: true as const, sessionId, workspaceId, taskId: res.taskId, nextIteration: res.nextIteration, newMaxIterations: res.maxIterations } as RalphContinueResponse;
            }),
        startNewRalphLoop: (workspaceId: string, sessionId: string, request: { newGoal: string; additionalIterations?: number }): Promise<RalphNewLoopResponse> =>
            call(async () => {
                const res = await run(workspaceId, sessionId, { case: 'ralphNewLoop', value: { newGoal: request.newGoal, additionalIterations: request.additionalIterations ?? 0 } as never });
                return { resumed: true as const, sessionId, workspaceId, loopIndex: res.loopIndex, taskId: res.taskId, nextIteration: res.nextIteration, newMaxIterations: res.maxIterations } as RalphNewLoopResponse;
            }),
        resumeRalphSession: (workspaceId: string, sessionId: string, request: RalphResumeRequest = {}): Promise<RalphResumeResponse> =>
            call(async () => {
                const res = await run(workspaceId, sessionId, { case: 'ralphResume', value: { ai: ai(request) } as never });
                return { resumed: true as const, sessionId, workspaceId, taskId: res.taskId, nextIteration: res.nextIteration, maxIterations: res.maxIterations } as RalphResumeResponse;
            }),
        submitRalphInput: (workspaceId: string, sessionId: string, request: RalphInputSubmitRequest): Promise<RalphResumeResponse> =>
            call(async () => {
                const answers = request.answers.map(a => (Array.isArray(a) ? { values: [...a], multi: true } : { values: [a], multi: false }));
                const res = await run(workspaceId, sessionId, { case: 'ralphInput', value: { answers, note: request.note ?? '', ai: ai(request) } as never });
                return { resumed: true as const, sessionId, workspaceId, taskId: res.taskId, nextIteration: res.nextIteration, maxIterations: res.maxIterations } as RalphResumeResponse;
            }),
        stopRalphSession: (workspaceId: string, sessionId: string): Promise<RalphStopResponse> => call(async () => {
            await run(workspaceId, sessionId, { case: 'ralphStop', value: {} as never });
            return { stopped: true as const, sessionId, workspaceId, phase: 'complete' as const, terminalReason: 'USER_STOPPED' as const } as RalphStopResponse;
        }),
        submitRalphPr: (workspaceId: string, sessionId: string): Promise<RalphSubmitPrResponse> =>
            call(async () => {
                const res = await run(workspaceId, sessionId, { case: 'ralphSubmitPr', value: {} as never });
                return { submitted: true as const, sessionId, taskId: res.taskId, submitIndex: res.submitIndex } as unknown as RalphSubmitPrResponse;
            }),
        setRalphMaxIterations: (workspaceId: string, sessionId: string, maxIterations: number): Promise<{ maxIterations?: number }> =>
            call(async () => {
                const res = await run(workspaceId, sessionId, { case: 'ralphSetMaxIterations', value: { maxIterations } as never });
                return { updated: true as const, sessionId, workspaceId, maxIterations: res.maxIterations, currentIteration: res.session?.currentIteration ?? 0, phase: res.session?.phase ?? '' };
            }),
    };
}

export type RalphSessionsApi = ReturnType<typeof ralphSessions>;
