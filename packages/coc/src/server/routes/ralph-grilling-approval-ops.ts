import { randomUUID } from 'node:crypto';
import { isQueueProcessId, toTaskId, type ProcessStore } from '@plusplusoneplusplus/forge';
import { getRalphContext } from '@plusplusoneplusplus/coc-native';
import { processOperationAdmission } from '../processes/process-operation-admission';
import { RalphGrillingStore, isValidRalphGoal } from '@plusplusoneplusplus/coc-native';
import { RalphOpError } from '../ralph/ralph-op-error';
import type { MultiRepoQueueRouter } from '../queue/multi-repo-queue-router';

/** Source-owned approval reservation for a launch on another workspace/server (AutomationService.CreateAutomation `ralph.approval`; was POST /api/processes/:id/ralph-start/approval). */
export function createRalphGrillingApprovalOps(deps: { dataDir?: string; store: ProcessStore; getRalphEnabled?: () => boolean; bridge?: MultiRepoQueueRouter; onExecutionAdmitted?: (workspaceId: string, processId: string) => Promise<void> }) {
    return {
        async approveStart(id: string, body: any = {}): Promise<Record<string, unknown>> {
            const process = await deps.store.getProcess(id);
            if (!process || !deps.dataDir) throw new RalphOpError(404, 'Grilling process not found');
            return processOperationAdmission.runExclusive(process.id, async () => {
                const proc = await deps.store.getProcess(process.id);
                const ctx = getRalphContext(proc);
                const workspaceId = proc?.metadata?.workspaceId;
                if (!proc || ctx?.phase !== 'grilling' || !ctx.sessionId || typeof workspaceId !== 'string') {
                    throw new RalphOpError(409, 'Process is not a native grilling interview');
                }
                const grilling = new RalphGrillingStore(deps.dataDir!);
                const state = await grilling.read(workspaceId, ctx.sessionId);
                if (!state || state.processId !== proc.id) throw new RalphOpError(409, 'Grilling owner mismatch');
                if (body.action === 'admitted') {
                    const execution = body.execution;
                    if (!state.start || state.start.taskId !== body.requestId || !state.start.targetKey
                        || !execution || typeof execution.workspaceId !== 'string'
                        || typeof execution.sessionId !== 'string' || typeof execution.processId !== 'string'
                        || typeof execution.remote !== 'boolean') throw new RalphOpError(409, 'Approval receipt mismatch');
                    if (!state.start.targetKey.endsWith(`:${execution.workspaceId}`)) throw new RalphOpError(409, 'Execution workspace does not match the approved target');
                    if (state.start.execution && JSON.stringify(state.start.execution) !== JSON.stringify(execution)) {
                        throw new RalphOpError(409, 'Approval already belongs to another execution');
                    }
                    if (!execution.remote) {
                        const child = await deps.store.getProcess(execution.processId);
                        const task = isQueueProcessId(execution.processId) ? deps.bridge?.getTask(toTaskId(execution.processId)) : undefined;
                        const owner = child?.metadata?.workspaceId ?? task?.payload.workspaceId;
                        if (owner !== execution.workspaceId || getRalphContext(child ?? task)?.sessionId !== execution.sessionId) {
                            throw new RalphOpError(409, 'Local execution admission identity cannot be verified');
                        }
                    }
                    state.start.status = 'admitted';
                    state.start.execution = execution;
                    await grilling.write(state);
                    await deps.store.updateProcess(proc.id, { metadata: { ...proc.metadata!, ralphLaunchedSession: {
                        ...execution, executionProcessId: execution.processId, launchedAt: new Date().toISOString(),
                    } } }, proc.metadata);
                    await deps.onExecutionAdmitted?.(workspaceId, proc.id);
                    return ({ admitted: true });
                }
                if (typeof body.targetKey !== 'string' || !body.targetKey || body.targetKey.length > 500) {
                    throw new RalphOpError(400, 'Missing execution target identity');
                }
                if (!state.start?.execution && (proc.status !== 'completed' || proc.pendingAskUser)) {
                    throw new RalphOpError(409, 'Interview is no longer awaiting Start approval');
                }
                if (state.start) {
                    if (state.start.targetKey !== body.targetKey || state.start.goalSpec !== body.goalSpec) {
                        throw new RalphOpError(409, 'This interview already has a Start approval for another target or goal');
                    }
                    return ({ requestId: state.start.taskId, execution: state.start.execution });
                }
                if (deps.getRalphEnabled?.() === false) throw new RalphOpError(403, 'Ralph is disabled (ralph.enabled)');
                if (proc.status !== 'completed' || proc.pendingAskUser || !state.goal
                    || body.goalRevision !== state.goal.revision || !await grilling.validatedGoal(state)) {
                    throw new RalphOpError(409, 'Goal spec is missing, invalid or stale; review the current synthesis before Start');
                }
                if (typeof body.goalSpec !== 'string' || !isValidRalphGoal(body.goalSpec)) throw new RalphOpError(400, 'Reviewed spec requires ## Goal');
                state.start = { taskId: randomUUID(), status: 'admitting', targetKey: body.targetKey, goalSpec: body.goalSpec.trim() };
                await grilling.write(state);
                return ({ requestId: state.start.taskId });
            });
        },
    };
}
