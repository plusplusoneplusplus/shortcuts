/**
 * Web page comments, pinned to an element or area of a page in CoC's browser.
 * They belong to one chat, whose process id is their key. coc-server stores
 * and answers them; this file tells the open pages about a change and sends
 * comments to their chat. The AI answers with `reply_page_comment`, which can
 * mark a comment `fixed`; only the user resolves one.
 */

import * as path from 'path';
import type { PageCommentMessage } from '@plusplusoneplusplus/coc-native';
import { APIError } from '../errors';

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
export type SendPageCommentMessage = (processId: string, body: Record<string, unknown>, wsId: string) => Promise<unknown>;

/** Send prepared comments to their chat as one message; answers why the chat refused it. */
export async function sendPageComments(
    sendMessage: SendPageCommentMessage, wsId: string, processId: string, { content, attachments }: PageCommentMessage,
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
