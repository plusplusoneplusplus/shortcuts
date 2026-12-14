/**
 * Per-message chat actions over ChatService, in the shapes the old REST routes
 * used: pin and archive a turn (UpdateMessage), rewind to a user turn
 * (DeleteMessage) and answer an ask-user question batch (AnswerQuestion with
 * batch_id). Lets the dashboard move to RPC without changing its callers.
 */

import { Code, ConnectError, type Client } from '@connectrpc/connect';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import type { MessageInitShape } from '@bufbuild/protobuf';
import type { AnswerSchema, ChatService } from './gen/coc/v1/chat_pb';

/** Response header the server puts the REST-era error code in (e.g. CONVERSATION_NOT_IDLE). */
export const TURN_ACTION_ERROR_CODE_HEADER = 'coc-error-code';

/** A failed turn action, with the HTTP status and error code the REST route answered. */
export class TurnActionError extends Error {
    constructor(message: string, readonly status: number, readonly code?: string) {
        super(message);
        this.name = 'TurnActionError';
    }
}

const HTTP_OF: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400, [Code.NotFound]: 404, [Code.FailedPrecondition]: 409, [Code.Aborted]: 409, [Code.Unimplemented]: 501,
};

/** Connect errors as TurnActionError, so callers keep reading `status` and `code`. */
export function turnActionError(error: unknown): unknown {
    if (!(error instanceof ConnectError)) {return error;}
    const code = error.metadata.get(TURN_ACTION_ERROR_CODE_HEADER) ?? undefined;
    return new TurnActionError(error.rawMessage || error.message, HTTP_OF[error.code] ?? 500, code);
}

export interface CompatAskUserAnswer {
    questionId: string;
    answer?: string | string[] | boolean;
    skipped?: boolean;
    deferred?: boolean;
    reason?: 'needs-context' | 'unavailable';
    note?: string;
    receipt?: { ok: true; count: number } | { ok: false; reason: 'invalid-input' | 'import-failed' };
}

function answerToRpc(a: CompatAskUserAnswer): MessageInitShape<typeof AnswerSchema> {
    const value = a.answer;
    return {
        questionId: a.questionId,
        ...(typeof value === 'boolean' ? { yes: value } : {}),
        ...(Array.isArray(value) ? { options: value } : {}),
        ...(typeof value === 'string' ? { text: value } : {}),
        skipped: a.skipped === true,
        deferred: a.deferred === true,
        reason: a.reason ?? '',
        note: a.note ?? '',
        ...(a.receipt ? { receipt: a.receipt.ok ? { ok: true, count: a.receipt.count } : { ok: false, reason: a.receipt.reason } } : {}),
    };
}

export function createTurnActionsFacade(rpc: Client<typeof ChatService>) {
    async function run<T>(call: () => Promise<T>): Promise<T> {
        try {
            return await call();
        } catch (error) {
            throw turnActionError(error);
        }
    }

    return {
        async pinTurn(processId: string, turnIndex: number, pinned: boolean): Promise<{ id: string; turnIndex: number; pinnedAt: string | null; archived?: boolean }> {
            const { message } = await run(() => rpc.updateMessage({ message: { id: `t${turnIndex}`, chatId: processId, pinned }, updateMask: { paths: ['pinned'] } }));
            const pinnedAt = message?.pinnedAt ? timestampDate(message.pinnedAt).toISOString() : null;
            return { id: processId, turnIndex, pinnedAt, ...(pinned ? { archived: message?.archived ?? false } : {}) };
        },

        async archiveTurn(processId: string, turnIndex: number, archived: boolean): Promise<{ id: string; turnIndex: number; archived: boolean }> {
            const { message } = await run(() => rpc.updateMessage({ message: { id: `t${turnIndex}`, chatId: processId, archived }, updateMask: { paths: ['archived'] } }));
            return { id: processId, turnIndex, archived: message?.archived ?? archived };
        },

        /** Rewinds to a user turn; answers its text and images for the composer. */
        async rewindTurn(processId: string, turnIndex: number): Promise<{ restored: { content: string; images?: string[] }; turnsRemoved: number }> {
            const result = await run(() => rpc.deleteMessage({ chatId: processId, messageId: `t${turnIndex}` }));
            return {
                restored: { content: result.text, ...(result.images.length > 0 ? { images: result.images } : {}) },
                turnsRemoved: result.messagesRemoved,
            };
        },

        /** Answers (or skips, or defers) an ask-user batch. A batch nothing waits on any more fails with status 404. */
        async askUserResponse(processId: string, request: { batchId: string; answers: CompatAskUserAnswer[] }): Promise<{ ok: boolean }> {
            await run(() => rpc.answerQuestion({ chatId: processId, batchId: request.batchId, answers: request.answers.map(answerToRpc) }));
            return { ok: true };
        },
    };
}

export type TurnActionsFacade = ReturnType<typeof createTurnActionsFacade>;
