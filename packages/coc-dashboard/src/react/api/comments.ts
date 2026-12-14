/**
 * Comments of every kind over CommentService, aimed at the same server (and
 * through the same fetch) as the clone-aware `CocClient` the caller holds.
 *
 * `commentsApi(client)` keeps the answers of `client.comments` (REST-shaped
 * comments with their raw ids), so components and their caches keep their
 * shapes.
 */

import { CommentService, createCommentsFacade } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import { createRpcClient } from './rpc';

export type CommentsApi = CocClient['comments'];

/** The RPC target behind a CocClient: its REST base and its fetch. */
function targetOf(client: Pick<CocClient, 'options'>): { apiBase: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> } {
    const { baseUrl, apiBasePath, fetch } = client.options;
    return { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch };
}

export function commentsApi(client: Pick<CocClient, 'options'>): CommentsApi {
    return createCommentsFacade(createRpcClient(CommentService, targetOf(client))) as unknown as CommentsApi;
}
