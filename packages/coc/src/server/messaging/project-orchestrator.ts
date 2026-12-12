/**
 * Teams/WhatsApp messages without a chosen chat go to the selected project's
 * orchestrator chat. A plain repo has no orchestrator, so its messages start
 * ordinary Ask chats.
 */

import { isQueueProcessId, toTaskId, type ProcessStore, type TaskQueueManager } from '@plusplusoneplusplus/forge';
import { isRepoGroupWorkspaceId, readRepoGroup } from '../workspaces/repo-group-workspace';

/**
 * The id of a project's orchestrator chat when it is live: saved and not
 * failed or cancelled, or its first turn still queued or running.
 */
export type ProjectOrchestratorLookup = (workspaceId: string) => Promise<string | undefined>;

export function createProjectOrchestratorLookup(
    dataDir: string,
    store: Pick<ProcessStore, 'getProcess'>,
    queue?: Pick<TaskQueueManager, 'getTask'>,
): ProjectOrchestratorLookup {
    return async workspaceId => {
        if (!isRepoGroupWorkspaceId(workspaceId)) return undefined;
        const processId = readRepoGroup(dataDir, workspaceId)?.orchestratorProcessId;
        if (!processId) return undefined;
        const process = await store.getProcess(processId, workspaceId);
        if (process) {
            return process.metadata?.workspaceId === workspaceId && !['failed', 'cancelled'].includes(process.status)
                ? processId : undefined;
        }
        const task = isQueueProcessId(processId) ? queue?.getTask(toTaskId(processId)) : undefined;
        return task && task.repoId === workspaceId && ['queued', 'running'].includes(task.status) ? processId : undefined;
    };
}

/** New phone chats in a project ask to become its orchestrator (claimed at enqueue when it has none). */
export function projectOrchestratorContext(workspaceId: string, mode: string | undefined): { orchestrator: true } | undefined {
    return !mode && isRepoGroupWorkspaceId(workspaceId) ? { orchestrator: true } : undefined;
}
