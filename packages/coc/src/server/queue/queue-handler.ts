/**
 * Builds the queue ops (reads, controls, enqueue, retry, summarize and a queued
 * chat's provider) that ChatService serves; the queue has no REST routes left.
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { StoredEffortTiersMap } from '../../agents';
import type { Route } from '../types';
import type { MultiRepoQueueRouter } from './multi-repo-queue-router';
import { applyGlobalQueueState, type QueueGlobalState } from '../routes/queue-shared';
import { createQueueEnqueueOps } from '../routes/queue-enqueue';
import { createQueueProviderOps } from '../routes/queue-provider';
import { createFrontQueue } from './front-queue';
import { createQueueOps, type QueueOps } from './queue-ops';
import type { ChatProvider } from '../tasks/task-types';
import type { AutoProviderResolutionResult } from '@plusplusoneplusplus/coc-shared/coc';
import type { ResolveDefaultProviderOptions } from '../routes/queue-shared';

export { buildContextPrompt, buildSummarizePrompt, serializeConversationForSummary } from '../routes/queue-shared';
export type { SummarizeConversation } from '../routes/queue-shared';

export function registerQueueRoutes(
    routes: Route[],
    bridge: MultiRepoQueueRouter,
    store?: ProcessStore,
    globalWorkspaceRootPath?: string,
    options: {
        getDefaultProvider?: () => ChatProvider;
        resolveDefaultProvider?: (options?: ResolveDefaultProviderOptions) => Promise<AutoProviderResolutionResult>;
        isAutoProviderRoutingActive?: () => boolean;
        getEffortTiersForProvider?: (provider: ChatProvider) => StoredEffortTiersMap | undefined;
        dataDir?: string;
        browserControlEnabled?: () => boolean;
        validateProvider?: (provider: ChatProvider) => Promise<void>;
        botManagedConversationsEnabled?: () => boolean;
        /**
         * Shared global queue state. When supplied (by the route layer), the HTTP
         * enqueue path and any in-process enqueue capability (e.g. the
         * `send_message` tool) observe the same global pause flags. When
         * omitted, a fresh state is created (default for tests / standalone use).
         */
        state?: QueueGlobalState;
    } = {},
): QueueOps {
    const state: QueueGlobalState = options.state ?? {
        globalPaused: false,
        globalPausedUntil: undefined,
        globalAutopilotPaused: false,
        globalAutopilotPausedUntil: undefined,
        resumeInProgress: new Set(),
    };
    // Whoever makes a queue, such as the first task of a new worktree.
    bridge.onQueueCreated = manager => applyGlobalQueueState(manager, state);
    const ctx = {
        bridge,
        store,
        dataDir: options.dataDir,
        browserControlEnabled: options.browserControlEnabled,
        globalWorkspaceRootPath,
        state,
        getDefaultProvider: options.getDefaultProvider,
        resolveDefaultProvider: options.resolveDefaultProvider,
        isAutoProviderRoutingActive: options.isAutoProviderRoutingActive,
        getEffortTiersForProvider: options.getEffortTiersForProvider,
        validateProvider: options.validateProvider,
        botManagedConversationsEnabled: options.botManagedConversationsEnabled,
    };
    const enqueueOps = createQueueEnqueueOps(ctx);
    const ops = createQueueOps(ctx);
    return Object.assign(ops, enqueueOps, createQueueProviderOps(ctx), { front: createFrontQueue(ctx, { cancel: ops.cancel, add: enqueueOps.add }) });
}
