/**
 * Ralph launch, Start from an interview, cross-target Start approval, Ask ->
 * Ralph promotion and the capabilities check, over
 * AutomationService.CreateAutomation `ralph`.
 *
 * The launch surfaces aim at a server by its REST API base (local `/api`, a
 * remote's `<url>/api`), so these take that base; promotion takes the
 * clone-aware `CocClient` the chat uses. Bodies and answers keep the old REST
 * shapes (`processId`, `workspaceId`, `config: { model, ... }`) so callers
 * keep their handling. Connect errors throw as plain `Error`s with the
 * server's message and the HTTP `status` the old route sent.
 */

import type { JsonObject, MessageInitShape } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { AutomationService, type RalphStartSchema, type RalphStartResult as RalphStartRpcResult } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from './coc-client';
import { targetOf } from './notesGit';
import { createRpcClient } from './rpc';

const STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400, [Code.PermissionDenied]: 403, [Code.NotFound]: 404, [Code.FailedPrecondition]: 409,
};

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

/** Old REST AI fields (`provider`, `config.{model,reasoningEffort,effortTier}`, `autoProviderRouting`). */
export interface RalphAiBody {
    provider?: string;
    config?: { model?: string; reasoningEffort?: string; effortTier?: string };
    autoProviderRouting?: boolean;
}

export interface RalphLaunchBody extends RalphAiBody {
    goalSpec: string;
    workspaceId?: string;
    entryPoint?: 'grill' | 'execute';
    requestId?: string;
    spawnedFromProcessId?: string;
    folderPath?: string;
    workingDirectory?: string;
    worktree?: Record<string, unknown>;
    title?: string;
    goalRevision?: string;
}

export interface RalphStartResult {
    processId: string;
    sessionId: string;
    workspaceId?: string;
    phase?: string;
    worktree?: Record<string, unknown>;
    worktreeWarning?: string;
}

export interface RalphExecutionReceipt { workspaceId: string; sessionId: string; processId: string; remote: boolean }

function ai(body: RalphAiBody) {
    return {
        provider: body.provider ?? '', model: body.config?.model ?? '', reasoningEffort: body.config?.reasoningEffort ?? '',
        effortTier: body.config?.effortTier ?? '', autoProviderRouting: body.autoProviderRouting === true,
    };
}

function result(res: RalphStartRpcResult): RalphStartResult {
    return {
        processId: res.chatId, sessionId: res.sessionId,
        ...(res.repoId ? { workspaceId: res.repoId } : {}),
        ...(res.phase ? { phase: res.phase } : {}),
        ...(res.worktree ? { worktree: res.worktree as Record<string, unknown> } : {}),
        ...(res.worktreeWarning ? { worktreeWarning: res.worktreeWarning } : {}),
    };
}

const client = (apiBase: string) => createRpcClient(AutomationService, { apiBase });

/** CreateAutomation `ralph`: what started (an empty result when the server sent none). */
async function startRalph(rpc: ReturnType<typeof client>, ralph: MessageInitShape<typeof RalphStartSchema>): Promise<RalphStartRpcResult> {
    const res = await rpc.createAutomation({ ralph });
    return res.ralph ?? ({ chatId: '', sessionId: '', repoId: '', phase: '', worktreeWarning: '', requestId: '', admitted: false, synthesisChatId: '' } as RalphStartRpcResult);
}

/** Whether the server behind `apiBase` can run native interviews and approved Start. */
export function ralphCapabilities(apiBase: string): Promise<{ version: number; grilling: boolean; approvedStart: boolean }> {
    return call(async () => {
        const res = await startRalph(client(apiBase), { kind: { case: 'capabilities', value: {} } });
        return { version: res.capabilities?.version ?? 0, grilling: res.capabilities?.grilling === true, approvedStart: res.capabilities?.approvedStart === true };
    });
}

/** Launch a new Ralph session on the server behind `apiBase`. */
export function launchRalph(apiBase: string, body: RalphLaunchBody): Promise<RalphStartResult> {
    return call(async () => result(await startRalph(client(apiBase), { kind: { case: 'launch', value: {
        goalSpec: body.goalSpec, entryPoint: body.entryPoint ?? '', requestId: body.requestId ?? '',
        spawnedFromChatId: body.spawnedFromProcessId ?? '', repoId: body.workspaceId ?? '', folderPath: body.folderPath ?? '',
        workingDirectory: body.workingDirectory ?? '', title: body.title ?? '', ai: ai(body),
        ...(body.worktree ? { worktree: body.worktree as JsonObject } : {}),
    } } })));
}

/** Start execution from a completed interview chat on the server behind `apiBase`. */
export function startRalphFromInterview(apiBase: string, processId: string, body: RalphLaunchBody): Promise<RalphStartResult> {
    return call(async () => result(await startRalph(client(apiBase), { kind: { case: 'interview', value: {
        chatId: processId, goalSpec: body.goalSpec, goalRevision: body.goalRevision ?? '', repoId: body.workspaceId ?? '', ai: ai(body),
        ...(body.worktree ? { worktree: body.worktree as JsonObject } : {}),
    } } })));
}

/** Reserve a cross-target Start on the interview's own server; answers the reservation or the already-admitted execution. */
export function reserveRalphStart(
    apiBase: string, processId: string, body: { targetKey: string; goalSpec: string; goalRevision?: string },
): Promise<{ requestId: string; execution?: RalphExecutionReceipt }> {
    return call(async () => {
        const res = await startRalph(client(apiBase), { kind: { case: 'approval', value: {
            chatId: processId, targetKey: body.targetKey, goalSpec: body.goalSpec, goalRevision: body.goalRevision ?? '',
        } } });
        const e = res.execution;
        return { requestId: res.requestId, ...(e ? { execution: { workspaceId: e.repoId, sessionId: e.sessionId, processId: e.chatId, remote: e.remote } } : {}) };
    });
}

/** Record where a reserved cross-target Start was admitted. */
export function recordRalphStartAdmitted(apiBase: string, processId: string, requestId: string, execution: RalphExecutionReceipt): Promise<{ admitted: boolean }> {
    return call(async () => {
        const res = await startRalph(client(apiBase), { kind: { case: 'approval', value: {
            chatId: processId, requestId,
            execution: { repoId: execution.workspaceId, sessionId: execution.sessionId, chatId: execution.processId, remote: execution.remote },
        } } });
        return { admitted: res.admitted };
    });
}

/** Promote a completed Ask chat into a Ralph interview in place, on the chat's own server. */
export function promoteToRalph(
    cocClient: CocClient, processId: string, body: { workspaceId?: string; extraGuidance?: string },
): Promise<{ promoted: true; processId: string; sessionId: string; synthesisTaskId: string }> {
    return call(async () => {
        const res = await startRalph(createRpcClient(AutomationService, targetOf(cocClient)), { kind: { case: 'promote', value: {
            chatId: processId, repoId: body.workspaceId ?? '', extraGuidance: body.extraGuidance ?? '',
        } } });
        return { promoted: true, processId: res.chatId, sessionId: res.sessionId, synthesisTaskId: res.synthesisChatId };
    });
}
