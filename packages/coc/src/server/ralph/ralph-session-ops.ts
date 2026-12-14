/**
 * Every Ralph session read and action behind ChatService's Ralph RPCs
 * (GetRalphSession, ListRalphSessions, RunRalphAction). Each op throws a
 * RalphOpError carrying the status the old REST route sent.
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { MultiRepoQueueRouter } from '../queue/multi-repo-queue-router';
import type { ProcessWebSocketServer } from '../streaming/websocket';
import { createRalphSessionReadOps } from '../routes/ralph-session-ops';
import { createRalphContinueOps } from '../routes/ralph-continue-ops';
import { createRalphNewLoopOps } from '../routes/ralph-new-loop-ops';
import { createRalphResumeOps } from '../routes/ralph-resume-ops';
import { createRalphInputOps } from '../routes/ralph-input-ops';
import { createRalphSubmitOps } from '../routes/ralph-submit-ops';
import { createRalphMaxIterationsOps } from '../routes/ralph-max-iterations-ops';

export interface RalphSessionOpsContext {
    bridge: MultiRepoQueueRouter;
    store: ProcessStore;
    /** Repo-scoped data root (`~/.coc` or override). */
    dataDir: string;
    getWsServer?: () => ProcessWebSocketServer | undefined;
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
    };
}

export type RalphSessionOps = ReturnType<typeof createRalphSessionOps>;
