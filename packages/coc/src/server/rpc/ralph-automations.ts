/**
 * Ralph sessions on AutomationService (ListAutomations ralph, GetAutomation,
 * RunAutomation's ralph actions, CreateAutomation ralph) over the Ralph
 * session ops. Actions turn into the request bodies the ops validate; a
 * RalphOpError becomes the matching Connect code.
 */

import { create, type JsonObject } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import {
    AutomationSchema, decodeAutomationId, encodeAutomationId, RalphAiSelectionSchema, RalphSessionSchema,
    RalphStartResultSchema, type Automation, type RalphActionResult, type RalphAiSelection, type RalphSession,
    type RalphStart, type RalphStartResult, type RunAutomationRequest,
} from '@plusplusoneplusplus/coc-api';
import { RalphOpError } from '../ralph/ralph-op-error';
import { RalphSessionStore } from '@plusplusoneplusplus/coc-native';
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

/** A repo's Ralph sessions waiting for the user's input (list badges). */
export async function countRalphAwaitingInput(dataDir: string, repoId: string): Promise<number> {
    const store = new RalphSessionStore({ dataDir });
    const ids = await store.listSessionIds(repoId);
    const records = await Promise.all(ids.map(id => store.readSessionRecord(repoId, id)));
    return records.filter(r => r?.phase === 'awaiting-input').length;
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

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const struct = (v: unknown): JsonObject | undefined => (v && typeof v === 'object' ? JSON.parse(JSON.stringify(v)) as JsonObject : undefined);

/** Old REST launch/start result -> RalphStartResult. */
function startResponse(res: Record<string, unknown>): RalphStartResult {
    const execution = res.execution as Record<string, unknown> | undefined;
    return create(RalphStartResultSchema, {
        chatId: str(res.processId), sessionId: str(res.sessionId), repoId: str(res.workspaceId), phase: str(res.phase),
        worktree: struct(res.worktree), worktreeWarning: str(res.worktreeWarning), requestId: str(res.requestId),
        admitted: res.admitted === true, synthesisChatId: str(res.synthesisTaskId),
        ...(execution ? { execution: {
            repoId: str(execution.workspaceId), sessionId: str(execution.sessionId), chatId: str(execution.processId), remote: execution.remote === true,
        } } : {}),
    });
}

const RALPH_KEY = 'ralph:';

/** The automation id of a repo's Ralph session. */
export function ralphAutomationId(repoId: string, sessionId: string): string {
    return encodeAutomationId(repoId, RALPH_KEY + sessionId);
}

/** The repo and session a Ralph automation id names, or undefined when it isn't one. */
export function ralphKeyOf(id: string): { repoId: string; sessionId: string } | undefined {
    const decoded = decodeAutomationId(id);
    if (!decoded?.scheduleId.startsWith(RALPH_KEY)) {return undefined;}
    const sessionId = decoded.scheduleId.slice(RALPH_KEY.length);
    return sessionId ? { repoId: decoded.workspaceId, sessionId } : undefined;
}

/** A Ralph session as an Automation. */
function automationOf(session: RalphSession): Automation {
    const goal = session.originalGoal.trim().split('\n')[0] ?? '';
    return create(AutomationSchema, {
        id: ralphAutomationId(session.repoId, session.id),
        name: goal.length > 80 ? `${goal.slice(0, 79)}…` : goal,
        repoId: session.repoId,
        running: session.hasInFlightTask,
        ralph: session,
    });
}

type RalphAction = RunAutomationRequest['ralphAction'];

/**
 * Ralph sessions as automations (AutomationService): list a repo's sessions,
 * read one with its journal, run an action on it, start one.
 */
export function createRalphAutomations(deps: { ops?: RalphSessionOps; dataDir: string }) {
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
        async start(req: RalphStart): Promise<RalphStartResult> {
            const k = req.kind;
            const o = ops();
            switch (k.case) {
                case 'capabilities':
                    return create(RalphStartResultSchema, { capabilities: o.capabilities() });
                case 'launch': {
                    const v = k.value;
                    return startResponse(await op(() => o.launch({
                        goalSpec: v.goalSpec,
                        ...(v.entryPoint ? { entryPoint: v.entryPoint } : {}),
                        ...(v.requestId ? { requestId: v.requestId } : {}),
                        ...(v.spawnedFromChatId ? { spawnedFromProcessId: v.spawnedFromChatId } : {}),
                        ...(v.repoId ? { workspaceId: v.repoId } : {}),
                        ...(v.folderPath ? { folderPath: v.folderPath } : {}),
                        ...(v.workingDirectory ? { workingDirectory: v.workingDirectory } : {}),
                        ...(v.worktree ? { worktree: v.worktree } : {}),
                        ...(v.title ? { title: v.title } : {}),
                        ...aiBody(v.ai),
                    })));
                }
                case 'interview': {
                    const v = k.value;
                    if (!v.chatId) {throw new ConnectError('chat_id is required', Code.InvalidArgument);}
                    return startResponse(await op(() => o.startFromInterview(v.chatId, {
                        goalSpec: v.goalSpec,
                        ...(v.goalRevision ? { goalRevision: v.goalRevision } : {}),
                        ...(v.repoId ? { workspaceId: v.repoId } : {}),
                        ...(v.worktree ? { worktree: v.worktree } : {}),
                        ...aiBody(v.ai),
                    })));
                }
                case 'approval': {
                    const v = k.value;
                    if (!v.chatId) {throw new ConnectError('chat_id is required', Code.InvalidArgument);}
                    const body = v.execution
                        ? { action: 'admitted', requestId: v.requestId, execution: {
                            workspaceId: v.execution.repoId, sessionId: v.execution.sessionId, processId: v.execution.chatId, remote: v.execution.remote,
                        } }
                        : { targetKey: v.targetKey, goalSpec: v.goalSpec, ...(v.goalRevision ? { goalRevision: v.goalRevision } : {}) };
                    return startResponse(await op(() => o.approveStart(v.chatId, body)));
                }
                case 'promote': {
                    const v = k.value;
                    if (!v.chatId) {throw new ConnectError('chat_id is required', Code.InvalidArgument);}
                    return startResponse(await op(() => o.promote(v.chatId, {
                        ...(v.repoId ? { workspaceId: v.repoId } : {}),
                        ...(v.extraGuidance ? { extraGuidance: v.extraGuidance } : {}),
                    })));
                }
                default:
                    throw new ConnectError('a start kind is required', Code.InvalidArgument);
            }
        },

        async get(repoId: string, sessionId: string): Promise<Automation> {
            const req = { repoId, sessionId };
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
            return automationOf(session);
        },

        async list(repoId: string, awaitingInputOnly: boolean, repoIds: readonly string[] = []): Promise<Automation[]> {
            const scopes = repoIds.length > 0 ? [...new Set(repoIds)] : [repoId];
            for (const id of scopes) {need(id);}
            const store = new RalphSessionStore({ dataDir: deps.dataDir });
            const perRepo = await Promise.all(scopes.map(async scope => {
                const ids = await store.listSessionIds(scope);
                const records = (await Promise.all(ids.map(id => store.readSessionRecord(scope, id))))
                    .filter((r): r is RalphSessionRecord => !!r)
                    .filter(r => !awaitingInputOnly || r.phase === 'awaiting-input');
                return records.map(r => automationOf(summary(r, scope)));
            }));
            return perRepo.flat();
        },

        async run(repoId: string, sessionId: string, a: RalphAction): Promise<{ automation?: Automation; ralph: RalphActionResult }> {
            need(repoId, sessionId);
            const o = ops();
            let res: Record<string, unknown>;
            switch (a.case) {
                case 'ralphContinue':
                    res = await op(() => o.continueSession(repoId, sessionId, {
                        ...(a.value.additionalIterations > 0 ? { additionalIterations: a.value.additionalIterations } : {}), ...aiBody(a.value.ai),
                    }));
                    break;
                case 'ralphNewLoop':
                    res = await op(() => o.startNewLoop(repoId, sessionId, {
                        newGoal: a.value.newGoal, ...(a.value.additionalIterations > 0 ? { additionalIterations: a.value.additionalIterations } : {}),
                    }));
                    break;
                case 'ralphResume':
                    res = await op(() => o.resumeSession(repoId, sessionId, aiBody(a.value.ai)));
                    break;
                case 'ralphInput':
                    res = await op(() => o.submitInput(repoId, sessionId, {
                        answers: a.value.answers.map(x => (x.multi ? [...x.values] : x.values[0] ?? '')),
                        ...(a.value.note ? { note: a.value.note } : {}),
                        ...aiBody(a.value.ai),
                    }));
                    break;
                case 'ralphStop':
                    res = await op(() => o.stopSession(repoId, sessionId));
                    break;
                case 'ralphSubmitPr':
                    res = await op(() => o.submitPr(repoId, sessionId));
                    break;
                case 'ralphSetMaxIterations':
                    res = await op(() => o.setMaxIterations(repoId, sessionId, { maxIterations: a.value.maxIterations }));
                    break;
                default:
                    throw new ConnectError('a Ralph action is required', Code.InvalidArgument);
            }
            const num = (k: string) => (typeof res[k] === 'number' ? res[k] as number : 0);
            const session = await readSummary(repoId, sessionId);
            return {
                ...(session ? { automation: automationOf(session) } : {}),
                ralph: {
                    $typeName: 'coc.v1.RalphActionResult',
                    taskId: typeof res.taskId === 'string' ? res.taskId : '',
                    nextIteration: num('nextIteration'),
                    maxIterations: num('newMaxIterations') || num('maxIterations'),
                    loopIndex: num('loopIndex'),
                    submitIndex: num('submitIndex'),
                    session,
                },
            };
        },
    };
}
