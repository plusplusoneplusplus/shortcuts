/**
 * Queue ids and scopes: the chat a queue task runs in, and the queue scope
 * names the server's queue ops take. Browser-safe.
 */
import { QueueScope } from './gen/coc/v1/queue_pb';

/** The chat id of a queue task (queue tasks run in `queue_<task id>` chats). */
export function chatIdOfQueueTask(taskId: string): string {
    return taskId.startsWith('queue_') ? taskId : `queue_${taskId}`;
}

/** The queue task id behind a queue chat id (`queue_<taskId>`); other ids come back unchanged. */
export function taskIdOfChat(chatId: string): string {
    return chatId.startsWith('queue_') ? chatId.slice('queue_'.length) : chatId;
}

/** A queue scope name (`all`, `autopilot`) as the proto enum. */
export const scopeOf = (name: unknown): QueueScope =>
    name === 'autopilot' ? QueueScope.AUTOPILOT : name === 'all' ? QueueScope.ALL : QueueScope.UNSPECIFIED;

/** The queue scope name of a proto scope; undefined when unset. */
export const scopeName = (scope: QueueScope): 'all' | 'autopilot' | undefined =>
    scope === QueueScope.AUTOPILOT ? 'autopilot' : scope === QueueScope.ALL ? 'all' : undefined;
