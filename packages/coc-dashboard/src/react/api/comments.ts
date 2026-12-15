/**
 * Comments of every kind over CommentService, aimed at the same server (and
 * through the same fetch) as the clone-aware `CocClient` the caller holds.
 *
 * `commentsApi(client)` answers in the REST-era comment shapes (`CommentsApi`:
 * raw ids, ISO times, replies inline), so components and their caches keep
 * their shapes.
 */

import { CommentService, createCommentsFacade } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { CommentsApi } from '@plusplusoneplusplus/coc-shared/coc';
import { createRpcClient } from './rpc';

export type { CommentsApi };

/** The RPC target behind a CocClient: its REST base and its fetch. */
function targetOf(client: Pick<CocClient, 'options'>): { apiBase: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> } {
    const { baseUrl, apiBasePath, fetch } = client.options;
    return { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch };
}

export function commentsApi(client: Pick<CocClient, 'options'>): CommentsApi {
    return createCommentsFacade(createRpcClient(CommentService, targetOf(client))) as unknown as CommentsApi;
}
