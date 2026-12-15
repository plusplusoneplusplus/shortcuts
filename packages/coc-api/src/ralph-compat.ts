/**
 * The REST Ralph session calls (`client.workspaces.ralphSession`,
 * `ralphAttention`, `continueRalphSession`, `startNewRalphLoop`,
 * `resumeRalphSession`, `submitRalphInput`, `stopRalphSession`,
 * `submitRalphPr` in coc-client, plus the max-iterations POST) over
 * ChatService's Ralph RPCs, keeping the REST answers. Lets the dashboard move
 * onto the RPC without changing its Ralph shapes. Browser-safe.
 */
import type { CallOptions, Client } from '@connectrpc/connect';
import type { ChatService } from './gen/coc/v1/chat_pb';
import type { RalphAiSelection } from './gen/coc/v1/ralph_pb';

/** The REST body form of an AI choice for resume, continue and input. */
export interface RalphAiRequest {
    provider?: string;
    config?: { model?: string; reasoningEffort?: string; effortTier?: string };
    autoProviderRouting?: boolean;
}

export interface RalphSessionView {
    record: Record<string, unknown>;
    sections: Array<{ iteration: number; signal: string; timestamp: string; body: string }>;
    files: Array<{ name: string; content: string }>;
    hasInFlightTask: boolean;
    resumeDefaults?: { provider?: string; model?: string; reasoningEffort?: string };
}

function ai(req: RalphAiRequest | undefined): Partial<RalphAiSelection> | undefined {
    if (!req) {return undefined;}
    return {
        provider: req.provider ?? '', model: req.config?.model ?? '', reasoningEffort: req.config?.reasoningEffort ?? '',
        effortTier: req.config?.effortTier ?? '', autoProviderRouting: req.autoProviderRouting === true,
    };
}

export function createRalphFacade(rpc: Client<typeof ChatService>) {
    const run = (repoId: string, sessionId: string, action: Parameters<typeof rpc.runRalphAction>[0]['action']) =>
        rpc.runRalphAction({ repoId, sessionId, action });

    return {
        async ralphSession(workspaceId: string, sessionId: string, options?: Pick<CallOptions, 'signal'>): Promise<RalphSessionView> {
            const { session } = await rpc.getRalphSession({ repoId: workspaceId, sessionId }, options);
            const d = session?.resumeDefaults;
            const resumeDefaults = d && (d.provider || d.model || d.reasoningEffort)
                ? { ...(d.provider ? { provider: d.provider } : {}), ...(d.model ? { model: d.model } : {}), ...(d.reasoningEffort ? { reasoningEffort: d.reasoningEffort } : {}) }
                : undefined;
            return {
                record: (session?.record ?? {}) as Record<string, unknown>,
                sections: (session?.sections ?? []).map(s => ({ iteration: s.iteration, signal: s.signal, timestamp: s.timestamp, body: s.body })),
                files: (session?.files ?? []).map(f => ({ name: f.name, content: f.content })),
                hasInFlightTask: session?.hasInFlightTask ?? false,
                ...(resumeDefaults ? { resumeDefaults } : {}),
            };
        },

        async ralphAttention(workspaceId: string): Promise<{ count: number }> {
            const { sessions } = await rpc.listRalphSessions({ repoId: workspaceId, awaitingInputOnly: true });
            return { count: sessions.length };
        },

        async continueRalphSession(workspaceId: string, sessionId: string, request: RalphAiRequest & { additionalIterations?: number } = {}) {
            const res = await run(workspaceId, sessionId, { case: 'continue', value: { additionalIterations: request.additionalIterations ?? 0, ai: ai(request) } as never });
            return { resumed: true as const, sessionId, workspaceId, taskId: res.taskId, nextIteration: res.nextIteration, newMaxIterations: res.maxIterations };
        },

        async startNewRalphLoop(workspaceId: string, sessionId: string, request: { newGoal: string; additionalIterations?: number }) {
            const res = await run(workspaceId, sessionId, { case: 'newLoop', value: { newGoal: request.newGoal, additionalIterations: request.additionalIterations ?? 0 } as never });
            return { resumed: true as const, sessionId, workspaceId, loopIndex: res.loopIndex, taskId: res.taskId, nextIteration: res.nextIteration, newMaxIterations: res.maxIterations };
        },

        async resumeRalphSession(workspaceId: string, sessionId: string, request: RalphAiRequest = {}) {
            const res = await run(workspaceId, sessionId, { case: 'resume', value: { ai: ai(request) } as never });
            return { resumed: true as const, sessionId, workspaceId, taskId: res.taskId, nextIteration: res.nextIteration, maxIterations: res.maxIterations };
        },

        async submitRalphInput(workspaceId: string, sessionId: string, request: RalphAiRequest & { answers: Array<string | string[]>; note?: string }) {
            const answers = request.answers.map(a => (Array.isArray(a) ? { values: [...a], multi: true } : { values: [a], multi: false }));
            const res = await run(workspaceId, sessionId, { case: 'input', value: { answers, note: request.note ?? '', ai: ai(request) } as never });
            return { resumed: true as const, sessionId, workspaceId, taskId: res.taskId, nextIteration: res.nextIteration, maxIterations: res.maxIterations };
        },

        async stopRalphSession(workspaceId: string, sessionId: string) {
            await run(workspaceId, sessionId, { case: 'stop', value: {} as never });
            return { stopped: true as const, sessionId, workspaceId, phase: 'complete' as const, terminalReason: 'USER_STOPPED' as const };
        },

        async submitRalphPr(workspaceId: string, sessionId: string) {
            const res = await run(workspaceId, sessionId, { case: 'submitPr', value: {} as never });
            return { submitted: true as const, sessionId, taskId: res.taskId, submitIndex: res.submitIndex };
        },

        async setRalphMaxIterations(workspaceId: string, sessionId: string, maxIterations: number) {
            const res = await run(workspaceId, sessionId, { case: 'setMaxIterations', value: { maxIterations } as never });
            return { updated: true as const, sessionId, workspaceId, maxIterations: res.maxIterations, currentIteration: res.session?.currentIteration ?? 0, phase: res.session?.phase ?? '' };
        },
    };
}

export type RalphFacade = ReturnType<typeof createRalphFacade>;
