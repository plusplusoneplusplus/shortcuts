/**
 * Queue reads and per-task queue calls over ChatService, aimed at the server
 * behind `client` (the clone-aware `CocClient` the caller holds):
 * GetQueue for the queue page, GetChat (include_queue_*) for one task,
 * CreateChat for enqueue / retry / summarize, UpdateChat `queue.provider`.
 *
 * The queue page state holds the queue task rows the server's task store
 * writes (`processId`, `repoId`, `payload`...), which every QueueTask carries
 * in `details`; pause markers and stats are read into the same row shapes
 * here. Controls are in queueControls.ts.
 */

import type { JsonObject } from '@bufbuild/protobuf';
import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import { chatIdOfQueueTask, scopeName, taskIdOfChat, type QueueItem, type QueueStats, type QueueTask } from '@plusplusoneplusplus/coc-api';
import type {
    EnqueueTaskRequest, EnqueueTaskResponse, QueueHistoryResponse, QueueImagesResponse, QueueListResponse, QueueReposResponse,
    QueueResolvedPromptResponse, QueueStatsResponse, QueueSummarizeRequest, QueueSummarizeResponse, QueueTaskResponse,
} from '@plusplusoneplusplus/coc-shared/coc';
import { chatRpc } from '../api/chatRpc';
import type { CocClient } from '../api/coc-client';

type Client = Pick<CocClient, 'options'>;
type Row = Record<string, unknown>;

/** Connect errors as plain Errors carrying the server's message (callers show it). */
async function call<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        if (error instanceof ConnectError) {
            throw new Error(error.code === Code.NotFound ? 'Task not found' : error.rawMessage || error.message);
        }
        throw error;
    }
}

const json = (value: unknown): JsonObject => JSON.parse(JSON.stringify(value ?? {})) as JsonObject;
const msOf = (t: Timestamp | undefined) => (t ? timestampDate(t).getTime() : undefined);

/** The task store row a QueueTask carries. */
function queueTaskRow(task: QueueTask): Row {
    return { ...((task.details ?? {}) as Row), id: task.id };
}

/** A waiting item: a task row, or a pause marker row (`kind: 'pause-marker'`). */
function queueItemRow(item: QueueItem): Row | undefined {
    if (item.kind.case === 'task') {return queueTaskRow(item.kind.value);}
    if (item.kind.case !== 'pauseMarker') {return undefined;}
    const marker = item.kind.value;
    const scope = scopeName(marker.scope);
    return {
        kind: 'pause-marker',
        id: marker.id,
        createdAt: msOf(marker.createdAt) ?? 0,
        ...(marker.durationHours ? { durationHours: marker.durationHours } : {}),
        ...(scope ? { scope } : {}),
    };
}

/** QueueStats as the stats object the queue page holds (`isPaused`, epoch-ms times...). */
function queueStatsRow(stats: QueueStats | undefined): Row {
    if (!stats) {return { queued: 0, running: 0, completed: 0, failed: 0, cancelled: 0, total: 0, isPaused: false, isDraining: false, isAutopilotPaused: false };}
    const opt = (key: string, value: unknown) => (value === undefined || value === '' || value === 0 ? {} : { [key]: value });
    const gate = stats.repoGate;
    return {
        queued: stats.queued,
        running: stats.running,
        completed: stats.completed,
        failed: stats.failed,
        cancelled: stats.cancelled,
        total: stats.total,
        isPaused: stats.paused,
        ...opt('pausedUntil', msOf(stats.pausedUntil)),
        isDraining: stats.draining,
        ...(stats.pausedRepos.length ? { pausedRepos: [...stats.pausedRepos] } : {}),
        isAutopilotPaused: stats.autopilotPaused,
        ...opt('autopilotPausedUntil', msOf(stats.autopilotPausedUntil)),
        ...(stats.pauseReason ? { pauseReason: stats.pauseReason } : {}),
        ...opt('pauseSource', stats.pauseSource),
        ...opt('autopilotPauseSource', stats.autopilotPauseSource),
        ...opt('taskDelayMinutes', stats.taskDelayMinutes),
        ...opt('taskDelayUntil', msOf(stats.taskDelayUntil)),
        ...opt('autopilotTaskDelayMinutes', stats.autopilotTaskDelayMinutes),
        ...opt('autopilotTaskDelayUntil', msOf(stats.autopilotTaskDelayUntil)),
        ...(gate ? {
            repoGate: {
                chainId: gate.chainId,
                implementTaskId: gate.implementTaskId,
                ...opt('submissionStatus', gate.submissionStatus),
                ...opt('prUrl', gate.prUrl),
                ...opt('prNumber', gate.prNumber),
                ...opt('reason', gate.reason),
            },
        } : {}),
    };
}

/** A repo's queue ('' = every repo's): waiting items, running tasks, stats. `type` keeps one task type. */
export function readQueue(client: Client, query: { repoId?: string; type?: string } = {}): Promise<QueueListResponse> {
    return call(async () => {
        const queue = (await chatRpc(client).getQueue({ repoId: query.repoId ?? '', type: query.type ?? '' })).queue;
        return {
            queued: (queue?.queued ?? []).map(queueItemRow).filter((r): r is Row => !!r),
            running: (queue?.running ?? []).map(queueTaskRow),
            stats: queueStatsRow(queue?.stats),
        } as unknown as QueueListResponse;
    });
}

