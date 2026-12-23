/**
 * Web page comments: the `page` kind of CommentService. A comment is pinned to
 * an element or area of a page in CoC's browser and belongs to one chat, whose
 * process id is the target key. The store, request checks and the chat
 * message run in coc-native (`PageCommentStore`), here or in coc-server,
 * whichever owns the store; this file plugs them into CommentService and sends
 * to the chat.
 *
 * Resolve sends the open comments to the chat as one message and marks them
 * `sent`. The AI answers with `reply_page_comment`, which can mark a comment
 * `fixed`; only the user resolves one, and a user reply reopens it.
 */

import * as path from 'path';
import type { PageComment } from '@plusplusoneplusplus/coc-shared/coc';
import {
    isValidPageCommentProcessId,
    MAX_PAGE_COMMENT_LENGTH,
    PAGE_COMMENTS_DIR,
    PageCommentStore as NativePageCommentStore,
    parsePageCommentUpdate,
    type PreparedPageCommentSend,
} from '@plusplusoneplusplus/coc-native';
import { APIError } from '../errors';
import { CommentRequestError, type CommentKindHandler } from './comment-ops';

export { MAX_PAGE_COMMENT_LENGTH, PAGE_COMMENTS_DIR };

/** coc-native's page comment store, typed with coc's `PageComment`. */
export class PageCommentStore extends NativePageCommentStore<PageComment> {}

type ChangeListener = (wsId: string, processId: string) => void;
/** One listener per server data directory: agent tools have no other way to reach the server's change feed. */
const changeListeners = new Map<string, ChangeListener>();

export function setPageCommentListener(dataDir: string, listener: ChangeListener): void {
    changeListeners.set(path.resolve(dataDir), listener);
}

export function notifyPageCommentsChanged(dataDir: string, wsId: string, processId: string): void {
    changeListeners.get(path.resolve(dataDir))?.(wsId, processId);
}

/** The chat's normal follow-up path. */
type SendMessage = (processId: string, body: Record<string, unknown>, wsId: string) => Promise<unknown>;

export interface PageCommentKindDeps {
    dataDir: string;
    sendMessage: SendMessage;
}

/** Send prepared comments to their chat as one message; answers why the chat refused it. */
export async function sendPageComments(
    sendMessage: SendMessage, wsId: string, processId: string, { content, attachments }: Pick<PreparedPageCommentSend, 'content' | 'attachments'>,
): Promise<{ error: string; status: number } | undefined> {
    try {
        await sendMessage(processId, {
            content,
            deliveryMode: 'enqueue',
            ...(attachments.length ? { attachments, images: attachments.map(a => a.dataUrl) } : {}),
        }, wsId);
        return undefined;
    } catch (error) {
        if (error instanceof APIError) return { error: error.message, status: error.statusCode };
        throw error;
    }
}

export function createPageCommentKind({ dataDir, sendMessage }: PageCommentKindDeps): CommentKindHandler<PageComment> {
    const store = new PageCommentStore(dataDir);
    /** Chats with a send under way, so a double click never sends twice. */
    const sending = new Set<string>();

    return {
        kind: 'page',
        isValidKey: isValidPageCommentProcessId,

        async read({ wsId, key }) {
            return store.read(wsId, key);
        },

        async mutate({ wsId, key }, commentId, mutation) {
            return store.mutate(wsId, key, commentId, mutation);
        },

        // Only the text and the status can change; the anchor stays as captured.
        parseUpdate: parsePageCommentUpdate,

        async create(wsId, key, _query, body) {
            return store.create(wsId, key, body);
        },

        async detail({ wsId, key }, comment) {
            const image = await store.readImage(wsId, key, comment);
            return image ? { ...comment, image } : comment;
        },

        askAIPrompt() {
            throw new CommentRequestError(400, 'Page comments are sent to their chat');
        },

        async resolve(wsId, key, _query, body) {
            if (!key) return { error: 'Missing required query parameter: key' };
            const chat = `${wsId}/${key}`;
            if (sending.has(chat)) return { error: 'Comments are already being sent', status: 409 };
            sending.add(chat);
            try {
                const prepared = await store.prepareSend(wsId, key, body.commentIds);
                if ('error' in prepared) return prepared;
                const refused = await sendPageComments(sendMessage, wsId, key, prepared);
                if (refused) return refused;
                // One edited or answered while it was being sent stays open.
                await store.markSent(wsId, key, prepared.sent);
                notifyPageCommentsChanged(dataDir, wsId, key);
                return { taskId: key, totalCount: prepared.count };
            } finally {
                sending.delete(chat);
            }
        },

        onChange({ wsId, key }) {
            notifyPageCommentsChanged(dataDir, wsId, key);
        },
    };
}
