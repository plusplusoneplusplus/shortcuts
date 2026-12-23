/**
 * The chat each PR or issue has under a `one-per-item` schedule, so a later
 * repo event on the same item continues that chat instead of starting one.
 */

import type { ProcessStore, TaskQueueManager } from '@plusplusoneplusplus/forge';
import { isQueueProcessId, toTaskId } from '@plusplusoneplusplus/forge';
import { canContinueScheduleChat } from '@plusplusoneplusplus/coc-native';

/** What the executor needs: find a chat to continue, and remember a chat. */
export interface ScheduleItemChats {
    /** The item's chat when it can take a new turn now; undefined starts a new chat. */
    find(repoId: string, scheduleId: string, itemKey: string): Promise<string | undefined>;
    remember(repoId: string, scheduleId: string, itemKey: string, processId: string): void;
}

/** Durable item -> chat map; `RepoEventStore` implements it. */
export interface ItemChatMap {
    getItemChat(workspaceId: string, scheduleId: string, itemKey: string): string | undefined;
    putItemChat(workspaceId: string, scheduleId: string, itemKey: string, processId: string): void;
}

/**
 * A remembered chat is continued only while it is a live, idle chat: not
 * deleted, not archived, no turn running or queued, nothing waiting to be
 * sent. Otherwise the run starts a new chat, which becomes the item's chat.
 */
export function createScheduleItemChats(deps: {
    map: ItemChatMap;
    processStore: Pick<ProcessStore, 'getProcess'>;
    queueManager?: Pick<TaskQueueManager, 'getTask'> | null;
}): ScheduleItemChats {
    return {
        async find(repoId, scheduleId, itemKey) {
            const processId = deps.map.getItemChat(repoId, scheduleId, itemKey);
            if (!processId) return undefined;
            const proc = await deps.processStore.getProcess(processId).catch(() => undefined);
            const task = isQueueProcessId(processId) ? deps.queueManager?.getTask(toTaskId(processId)) : undefined;
            return canContinueScheduleChat(proc, task?.status) ? processId : undefined;
        },
        remember(repoId, scheduleId, itemKey, processId) {
            deps.map.putItemChat(repoId, scheduleId, itemKey, processId);
        },
    };
}
