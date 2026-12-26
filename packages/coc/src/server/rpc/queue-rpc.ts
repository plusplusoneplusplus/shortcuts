/** A chat's place in the queue, over `queue/queue-ops.ts`, as `Chat.queue` has it. */

import type { QueueTask } from '@plusplusoneplusplus/coc-api';
import { isQueueProcessId, toTaskId } from '@plusplusoneplusplus/forge';
import type { QueueOps } from '../queue/queue-ops';
import { queueTaskFromRow } from './queue-messages';

/** The queue task id behind a chat id, or undefined for chats outside the queue. */
function queueTaskIdOf(chatId: string): string | undefined {
    return isQueueProcessId(chatId) ? toTaskId(chatId) : undefined;
}

/** The chat's place in its queue, while the queue tracks its task. */
export async function chatQueueOf(ops: QueueOps | undefined, chatId: string): Promise<QueueTask | undefined> {
    const taskId = queueTaskIdOf(chatId);
    if (!ops || !taskId) {return undefined;}
    const found = await ops.task(taskId);
    return found ? queueTaskFromRow(found.row, found.position) : undefined;
}
