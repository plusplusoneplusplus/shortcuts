/**
 * Per-chat settings and controls over ChatService, in the shapes the old
 * `/api/processes/:id` REST routes used: rename, metadata patches, delete,
 * stop, compaction, auto-compact, the Chat Pad and pending resumes. Lets the
 * dashboard move to RPC without changing its callers.
 */

import { Code, ConnectError, type Client } from '@connectrpc/connect';
import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import type { JsonObject, MessageInitShape } from '@bufbuild/protobuf';
import { ChatState, CompactState, type ChatSchema, type ChatService, type AutoCompact, type ChatPad as RpcChatPad, type Chat } from './gen/coc/v1/chat_pb';

export interface CompatChatPadRow { id: string; key: string; value: string; updatedAt: string; updatedBy: 'ai' | 'user' }
export interface CompatChatPad { rows: CompatChatPadRow[]; note: string; revision: number }

export type CompatAutoCompactOutcome = 'succeeded' | 'insufficient' | 'failed' | 'unsupported' | 'cancelled';

export interface CompatAutoCompactState {
    enabled: boolean;
    thresholdTokens: number;
    paused?: { reason: 'failures' | 'unsupported'; at: string };
    lastResult?: { outcome: CompatAutoCompactOutcome; at: string; error?: string };
}

export interface CompatCompactResult {
    state?: 'queued' | 'running' | 'completed';
    messagesRemoved?: number;
    tokensRemoved?: number;
}

/** A Chat Pad save that started from an old revision; `pad` is the pad as it is now. */
export class ChatPadConflictError extends Error {
    readonly status = 409;
    readonly code = 'revision-conflict';
    constructor(readonly pad: CompatChatPad) {
        super('Chat Pad has changed. Reload before saving.');
        this.name = 'ChatPadConflictError';
    }
}

const iso = (t: Timestamp | undefined) => (t ? timestampDate(t).toISOString() : '');
const EMPTY_PAD: CompatChatPad = { rows: [], note: '', revision: 0 };

export function padFromRpc(pad: RpcChatPad | undefined): CompatChatPad {
    if (!pad) {return { ...EMPTY_PAD };}
    return {
        rows: pad.rows.map(r => ({ id: r.id, key: r.key, value: r.value, updatedAt: iso(r.updatedAt), updatedBy: r.updatedBy === 'ai' ? 'ai' : 'user' })),
        note: pad.note,
        revision: Number(pad.revision),
    };
}

export function autoCompactFromRpc(auto: AutoCompact | undefined): CompatAutoCompactState {
    if (!auto) {return { enabled: false, thresholdTokens: 0 };}
    const at = iso(auto.lastAt);
    return {
        enabled: auto.enabled,
        thresholdTokens: Number(auto.thresholdTokens),
        ...(auto.pausedReason ? { paused: { reason: auto.pausedReason as 'failures' | 'unsupported', at } } : {}),
        ...(auto.lastOutcome ? { lastResult: { outcome: auto.lastOutcome as CompatAutoCompactOutcome, at, ...(auto.lastError ? { error: auto.lastError } : {}) } } : {}),
    };
}

const STATE_NAMES: Partial<Record<ChatState, string>> = {
    [ChatState.WORKING]: 'running', [ChatState.NEEDS_YOU]: 'running', [ChatState.REVIEW]: 'completed', [ChatState.FAILED]: 'failed', [ChatState.IDLE]: 'completed', [ChatState.DONE]: 'completed',
};

