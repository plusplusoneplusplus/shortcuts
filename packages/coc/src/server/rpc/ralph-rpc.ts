/**
 * ChatService's Ralph RPCs (GetRalphSession, ListRalphSessions,
 * RunRalphAction) over the Ralph session ops. Actions turn into the request
 * bodies the ops validate; a RalphOpError becomes the matching Connect code.
 */

import { create, type JsonObject } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import {
    RalphAiSelectionSchema, RalphSessionSchema,
    type GetRalphSessionRequest, type GetRalphSessionResponse, type ListRalphSessionsRequest, type ListRalphSessionsResponse,
    type RalphAiSelection, type RalphSession, type RunRalphActionRequest, type RunRalphActionResponse,
} from '@plusplusoneplusplus/coc-api';
import { RalphOpError } from '../ralph/ralph-op-error';
import { RalphSessionStore } from '../ralph/ralph-session-store';
import type { RalphSessionOps } from '../ralph/ralph-session-ops';
import type { RalphSessionRecord } from '../ralph/types';

const CODES: Record<number, Code> = { 400: Code.InvalidArgument, 404: Code.NotFound, 409: Code.FailedPrecondition };

async function op<T>(run: () => Promise<T>): Promise<T> {
    try {
        return await run();
    } catch (error) {
        if (error instanceof RalphOpError) {throw new ConnectError(error.message, CODES[error.status] ?? Code.Internal);}
        throw error;
    }
}

function summary(record: RalphSessionRecord, repoId: string, hasInFlightTask = false): RalphSession {
    return create(RalphSessionSchema, {
        id: record.sessionId, repoId, phase: record.phase, currentIteration: record.currentIteration, maxIterations: record.maxIterations,
        originalGoal: record.originalGoal, terminalReason: record.terminalReason ?? '', hasInFlightTask,
    });
}

/** The REST body form of an AI selection: `{ provider, config: { model, reasoningEffort, effortTier }, autoProviderRouting }`. */
function aiBody(ai: RalphAiSelection | undefined): Record<string, unknown> {
    if (!ai) {return {};}
    const config = {
        ...(ai.model ? { model: ai.model } : {}),
        ...(ai.reasoningEffort ? { reasoningEffort: ai.reasoningEffort } : {}),
        ...(ai.effortTier ? { effortTier: ai.effortTier } : {}),
    };
    return {
        ...(ai.provider ? { provider: ai.provider } : {}),
        ...(Object.keys(config).length > 0 ? { config } : {}),
        ...(ai.autoProviderRouting ? { autoProviderRouting: true } : {}),
    };
}

export function createRalphRpc(deps: { ops?: RalphSessionOps; dataDir: string }) {
    const ops = (): RalphSessionOps => {
        if (!deps.ops) {throw new ConnectError('this server can\'t run Ralph sessions', Code.Unimplemented);}
        return deps.ops;
    };
    const need = (repoId: string, sessionId?: string) => {
        if (!repoId) {throw new ConnectError('repo_id is required', Code.InvalidArgument);}
        if (sessionId !== undefined && !sessionId) {throw new ConnectError('session_id is required', Code.InvalidArgument);}
    };
    const readSummary = async (repoId: string, sessionId: string): Promise<RalphSession | undefined> => {
        const record = await new RalphSessionStore({ dataDir: deps.dataDir }).readSessionRecord(repoId, sessionId);
        return record ? summary(record, repoId) : undefined;
    };

    return {
        async getRalphSession(req: GetRalphSessionRequest): Promise<GetRalphSessionResponse> {
            need(req.repoId, req.sessionId);
            const got = await op(() => ops().getSession(req.repoId, req.sessionId)) as {
                record: RalphSessionRecord; sections: Array<{ iteration: number; signal: string; timestamp: string; body: string }>;
                files: Array<{ name: string; content: string }>; hasInFlightTask: boolean;
                resumeDefaults?: { provider?: string; model?: string; reasoningEffort?: string };
            };
            const session = summary(got.record, req.repoId, got.hasInFlightTask);
            session.record = JSON.parse(JSON.stringify(got.record)) as JsonObject;
            session.sections = got.sections.map(s => ({ ...s, $typeName: 'coc.v1.RalphProgressSection' as const, signal: String(s.signal ?? '') }));
            session.files = got.files.map(f => ({ $typeName: 'coc.v1.RalphSessionFile' as const, name: f.name, content: f.content }));
            if (got.resumeDefaults) {
                session.resumeDefaults = create(RalphAiSelectionSchema, {
                    provider: got.resumeDefaults.provider ?? '', model: got.resumeDefaults.model ?? '', reasoningEffort: got.resumeDefaults.reasoningEffort ?? '',
                });
            }
            return { $typeName: 'coc.v1.GetRalphSessionResponse', session };
        },

        async listRalphSessions(req: ListRalphSessionsRequest): Promise<ListRalphSessionsResponse> {
            need(req.repoId);
            const store = new RalphSessionStore({ dataDir: deps.dataDir });
            const ids = await store.listSessionIds(req.repoId);
            const records = (await Promise.all(ids.map(id => store.readSessionRecord(req.repoId, id))))
                .filter((r): r is RalphSessionRecord => !!r)
                .filter(r => !req.awaitingInputOnly || r.phase === 'awaiting-input');
            return { $typeName: 'coc.v1.ListRalphSessionsResponse', sessions: records.map(r => summary(r, req.repoId)) };
        },

        async runRalphAction(req: RunRalphActionRequest): Promise<RunRalphActionResponse> {
            need(req.repoId, req.sessionId);
            const { repoId, sessionId } = req;
            const a = req.action;
            const o = ops();
            let res: Record<string, unknown>;
            switch (a.case) {
                case 'continue':
                    res = await op(() => o.continueSession(repoId, sessionId, {
                        ...(a.value.additionalIterations > 0 ? { additionalIterations: a.value.additionalIterations } : {}), ...aiBody(a.value.ai),
                    }));
                    break;
                case 'newLoop':
                    res = await op(() => o.startNewLoop(repoId, sessionId, {
                        newGoal: a.value.newGoal, ...(a.value.additionalIterations > 0 ? { additionalIterations: a.value.additionalIterations } : {}),
                    }));
                    break;
                case 'resume':
                    res = await op(() => o.resumeSession(repoId, sessionId, aiBody(a.value.ai)));
                    break;
                case 'input':
                    res = await op(() => o.submitInput(repoId, sessionId, {
                        answers: a.value.answers.map(x => (x.multi ? [...x.values] : x.values[0] ?? '')),
                        ...(a.value.note ? { note: a.value.note } : {}),
                        ...aiBody(a.value.ai),
                    }));
                    break;
                case 'stop':
                    res = await op(() => o.stopSession(repoId, sessionId));
                    break;
                case 'submitPr':
                    res = await op(() => o.submitPr(repoId, sessionId));
                    break;
                case 'setMaxIterations':
                    res = await op(() => o.setMaxIterations(repoId, sessionId, { maxIterations: a.value.maxIterations }));
                    break;
                default:
                    throw new ConnectError('an action is required', Code.InvalidArgument);
            }
            const num = (k: string) => (typeof res[k] === 'number' ? res[k] as number : 0);
            return {
                $typeName: 'coc.v1.RunRalphActionResponse',
                taskId: typeof res.taskId === 'string' ? res.taskId : '',
                nextIteration: num('nextIteration'),
                maxIterations: num('newMaxIterations') || num('maxIterations'),
                loopIndex: num('loopIndex'),
                submitIndex: num('submitIndex'),
                session: await readSummary(repoId, sessionId),
            };
        },
    };
}
