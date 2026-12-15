/**
 * Sending a chat message and retargeting a Notes chat: ChatService.SendMessage
 * and UpdateChat (mask `note`) on the server behind `client`. The composer's
 * fields travel whole as SendMessage `options`. Failures throw as the
 * CocApiError (status + code) callers already read.
 */

import type { JsonObject } from '@bufbuild/protobuf';
import { ChatService, errorCodeOf, httpStatusOf } from '@plusplusoneplusplus/coc-api';
import { CocApiError, type CocClient } from './coc-client';
import { createRpcClient } from './rpc';
import { chatTargetForClient } from './chatUpdates';

/** A send's body: `content` plus any composer fields. */
export interface SendMessageBody {
    content: string;
    [key: string]: unknown;
}

/** How a send was delivered ("steered" | "queued"), its turnIndex and steering details. */
export interface SendMessageDelivery {
    delivery?: 'steered' | 'queued';
    turnIndex?: number;
    [key: string]: unknown;
}

export interface ChatNoteTarget {
    notePath: string;
    noteTitle: string;
}

export interface ChatMessagesApi {
    /** `idempotencyKey`: a retry with the same key answers the first result instead of sending twice. */
    sendMessage(chatId: string, request: SendMessageBody, query?: { workspace?: string; idempotencyKey?: string }): Promise<SendMessageDelivery>;
    setChatNote(chatId: string, request: { notePath: string; noteTitle?: string }): Promise<ChatNoteTarget>;
}

function rethrow(error: unknown): never {
    const status = httpStatusOf(error);
    if (status !== undefined) {
        throw new CocApiError({ message: (error as { rawMessage?: string }).rawMessage || (error as Error).message, status, statusText: '', url: '', code: errorCodeOf(error) });
    }
    throw error;
}

const cache = new WeakMap<object, ChatMessagesApi>();

/** Send and note-retarget calls for chats on `client`'s server. */
export function chatMessages(client: Pick<CocClient, 'options'>): ChatMessagesApi {
    const cached = cache.get(client);
    if (cached) {return cached;}
    // Built on first use: some callers (and test doubles) have no options until then.
    let rpc: ReturnType<typeof createRpcClient<typeof ChatService>> | undefined;
    const chat = () => (rpc ??= createRpcClient(ChatService, chatTargetForClient(client)));
    const api: ChatMessagesApi = {
        async sendMessage(chatId, request, query) {
            const { content, ...rest } = request;
            try {
                const res = await chat().sendMessage({
                    chatId,
                    text: typeof content === 'string' ? content : '',
                    options: JSON.parse(JSON.stringify(rest)) as JsonObject,
                    workspaceId: query?.workspace ?? '',
                    deliveryOnly: true,
                    ...(query?.idempotencyKey ? { idempotencyKey: query.idempotencyKey } : {}),
                });
                return (res.delivery ?? {}) as SendMessageDelivery;
            } catch (error) {
                return rethrow(error);
            }
        },
        async setChatNote(chatId, request) {
            try {
                const res = await chat().updateChat({
                    chat: { id: chatId, note: { path: request.notePath, title: request.noteTitle ?? '' } },
                    updateMask: { paths: ['note'] },
                });
                return { notePath: res.chat?.note?.path ?? request.notePath, noteTitle: res.chat?.note?.title ?? request.noteTitle ?? '' };
            } catch (error) {
                return rethrow(error);
            }
        },
    };
    cache.set(client, api);
    return api;
}
