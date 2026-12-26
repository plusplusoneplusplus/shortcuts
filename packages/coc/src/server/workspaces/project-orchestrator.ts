import { isQueueProcessId, toTaskId, type ProcessStore, type TaskQueueManager } from '@plusplusoneplusplus/forge';
import { isRepoGroupWorkspaceId, readRepoGroup } from './repo-group-workspace';

/**
 * The id of a project's own chat, which messages to the project go to;
 * undefined for a plain repo, which has none.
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
            return process.metadata?.workspaceId === workspaceId ? processId : undefined;
        }
        const task = isQueueProcessId(processId) ? queue?.getTask(toTaskId(processId)) : undefined;
        return task && task.repoId === workspaceId && ['queued', 'running'].includes(task.status) ? processId : undefined;
    };
}
