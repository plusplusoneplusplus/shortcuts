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

import type { AIProcessStatus, QueuedTask } from '@plusplusoneplusplus/forge';
import { toQueueProcessId } from '@plusplusoneplusplus/forge';

export const ACTIVE_PROCESS_STATUSES: AIProcessStatus[] = ['running', 'cancelling' as AIProcessStatus];

function str(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value : undefined;
}

/** The chat a queue task runs: its own process, or the conversation a follow-up continues. */
export function taskProcessId(task: Pick<QueuedTask, 'id' | 'processId' | 'payload'>): string {
    return str(task.processId) ?? str((task.payload as Record<string, unknown> | undefined)?.processId) ?? toQueueProcessId(task.id);
}

