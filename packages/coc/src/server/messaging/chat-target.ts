/**
 * Chat-target lookups and queue wiring shared by the Teams and WhatsApp
 * messaging connectors. Reply wording stays with each connector.
 */

import type { QueuedTask } from '@plusplusoneplusplus/forge';
import type { ScheduleQueueEventBus } from '../schedule/schedule-queue-await';
import { GLOBAL_WORKSPACE_ID } from '@plusplusoneplusplus/coc-native';

const TERMINAL_TASK_EVENTS = ['taskCompleted', 'taskFailed', 'taskCancelled'] as const;

/**
 * The repo messaging chats and topic commands use: the selected repo while it
 * still exists, else the built-in Global workspace. Undefined only when Global
 * is missing from the store.
 */
export function resolveChatWorkspace<W extends { id: string }>(
    workspaces: readonly W[],
    selectedId: string | null | undefined,
): W | undefined {
    return workspaces.find(w => w.id === selectedId) ?? workspaces.find(w => w.id === GLOBAL_WORKSPACE_ID);
}

/** Subscribes to every terminal queue event; returns the unsubscribe function. */
export function onTaskTerminal(
    queue: Pick<ScheduleQueueEventBus, 'on' | 'off'>,
    listener: (task: QueuedTask) => void,
): () => void {
    for (const event of TERMINAL_TASK_EVENTS) queue.on(event, listener);
    return () => {
        for (const event of TERMINAL_TASK_EVENTS) queue.off(event, listener);
    };
}
