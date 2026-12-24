import { randomUUID } from 'node:crypto';
import type { AIProcess, CreateTaskInput, ProcessStore } from '@plusplusoneplusplus/forge';
import { toQueueProcessId } from '@plusplusoneplusplus/forge';
import {
    admitRalphGrilling,
    getRalphContext,
    projectRalphGrillingState,
    RalphGrillingStore,
    RalphSessionStore,
    reconcileRalphGrillingGoal,
    type RalphGrillingState,
} from '@plusplusoneplusplus/coc-native';
import { RALPH_DEFAULT_MAX_ITERATIONS, readRepoPreferences } from '../preferences-handler';
import { processOperationAdmission } from '../processes/process-operation-admission';

// The grilling state and its decisions live in coc-native (`ralph-grilling`);
// this file keeps the queue, process-store and lock glue around them.

/** Canonical queue admission, shared by composer and delegated launches. */
export async function prepareRalphGrilling(input: CreateTaskInput, deps: {
    dataDir: string;
    store: Pick<ProcessStore, 'getWorkspaces'>;
    enabled: boolean;
}): Promise<void> {
    const context = (input.payload.context ?? {}) as Record<string, unknown>;
    const initial = getRalphContext(input);
    if (initial?.phase !== 'grilling' || input.payload.processId) return;
    return processOperationAdmission.runExclusive(`ralph-grill:${input.payload.workspaceId}:${initial.sessionId}`, async () => {
        const ctx = initial;
        if (!deps.enabled) throw new Error('Ralph grilling is disabled (ralph.enabled)');
        if (input.type !== 'chat' || input.payload.mode !== 'ask') throw new Error('Ralph grilling requires Ask mode');
        const workspaceId = input.payload.workspaceId;
        if (typeof workspaceId !== 'string' || !(await deps.store.getWorkspaces()).some(ws => ws.id === workspaceId)) {
            throw new Error('Ralph grilling requires a registered local workspace');
        }
        const taskId = input.id ?? randomUUID();
        const processId = toQueueProcessId(taskId);
        // admit refuses anything but a `ralph-…` identity, so sessionId is set below.
        const sessionId = ctx.sessionId ?? '';
        const { fresh, directive } = await admitRalphGrilling(deps.dataDir, { workspaceId, sessionId, processId });
        input.id = taskId;
        if (fresh) {
            await new RalphSessionStore({ dataDir: deps.dataDir }).initSession(workspaceId, sessionId, {
                originalGoal: '', phase: 'grilling',
                maxIterations: readRepoPreferences(deps.dataDir, workspaceId).maxRalphIterations ?? RALPH_DEFAULT_MAX_ITERATIONS,
            });
            await new RalphGrillingStore(deps.dataDir).write({ workspaceId, sessionId, processId });
        }
        input.payload.context = {
            ...context,
            skills: [...new Set([...(Array.isArray(context.skills) ? context.skills.filter((skill): skill is string => typeof skill === 'string') : []), 'grill-me'])],
            ralph: ctx,
        };
        if (!String(input.payload.prompt).includes(directive)) input.payload.prompt = `${input.payload.prompt}\n\n${directive}`;
    });
}

/** Persist only a finished synthesis, never an interview turn or pending question. */
export async function reconcileRalphGoal(initialProcess: AIProcess, deps: {
    dataDir: string;
    store: Pick<ProcessStore, 'getProcess' | 'updateProcess'>;
}): Promise<RalphGrillingState | undefined> {
    const ctx = getRalphContext(initialProcess);
    const workspaceId = initialProcess.metadata?.workspaceId;
    if (ctx?.phase !== 'grilling' || !ctx.sessionId || typeof workspaceId !== 'string') return;
    const sessionId = ctx.sessionId;
    return processOperationAdmission.runExclusive(initialProcess.id, async () => {
        const process = await deps.store.getProcess(initialProcess.id, workspaceId);
        if (!process || process.metadata?.workspaceId !== workspaceId || getRalphContext(process)?.sessionId !== sessionId) return;
        const { state, patch } = await reconcileRalphGrillingGoal(deps.dataDir, { workspaceId, sessionId, process });
        if (patch) {
            await deps.store.updateProcess(process.id, { metadata: {
                ...process.metadata, type: process.metadata?.type ?? 'chat', ...patch,
            } }, process.metadata);
        }
        return state;
    });
}

/** Read-only projection: refresh never creates readiness or restarts a child. */
export async function projectRalphGrillingMetadata(process: AIProcess, dataDir: string): Promise<AIProcess> {
    const ctx = getRalphContext(process);
    const workspaceId = process.metadata?.workspaceId;
    if (ctx?.phase !== 'grilling' || !ctx.sessionId || typeof workspaceId !== 'string') return process;
    const patch = await projectRalphGrillingState(dataDir, { workspaceId, sessionId: ctx.sessionId, process });
    return patch ? { ...process, metadata: { ...process.metadata!, ...patch } } : process;
}
