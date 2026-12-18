/**
 * The queue task calls `coc queue` and the MCP chat tools make, over a CoC
 * server's ChatService: CreateChat `task` (enqueue), GetChat
 * include_queue_task (one task), StopChat (cancel) and GetQueue (list and
 * history). Answers are the queue task rows the CLI prints and the tools
 * return, made with coc-api's row converters.
 */

import type { JsonObject } from '@bufbuild/protobuf';
import type { Client } from '@connectrpc/connect';
import { Code, ConnectError } from '@connectrpc/connect';
import { chatIdOfQueueTask, taskIdOfChat, type ChatService } from '@plusplusoneplusplus/coc-api';
import { queueItemRow, queueStatsRest, queueTaskRow } from '../server/rpc/queue-messages';
import type {
    EnqueueTaskRequest, EnqueueTaskResponse, QueueHistoryResponse, QueueListResponse, QueueTaskResponse,
} from '@plusplusoneplusplus/coc-shared/coc';

type Row = Record<string, unknown>;
type Chat = Pick<Client<typeof ChatService>, 'createChat' | 'getChat' | 'stopChat' | 'getQueue'>;

export interface QueueTasksClient {
    enqueue(request: EnqueueTaskRequest): Promise<EnqueueTaskResponse>;
    getTask(taskId: string): Promise<QueueTaskResponse>;
    cancel(taskId: string, options?: { reason?: string }): Promise<{ cancelled: boolean }>;
    list(query?: { repoId?: string; workspace?: string }): Promise<QueueListResponse>;
    history(query?: { repoId?: string; workspace?: string; limit?: number; status?: string | string[] }): Promise<QueueHistoryResponse>;
}

const repoOf = (query: { repoId?: string; workspace?: string } | undefined) => query?.workspace || query?.repoId || '';

export function createQueueTasksClient(chat: Chat): QueueTasksClient {
    return {
        async enqueue(request) {
            const created = (await chat.createChat({ task: JSON.parse(JSON.stringify(request)) as JsonObject })).chat;
            return { task: created?.queue ? queueTaskRow(created.queue) : { id: taskIdOfChat(created?.id ?? '') } } as unknown as EnqueueTaskResponse;
        },
        async getTask(taskId) {
            let found;
            try {
                found = (await chat.getChat({ id: chatIdOfQueueTask(taskId), includeQueueTask: true })).chat;
            } catch (err) {
                if (err instanceof ConnectError && err.code === Code.NotFound) {throw new ConnectError('Task not found', Code.NotFound);}
                throw err;
            }
            if (!found?.queue) {throw new ConnectError('Task not found', Code.NotFound);}
            return { task: queueTaskRow(found.queue) } as unknown as QueueTaskResponse;
        },
        async cancel(taskId, options = {}) {
            await chat.stopChat({ id: chatIdOfQueueTask(taskId), reason: options.reason ?? '' });
            return { cancelled: true };
        },
        async list(query) {
            const queue = (await chat.getQueue({ repoId: repoOf(query) })).queue;
            return {
                queued: (queue?.queued ?? []).map(queueItemRow).filter((r): r is Row => !!r),
                running: (queue?.running ?? []).map(queueTaskRow),
                stats: queueStatsRest(queue?.stats),
            } as unknown as QueueListResponse;
        },
        async history(query) {
            const statuses = query?.status === undefined ? [] : Array.isArray(query.status) ? query.status : String(query.status).split(',').filter(Boolean);
            const queue = (await chat.getQueue({ repoId: repoOf(query), includeHistory: true, historyLimit: query?.limit ?? 0, historyStatuses: statuses })).queue;
            return { history: (queue?.history ?? []).map(queueTaskRow) } as unknown as QueueHistoryResponse;
        },
    };
}
