/**
 * A repo's chat list (finished chats page by page, pinned chats) and chat
 * deletes over `ChatService.ListChats` (repo_id + include_detail) and
 * `DeleteChat`, aimed at the same server (and through the same fetch) as the
 * clone-aware `CocClient` the caller holds.
 *
 * `repoChatList(client)` keeps the old `client.workspaces` method names and
 * answers (`ProcessHistoryResponse`, `WorkspacePinnedResponse`) so the chat
 * list keeps its row handling. Connect errors throw as plain `Error`s with the
 * server's message.
 */

import { ConnectError } from '@connectrpc/connect';
import { ChatService, createRepoChatListFacade } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { ProcessHistoryResponse, WorkspaceHistoryQuery, WorkspacePinnedResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { targetOf } from './notesGit';
import { createRpcClient } from './rpc';

async function call<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        if (error instanceof ConnectError) {throw new Error(error.rawMessage || error.message);}
        throw error;
    }
}

export function repoChatList(client: CocClient) {
    let facade: ReturnType<typeof createRepoChatListFacade> | undefined;
    const list = () => (facade ??= createRepoChatListFacade(createRpcClient(ChatService, targetOf(client))));
    return {
        history: (workspaceId: string, query?: WorkspaceHistoryQuery, options?: { signal?: AbortSignal; priority?: string }): Promise<ProcessHistoryResponse> =>
            call(() => list().history(workspaceId, query, options?.signal ? { signal: options.signal } : undefined) as Promise<ProcessHistoryResponse>),
        pinned: (workspaceId: string): Promise<WorkspacePinnedResponse> => call(() => list().pinned(workspaceId) as Promise<WorkspacePinnedResponse>),
        deleteHistory: (workspaceId: string, processId: string): Promise<void> => call(() => list().deleteHistory(workspaceId, processId)),
        deleteHistoryBulk: (workspaceId: string, processIds: string[]) => call(() => list().deleteHistoryBulk(workspaceId, processIds)),
    };
}
