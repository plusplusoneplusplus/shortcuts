/**
 * Repo chat list reads and deletes behind ChatService.ListChats (repo_id) and
 * ChatService.DeleteChat: one repo's chats with their raw row data, its pinned
 * chats, and deleting a finished chat with its spawned subtree.
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { MultiRepoQueueRouter } from '../queue/multi-repo-queue-router';
import { NativeQueueStore, NoteChatBindingStore } from '@plusplusoneplusplus/coc-native';
import { isQueueProcessId, toTaskId } from '@plusplusoneplusplus/forge';
import { collectDescendantProcessIds } from '../routes/process-subtree';


export type DeleteOutcome = 'deleted' | 'notFound' | 'conflict';

/**
 * Attempt to delete a single history entry identified by processId.
 * Returns a status string instead of writing to `res`, so the bulk handler
 * can aggregate results without short-circuiting.
 */
export async function tryDeleteHistoryEntry(
    processId: string,
    store: ProcessStore,
    bridge: MultiRepoQueueRouter,
    workspaceId: string | undefined,
    bindingStore: NoteChatBindingStore | undefined,
): Promise<DeleteOutcome> {
    let removedAnything = false;
    const active = bridge.findTaskByProcessId(processId);
    if (active && (active.status === 'queued' || active.status === 'running')) {return 'conflict';}

    // 1. Remove from in-memory queue if this is a queue process.
    if (isQueueProcessId(processId)) {
        const taskId = toTaskId(processId);
        const mgr = bridge.findManagerForTask(taskId);
        if (mgr) {
            const task = mgr.getTask(taskId);
            if (task) {
                const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
                if (!TERMINAL.has(task.status)) {
                    return 'conflict';
                }
                while (mgr.removeHistoryEntry(taskId)) {removedAnything = true;}
            }
        }
    }
    for (const mgr of bridge.registry.getAllQueues().values()) {
        for (const task of mgr.getHistory()) {
            if ((task.processId ?? task.payload.processId) === processId) {
                if (mgr.removeHistoryEntry(task.id)) {removedAnything = true;}
            }
        }
    }

    // 2. Remove from process store (children first, then parent).
    try {
        const proc = await store.getProcess(processId);
        if (proc) {
            // Recursively remove the entire spawned subtree (all descendants),
            // then the parent, so no grandchild is orphaned pointing at a
            // deleted parent.
            const descendants = await collectDescendantProcessIds(store, processId);
            for (const id of descendants) {
                await store.removeProcess(id);
            }
            await store.removeProcess(processId);
            removedAnything = true;
        }
    } catch (error) {
        process.stderr.write(`[History] error removing processId=${processId} from store\n`);
        throw error;
    }

    if (removedAnything) {
        new NativeQueueStore(store.getDatabase()).removeFinishedTasksOf(processId);
    }

    // 3. Drop any per-note binding pointing at this task so the Notes view
    //    doesn't resolve to a deleted chat next time it loads.
    if (removedAnything && bindingStore && workspaceId && isQueueProcessId(processId)) {
        try {
            bindingStore.unbindByTask(workspaceId, toTaskId(processId));
        } catch {
            // Non-fatal.
        }
    }

    return removedAnything ? 'deleted' : 'notFound';
}




