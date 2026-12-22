/** `reply_page_comment`: the agent answers a comment the user pinned to a web page in CoC's browser. */
import * as crypto from 'crypto';
import { defineTool, type Tool } from '../../agents';
import { MAX_PAGE_COMMENT_LENGTH, notifyPageCommentsChanged, PageCommentStore } from '../comments/page-comments';

export interface PageCommentToolDeps {
    dataDir: string;
    workspaceId: string;
    /** Only this chat's comments can be answered. */
    processId: string;
}

export interface ReplyPageCommentArgs {
    commentId: string;
    text: string;
    fixed?: boolean;
}

export function createReplyPageCommentTool({ dataDir, workspaceId, processId }: PageCommentToolDeps): Tool<any> {
    const store = new PageCommentStore(dataDir);
    return defineTool<ReplyPageCommentArgs>('reply_page_comment', {
        description:
            'Reply to a comment the user pinned to a web page in CoC\'s browser; the reply shows under the comment. '
            + 'Set fixed once the change it asked for is made. Only the user resolves comments.',
        parameters: {
            type: 'object',
            properties: {
                commentId: { type: 'string', description: 'Comment ID from the comments message.' },
                text: { type: 'string', description: 'Your reply, short.' },
                fixed: { type: 'boolean', description: 'The requested change is made.' },
            },
            required: ['commentId', 'text'],
        },
        handler: async args => {
            const text = args?.text?.trim();
            if (!args?.commentId || !text) return { success: false, error: 'commentId and text are required' };
            let found = false;
            store.update(workspaceId, processId, comments => {
                found = comments.some(c => c.id === args.commentId);
                if (!found) return null;
                const now = new Date().toISOString();
                const reply = { id: crypto.randomUUID(), author: 'AI', isAI: true, text: text.slice(0, MAX_PAGE_COMMENT_LENGTH), createdAt: now };
                return comments.map(c => c.id !== args.commentId ? c : {
                    ...c, replies: [...(c.replies ?? []), reply], updatedAt: now,
                    // A comment the user already resolved stays resolved.
                    ...(args.fixed && c.status !== 'resolved' ? { status: 'fixed' as const } : {}),
                });
            });
            if (!found) return { success: false, error: `No page comment ${args.commentId} in this chat` };
            notifyPageCommentsChanged(dataDir, workspaceId, processId);
            return { success: true, commentId: args.commentId, fixed: Boolean(args.fixed) };
        },
    });
}
