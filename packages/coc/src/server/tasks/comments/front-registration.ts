/**
 * What coc-server tells this server about the task file and diff comments it changes
 * (`rust/server/src/services/comment_service.rs`, `rust/server/src/agent_tools/resolved_comments.rs`).
 */
import type { DiffComment } from '@plusplusoneplusplus/coc-shared';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { FrontRegistration } from '../../front-events';
import type { ProcessWebSocketServer } from '../../streaming/websocket';
import { DiffCommentsManager } from './diff-comments-manager';

type DiffCommentChange = { action: 'added' | 'updated'; comment: DiffComment } | { action: 'deleted'; commentId: string };

export function diffCommentsFrontRegistration({ store, getWsServer }: {
    store: Pick<ProcessStore, 'getDatabase'>;
    getWsServer: () => Pick<ProcessWebSocketServer, 'broadcastProcessEvent' | 'broadcastFileEvent'> | undefined;
}): FrontRegistration {
    const broadcast = (workspaceId: string, storageKey: string, change: DiffCommentChange) =>
        getWsServer()?.broadcastProcessEvent({ type: 'diff-comment-updated', workspaceId, storageKey, ...change });
    return {
        events: {
            /** An agent dealt with a comment on a task file. */
            'file-comment-resolved': {
                fields: ['filePath', 'commentId'],
                handle: ({ filePath, commentId }) => getWsServer()?.broadcastFileEvent(filePath, { type: 'comment-resolved', filePath, commentId }),
            },
            /** The front changed a diff comment; `action` is `added`, `updated` or `deleted`. */
            'diff-comment-changed': {
                fields: ['workspaceId', 'storageKey', 'action', 'commentId'],
                async handle({ workspaceId, storageKey, action, commentId }) {
                    if (action === 'deleted') {
                        broadcast(workspaceId, storageKey, { action, commentId });
                        return;
                    }
                    const comments = await new DiffCommentsManager(store.getDatabase()).getComments(workspaceId, storageKey);
                    const comment = comments.find(c => c.id === commentId);
                    // One deleted meanwhile gets an event of its own.
                    if (!comment) {return;}
                    broadcast(workspaceId, storageKey, { action: action === 'added' ? 'added' : 'updated', comment });
                },
            },
        },
    };
}