export function createChatSettingsFacade(rpc: Client<typeof ChatService>) {
    async function update(chat: MessageInitShape<typeof ChatSchema>, paths: string[], padRevision?: number): Promise<Chat> {
        const { chat: updated } = await rpc.updateChat({ chat, updateMask: { paths }, ...(padRevision !== undefined ? { padRevision: BigInt(padRevision) } : {}) });
        if (!updated) {throw new Error('the server did not return the chat');}
        return updated;
    }

    return {
        /** Rename; an empty or null title goes back to the generated one. */
        async update(id: string, updates: { customTitle?: string | null }): Promise<{ process: { id: string; customTitle?: string } }> {
            const chat = await update({ id, title: updates.customTitle ?? '' }, ['title']);
            return { process: { id: chat.id, customTitle: chat.title } };
        },

        /** Merge `set` into the chat's metadata and drop `unset` keys. */
        async patchMetadata(id: string, patch: { set?: Record<string, unknown>; unset?: string[] }): Promise<{ process: { id: string; metadata: JsonObject } }> {
            const metadata = { ...(patch.set ?? {}) } as JsonObject;
            for (const key of patch.unset ?? []) {metadata[key] = null;}
            const chat = await update({ id, metadata }, ['metadata']);
            return { process: { id: chat.id, metadata: chat.metadata ?? {} } };
        },

        async delete(id: string): Promise<void> {
            await rpc.deleteChat({ id });
        },

        /** `restoredMessages`: queued messages Stop dropped, for the composer. */
        async cancel(id: string): Promise<{ process: { id: string; status: string }; restoredMessages: string[] }> {
            const { chat, restoredMessages } = await rpc.stopChat({ id });
            return { process: { id, status: chat ? STATE_NAMES[chat.state] ?? 'cancelled' : 'cancelled' }, restoredMessages: [...(restoredMessages ?? [])] };
        },

        async compact(id: string, customInstructions?: string): Promise<CompatCompactResult> {
            const result = await rpc.compactChat({ chatId: id, instructions: customInstructions?.trim() ?? '' });
            if (result.state === CompactState.QUEUED) {return { state: 'queued' };}
            if (result.state === CompactState.RUNNING) {return { state: 'running' };}
            return { state: 'completed', messagesRemoved: result.messagesRemoved, tokensRemoved: Number(result.tokensRemoved) };
        },

        async cancelCompaction(id: string): Promise<{ cancelled: boolean }> {
            await rpc.compactChat({ chatId: id, cancel: true });
            return { cancelled: true };
        },

        async updateAutoCompact(id: string, settings: { enabled: boolean; thresholdTokens: number }): Promise<{ autoCompact: CompatAutoCompactState }> {
            const chat = await update({ id, autoCompact: { enabled: settings.enabled, thresholdTokens: BigInt(Math.trunc(settings.thresholdTokens)) } }, ['auto_compact']);
            return { autoCompact: autoCompactFromRpc(chat.autoCompact) };
        },

        async resumeAutoCompact(id: string): Promise<{ autoCompact: CompatAutoCompactState }> {
            const chat = await update({ id }, ['auto_compact.paused']);
            return { autoCompact: autoCompactFromRpc(chat.autoCompact) };
        },

        async cancelUsageLimitRetry(id: string): Promise<{ ok: true }> {
            await update({ id }, ['usage_limit']);
            return { ok: true };
        },

        async resumeAfterRestartNow(id: string): Promise<{ ok: true }> {
            await rpc.retryNow({ chatId: id });
            return { ok: true };
        },

        async cancelRestartResume(id: string): Promise<{ ok: true }> {
            await update({ id }, ['restart_resume']);
            return { ok: true };
        },

        async getPad(id: string): Promise<CompatChatPad> {
            const { chat } = await rpc.getChat({ id });
            return padFromRpc(chat?.pad);
        },

        /** Throws ChatPadConflictError with the current pad when `expectedRevision` is stale. */
        async updatePad(id: string, input: { rows: { id?: string; key: string; value: string }[]; note: string; expectedRevision: number }): Promise<CompatChatPad> {
            try {
                const chat = await update({ id, pad: { rows: input.rows.map(r => ({ id: r.id ?? '', key: r.key, value: r.value })), note: input.note } }, ['pad'], input.expectedRevision);
                return padFromRpc(chat.pad);
            } catch (error) {
                if (error instanceof ConnectError && error.code === Code.Aborted) {
                    const { chat } = await rpc.getChat({ id });
                    throw new ChatPadConflictError(padFromRpc(chat?.pad));
                }
                throw error;
            }
        },
    };
}

export type ChatSettingsFacade = ReturnType<typeof createChatSettingsFacade>;