export function readQueueStats(client: Client, query: { repoId?: string } = {}): Promise<QueueStatsResponse> {
    return call(async () => {
        const queue = (await chatRpc(client).getQueue({ repoId: query.repoId ?? '', statsOnly: true })).queue;
        return { stats: queueStatsRow(queue?.stats) } as unknown as QueueStatsResponse;
    });
}

/** Finished tasks, newest first; `status` keeps only those statuses. */
export function readQueueHistory(
    client: Client, query: { repoId?: string; type?: string; limit?: number; status?: string[] } = {},
): Promise<QueueHistoryResponse> {
    return call(async () => {
        const queue = (await chatRpc(client).getQueue({
            repoId: query.repoId ?? '', type: query.type ?? '', includeHistory: true, historyLimit: query.limit ?? 0, historyStatuses: query.status ?? [],
        })).queue;
        return { history: (queue?.history ?? []).map(queueTaskRow) } as unknown as QueueHistoryResponse;
    });
}

/** Every repo with a queue, with its counts and pause state. */
export function readQueueRepos(client: Client): Promise<QueueReposResponse> {
    return call(async () => {
        const queue = (await chatRpc(client).getQueue({ includeRepos: true, statsOnly: true })).queue;
        return {
            repos: (queue?.repos ?? []).map(r => ({
                repoId: r.repoId, rootPath: r.rootPath, isPaused: r.paused,
                taskCount: r.queuedCount + r.runningCount, queuedCount: r.queuedCount, runningCount: r.runningCount,
            })),
        } as QueueReposResponse;
    });
}

/** One task (waiting, running or finished) as its queue row. */
export function readQueueTask(client: Client, taskId: string): Promise<QueueTaskResponse> {
    return call(async () => {
        const chat = (await chatRpc(client).getChat({ id: chatIdOfQueueTask(taskId), includeQueueTask: true })).chat;
        if (!chat?.queue) {throw new Error('Task not found');}
        return { task: queueTaskRow(chat.queue) } as unknown as QueueTaskResponse;
    });
}

/** A waiting task's image attachments as data URLs. */
export function readQueueImages(client: Client, taskId: string): Promise<QueueImagesResponse> {
    return call(async () => {
        const chat = (await chatRpc(client).getChat({ id: chatIdOfQueueTask(taskId), includeQueueImages: true })).chat;
        if (!chat?.queue) {throw new Error('Task not found');}
        return { images: [...chat.queue.images] };
    });
}

/** The prompt a waiting task will run with (plan and prompt files read). */
export function readResolvedPrompt(client: Client, taskId: string): Promise<QueueResolvedPromptResponse> {
    return call(async () => {
        const chat = (await chatRpc(client).getChat({ id: chatIdOfQueueTask(taskId), includeResolvedPrompt: true })).chat;
        if (!chat?.queue?.resolvedPrompt) {throw new Error('Task not found');}
        return chat.queue.resolvedPrompt as unknown as QueueResolvedPromptResponse;
    });
}

const created = (chat: { id: string; queue?: Parameters<typeof queueTaskRow>[0] } | undefined): EnqueueTaskResponse =>
    ({ task: chat?.queue ? queueTaskRow(chat.queue) : { id: taskIdOfChat(chat?.id ?? '') } }) as unknown as EnqueueTaskResponse;

/** Queues a task from a queue task body (CreateChat `task`); answers the created task row. */
export function enqueueTask(client: Client, task: EnqueueTaskRequest): Promise<EnqueueTaskResponse> {
    return call(async () => created((await chatRpc(client).createChat({ task: json(task) })).chat));
}

/** Re-runs a failed or cancelled task as a new chat, optionally on another provider. */
export function retryQueueTask(client: Client, taskId: string, provider?: string): Promise<EnqueueTaskResponse> {
    return call(async () => created((await chatRpc(client).createChat({
        retryChatId: chatIdOfQueueTask(taskId), ...(provider ? { model: { provider } } : {}),
    })).chat));
}

/** Starts an Ask chat summarizing up to 20 chats; answers the new task id. */
export function summarizeChats(client: Client, request: QueueSummarizeRequest): Promise<QueueSummarizeResponse> {
    return call(async () => {
        const chat = (await chatRpc(client).createChat({
            projectId: request.workspaceId, text: request.userPrompt ?? '', summarizeChatIds: [...request.processIds], lensChat: Boolean(request.lensChat),
        })).chat;
        return { taskId: taskIdOfChat(chat?.id ?? '') } as QueueSummarizeResponse;
    });
}

/** The providers a waiting task can switch to ("auto" first when auto routing is on). */
export function readProviderChoices(client: Client, taskId: string): Promise<{ providers: string[] }> {
    return call(async () => {
        const chat = (await chatRpc(client).getChat({ id: chatIdOfQueueTask(taskId), includeQueueProviders: true })).chat;
        return { providers: [...(chat?.queue?.providerChoices ?? [])] };
    });
}

/** Switches a waiting task to `provider` ("auto" or a provider id); answers the updated task row. */
export async function setQueuedProvider(client: Client, taskId: string, provider: string): Promise<QueueTaskResponse> {
    await call(() => chatRpc(client).updateChat({ chat: { id: chatIdOfQueueTask(taskId), queue: { provider } }, updateMask: { paths: ['queue.provider'] } }));
    return readQueueTask(client, taskId);
}
