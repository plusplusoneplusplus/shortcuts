/**
 * What coc-server's Ralph sessions need of this server's queue and pages
 * (`front-ralph.ts`): the sessions themselves are read and changed there.
 */

import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import type { CreateTaskInput } from '@plusplusoneplusplus/forge';
import type { MultiRepoQueueRouter } from '../queue/multi-repo-queue-router';
import { getErrorMessage } from '../shared/fs-utils';
import type { ProcessWebSocketServer } from '../streaming/websocket';

export interface RalphSessionOpsContext {
    bridge: MultiRepoQueueRouter;
    getWsServer?: () => ProcessWebSocketServer | undefined;
    /** `ralph.enabled`: native interviews and approved Start. */
    getRalphEnabled?: () => boolean;
    /** Runs after a cross-target Start approval records its admitted execution. */
    onExecutionAdmitted?: (workspaceId: string, processId: string) => Promise<void>;
}

export function createRalphSessionOps(ctx: RalphSessionOpsContext) {
    const attempt = (what: string, publish: () => void) => {
        try {
            publish();
        } catch (error) {
            getLogger().debug(LogCategory.AI, `[Ralph] Failed to ${what}: ${getErrorMessage(error)}`);
        }
    };
    return {
        /** Whether native interviews and approved Start are available here. */
        capabilities: () => {
            const enabled = ctx.getRalphEnabled?.() === true;
            return { grilling: enabled, version: 1, approvedStart: enabled };
        },
        /** Queues a task of a session that coc-server built. */
        enqueueTask: (task: CreateTaskInput): Promise<string> => ctx.bridge.enqueue(task),
        /** Tells the pages that coc-server changed a session; it has grouped its chats already. */
        publishChanged: (changed: { workspaceId: string; sessionId: string }): void => {
            ctx.getWsServer?.()?.broadcastProcessEvent({ type: 'ralph-session-changed', ...changed });
        },
        /** Tells the pages that a session waits for the user's answers. */
        publishAwaitingInput: (asking: { workspaceId: string; sessionId: string; processId: string; iteration: number }): void => {
            ctx.getWsServer?.()?.broadcastProcessEvent({ type: 'ralph-session-awaiting-input', ...asking });
        },
        /** Tell the pages and whatever waits for this session that it ended. */
        publishEnded: (ended: { workspaceId: string; sessionId: string; processId: string; totalIterations: number; reason: string }): void => {
            attempt('publish ralphSessionComplete', () => ctx.bridge.publishRalphSessionComplete({ type: 'ralphSessionComplete', ...ended }));
            attempt('broadcast ralph-session-complete', () => ctx.getWsServer?.()?.broadcastProcessEvent({ type: 'ralph-session-complete', ...ended }));
        },
        /** coc-server recorded where an approved Start runs. */
        executionAdmitted: async (workspaceId: string, processId: string): Promise<void> => { await ctx.onExecutionAdmitted?.(workspaceId, processId); },
    };
}

export type RalphSessionOps = ReturnType<typeof createRalphSessionOps>;
