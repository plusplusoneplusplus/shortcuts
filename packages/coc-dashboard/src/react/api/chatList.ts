/**
 * Chat list layout over ProjectService: chat folders, filed and pinned chat
 * groups, pin order and read (seen) state, aimed at the same server (and
 * through the same fetch) as the clone-aware `CocClient` the caller holds.
 *
 * `chatListApi(client)` answers in the REST-era shapes (ISO times,
 * `"<type>:<groupId>"` keys), so hooks and their caches keep their shapes.
 */

import { ChatService, ProjectService, createChatListFacade, type ChatListStateFacade } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import { createRpcClient } from './rpc';

export type ChatListApi = ChatListStateFacade;

/** The RPC target behind a CocClient: its REST base and its fetch. */
function targetOf(client: Pick<CocClient, 'options'>): { apiBase: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> } {
    const { baseUrl, apiBasePath, fetch } = client.options ?? {};
    return { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch };
}

export function chatListApi(client: Pick<CocClient, 'options'>): ChatListApi {
    const target = targetOf(client);
    return createChatListFacade(createRpcClient(ProjectService, target), createRpcClient(ChatService, target));
}
