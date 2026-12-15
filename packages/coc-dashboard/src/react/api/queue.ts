/**
 * The queue page's reads and controls (list, stats, history, repos, pause,
 * resume, task delays, pause markers, PR gate, clear, reorder, freeze, admit,
 * force-fail, history delete) and one task's detail, images and resolved
 * prompt, enqueue, retry, summarize and cancel over ChatService's GetQueue /
 * UpdateQueue / GetChat / CreateChat / UpdateChat / StopChat / DeleteChat, aimed at the same server (and through
 * the same fetch) as the clone-aware `CocClient` the caller holds.
 *
 * `queueApi(client)` keeps the old `client.queue` method names and REST
 * answers so callers keep their result handling. Connect errors throw as
 * plain `Error`s with the server's message.
 */

import { ConnectError } from '@connectrpc/connect';
import { ChatService, createQueueFacade } from '@plusplusoneplusplus/coc-api';
import type {
    CocClient,
    EnqueueTaskRequest,
    EnqueueTaskResponse,
    QueueImagesResponse,
    QueueResolvedPromptResponse,
    QueueSummarizeRequest,
    QueueSummarizeResponse,
    QueueTaskResponse,
    QueueHistoryResponse,
    QueueListResponse,
    QueueMoveResponse,
    QueuePauseMarkerResponse,
    QueueReposResponse,
    QueueStatsResponse,
    QueueTaskDelayResponse,
    QueueTaskMutationResponse,
} from '@plusplusoneplusplus/coc-client';
import { targetOf } from './notesGit';
import { createRpcClient } from './rpc';

type Scope = string | { workspace?: string; repoId?: string };
type PauseOptions = { durationHours?: 1 | 2 | 3 | 4 | 8; until?: number | string };
type PauseScopeName = 'all' | 'autopilot';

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
        pause: (scope?: Scope, options?: PauseOptions) => call<QueueStatsResponse & { paused: boolean; pausedUntil?: number }>(() => q().pause(scope, options)),
        resume: (scope?: Scope) => call<QueueStatsResponse & { paused: boolean }>(() => q().resume(scope)),
        releaseRepoGate: (scope: Scope) => call<QueueStatsResponse & { released: boolean }>(() => q().releaseRepoGate(scope)),
        pauseAutopilot: (scope?: Scope, options?: PauseOptions) =>
            call<QueueStatsResponse & { isAutopilotPaused: boolean; autopilotPausedUntil?: number }>(() => q().pauseAutopilot(scope, options)),
        resumeAutopilot: (scope?: Scope) => call<QueueStatsResponse & { isAutopilotPaused: boolean }>(() => q().resumeAutopilot(scope)),
        setTaskDelay: (request: { scope: PauseScopeName; delayMinutes: number | null }, scope?: Scope) =>
            call<QueueTaskDelayResponse>(() => q().setTaskDelay(request, scope)),
        skipTaskDelay: (scopeName: PauseScopeName, scope?: Scope) => call<QueueStatsResponse & { scope: PauseScopeName }>(() => q().skipTaskDelay(scopeName, scope)),
        insertPauseMarker: (request: { afterIndex?: number; repoId?: string; durationHours?: 1 | 2 | 3 | 4 | 8; scope?: PauseScopeName } = {}) =>
            call<QueuePauseMarkerResponse>(() => q().insertPauseMarker(request)),
        removePauseMarker: (markerId: string) => call<{ removed: boolean; markerId: string }>(() => q().removePauseMarker(markerId)),
        clear: (scope?: Scope) => call<QueueStatsResponse & { cleared: number }>(() => q().clear(scope)),
        clearHistory: (scope?: Scope) => call<{ cleared: number | boolean }>(() => q().clearHistory(scope)),
        deleteHistoryEntry: (taskId: string) => call<{ deleted: boolean; taskId: string }>(() => q().deleteHistoryEntry(taskId)),
        forceFail: (taskId: string, error?: string) => call<QueueStatsResponse & { forceFailed: boolean }>(() => q().forceFail(taskId, error)),
        moveToTop: (taskId: string) => call<QueueMoveResponse>(() => q().moveToTop(taskId)),
        moveUp: (taskId: string) => call<QueueMoveResponse>(() => q().moveUp(taskId)),
        moveDown: (taskId: string) => call<QueueMoveResponse>(() => q().moveDown(taskId)),
        moveToPosition: (taskId: string, position: number) => call<QueueMoveResponse>(() => q().moveToPosition(taskId, position)),
        freeze: (taskId: string, options?: { durationHours?: 1 | 2 | 4 | 8 | 24 }) => call<QueueTaskMutationResponse>(() => q().freeze(taskId, options)),
        unfreeze: (taskId: string) => call<QueueTaskMutationResponse>(() => q().unfreeze(taskId)),
        admit: (taskId: string) => call<QueueTaskMutationResponse>(() => q().admit(taskId)),
        unadmit: (taskId: string) => call<QueueTaskMutationResponse>(() => q().unadmit(taskId)),
        enqueue: (request: EnqueueTaskRequest) => call<EnqueueTaskResponse>(() => q().enqueue(request)),
        getTask: (taskId: string) => call<QueueTaskResponse>(() => q().getTask(taskId)),
        images: (taskId: string) => call<QueueImagesResponse>(() => q().images(taskId)),
        resolvedPrompt: (taskId: string) => call<QueueResolvedPromptResponse>(() => q().resolvedPrompt(taskId)),
        retry: (taskId: string, options?: { provider?: string }) => call<EnqueueTaskResponse>(() => q().retry(taskId, options)),
        summarize: (request: QueueSummarizeRequest) => call<QueueSummarizeResponse>(() => q().summarize(request)),
        cancel: (taskId: string, options?: { reason?: string }) => call<{ cancelled: boolean }>(() => q().cancel(taskId, options)),
        providerChoices: (taskId: string) => call<{ providers: string[] }>(() => q().providerChoices(taskId)),
        setProvider: (taskId: string, provider: string) => call<QueueTaskResponse>(() => q().setProvider(taskId, provider)),
    };
}

export type QueueApi = ReturnType<typeof queueApi>;
