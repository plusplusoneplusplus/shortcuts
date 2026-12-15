/**
 * Chat actions that ChatService runs directly: fork a chat, drop a queued
 * message, and fire a pending usage-limit retry now.
 *
 * These used to be REST routes (`POST /api/processes/:id/fork`,
 * `DELETE /api/processes/:id/pending-messages/:msgId`,
 * `POST /api/processes/:id/usage-limit-retry/now`). ForkChat, DeleteMessage (queued id)
 * and RetryNow are now the only way in, so the rules live here.
 */

import * as crypto from 'crypto';
import type { AIProcess, ProcessStore } from '@plusplusoneplusplus/forge';
import { isQueueProcessId, toTaskId } from '@plusplusoneplusplus/forge';
import type { ProcessWebSocketServer } from '../streaming/websocket';
import { processOperationAdmission } from './process-operation-admission';
import { ChatUpdateError } from './chat-updates';

export type ChatActionStore = Pick<ProcessStore, 'getProcess' | 'removePendingMessage'> & Partial<Pick<ProcessStore, 'forkProcess'>>;

export interface ChatActions {
    /** Copy the whole chat (transcript and provider session) into a new chat in the same workspace; returns the copy. */
    fork(id: string): Promise<AIProcess>;
    /** Drop a message waiting in the chat's queue (buffered or already handed to the queue). */
    deleteQueued(id: string, messageId: string): Promise<void>;
    /** Fire the chat's pending usage-limit retry now; false when it has none. */
    retryUsageLimitNow(id: string): Promise<boolean>;
}

export interface ChatActionDeps {
    store: ChatActionStore;
    getWsServer?: () => ProcessWebSocketServer | undefined;
    /** Cancels the queue task a pending message was handed to, when it was. */
    cancelQueuedTask?: (taskId: string) => unknown;
    /** The usage-limit retry service; created after the routes, so read late. */
    getUsageLimitRetry?: () => { retryNow(processId: string): Promise<boolean> } | undefined;
}

export function createChatActions({ store, getWsServer, cancelQueuedTask, getUsageLimitRetry }: ChatActionDeps): ChatActions {
    async function find(id: string): Promise<AIProcess> {
        const process = await store.getProcess(id) ?? (isQueueProcessId(id) ? await store.getProcess(toTaskId(id)) : undefined);
        if (!process) {throw new ChatUpdateError(404, `chat ${id} not found`);}
        return process;
    }

    return {
        async fork(id) {
            const process = await find(id);
            if (!store.forkProcess) {throw new ChatUpdateError(400, 'forking chats is not supported by this store');}
            const forked = await store.forkProcess(process.id, crypto.randomUUID());
            const workspaceId = forked.metadata?.workspaceId as string | undefined;
            const ws = getWsServer?.();
            if (ws && workspaceId) {
                ws.broadcastProcessEvent({
                    type: 'process-added',
                    process: {
                        id: forked.id,
                        status: forked.status,
                        type: forked.type ?? 'chat',
                        promptPreview: forked.promptPreview,
                        startTime: forked.startTime.toISOString(),
                        endTime: forked.endTime?.toISOString(),
                        title: forked.title,
                        workspaceId,
                    },
                });
            }
            return forked;
        },

        async deleteQueued(id, messageId) {
            const process = await find(id);
            await processOperationAdmission.runExclusive(process.id, async () => {
                cancelQueuedTask?.(`pending-${process.id}-${messageId}`);
                await store.removePendingMessage(process.id, messageId);
            });
        },

        async retryUsageLimitNow(id) {
            const service = getUsageLimitRetry?.();
            if (!service) {return false;}
            return service.retryNow((await find(id)).id);
        },
    };
}
