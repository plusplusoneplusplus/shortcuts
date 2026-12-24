/**
 * The queries of `coc-server`'s SendMessage (`rust/server/src/services/chat_send.rs`):
 * it checks a message and prepares its files, this server delivers it to a chat
 * whose turn runs here, and to any chat unless coc-server delivers messages. Those coc-server
 * sends itself (`chat_delivery.rs`) only come here to join a turn that runs here.
 */
import type { ChatRelaySource } from '@plusplusoneplusplus/forge';
import { APIError } from '../errors';
import type { FrontRegistration } from '../front-events';
import type { QueueLink } from '../queue/queue-link';
import type { ChatMessageOps } from './chat-message-ops';
import type { FollowUpMessageInput } from './process-message-delivery-service';

export interface FrontChatMessageDeps {
    chatMessages: Pick<ChatMessageOps, 'messageSettings' | 'steerOnce' | 'prepareWorkspace' | 'deliverPrepared'>;
    /** The queues when `coc-server` owns them. */
    queueLink: Pick<QueueLink, 'stored'> | undefined;
}

export function chatMessagesFrontRegistration({ chatMessages, queueLink }: FrontChatMessageDeps): FrontRegistration {
    return {
        queries: {
            /** The defaults of a message to a chat of `workspaceId`. */
            'message-settings': async ({ workspaceId }) => typeof workspaceId === 'string' ? chatMessages.messageSettings(workspaceId) : undefined,
            /** Before coc-server gives a chat a message: bring its sandbox back, or say why it can't get one. */
            'message-prepare': async ({ workspaceId }) => {
                try {
                    await chatMessages.prepareWorkspace(typeof workspaceId === 'string' ? workspaceId : undefined);
                    return {};
                } catch (error) {
                    const refused = error instanceof Error ? error.message : String(error);
                    return error instanceof APIError ? { refused, status: error.statusCode, code: error.code } : { refused };
                }
            },
            /**
             * Add a message that coc-server sends itself to the chat's running turn; whether the turn took it.
             * `relayFrom` is the chat that sent it.
             */
            'message-steer': async ({ chatId, workspaceId, receipt, content, relayFrom }) =>
                [chatId, workspaceId, receipt, content].every(part => typeof part === 'string' && part)
                    ? chatMessages.steerOnce(chatId as string, workspaceId as string, receipt as string, content as string, relayFrom as ChatRelaySource | undefined ?? undefined)
                    : undefined,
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
