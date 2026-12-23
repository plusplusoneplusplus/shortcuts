/**
 * The queries of `coc-server`'s SendMessage (`rust/server/src/services/chat_send.rs`):
 * it checks a message and prepares its files, this server delivers it, where
 * the chat's other senders and its running turn are.
 */
import { APIError } from '../errors';
import type { FrontRegistration } from '../front-events';
import type { QueueLink } from '../queue/queue-link';
import type { ChatMessageOps } from './chat-message-ops';
import type { FollowUpMessageInput } from './process-message-delivery-service';

export interface FrontChatMessageDeps {
    chatMessages: Pick<ChatMessageOps, 'messageSettings' | 'deliverPrepared'>;
    /** The queues when `coc-server` owns them. */
    queueLink: Pick<QueueLink, 'stored'> | undefined;
}

export function chatMessagesFrontRegistration({ chatMessages, queueLink }: FrontChatMessageDeps): FrontRegistration {
    return {
        queries: {
            /** The defaults of a message to a chat of `workspaceId`. */
            'message-settings': async ({ workspaceId }) => typeof workspaceId === 'string' ? chatMessages.messageSettings(workspaceId) : undefined,
            /** `message` is the JSON text of a {@link FollowUpMessageInput}. Answers once a task it queued is stored. */
            'message-deliver': async ({ chatId, workspaceId, message }) => {
                if (typeof chatId !== 'string' || typeof workspaceId !== 'string' || typeof message !== 'string') {return undefined;}
                try {
                    const delivery = await chatMessages.deliverPrepared(chatId, workspaceId, JSON.parse(message) as FollowUpMessageInput);
                    await queueLink?.stored();
                    return { delivery };
                } catch (error) {
                    if (error instanceof APIError) {return { refused: { status: error.statusCode, message: error.message, code: error.code } };}
                    throw error;
                }
            },
        },
    };
}
