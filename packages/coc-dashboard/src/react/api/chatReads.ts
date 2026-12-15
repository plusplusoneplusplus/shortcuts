/**
 * Chat reads (one chat with its history, older turns, process lists, the
 * summaries index, full-text search) over ChatService, aimed at the same
 * server (and through the same fetch) as the clone-aware `CocClient` the
 * caller holds.
 *
 * `chatReads(client)` keeps the old `client.processes` read method names and
 * answers (`ProcessDetailResponse`, `ConversationTurnsPage`, ...) so callers
 * keep their result handling. Connect errors throw as plain `Error`s with the
 * server's message; a missing chat has `status: 404`.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { ChatService, createChatReadsFacade } from '@plusplusoneplusplus/coc-api';
import type { CocClient, CocRequestOptions } from '@plusplusoneplusplus/coc-client';
import type { ConversationTurnsPage, PinnedTurnsResponse, ProcessDetailResponse, ProcessGetOptions, ProcessListQuery, ProcessListResponse, ProcessSearchQuery, ProcessSearchResponse, ProcessSummariesResponse, ProcessTurnsQuery } from '@plusplusoneplusplus/coc-shared/coc';
import { targetOf } from './notesGit';
import { createRpcClient } from './rpc';

type CallOptions = Pick<CocRequestOptions, 'signal' | 'priority'>;

async function call<T>(work: () => Promise<unknown>): Promise<T> {
    try {
        return await work() as T;
    } catch (error) {
        if (error instanceof ConnectError) {
            throw Object.assign(new Error(error.rawMessage || error.message), error.code === Code.NotFound ? { status: 404 } : {});
        }
        throw error;
    }
}

export function chatReads(client: CocClient) {
    const reads = createChatReadsFacade(createRpcClient(ChatService, targetOf(client)));
    return {
        get: (id: string, query?: ProcessGetOptions & { preview?: boolean }, options?: CallOptions): Promise<ProcessDetailResponse> =>
            call(() => reads.get(id, query ?? {}, { signal: options?.signal })),
        listTurns: (id: string, query?: ProcessTurnsQuery, options?: CallOptions): Promise<ConversationTurnsPage> =>
            call(() => reads.listTurns(id, query ?? {}, { signal: options?.signal })),
        pinnedTurns: (id: string, query?: { workspace?: string }, options?: Pick<CocRequestOptions, 'signal'>): Promise<PinnedTurnsResponse> =>
            call(() => reads.pinnedTurns(id, query ?? {}, { signal: options?.signal })),
        list: (query?: ProcessListQuery): Promise<ProcessListResponse> =>
            call(() => reads.list({ ...query, status: query?.status as string | string[] | undefined })),
        summaries: (query?: ProcessListQuery, options?: Pick<CocRequestOptions, 'signal'>): Promise<ProcessSummariesResponse> =>
            call(() => reads.summaries({ ...query, status: query?.status as string | string[] | undefined }, { signal: options?.signal })),
        search: (query: ProcessSearchQuery, options?: Pick<CocRequestOptions, 'signal'>): Promise<ProcessSearchResponse> =>
            call(() => reads.search({ ...query, status: query.status as string | string[] | undefined }, { signal: options?.signal })),
    };
}

export type ChatReads = ReturnType<typeof chatReads>;
