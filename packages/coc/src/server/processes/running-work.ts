/**
 * How much work is running, for queue stats and every busy / drain / restart
 * check that reads them.
 *
 * Queue tasks alone undercount: dreams, git operations, work-item runs and
 * Ralph submits run as processes without a queue task, and a chat can be
 * `running` in the process store a moment before or after its task. The
 * process store alone misses tasks that have no process. So running work is
 * the union of running queue tasks and `running` / `cancelling` processes,
 * one per chat: a chat with a running task counts once. A chat whose turn
 * ended with a command still running in the background counts too.
 */

import type { AIProcessStatus, ProcessStore, QueuedTask } from '@plusplusoneplusplus/forge';
import { getProcessInfo, toQueueProcessId } from '@plusplusoneplusplus/forge';
import { backgroundCommandsTracker, type BackgroundCommandsTracker } from '../streaming/background-tasks-registry';

export const ACTIVE_PROCESS_STATUSES: AIProcessStatus[] = ['running', 'cancelling' as AIProcessStatus];

function str(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value : undefined;
}

/** The chat a queue task runs: its own process, or the conversation a follow-up continues. */
export function taskProcessId(task: Pick<QueuedTask, 'id' | 'processId' | 'payload'>): string {
    return str(task.processId) ?? str((task.payload as Record<string, unknown> | undefined)?.processId) ?? toQueueProcessId(task.id);
}

/** Running tasks plus running processes, each chat once. */
export function countRunningWork(runningTasks: readonly Pick<QueuedTask, 'id' | 'processId' | 'payload'>[], runningProcessIds: Iterable<string>): number {
    const ids = new Set<string>();
    for (const task of runningTasks) {ids.add(taskProcessId(task));}
    for (const id of runningProcessIds) {ids.add(id);}
    return ids.size;
}

/**
 * Ids of the processes the store has running (optionally in one workspace),
 * plus chats whose turn ended with a command still running (a restart would
 * kill it). Store read errors leave out the store's part.
 */
export async function readRunningProcessIds(
    store: Pick<ProcessStore, 'getAllProcesses' | 'getProcess' | 'getProcessInfo'> | undefined,
    workspaceId?: string,
    commands: Pick<BackgroundCommandsTracker, 'processIds'> = backgroundCommandsTracker,
): Promise<string[]> {
    if (!store) {return [];}
    let ids: string[] = [];
    try {
        const processes = await store.getAllProcesses({
            status: ACTIVE_PROCESS_STATUSES,
            ...(workspaceId ? { workspaceId } : {}),
            exclude: ['conversation', 'toolCalls'],
        });
        ids = processes.map(proc => proc.id);
    } catch {
        // Leave the store's part out.
    }
    for (const id of commands.processIds()) {
        if (ids.includes(id)) {continue;}
        if (workspaceId) {
            const proc = await getProcessInfo(store, id).catch(() => undefined);
            if (proc?.metadata?.workspaceId !== workspaceId) {continue;}
        }
        ids.push(id);
    }
    return ids;
}
