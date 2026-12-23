/** What coc-server's CommentService tells this server (`rust/server/src/services/comment_service.rs`). */
import type { FrontRegistration } from '../front-events';
import { notifyPageCommentsChanged } from './page-comments';

export function pageCommentsFrontRegistration({ dataDir }: { dataDir: string }): FrontRegistration {
    return {
        events: {
            /** The front changed a chat's web page comments. */
            'page-comments-changed': {
                fields: ['workspaceId', 'processId'],
                handle: ({ workspaceId, processId }) => notifyPageCommentsChanged(dataDir, workspaceId, processId),
            },
        },
    };
}
