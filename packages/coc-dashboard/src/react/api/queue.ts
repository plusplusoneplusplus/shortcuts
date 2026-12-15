/**
 * The queue page's reads (list, stats, history, repos) and one task's
 * detail, images and resolved prompt, enqueue, retry, summarize and provider
 * switch over ChatService's GetQueue / GetChat / CreateChat / UpdateChat,
 * aimed at the same server (and through the same fetch) as the clone-aware
 * `CocClient` the caller holds. Queue controls are in queue/queueControls.ts.
 *
 * `queueApi(client)` keeps the old `client.queue` method names and REST
 * answers so callers keep their result handling. Connect errors throw as
 * plain `Error`s with the server's message.
 */

import { ConnectError } from '@connectrpc/connect';
import { ChatService, createQueueFacade } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from './coc-client';
import type { EnqueueTaskRequest, EnqueueTaskResponse, QueueImagesResponse, QueueResolvedPromptResponse, QueueSummarizeRequest, QueueSummarizeResponse, QueueTaskResponse, QueueHistoryResponse, QueueListResponse, QueueReposResponse, QueueStatsResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { targetOf } from './notesGit';
import { createRpcClient } from './rpc';

async function call<T>(work: () => Promise<unknown>): Promise<T> {
    try {
        return await work() as T;
    } catch (error) {
        if (error instanceof ConnectError) {throw new Error(error.rawMessage || error.message);}
        throw error;
    }
}

export function queueApi(client: CocClient) {
    let facade: ReturnType<typeof createQueueFacade> | undefined;
    // Built on first use: callers create the api during render.
    const q = () => (facade ??= createQueueFacade(createRpcClient(ChatService, targetOf(client))));
    return {
        list: (query?: { workspace?: string; repoId?: string; type?: string }) => call<QueueListResponse>(() => q().list(query)),
        stats: (query?: { workspace?: string; repoId?: string }) => call<QueueStatsResponse>(() => q().stats(query)),
        history: (query?: { workspace?: string; repoId?: string; type?: string; limit?: number; status?: string | string[] }) =>
            call<QueueHistoryResponse>(() => q().history(query)),
        repos: () => call<QueueReposResponse>(() => q().repos()),
        enqueue: (request: EnqueueTaskRequest) => call<EnqueueTaskResponse>(() => q().enqueue(request)),
        getTask: (taskId: string) => call<QueueTaskResponse>(() => q().getTask(taskId)),
        images: (taskId: string) => call<QueueImagesResponse>(() => q().images(taskId)),
        resolvedPrompt: (taskId: string) => call<QueueResolvedPromptResponse>(() => q().resolvedPrompt(taskId)),
        retry: (taskId: string, options?: { provider?: string }) => call<EnqueueTaskResponse>(() => q().retry(taskId, options)),
        summarize: (request: QueueSummarizeRequest) => call<QueueSummarizeResponse>(() => q().summarize(request)),
        providerChoices: (taskId: string) => call<{ providers: string[] }>(() => q().providerChoices(taskId)),
        setProvider: (taskId: string, provider: string) => call<QueueTaskResponse>(() => q().setProvider(taskId, provider)),
    };
}

export type QueueApi = ReturnType<typeof queueApi>;
