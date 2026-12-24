/** Starting the chat of "Resolve with AI", for this server's comment kinds and coc-server's (`front-registration.ts`). */
import { type CommentErrorResult, type CommentResolutionRun, enqueueCommentResolution } from '@plusplusoneplusplus/coc-native';
import type { MultiRepoQueueRouter } from '../queue/multi-repo-queue-router';

/** Queue the chat; without a workspace folder it runs in this server's. */
export function startCommentResolution(
    queues: MultiRepoQueueRouter,
    run: Omit<CommentResolutionRun, 'rootPath'> & { rootPath?: string },
): { taskId: string } | CommentErrorResult {
    try {
        return { taskId: enqueueCommentResolution(queues, { ...run, rootPath: run.rootPath || process.cwd() }) };
    } catch {
        return { error: 'Queue unavailable: unable to enqueue resolve task', status: 503 };
    }
}
