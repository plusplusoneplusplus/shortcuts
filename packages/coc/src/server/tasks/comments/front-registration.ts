/** What coc-server's CommentService tells this server about diff comments (`rust/server/src/services/comment_service.rs`). */
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { FrontRegistration } from '../../front-events';
import type { ProcessWebSocketServer } from '../../streaming/websocket';
import { broadcastDiffCommentChange, DiffCommentsManager } from './diff-comments-handler';

export function diffCommentsFrontRegistration({ store, getWsServer }: {
    store: Pick<ProcessStore, 'getDatabase'>;
    getWsServer: () => Pick<ProcessWebSocketServer, 'broadcastProcessEvent'> | undefined;
}): FrontRegistration {
    return {
        events: {
            /** The front changed a diff comment; `action` is `added`, `updated` or `deleted`. */
            'diff-comment-changed': {
                fields: ['workspaceId', 'storageKey', 'action', 'commentId'],
                async handle({ workspaceId, storageKey, action, commentId }) {
                    if (action === 'deleted') {
                        broadcastDiffCommentChange(getWsServer(), workspaceId, storageKey, { action, commentId });
                        return;
                    }
                    const comments = await new DiffCommentsManager(store.getDatabase()).getComments(workspaceId, storageKey);
                    const comment = comments.find(c => c.id === commentId);
                    // One deleted meanwhile gets an event of its own.
                    if (!comment) {return;}
                    broadcastDiffCommentChange(getWsServer(), workspaceId, storageKey, { action: action === 'added' ? 'added' : 'updated', comment });
                },
            },
        },
    };
}
