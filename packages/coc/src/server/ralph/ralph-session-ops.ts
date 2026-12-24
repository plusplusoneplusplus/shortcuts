/**
 * Every Ralph session read and action behind ChatService's Ralph RPCs
 * (AutomationService Get/List/Run/CreateAutomation `ralph`). Each op
 * throws a RalphOpError carrying the status the old REST route sent.
 */

import type { CreateTaskInput, ProcessStore } from '@plusplusoneplusplus/forge';
import type { MultiRepoQueueRouter } from '../queue/multi-repo-queue-router';
import type { ProcessWebSocketServer } from '../streaming/websocket';
import { createRalphSessionReadOps } from '../routes/ralph-session-ops';
import { createRalphContinueOps } from '../routes/ralph-continue-ops';
import { createRalphNewLoopOps } from '../routes/ralph-new-loop-ops';
import { createRalphResumeOps } from '../routes/ralph-resume-ops';
import { createRalphInputOps } from '../routes/ralph-input-ops';
import { createRalphSubmitOps } from '../routes/ralph-submit-ops';
import { createRalphMaxIterationsOps } from '../routes/ralph-max-iterations-ops';
import { createRalphLaunchOps } from '../routes/ralph-launch-ops';
import { createRalphStartOps } from '../routes/ralph-start-ops';
import { createRalphGrillingApprovalOps } from '../routes/ralph-grilling-approval-ops';
import { createRalphPromoteOps } from '../routes/ralph-promote-ops';

export interface RalphSessionOpsContext {
    bridge: MultiRepoQueueRouter;
    store: ProcessStore;
    /** Repo-scoped data root (`~/.coc` or override). */
    dataDir: string;
    getWsServer?: () => ProcessWebSocketServer | undefined;
    /** `ralph.enabled`: native interviews, approved Start and launches. */
    getRalphEnabled?: () => boolean;
    /** Whether the opt-in Git worktree execution feature flag is on. */
    getGitWorktreeExecutionEnabled?: () => boolean;
    /** Runs after a cross-target Start approval records its admitted execution. */
    onExecutionAdmitted?: (workspaceId: string, processId: string) => Promise<void>;
}

export function createRalphSessionOps(ctx: RalphSessionOpsContext) {
    return {
        ...createRalphSessionReadOps(ctx),
        ...createRalphContinueOps(ctx),
        ...createRalphNewLoopOps(ctx),
        ...createRalphResumeOps(ctx),
        ...createRalphInputOps(ctx),
        ...createRalphSubmitOps(ctx),
        ...createRalphMaxIterationsOps(ctx),
        ...createRalphLaunchOps(ctx),
        ...createRalphStartOps(ctx),
        ...createRalphGrillingApprovalOps(ctx),
        ...createRalphPromoteOps(ctx),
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
        /** coc-server recorded where an approved Start runs. */
        executionAdmitted: async (workspaceId: string, processId: string): Promise<void> => { await ctx.onExecutionAdmitted?.(workspaceId, processId); },
    };
}

export type RalphSessionOps = ReturnType<typeof createRalphSessionOps>;
