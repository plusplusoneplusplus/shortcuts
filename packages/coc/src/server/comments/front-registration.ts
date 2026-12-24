/** What coc-server's CommentService tells and asks this server (`rust/server/src/services/comment_{service,actions}.rs`). */
import type { CommentResolutionRun, PreparedPageCommentSend } from '@plusplusoneplusplus/coc-native';
import { invokeOneShotAI } from '../core/one-shot-ai';
import type { FrontRegistration } from '../front-events';
import type { MultiRepoQueueRouter } from '../queue/multi-repo-queue-router';
import { notifyPageCommentsChanged, type PageCommentKindDeps, sendPageComments } from './page-comments';
import { startCommentResolution } from './resolve-chat';

export interface CommentFrontDeps {
    dataDir: string;
    queues: MultiRepoQueueRouter;
    sendMessage: PageCommentKindDeps['sendMessage'];
}

export function commentsFrontRegistration({ dataDir, queues, sendMessage }: CommentFrontDeps): FrontRegistration {
    return {
        events: {
            /** The front changed a chat's web page comments. */
            'page-comments-changed': {
                fields: ['workspaceId', 'processId'],
                handle: ({ workspaceId, processId }) => notifyPageCommentsChanged(dataDir, workspaceId, processId),
            },
        },
        queries: {
            /** Start the chat of "Resolve with AI" from `run`, JSON as the front prepared it: `{ taskId }`, or `{ error, status }`. */
            'comments-resolve-chat': async ({ workspaceId, rootPath, run }) => typeof workspaceId === 'string' && typeof run === 'string'
                ? startCommentResolution(queues, {
                    ...JSON.parse(run) as Omit<CommentResolutionRun, 'workspaceId' | 'rootPath'>, workspaceId, rootPath: typeof rootPath === 'string' ? rootPath : undefined,
                })
                : undefined,
            /** Send web page comments to their chat: `{}`, or `{ error, status }` when it refuses them. */
            'page-comments-send': async ({ workspaceId, processId, message }) => typeof workspaceId === 'string' && typeof processId === 'string'
                ? await sendPageComments(sendMessage, workspaceId, processId, message as Pick<PreparedPageCommentSend, 'content' | 'attachments'>) ?? {}
                : undefined,
            /** Ask the one-shot model: `{ response }`, or `{ error, status }`. */
            'comments-ask-ai': async ({ prompt }) => {
                if (typeof prompt !== 'string') {return undefined;}
                const answer = await invokeOneShotAI(prompt);
                return answer.success ? { response: answer.response } : { error: answer.error, status: answer.unavailable ? 503 : 502 };
            },
        },
    };
}
