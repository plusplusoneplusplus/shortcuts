/**
 * Sending a chat message and retargeting a Notes chat over ChatService, in the
 * shapes the old REST routes used (`POST /api/processes/:id/message` and
 * `POST /api/processes/:id/note`). The composer's REST body travels whole as
 * SendMessage `options`, so every field it sends keeps working.
 */

import { Code, ConnectError, type Client } from '@connectrpc/connect';
import type { JsonObject } from '@bufbuild/protobuf';
import type { ChatService } from './gen/coc/v1/chat_pb';
import { TURN_ACTION_ERROR_CODE_HEADER } from './turn-actions-compat';

/** Response header the server puts the REST-era HTTP status in (e.g. 410 for an ended session). */
export const HTTP_STATUS_HEADER = 'coc-http-status';

/** A failed send or retarget, with the HTTP status and error code the REST route answered. */
export class ChatMessageError extends Error {
    constructor(message: string, readonly status: number, readonly code?: string) {
        super(message);
        this.name = 'ChatMessageError';
    }
}

const HTTP_OF: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400, [Code.NotFound]: 404, [Code.FailedPrecondition]: 409, [Code.Aborted]: 409,
    [Code.PermissionDenied]: 403, [Code.Unimplemented]: 501, [Code.Unavailable]: 503,
};

/** Connect errors as ChatMessageError, so callers keep reading `status` and `code`. */
export function chatMessageError(error: unknown): unknown {
    if (!(error instanceof ConnectError)) {return error;}
    const status = Number(error.metadata.get(HTTP_STATUS_HEADER)) || HTTP_OF[error.code] || 500;
    const code = error.metadata.get(TURN_ACTION_ERROR_CODE_HEADER) ?? undefined;
    return new ChatMessageError(error.rawMessage || error.message, status, code);
}

/** The old message route's body: `content` plus any composer fields. */
export interface CompatSendMessageRequest {
    content: string;
    [key: string]: unknown;
}

/** The old message route's answer: delivery ("steered" | "queued"), turnIndex and steering details. */
export interface CompatSendMessageResponse {
    delivery?: 'steered' | 'queued';
    turnIndex?: number;
    [key: string]: unknown;
}

export interface CompatChatNote {
    notePath: string;
    noteTitle: string;
}

export function createChatMessagesFacade(rpc: Client<typeof ChatService>) {
    return {
        /** `idempotencyKey`: a retry with the same key answers the first result instead of sending twice. */
        async sendMessage(chatId: string, request: CompatSendMessageRequest, query?: { workspace?: string; idempotencyKey?: string }): Promise<CompatSendMessageResponse> {
            const { content, ...rest } = request;
            try {
                const res = await rpc.sendMessage({
                    chatId,
                    text: typeof content === 'string' ? content : '',
                    options: JSON.parse(JSON.stringify(rest)) as JsonObject,
                    workspaceId: query?.workspace ?? '',
                    deliveryOnly: true,
                    ...(query?.idempotencyKey ? { idempotencyKey: query.idempotencyKey } : {}),
                });
                return (res.delivery ?? {}) as CompatSendMessageResponse;
            } catch (error) {
                throw chatMessageError(error);
            }
        },

        async setChatNote(chatId: string, request: { notePath: string; noteTitle?: string }): Promise<CompatChatNote> {
            try {
                const res = await rpc.updateChat({
                    chat: { id: chatId, note: { path: request.notePath, title: request.noteTitle ?? '' } },
                    updateMask: { paths: ['note'] },
                });
                return { notePath: res.chat?.note?.path ?? request.notePath, noteTitle: res.chat?.note?.title ?? request.noteTitle ?? '' };
            } catch (error) {
                throw chatMessageError(error);
            }
        },
    };
}

export type ChatMessagesFacade = ReturnType<typeof createChatMessagesFacade>;
