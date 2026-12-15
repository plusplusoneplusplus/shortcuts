/**
 * Note comments over the shared comment route (`kind=note`), shown in the
 * notes editor as threads: a thread is one comment, its first message is the
 * comment text and the rest are its replies.
 */

import type { NoteComment, TextAnchor } from '@plusplusoneplusplus/coc-shared/coc';
import { translateSpaCocClientError } from '../../api/cocClient';
import { getCocClientForWorkspace } from '../../repos/cloneRegistry';
import { commentsApi } from '../../api/comments';

/** Author recorded on replies written in the notes editor. */
export const NOTE_REPLY_AUTHOR = 'You';

export interface Comment {
    id: string;
    content: string;
    createdAt: string;
    updatedAt?: string;
}

export type CommentThreadStatus = 'open' | 'resolved';

export interface CommentThread {
    /** The comment id; also the id of the first message. */
    id: string;
    anchor: TextAnchor;
    status: CommentThreadStatus;
    comments: Comment[];
    createdAt: string;
    resolvedAt?: string;
}

/** A note comment as an editor thread. */
export function noteCommentToThread(c: NoteComment): CommentThread {
    return {
        id: c.id,
        anchor: c.anchor,
        status: c.status,
        createdAt: c.createdAt,
        ...(c.resolvedAt ? { resolvedAt: c.resolvedAt } : {}),
        comments: [
            { id: c.id, content: c.comment, createdAt: c.createdAt, ...(c.updatedAt !== c.createdAt ? { updatedAt: c.updatedAt } : {}) },
            ...(c.replies ?? []).map(r => ({ id: r.id, content: r.text, createdAt: r.createdAt, ...(r.updatedAt ? { updatedAt: r.updatedAt } : {}) })),
        ],
    };
}

async function withSpaErrors<T>(request: Promise<T>): Promise<T> {
    try {
        return await request;
    } catch (error) {
        translateSpaCocClientError(error);
    }
}

const comments = (wsId: string) => commentsApi(getCocClientForWorkspace(wsId));
const target = (notePath: string, root?: string) => ({ key: notePath, root });

export const noteCommentsApi = {
    async list(wsId: string, notePath: string, root?: string): Promise<CommentThread[]> {
        const list = await withSpaErrors(comments(wsId).list(wsId, 'note', target(notePath, root)));
        return list.map(noteCommentToThread);
    },

    async create(wsId: string, notePath: string, anchor: TextAnchor, comment: string, root?: string): Promise<CommentThread> {
        return noteCommentToThread(await withSpaErrors(comments(wsId).create(wsId, 'note', target(notePath, root), { anchor, comment })));
    },

    async setStatus(wsId: string, notePath: string, threadId: string, status: CommentThreadStatus, root?: string): Promise<void> {
        const resolvedAt = status === 'resolved' ? new Date().toISOString() : null;
        await withSpaErrors(comments(wsId).update(wsId, 'note', target(notePath, root), threadId, { status, resolvedAt }));
    },

    async updateAnchor(wsId: string, notePath: string, threadId: string, anchor: TextAnchor, root?: string): Promise<void> {
        await withSpaErrors(comments(wsId).update(wsId, 'note', target(notePath, root), threadId, { anchor, selectedText: anchor.quotedText }));
    },

    delete(wsId: string, notePath: string, threadId: string, root?: string): Promise<void> {
        return withSpaErrors(comments(wsId).delete(wsId, 'note', target(notePath, root), threadId));
    },

    async addReply(wsId: string, notePath: string, threadId: string, content: string, root?: string): Promise<Comment> {
        const reply = await withSpaErrors(comments(wsId).addReply(wsId, 'note', target(notePath, root), threadId, { text: content, author: NOTE_REPLY_AUTHOR }));
        return { id: reply.id, content: reply.text, createdAt: reply.createdAt };
    },

    /** Edit one message: the first message edits the comment itself, the others edit replies. */
    async editMessage(wsId: string, notePath: string, threadId: string, messageId: string, content: string, root?: string): Promise<void> {
        const t = target(notePath, root);
        if (messageId === threadId) await withSpaErrors(comments(wsId).update(wsId, 'note', t, threadId, { comment: content }));
        else await withSpaErrors(comments(wsId).updateReply(wsId, 'note', t, threadId, messageId, content));
    },

    /** Delete one reply. (Deleting the first message deletes the thread; see `useComments`.) */
    deleteReply(wsId: string, notePath: string, threadId: string, replyId: string, root?: string): Promise<void> {
        return withSpaErrors(comments(wsId).deleteReply(wsId, 'note', target(notePath, root), threadId, replyId));
    },

    /** Start Resolve with AI for every open comment on the note. */
    resolveWithAI(wsId: string, notePath: string, documentContent: string, userContext?: string, root?: string): Promise<{ taskId: string }> {
        return withSpaErrors(comments(wsId).resolve(wsId, 'note', target(notePath, root), { documentContent, ...(userContext ? { userContext } : {}) }));
    },
};
